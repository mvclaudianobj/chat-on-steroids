/** Isolated transport lifetimes for optional browser/Setup slots.
 *
 * Slot 1 is intentionally absent: its global endpoint and tunnel lifetime
 * remain owned by connection.ts. A connected tunnel is transport health only,
 * never evidence of account/plugin authorization or caller identity.
 */
import type { Config, TunnelSettings } from '../shared/types.js';
import type { ChatSlot } from '../shared/slots.js';
import { effectiveCapabilities, getConfig, updateConfig } from './config.js';
import { getSecret } from './secrets.js';
import { slotSetupApiKeyRef } from './slot-vault-identity.js';
import type { AdditionalMcpSlot, McpEndpoint } from './mcp/server.js';
import { startMcpServer, tunnelProbeHeaders } from './mcp/server.js';
import { startTunnel, TUNNEL_ID_PATTERN, type TunnelHandle } from './tunnel/index.js';
import { logInfo, logWarn } from './logger.js';
import type { SurfaceId } from './mcp/surfaces.js';
import { slotVaultGeneration } from './marks-vault-approval.js';
import { markspanelAccessBlocked, markspanelAdmissionEpoch } from './markspanel-auth.js';
import { pluginManager } from './plugins/manager.js';
import { nativePluginWitnessForSlot, onNativePluginWitnessChanged } from './mcp/plugin-native-authority.js';
import { currentNativeSlotAccount, probeNativeSlotAccount } from './slot-native-account.js';
import { secondarySlotPortCandidates } from './slot-ports.js';
import { startSecondarySlotBridge, stopSecondarySlotBridge } from './bridge.js';
import { clearSlotIngress, lastSlotIngressAt, onSlotIngress } from './slot-ingress.js';

type SecondarySlot = 2 | 3;
type TransportState = 'off' | 'starting' | 'connected' | 'offline' | 'error' | 'stopping';
type SurfaceState = { state: TransportState; lastChangeAt: number | null; detail: string };
type RoutingDiagnostic = { registeredTunnelId: string | null; lastIngressAt: number | null };
export type SlotRuntimeState = {
  slot: ChatSlot;
  setupProfileId: string | null;
  /** Monotonic current transport lifetime; a prior lifetime cannot attest this one. */
  connectionGeneration: number | null;
  /** Monotonic publication sequence, including changes within one connection generation. */
  revision: number;
  tunnels: Record<SurfaceId, SurfaceState>;
  /** IDs selected in this slot's live tunnel lifetime plus local ingress evidence. */
  routing?: Record<SurfaceId, RoutingDiagnostic>;
  account: { state: 'unverified' | 'verified' | 'unavailable'; identity: string | null;
    bindingEpoch: number | null; verifiedAt: number | null; expiresAt: number | null };
  plugin: { state: 'unverified' | 'verified' | 'unavailable'; identity: string | null;
    bindingEpoch: number | null; verifiedAt: number | null; expiresAt: number | null };
  lastTest: { at: number; ok: boolean; detail: string; bindingEpoch: number | null;
    connectionGeneration?: number | null; accountIdentity?: string | null; pluginIdentity?: string | null } | null;
};
type Owner = { slot: SecondarySlot; profileId: string; epoch: number; vaultGeneration: number;
  authEpoch: number; settings: TunnelSettings };
const surfaces = ['core', 'desktop', 'plugins'] as const;
const emptySurface = (): SurfaceState => ({ state: 'off', lastChangeAt: null, detail: '' });
const freshState = (slot: ChatSlot): SlotRuntimeState => ({
  slot, setupProfileId: null,
  connectionGeneration: null,
  revision: 0,
  tunnels: { core: emptySurface(), desktop: emptySurface(), plugins: emptySurface() },
  account: { state: 'unverified', identity: null, bindingEpoch: null, verifiedAt: null, expiresAt: null },
  plugin: { state: 'unverified', identity: null, bindingEpoch: null, verifiedAt: null, expiresAt: null },
  lastTest: null
});
type Lifetime = { generation: number; owner: Owner; handles: Partial<Record<SurfaceId, TunnelHandle>> };
type RouteLease = { generation: number | null; retired: boolean; unavailableReason?: string };
const lifetimes = new Map<SecondarySlot, Lifetime>();
const routeLeases = new Map<SecondarySlot, RouteLease>();
const slotEndpoints = new Map<SecondarySlot, McpEndpoint>();
const uncertainStops = new Set<SecondarySlot>();
const states = new Map<SecondarySlot, SlotRuntimeState>([[2, freshState(2)], [3, freshState(3)]]);
const listeners = new Set<(slot: SecondarySlot, state: SlotRuntimeState) => void>();
const automaticTests = new Set<SecondarySlot>();
let generation = 0;
let stateRevision = 0;

export function onSlotRuntimeChanged(listener: (slot: SecondarySlot, state: SlotRuntimeState) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function getSecondarySlotConnectionState(slot: SecondarySlot): SlotRuntimeState {
  const current = states.get(slot)!;
  return structuredClone(projectVerified(slot, current));
}
function projectVerified(slot: SecondarySlot, current: SlotRuntimeState): SlotRuntimeState {
  const connected = current.tunnels.core.state === 'connected' &&
    current.tunnels.plugins.state === 'connected';
  const pluginReceipt = pluginManager.verificationForSlot(slot, current.tunnels.plugins.state === 'connected');
  const pluginWitness = nativePluginWitnessForSlot(slot);
  const plugin = pluginReceipt.state === 'verified' ? pluginReceipt : pluginWitness
    ? { state: 'verified' as const, identity: pluginWitness.identity,
      bindingEpoch: pluginWitness.bindingEpoch, verifiedAt: pluginWitness.verifiedAt,
      expiresAt: pluginWitness.expiresAt }
    : pluginReceipt;
  const signIn = currentNativeSlotAccount(slot);
  const account = signIn
    ? { state: 'verified' as const, identity: signIn.identity,
      bindingEpoch: signIn.bindingEpoch, verifiedAt: signIn.verifiedAt, expiresAt: signIn.expiresAt }
    : { state: 'unverified' as const, identity: null, bindingEpoch: null, verifiedAt: null, expiresAt: null };
  const now = Date.now();
  const bothCurrent = connected && account.state === 'verified' && plugin.state === 'verified' &&
    account.identity !== null && plugin.identity !== null &&
    account.bindingEpoch !== null && account.bindingEpoch === plugin.bindingEpoch &&
    account.expiresAt !== null && account.expiresAt > now &&
    plugin.expiresAt !== null && plugin.expiresAt > now &&
    !!signIn && !!pluginWitness && signIn.browserId === pluginWitness.browserId &&
    signIn.bindingId === pluginWitness.bindingId && signIn.bindingEpoch === pluginWitness.bindingEpoch &&
    signIn.setupProfileId === pluginWitness.setupProfileId &&
    current.setupProfileId === signIn.setupProfileId;
  const lastTest = current.lastTest && current.lastTest.ok && (!bothCurrent ||
    current.lastTest.connectionGeneration !== current.connectionGeneration ||
    current.lastTest.bindingEpoch !== account.bindingEpoch ||
    current.lastTest.accountIdentity !== account.identity ||
    current.lastTest.pluginIdentity !== plugin.identity ||
    current.lastTest.at > now || now - current.lastTest.at > 2 * 60_000)
    ? { ...current.lastTest, ok: false, detail: 'Native account or plugin verification expired or changed' }
    : current.lastTest;
  return { ...current, account, plugin, lastTest };
}
function publish(slot: SecondarySlot, state: SlotRuntimeState): void {
  const next = projectVerified(slot, { ...state, revision: ++stateRevision });
  states.set(slot, next);
  for (const listener of listeners) listener(slot, structuredClone(next));
}
onSlotIngress(({ slot, surface: id }) => {
  if (slot !== 2 && slot !== 3) return;
  const current = states.get(slot)!;
  if (!lifetimes.has(slot)) return;
  publish(slot, { ...current, routing: { ...current.routing,
    [id]: { ...(current.routing?.[id] ?? { registeredTunnelId: null }), lastIngressAt: lastSlotIngressAt(slot, id) }
  } as Record<SurfaceId, RoutingDiagnostic> });
});
onNativePluginWitnessChanged(slot => {
  if (!lifetimes.has(slot)) return;
  const current = states.get(slot)!;
  publish(slot, current);
  const witness = nativePluginWitnessForSlot(slot);
  if (!witness || automaticTests.has(slot)) return;
  const prior = current.lastTest;
  if (prior?.ok && prior.connectionGeneration === current.connectionGeneration &&
      prior.bindingEpoch === witness.bindingEpoch && prior.pluginIdentity === witness.identity) return;
  automaticTests.add(slot);
  void testSecondarySlot(slot).catch(() => undefined).finally(() => automaticTests.delete(slot));
});
/** A verified plugin receipt may arrive after the tunnel's own connected event. */
pluginManager.onChanged(() => {
  for (const slot of [2, 3] as const) {
    const current = states.get(slot)!;
    const plugin = pluginManager.verificationForSlot(slot, current.tunnels.plugins.state === 'connected');
    if (JSON.stringify(plugin) !== JSON.stringify(current.plugin))
      publish(slot, { ...current, plugin });
  }
});
function surface(slot: SecondarySlot, id: SurfaceId, state: TransportState, detail = ''): void {
  const current = states.get(slot)!;
  const registeredTunnelId = ['starting', 'connected'].includes(state)
    ? current.routing?.[id]?.registeredTunnelId ?? null : null;
  publish(slot, { ...current, tunnels: { ...current.tunnels,
    [id]: { state, detail, lastChangeAt: Date.now() } },
    ...(current.routing ? { routing: { ...current.routing,
      [id]: { ...current.routing[id], registeredTunnelId } } } : {}) });
}

/** Never source profile or IDs from the global active Setup for a secondary slot. */
function ownerOf(config: Config, slot: SecondarySlot): Owner | null {
  if (markspanelAccessBlocked()) return null;
  const choice = config.ui.slots?.[slot];
  if (!choice?.enabled || choice.vaultResetPending || !choice.setupProfileId) return null;
  if (choice.setupProfileId === (config.tunnel.profileId ?? 'default')) return null;
  if (([2, 3] as const).some(other => other !== slot &&
      config.ui.slots?.[other]?.enabled && config.ui.slots?.[other]?.setupProfileId === choice.setupProfileId))
    return null;
  const profile = config.setupProfiles?.find(item => item.id === choice.setupProfileId);
  if (!profile || !TUNNEL_ID_PATTERN.test(profile.tunnelId)) return null;
  if ([profile.desktopTunnelId, profile.pluginsTunnelId].some(id => id && !TUNNEL_ID_PATTERN.test(id))) return null;
  const ids = [profile.tunnelId, profile.desktopTunnelId, profile.pluginsTunnelId].filter(Boolean);
  if (new Set(ids).size !== ids.length) return null; // Do not multiplex two surfaces on one ID.
  // A secondary OpenAI tunnel is its own transport, even when Slot 1 uses
  // cloudflared/manual or cannot authenticate with its primary API key.
  // Validate collisions against each other active owner, not the global Slot 1
  // Setup validity: a broken primary configuration cannot suppress Slot 2.
  for (const other of [1, 2, 3] as const) {
    if (other === slot || (other !== 1 && config.ui.slots?.[other]?.enabled !== true)) continue;
    const otherId = other === 1 ? config.tunnel.profileId ?? 'default' : config.ui.slots?.[other]?.setupProfileId;
    const otherSetup = other === 1 || otherId === (config.tunnel.profileId ?? 'default')
      ? config.tunnel : config.setupProfiles?.find(item => item.id === otherId);
    if (!otherSetup) continue;
    const occupied = [otherSetup.tunnelId, otherSetup.desktopTunnelId, otherSetup.pluginsTunnelId].filter(Boolean);
    if (ids.some(id => occupied.includes(id))) return null;
  }
  // These are the selected profile's IDs, never the primary profile's IDs.
  const settings: TunnelSettings = { ...config.tunnel, kind: 'openai',
    profileId: profile.id, profileName: profile.name,
    tunnelId: profile.tunnelId, desktopTunnelId: profile.desktopTunnelId,
    pluginsTunnelId: profile.pluginsTunnelId };
  return { slot, profileId: profile.id, epoch: choice.pluginPolicyEpoch ?? 0,
    vaultGeneration: slotVaultGeneration(slot), authEpoch: markspanelAdmissionEpoch(), settings };
}
function sameOwner(owner: Owner): boolean {
  const current = ownerOf(getConfig(), owner.slot);
  return current !== null && current.profileId === owner.profileId && current.epoch === owner.epoch &&
    current.vaultGeneration === owner.vaultGeneration && current.authEpoch === owner.authEpoch &&
    surfaces.every(id => {
      const key = id === 'core' ? 'tunnelId' : id === 'desktop' ? 'desktopTunnelId' : 'pluginsTunnelId';
      return (current.settings[key] ?? '') === (owner.settings[key] ?? '');
    });
}
export function secondarySlotConfigured(slot: SecondarySlot): boolean {
  return ownerOf(getConfig(), slot) !== null;
}
/** Stable comparison used by settings reloads; making a new route must never
 * implicitly replace a live lease as a side effect of checking configuration. */
export function secondarySlotRouteSignature(config: Config, only?: SecondarySlot): string {
  return JSON.stringify(([2, 3] as const).flatMap(slot => {
    if (only !== undefined && only !== slot) return [];
    const owner = ownerOf(config, slot);
    return owner ? [[slot, owner.profileId, owner.epoch, owner.vaultGeneration, owner.authEpoch,
      owner.settings.tunnelId, owner.settings.desktopTunnelId, owner.settings.pluginsTunnelId]] : [];
  }));
}
/** Admission is checked at the actual HTTP route, not from a model parameter. */
export function secondarySlotRoutes(config: Config, only?: SecondarySlot): AdditionalMcpSlot[] {
  return ([2, 3] as const).flatMap(slot => {
    if (only !== undefined && slot !== only) return [];
    const owner = ownerOf(config, slot);
    if (!owner) return [];
    const lease: RouteLease = { generation: null, retired: false };
    routeLeases.set(slot, lease);
    const getContext = () => {
      const live = getConfig();
      return { setupProfileId: owner.profileId, roots: live.roots,
        caps: effectiveCapabilities(live), readOnly: live.readOnly,
        privacyScreenshots: live.ui.privacyScreenshots };
    };
    return [{ slot, getContext, admit: (_surface: SurfaceId) => {
      const live = lifetimes.get(slot);
      return routeLeases.get(slot) === lease && !lease.retired &&
        live !== undefined && lease.generation === live.generation &&
        live.owner.profileId === owner.profileId && sameOwner(owner);
    }, unavailableReason: () => lease.unavailableReason ?? null }];
  });
}

/** Each secondary slot owns its own HTTP listener and its own bearer routes.
 * No global endpoint, Slot 1 key, transport queue or handle is accessed here. */
export async function startIsolatedSecondarySlot(slot: SecondarySlot, current = () => true): Promise<void> {
  if (!current() || uncertainStops.has(slot)) throw new Error('Secondary Slot start unavailable');
  if (!secondarySlotConfigured(slot)) throw new Error('Secondary Slot Setup unavailable');
  if (slotEndpoints.has(slot)) return;
  const config = getConfig();
  const initialOwnerSignature = secondarySlotRouteSignature(config, slot);
  const routes = secondarySlotRoutes(config, slot);
  if (routes.length !== 1) throw new Error('Secondary Slot has no valid route owner');
  const route = routes[0]!;
  const bridgeCandidates = secondarySlotPortCandidates(config, slot, 'bridgePort');
  const selectedBridgePort = await startSecondarySlotBridge(slot, bridgeCandidates);
  if (config.ui.slots?.[slot]?.bridgePort !== selectedBridgePort) {
    try {
      await updateConfig(latest => {
        const slots = latest.ui.slots;
        const row = slots?.[slot] ?? config.ui.slots?.[slot];
        if (!slots || !row) throw new Error(`Slot ${slot} configuration unavailable while saving Browser Bridge port`);
        return { ...latest, ui: { ...latest.ui, slots: {
          ...slots, [slot]: { ...row, bridgePort: selectedBridgePort }
        } } };
      });
    } catch (error) {
      await stopSecondarySlotBridge(slot).catch(() => undefined);
      throw error;
    }
  }
  const portCandidates = secondarySlotPortCandidates(config, slot, 'mcpPort');
  let endpoint: McpEndpoint | null = null;
  let selectedPort: number | null = null;
  let lastPortError: unknown;
  for (const candidate of portCandidates) {
    try {
      endpoint = await startMcpServer(route.getContext, {}, {
        port: candidate, additionalSlots: routes, dedicatedSlot: slot
      });
      selectedPort = candidate;
      break;
    } catch (error) {
      lastPortError = error;
      logWarn(`Slot ${slot} MCP listener port ${candidate} unavailable; trying next dedicated port`);
    }
  }
  if (!endpoint || selectedPort === null) {
    await stopSecondarySlotBridge(slot).catch(() => undefined);
    throw lastPortError instanceof Error ? lastPortError : new Error(`Slot ${slot} has no available dedicated MCP port`);
  }
  if (config.ui.slots?.[slot]?.mcpPort !== selectedPort) {
    try {
      await updateConfig(latest => {
        const slots = latest.ui.slots;
        const row = slots?.[slot] ?? config.ui.slots?.[slot];
        if (!slots || !row) throw new Error(`Slot ${slot} configuration unavailable while saving MCP port`);
        return { ...latest, ui: { ...latest.ui, slots: {
          ...slots, [slot]: { ...row, mcpPort: selectedPort }
        } } };
      });
    } catch (error) {
      await endpoint.stop();
      await stopSecondarySlotBridge(slot).catch(() => undefined);
      throw error;
    }
  }
  if (!current() || routeLeases.get(slot)?.retired || !secondarySlotConfigured(slot) || markspanelAccessBlocked() ||
      secondarySlotRouteSignature(getConfig(), slot) !== initialOwnerSignature) {
    await endpoint.stop();
    await stopSecondarySlotBridge(slot).catch(() => undefined);
    throw new Error('Secondary Slot authority changed before listener admission');
  }
  slotEndpoints.set(slot, endpoint);
  try {
    await connectSecondarySlot(slot, endpoint);
    const core = getSecondarySlotConnectionState(slot).tunnels.core;
    if (core.state === 'error' && core.detail === 'Slot API key unavailable') {
      // The per-slot Browser Bridge also carries native extension presence and
      // browser work. A missing OpenAI credential disables only the MCP tunnel;
      // taking down the bridge strands the embedded extension at “Looking for app”.
      // Keep the slot visibly degraded and let the user repair the key in Setup.
      return;
    }
    if (!current() || ['off', 'error'].includes(core.state)) {
      const reason = core.detail || 'Core tunnel unavailable';
      await stopIsolatedSecondarySlot(slot);
      surface(slot, 'core', 'error', reason);
      throw new Error('Secondary Slot core transport unavailable');
    }
  } catch (error) {
    if (slotEndpoints.has(slot)) await stopIsolatedSecondarySlot(slot);
    throw error;
  }
}

export async function stopIsolatedSecondarySlot(slot: SecondarySlot): Promise<void> {
  // Withdraw proof of ownership synchronously, before any asynchronous drain.
  const endpoint = slotEndpoints.get(slot);
  slotEndpoints.delete(slot);
  const lease = routeLeases.get(slot);
  if (lease) lease.retired = true;
  let failed = false;
  if (endpoint) {
    try { await endpoint.stop(); }
    catch { failed = true; logWarn(`slot ${slot} MCP endpoint stop was not confirmed`); }
  }
  try { await disconnectSecondarySlot(slot); }
  catch { failed = true; }
  try { await stopSecondarySlotBridge(slot); }
  catch { failed = true; logWarn(`slot ${slot} Browser Bridge stop was not confirmed`); }
  if (failed) {
    uncertainStops.add(slot);
    surface(slot, 'core', 'error', 'Slot transport teardown was not confirmed');
    throw new Error('Secondary Slot teardown was not confirmed');
  }
}

export function retireSecondarySlotRoute(slot: SecondarySlot, reason?: string): void {
  const lease = routeLeases.get(slot);
  if (lease) {
    lease.retired = true;
    if (reason) lease.unavailableReason = reason;
  }
}


export function isolatedSecondarySlotActive(slot: SecondarySlot): boolean {
  return slotEndpoints.has(slot);
}


/** Called only inside the serialized legacy connection lifecycle. */
export async function connectSecondarySlot(slot: SecondarySlot, endpoint: McpEndpoint): Promise<void> {
  const owner = ownerOf(getConfig(), slot);
  const lease = routeLeases.get(slot);
  if (!owner || !endpoint.slotUrls?.[slot] || !lease || lease.retired) {
    publish(slot, { ...freshState(slot), connectionGeneration: ++generation });
    return;
  }
  if (lifetimes.has(slot)) return; // A new lifetime requires new route tokens.
  clearSlotIngress(slot);
  const lifetime: Lifetime = { generation: ++generation, owner, handles: {} };
  lease.generation = lifetime.generation;
  lifetimes.set(slot, lifetime);
  publish(slot, { ...freshState(slot), setupProfileId: owner.profileId, connectionGeneration: lifetime.generation,
    routing: { core: { registeredTunnelId: null, lastIngressAt: lastSlotIngressAt(slot, 'core') },
      desktop: { registeredTunnelId: null, lastIngressAt: lastSlotIngressAt(slot, 'desktop') },
      plugins: { registeredTunnelId: null, lastIngressAt: lastSlotIngressAt(slot, 'plugins') } } });
  const current = () => lifetimes.get(slot) === lifetime && sameOwner(owner);
  let apiKey: string | null;
  try { apiKey = await getSecret(slotSetupApiKeyRef(slot, owner.profileId)); }
  catch { apiKey = null; }
  if (!current()) { lifetimes.delete(slot); lease.retired = true; return; }
  if (!apiKey) {
    lifetimes.delete(slot);
    lease.retired = true;
    surface(slot, 'core', 'error', 'Slot API key unavailable');
    logWarn(`slot ${slot} core tunnel unavailable: slot key missing`);
    return;
  }
  for (const id of surfaces) {
    if (!current()) break;
    const tunnelId = id === 'core' ? owner.settings.tunnelId :
      id === 'desktop' ? owner.settings.desktopTunnelId : owner.settings.pluginsTunnelId;
    if (!tunnelId) { surface(slot, id, 'off', 'Tunnel not configured'); continue; }
    const localUrl = endpoint.slotUrls?.[slot]?.[id];
    if (!localUrl) { surface(slot, id, 'error', 'MCP route unavailable'); continue; }
    surface(slot, id, 'starting');
    let lastReportedState: TransportState | null = null;
    try {
      const handle = await startTunnel({
        localUrl, settings: { ...owner.settings, tunnelId },
        apiKey, label: `slot ${slot} ${id}`, discoveryHeaders: endpoint.probeHeaders ?? tunnelProbeHeaders(),
        report: report => {
          if (!current()) return;
          const next: TransportState = report.state === 'connected' ? 'connected' :
            report.state === 'offline' ? 'offline' :
            report.state === 'connecting-tunnel' || report.state === 'starting-server' ? 'starting' : 'error';
          surface(slot, id, next, report.detail);
          if (next === 'connected' && lastReportedState !== 'connected') logInfo(`slot ${slot} ${id} tunnel connected`);
          lastReportedState = next;
        }
      });
      if (!current()) { await handle.stop(); break; }
      lifetime.handles[id] = handle;
      const routing = states.get(slot)!.routing;
      if (routing) publish(slot, { ...states.get(slot)!, routing: { ...routing,
        [id]: { ...routing[id], registeredTunnelId: tunnelId }
      } });
    } catch {
      surface(slot, id, 'error', 'Tunnel failed to start');
      logWarn(`slot ${slot} ${id} tunnel failed to start`);
      if (id === 'core') { lifetimes.delete(slot); lease.retired = true; break; }
    }
  }
}
export async function disconnectSecondarySlot(slot: SecondarySlot, _endpoint?: McpEndpoint | null): Promise<void> {
  const current = lifetimes.get(slot);
  const lease = routeLeases.get(slot);
  if (lease) lease.retired = true; // Synchronous ABA fence, even with no live handle.
  // Publish revocation before the first await, including when there was no
  // active handle. A late event from an earlier generation must stay stale.
  publish(slot, { ...freshState(slot), setupProfileId: current?.owner.profileId ??
    states.get(slot)?.setupProfileId ?? null, connectionGeneration: ++generation });
  if (!current) return;
  lifetimes.delete(slot); // Withdraw native route admission before awaiting any stop.
  for (const id of surfaces) surface(slot, id, 'stopping');
  let failed = false;
  for (const id of surfaces) {
    const handle = current.handles[id];
    if (handle) {
      try {
        await handle.stop();
        surface(slot, id, 'off');
      } catch {
        failed = true;
        surface(slot, id, 'error', 'Tunnel stop was not confirmed');
        logWarn(`slot ${slot} ${id} tunnel stop was not confirmed`);
      }
    } else {
      surface(slot, id, 'off');
    }
  }
  logInfo(`slot ${slot} tunnels disconnected`);
  if (failed) throw new Error('Secondary Slot tunnel teardown was not confirmed');
}
export async function stopAllSecondarySlots(endpoint?: McpEndpoint | null): Promise<void> {
  await Promise.all(([2, 3] as const).map(slot => disconnectSecondarySlot(slot, endpoint)));
}
/** A transport test cannot manufacture a native account/plugin verification. */
export async function testSecondarySlot(slot: SecondarySlot): Promise<SlotRuntimeState> {
  await probeNativeSlotAccount(slot);
  const current = getSecondarySlotConnectionState(slot);
  const signIn = currentNativeSlotAccount(slot);
  const pluginWitness = nativePluginWitnessForSlot(slot);
  const verified = current.account.state === 'verified' && current.plugin.state === 'verified' &&
    current.tunnels.core.state === 'connected' && current.tunnels.plugins.state === 'connected' &&
    current.account.identity !== null && current.plugin.identity !== null &&
    !!signIn && !!pluginWitness && signIn.browserId === pluginWitness.browserId &&
    signIn.bindingId === pluginWitness.bindingId &&
    signIn.setupProfileId === pluginWitness.setupProfileId &&
    signIn.setupProfileId === current.setupProfileId &&
    current.account.bindingEpoch !== null && current.account.bindingEpoch === current.plugin.bindingEpoch &&
    current.account.expiresAt !== null && current.account.expiresAt > Date.now() &&
    current.plugin.expiresAt !== null && current.plugin.expiresAt > Date.now();
  publish(slot, { ...current, lastTest: { at: Date.now(), ok: verified,
    detail: verified ? 'Native ChatGPT session and slot plugin request verified' :
      'Native account and plugin verification not yet available',
    bindingEpoch: verified ? current.account.bindingEpoch : null,
    connectionGeneration: current.connectionGeneration,
    accountIdentity: verified ? current.account.identity : null,
    pluginIdentity: verified ? current.plugin.identity : null } });

  return getSecondarySlotConnectionState(slot);
}
