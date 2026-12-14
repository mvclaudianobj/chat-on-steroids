/** Short-lived browser RPCs. Claims are never replayed, including after response loss. */
import { randomUUID } from 'node:crypto';
import { BROWSER_LIMITS, type BrowserCommand, type BrowserResult, type BrowserTool } from '../shared/browser-control.js';
import { wakeBrowserWork } from './browser-wake.js';
import { isWorkerInstance } from './cos-browser/worker-instance.js';
import type { ChatSlot } from '../shared/slots.js';
import { logInfo, logWarn } from './logger.js';

interface Pending {
  browserId: string;
  /** Slot whose MCP session requested the operation. */
  slot: ChatSlot;
  /** Slot-specific credential used by the connected Chrome extension transport. */
  transportSlot: ChatSlot;
  transport: BrowserTransport;
  command: BrowserCommand;
  claimed: boolean;
  claiming: boolean;
  claimSlot?: ChatSlot;
  allowed: () => Promise<boolean>;
  expectedGeneration?: string;
  answeredBinding?: BrowserBinding;
  finish: (result: BrowserResult) => void;
}
type BrowserTransport = 'cos' | 'chrome-accessory';
/** App-verified identity of one continuous built-in browser worker. */
export interface BrowserBinding { verified: boolean; generation?: string }
/** Browser runtime reported by its authenticated extension; unknown stays explicit. */
export type BrowserHost = 'cos' | 'browser' | 'unknown';
export const browserHost = (value: unknown): BrowserHost => value === 'cos' || value === 'browser' ? value : 'unknown';
const STALE_BINDING = 'BROWSER_BINDING_STALE: the built-in browser was replaced, reconnected or is not verified. List browsers again for its current binding.';
const UNCONFIRMED_AFTER_REPLACEMENT = 'BROWSER_RESULT_UNCONFIRMED: the browser host was replaced after the operation was dispatched. Inspect the tab before repeating any action.';
const uuid = /^[a-f\d-]{36}$/i;
const tabHandle = /^([a-f\d-]{36}):(\d+)$/i;

export class BrowserControlBroker {
  private epoch = randomUUID();
  private clients = new Map<string, { name: string; seen: number; enabled: boolean; slot: ChatSlot; transport: BrowserTransport; host: BrowserHost; instance: string | null; generation: string | null }>();
  private pending = new Map<string, Pending>();
  private accessoryLease: { slot: ChatSlot; browserId: string; conversationId: string | null; touchedAt: number } | null = null;

  constructor(private wake = () => wakeBrowserWork('browser-control'), private accessoryLeaseIdleMs = 120_000) {}

  private expireAccessoryLease(now = Date.now()): void {
    const lease = this.accessoryLease;
    if (!lease || now - lease.touchedAt < this.accessoryLeaseIdleMs ||
        [...this.pending.values()].some(p => p.transport === 'chrome-accessory' && p.slot === lease.slot)) return;
    this.releaseAccessoryLease('idle-timeout');
  }

  accessoryLeaseStatus(): { slot: ChatSlot; idleExpiresAt: number } | null {
    this.expireAccessoryLease();
    return this.accessoryLease ? { slot: this.accessoryLease.slot, idleExpiresAt: this.accessoryLease.touchedAt + this.accessoryLeaseIdleMs } : null;
  }

  accessoryNeedsPoll(browserId: string): boolean {
    return [...this.pending.values()].some(p => p.browserId === browserId && p.transport === 'chrome-accessory' && !p.claimed && !p.claiming);
  }

  releaseAccessoryLease(reason: 'manual' | 'idle-timeout' | 'slot-revoked' | 'chat-ended', browserId?: string): boolean {
    const lease = this.accessoryLease;
    if (!lease || (browserId && lease.browserId !== browserId)) return false;
    this.accessoryLease = null;
    logInfo(`accessory lease slot=${lease.slot} released reason=${reason}`);
    return true;
  }

  releaseAccessoryLeaseForConversation(conversationId: string): boolean {
    const lease = this.accessoryLease;
    return lease?.conversationId === conversationId ? this.releaseAccessoryLease('chat-ended') : false;
  }

  browsers(slot?: ChatSlot): Array<{ id: string; name: string; enabled: boolean; slot: ChatSlot; transport: BrowserTransport; host: BrowserHost; binding: BrowserBinding }> {
    const now = Date.now();
    const current = [...this.clients].filter(([, client]) => now - client.seen < BROWSER_LIMITS.presenceMs && (slot === undefined || client.slot === slot));
    // One Chrome profile can be connected to more than one slot listener. Present one
    // browser identity and prefer its most recently authenticated transport route.
    const unique = new Map<string, { id: string; name: string; enabled: boolean; slot: ChatSlot; transport: BrowserTransport; host: BrowserHost; binding: BrowserBinding; seen: number }>();
    for (const [key, client] of current) {
      const id = key.slice(key.indexOf(':') + 1);
      const previous = unique.get(id);
      if (!previous || client.seen > previous.seen)
        unique.set(id, { id, name: client.name, enabled: client.enabled, slot: client.slot, transport: client.transport, host: client.host, binding: client.generation ? { verified: true, generation: client.generation } : { verified: false }, seen: client.seen });
    }
    return [...unique.values()].map(({ seen: _seen, ...browser }) => browser);
  }

  poll(slot: ChatSlot, browserId: string, name: string, enabled: boolean, transport: BrowserTransport = 'chrome-accessory', host?: unknown, instance?: string | null): { epoch: string; requests: string[]; unproven?: true } {
    this.expireAccessoryLease();
    if (!uuid.test(browserId)) throw new Error('Invalid browser identity');
    for (const [key, client] of this.clients) if (Date.now() - client.seen >= BROWSER_LIMITS.presenceMs) this.clients.delete(key);
    const key = `${slot}:${browserId}`;
    if (!this.clients.has(key) && this.clients.size >= BROWSER_LIMITS.clients) throw new Error('Too many browser connections');
    const known = this.clients.get(key);
    // A broker record can outlive its MV3 worker proof. The proof registry owns
    // liveness; a released worker must not reserve this browser id against its successor.
    const verified = [...this.clients].find(([clientKey, client]) => clientKey.slice(clientKey.indexOf(':') + 1) === browserId && isWorkerInstance(client.instance))?.[1];
    const proof = typeof instance === 'string' && instance.length > 0 && browserHost(host) === 'cos' && transport === 'cos' ? instance : null;
    if (verified && (!proof || verified.instance !== proof)) return { epoch: this.epoch, requests: [], unproven: true };
    const generation = proof ? ((known?.instance === proof && known.generation) || (verified?.instance === proof && verified.generation) || randomUUID()) : null;
    this.clients.set(key, { name: name.slice(0, 80), seen: Date.now(), enabled, slot, transport, host: browserHost(host), instance: proof, generation });
    if (known?.generation && known.generation !== generation) this.retireGeneration(slot, browserId, generation);
    return { epoch: this.epoch, requests: enabled ? [...this.pending].filter(([, p]) => p.browserId === browserId &&
      p.transport === transport && (transport === 'chrome-accessory' || p.transportSlot === slot) && !p.claimed && !p.claiming)
      .map(([id]) => id) : [] };
  }

  private pairedTransport(slot: ChatSlot, browserId: string, transport: BrowserTransport): boolean {
    const client = this.clients.get(`${slot}:${browserId}`);
    return !!client && client.transport === transport && client.enabled && Date.now() - client.seen < BROWSER_LIMITS.presenceMs;
  }

  async claim(slot: ChatSlot, browserId: string, id: string, epoch: string,
    ownerProofs: ReadonlyArray<{ owner: string; sessionId: string }> = []): Promise<BrowserCommand | null> {
    const p = this.pending.get(id);
    if (!p || p.browserId !== browserId || epoch !== this.epoch || p.claimed || p.claiming ||
      (p.transport === 'cos' ? p.transportSlot !== slot : !this.pairedTransport(slot, browserId, p.transport))) return null;
    p.claiming = true;
    const answeringBinding = this.bindingOf(p.transportSlot, p.browserId);
    const allowed = await p.allowed().catch(() => false);
    // Async policy reads cannot revive an expired/retired request.
    if (this.pending.get(id) !== p || p.command.expiresAt <= Date.now()) return null;
    if (!allowed) { p.finish({ error: 'BROWSER_PERMISSION_REVOKED: request was not dispatched.' }); return null; }
    if (p.expectedGeneration !== undefined && this.generationOf(p.transportSlot, p.browserId) !== p.expectedGeneration) { p.finish({ error: STALE_BINDING + ' The request was not dispatched.' }); return null; }
    // Only the bridge supplies these proofs from the canonical request index. A browser's
    // held-owner hints never authorize another session or the legacy anonymous principal.
    const aliases = [...new Set(ownerProofs.slice(0, 32)
      .filter(proof => proof.owner.startsWith('request:') && `session:${proof.sessionId}` === p.command.owner)
      .map(proof => proof.owner))];
    if (aliases.length) p.command.ownerAliases = aliases;
    p.claimSlot = slot;
    p.claimed = true;
    p.answeredBinding = answeringBinding;
    return p.command;
  }

  result(slot: ChatSlot, browserId: string, id: string, epoch: string, result: BrowserResult): boolean {
    const p = this.pending.get(id);
    if (!p || p.claimSlot !== slot || p.browserId !== browserId || epoch !== this.epoch || !p.claimed ||
      (p.transport === 'cos' ? p.transportSlot !== slot : !this.pairedTransport(slot, browserId, p.transport))) return false;
    if (p.expectedGeneration !== undefined && this.generationOf(p.transportSlot, browserId) !== p.expectedGeneration) { p.finish({ error: UNCONFIRMED_AFTER_REPLACEMENT }); return false; }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > BROWSER_LIMITS.resultBytes) {
      p.finish({ error: 'BROWSER_RESULT_TOO_LARGE: operation may have completed; inspect before repeating it.' });
    } else p.finish(result);
    return true;
  }

  async check(slot: ChatSlot, browserId: string, id: string, epoch: string): Promise<boolean> {
    const p = this.pending.get(id);
    if (!p || p.claimSlot !== slot || p.browserId !== browserId || epoch !== this.epoch || !p.claimed ||
      (p.transport === 'cos' ? p.transportSlot !== slot : !this.pairedTransport(slot, browserId, p.transport))) return false;
    const allowed = await p.allowed().catch(() => false);
    const current = p.expectedGeneration === undefined || this.generationOf(p.transportSlot, browserId) === p.expectedGeneration;
    return allowed && current && this.pending.get(id) === p && p.command.expiresAt > Date.now();
  }

  async execute(tool: BrowserTool, input: Record<string, unknown>, owner: string, conversationId: string | null,
    allowed: () => Promise<boolean>, slot: ChatSlot, onRoute?: (transport: BrowserTransport) => void,
    preferredTransport?: BrowserTransport): Promise<BrowserResult> {
    const args = { ...input };
    const browsers = this.browsers();
    const slotBrowsers = this.browsers(slot);
    let browserId = typeof args.browserId === 'string' ? args.browserId : undefined;
    if (typeof args.tabId === 'string') {
      const match = tabHandle.exec(args.tabId);
      if (!match || !Number.isSafeInteger(Number(match[2]))) return { error: 'BROWSER_TAB_INVALID: use a tabId returned by browser_tabs.' };
      browserId = match[1]!;
      args.tabId = Number(match[2]);
    }
    if (!browserId) {
      const preferred = preferredTransport === 'chrome-accessory'
        ? browsers.filter(browser => browser.transport === preferredTransport && browser.enabled)
        : preferredTransport ? slotBrowsers.filter(browser => browser.transport === preferredTransport && browser.enabled) : [];
      if (preferred.length === 1) browserId = preferred[0]!.id;
      else if (preferred.length > 1) return { error: 'BROWSER_REQUIRED: more than one preferred browser is connected; specify browserId.' };
      else if (slotBrowsers.length === 1) browserId = slotBrowsers[0]!.id;
      else if (slotBrowsers.length === 0 && browsers.length === 1) browserId = browsers[0]!.id;
      else return tool === 'browser_tabs' && args.action === 'list'
        ? { value: { browsers, tabs: [], message: browsers.length ? 'Choose browserId to list its tabs.' : 'Open Chrome with the companion extension connected.' } }
        : { error: 'BROWSER_REQUIRED: list browsers, then specify the returned browserId.' };
    }
    const matchingBrowsers = browsers.filter(b => b.id === browserId);
    const client = slotBrowsers.find(b => b.id === browserId) ??
      (matchingBrowsers.length === 1 && matchingBrowsers[0]!.transport === 'chrome-accessory'
        ? matchingBrowsers[0] : undefined);
    if (!client) return { error: 'BROWSER_OFFLINE: this browser incarnation is no longer connected. List browsers again.' };
    if (!client.enabled) return { error: 'BROWSER_EXTENSION_PERMISSION: Chrome must grant the companion its debugger and tabs permissions. Reload/update the extension.' };
    if (this.pending.size >= BROWSER_LIMITS.pending) return { error: 'BROWSER_BUSY: too many pending requests; no operation was dispatched.' };
    if (client.transport === 'chrome-accessory') {
      this.expireAccessoryLease();
      const lease = this.accessoryLease;
      if (lease && lease.slot !== slot) {
        logWarn(`tools: ${tool} slot=${slot} via=chrome-accessory rejected=busy owner=${lease.slot}`);
        return { error: `CHROME_ACCESSORY_BUSY: Chrome acessório em uso pelo Slot ${lease.slot}; tente de novo quando ele liberar.` };
      }
      const renewed = Boolean(lease);
      this.accessoryLease = { slot, browserId, conversationId, touchedAt: Date.now() };
      logInfo(`accessory lease slot=${slot} ${renewed ? 'renewed' : 'acquired'} reason=tool`);
    }
    onRoute?.(client.transport);
    delete args.browserId;
    const expectedGeneration = typeof args.expectedGeneration === 'string' ? args.expectedGeneration : undefined;
    delete args.expectedGeneration;
    if (expectedGeneration !== undefined && client.binding.generation !== expectedGeneration) return { error: STALE_BINDING + ' Nothing was dispatched.' };
    const id = randomUUID();
    const command: BrowserCommand = { id, epoch: this.epoch, slot, owner, conversationId, tool, args, expiresAt: Date.now() + BROWSER_LIMITS.timeoutMs };
    // Which browser answered (community #482), from the broker's own record of the poll; `transport` already says
    // whether it is the built-in browser (cos) or the Chrome accessory.
    const answered = { id: browserId, name: client.name, host: client.host, slot: client.slot, transport: client.transport, binding: client.binding };
    let entry: Pending | undefined;
    const result = await new Promise<BrowserResult>(resolve => {
      const timer = setTimeout(() => p.finish({ error: p.claimed
        ? 'BROWSER_RESULT_UNCONFIRMED: the operation was dispatched but its result was not received. Inspect the tab before repeating any action.'
        : 'BROWSER_NOT_DISPATCHED: the extension did not claim this request before its deadline.' }), BROWSER_LIMITS.timeoutMs);
      timer.unref?.();
      const p: Pending = { browserId, slot, transportSlot: client.slot, transport: client.transport, command, claimed: false, claiming: false, allowed, expectedGeneration, finish: result => {
        if (this.pending.get(id) !== p) return;
        this.pending.delete(id); clearTimeout(timer);
        resolve(result);
      } };
      entry = p;
      this.pending.set(id, p);
      this.wake();
    });
    // A tab list says which browser answered, whether or not others are connected. The broker states it from
    // its own record of the poll, so the extension's reply cannot name another browser.
    const value = result.value;
    if (tool === 'browser_tabs' && args.action === 'list' && value && typeof value === 'object' && !Array.isArray(value)) {
      return { ...result, value: { ...value, browser: { ...answered, binding: entry?.answeredBinding ?? answered.binding } } };
    }
    return result;
  }

  private bindingOf(slot: ChatSlot, browserId: string): BrowserBinding {
    const generation = this.generationOf(slot, browserId);
    return generation ? { verified: true, generation } : { verified: false };
  }
  private generationOf(slot: ChatSlot, browserId: string): string | null {
    const client = this.clients.get(`${slot}:${browserId}`);
    return client && Date.now() - client.seen < BROWSER_LIMITS.presenceMs ? client.generation : null;
  }
  private retireGeneration(slot: ChatSlot, browserId: string, current: string | null): void {
    for (const p of [...this.pending.values()]) {
      if (p.transportSlot !== slot || p.browserId !== browserId || p.expectedGeneration === undefined || p.expectedGeneration === current) continue;
      p.finish({ error: p.claimed ? UNCONFIRMED_AFTER_REPLACEMENT : STALE_BINDING + ' The request was not dispatched.' });
    }
  }

  reset(): void {
    for (const p of this.pending.values()) p.finish({ error: p.claimed
      ? 'BROWSER_RESULT_UNCONFIRMED: bridge stopped after dispatch. Inspect before repeating the operation.'
      : 'BROWSER_NOT_DISPATCHED: bridge stopped.' });
    this.clients.clear(); this.epoch = randomUUID(); this.releaseAccessoryLease('slot-revoked');
  }

  revokeSlot(slot: ChatSlot): void {
    const accessoryTransportRevoked = [...this.clients.values()].some(client => client.slot === slot && client.transport === 'chrome-accessory');
    for (const [id, client] of this.clients) if (client.slot === slot) this.clients.delete(id);
    // Revocation of either the caller's slot or the profile's authenticated transport
    // retires the operation; normal cross-slot routing does not weaken either boundary.
    for (const p of this.pending.values()) if (p.slot === slot || p.transportSlot === slot || p.claimSlot === slot)
      p.finish({ error: 'BROWSER_PERMISSION_REVOKED: slot browser was disconnected.' });
    if (this.accessoryLease?.slot === slot || accessoryTransportRevoked)
      this.releaseAccessoryLease('slot-revoked');
  }
}

export const browserControl = new BrowserControlBroker();
