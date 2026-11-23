/** Local WhatsApp Web connection; no bridge server or renderer access to the session keys. */
import { app } from 'electron';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { makeWASocket, DisconnectReason, useMultiFileAuthState, type WASocket } from '@whiskeysockets/baileys';
import type { WhatsAppSetupIssue } from '../shared/notification-center.js';
import { logInfo, logWarn } from './logger.js';

export interface WhatsAppWebStatus { state: 'disconnected' | 'connecting' | 'qr' | 'connected' | 'error'; qr?: string; reason?: WhatsAppSetupIssue; stage?: 'storage' | 'auth' | 'socket' | 'network' | 'qr' | 'ready'; inboundDiagnostics?: Readonly<Record<InboundReason, number>>; outgoingDiagnostics?: Readonly<Record<DeliveryPhase, number>> }
type DeliveryPhase = 'accepted' | 'server' | 'delivered' | 'read' | 'failed' | 'untracked';
const deliveryCounts: Record<DeliveryPhase, number> = { accepted: 0, server: 0, delivered: 0, read: 0, failed: 0, untracked: 0 };
const deliveryByMessage = new Map<string, { recipient: string; phase: DeliveryPhase }>();
const latestByRecipient = new Map<string, DeliveryPhase>();
const deliveryRank: Record<DeliveryPhase, number> = { failed: 0, untracked: 0, accepted: 1, server: 2, delivered: 3, read: 4 };
function setDelivery(recipient: string, messageId: string | null, phase: DeliveryPhase): void {
  if (messageId) {
    const prior = deliveryByMessage.get(messageId);
    if (prior && (prior.recipient !== recipient || deliveryRank[prior.phase] >= deliveryRank[phase])) return;
    if (prior) deliveryCounts[prior.phase]--;
    deliveryByMessage.set(messageId, { recipient, phase });
    if (deliveryByMessage.size > 256) {
      const oldest = deliveryByMessage.keys().next().value;
      if (oldest) { const item = deliveryByMessage.get(oldest)!; deliveryCounts[item.phase]--; deliveryByMessage.delete(oldest); }
    }
  }
  deliveryCounts[phase]++;
  latestByRecipient.set(recipient, phase);
}
export function getWhatsAppWebDeliveryStatus(number: string): DeliveryPhase | null {
  return /^\d{8,15}$/.test(number) ? latestByRecipient.get(number) ?? null : null;
}
type InboundReason = 'batches' | 'notLive' | 'history' | 'noHandler' | 'own' | 'nonDirect' | 'lidWithoutPn' | 'invalidPn' | 'invalidText' | 'dispatched' | 'handlerFailed';
const inboundCounts = Object.fromEntries((['batches', 'notLive', 'history', 'noHandler', 'own', 'nonDirect', 'lidWithoutPn', 'invalidPn', 'invalidText', 'dispatched', 'handlerFailed'] as InboundReason[]).map(k => [k, 0])) as Record<InboundReason, number>;
function tally(reason: InboundReason): void { inboundCounts[reason] = Math.min(1_000_000, inboundCounts[reason] + 1); }
/** Only direct chats. LID digits are opaque identifiers, NEVER phone numbers. */
function inboundNumber(key: { remoteJid?: string | null; remoteJidAlt?: string | null; participant?: string | null; participantAlt?: string | null }): string | null {
  const primary = key.remoteJid ?? '';
  if (key.participant || key.participantAlt || !/^(?:\d{1,32})@lid$|^(?:\d{8,15})@s\.whatsapp\.net$/.test(primary)) { tally('nonDirect'); return null; }
  const pn = primary.endsWith('@lid') ? key.remoteJidAlt ?? '' : primary;
  // Baileys does not strip the device suffix from the alternate JID.
  const match = /^(\d{8,15})(?::\d+)?@s\.whatsapp\.net$/.exec(pn);
  if (!match) { tally(primary.endsWith('@lid') ? 'lidWithoutPn' : 'invalidPn'); return null; }
  return match[1]!;
}
export class WhatsAppPairingError extends Error {
  constructor(readonly issue: WhatsAppSetupIssue) {
    super(`WhatsApp setup failed (${issue})`);
    this.name = 'WhatsAppPairingError';
  }
}
/** Only errno/name is inspected. Native error messages can contain a file path or account data. */
function startupIssue(error: unknown, phase: 'storage' | 'auth' | 'runtime'): WhatsAppSetupIssue {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  if (['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT', 'EIO', 'ENOTDIR'].includes(code)) return 'storage_unavailable';
  if (phase === 'auth' && (error instanceof SyntaxError || code === 'ERR_INVALID_ARG_TYPE')) return 'session_invalid';
  if (phase === 'runtime' && ['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes(code)) return 'runtime_unavailable';
  return phase === 'storage' ? 'storage_unavailable' : phase === 'auth' ? 'session_invalid' : 'initialization_failed';
}
/** A saved QR pairing can have registered=false in Baileys. Registration alone
 * (or an account signature alone) is not enough to establish a usable session.
 * Inspect only the shape of persisted identity/key material; never log its values.
 */
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function savedBytes(value: unknown): boolean {
  if (!record(value)) return false;
  if (value.type === 'Buffer') return typeof value.data === 'string' &&
    value.data.length >= 4 && /^[A-Za-z0-9+/]+={0,2}$/.test(value.data);
  // Older auth files may store Uint8Array indices directly (Baileys reviver accepts them).
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([key, byte]) =>
    /^\d+$/.test(key) && typeof byte === 'number' && Number.isInteger(byte) && byte >= 0 && byte <= 255);
}
function savedKeyPair(value: unknown): boolean {
  return record(value) && savedBytes(value.public) && savedBytes(value.private);
}
function hasSavedPairing(value: unknown): boolean {
  if (!record(value) || !record(value.me) || typeof value.me.id !== 'string' ||
      !/^[^\s@]+@(?:s\.whatsapp\.net|lid)$/.test(value.me.id)) return false;
  // account is optional for QR credentials and is never sufficient without me.id and keys.
  return savedKeyPair(value.noiseKey) && savedKeyPair(value.signedIdentityKey) &&
    record(value.signedPreKey) && savedKeyPair(value.signedPreKey.keyPair) &&
    savedBytes(value.signedPreKey.signature) &&
    typeof value.advSecretKey === 'string' && value.advSecretKey.length > 0 &&
    typeof value.registrationId === 'number' && Number.isInteger(value.registrationId);
}
let socket: WASocket | null = null;
let status: WhatsAppWebStatus = { state: 'disconnected' };
let generation = 0;
let restart: ReturnType<typeof setTimeout> | null = null;
let wantConnection = false;
let connecting: Promise<void> | null = null;
let disconnecting: Promise<void> | null = null;
let saving: Promise<void> = Promise.resolve();
// A reconnect can close socket A, open B and close B before A's asynchronous
// close settles. Never mistake the last close for proof that *all* sockets died.
const pendingSocketCloses = new Set<Promise<void>>();
let socketCloseUncertain = false;
let storageSaveUncertain = false;
let retryCount = 0;
let qrDeadline: ReturnType<typeof setTimeout> | null = null;
let qrRefreshDeadline: ReturnType<typeof setTimeout> | null = null;
let inbound: ((number: string, messageId: string, text: string) => Promise<void>) | null = null;
const recentOutbound = new Set<string>();
/** User part of a JID on one server, without device/agent suffix. */
function jidUser(jid: string | null | undefined, server: 's.whatsapp.net' | 'lid'): string | null {
  const match = /^(\d{1,32})(?::\d+)?@(s\.whatsapp\.net|lid)$/.exec(jid ?? '');
  return match && match[2] === server ? match[1]! : null;
}
/**
 * The account's own self-chat ("message yourself") is the only chat whose fromMe
 * messages may carry a command. WhatsApp addresses it by the own PN *or* the own
 * LID; both identities come from the paired credentials, never from the message.
 * Returns the own PN digits (the notification destination identity) or null.
 */
function selfChatNumber(key: { remoteJid?: string | null; participant?: string | null },
  me: { id?: string; lid?: string } | undefined): string | null {
  const pn = jidUser(me?.id, 's.whatsapp.net');
  if (!pn || !/^\d{8,15}$/.test(pn) || key.participant) return null;
  const chatPn = jidUser(key.remoteJid, 's.whatsapp.net');
  const chatLid = jidUser(key.remoteJid, 'lid');
  const ownLid = jidUser(me?.lid, 'lid') ?? jidUser(me?.id, 'lid');
  return chatPn === pn || (!!chatLid && chatLid === ownLid) ? pn : null;
}
type MessageContent = { conversation?: string | null; extendedTextMessage?: { text?: string | null } | null } & Record<string, unknown>;
/** Same wrappers Baileys' normalizeMessageContent unwraps (ephemeral, view-once, edited...). */
function messageText(message: unknown): string {
  let content = message as MessageContent | null | undefined;
  for (let depth = 0; depth < 5 && content; depth++) {
    const inner = (['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension',
      'documentWithCaptionMessage', 'editedMessage', 'deviceSentMessage'] as const)
      .map(name => (content![name] as { message?: MessageContent } | undefined)?.message).find(Boolean);
    if (!inner) break;
    content = inner;
  }
  const text = content?.conversation ?? content?.extendedTextMessage?.text ?? '';
  return typeof text === 'string' ? text : '';
}
function duplexCommand(text: string): string | null {
  const value = text.trim().normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('pt-BR');
  const word = value.replace(/^\//u, '');
  if (/^(menu|ajuda|help|start|chats|ativo|estado|aprovacoes)$/u.test(word)) return word;
  if (/^usar\s+(?:\d{1,2}|ativo)$/u.test(word)) return 'select';
  if (/^aprovar\s+todos$/u.test(word)) return 'approve-all';
  const decision = /^(aprovar|negar)\s+\d{1,4}$/u.exec(word);
  if (decision) return decision[1] === 'aprovar' ? 'approve' : 'deny';
  if (/^msg\s+coo-ext\s+\S[\s\S]*$/u.test(word)) return 'coordinator';
  return null;
}
/** The main process installs a single owner-gated handler; the socket itself grants no authority. */
export function setWhatsAppWebInbound(handler: typeof inbound): void { inbound = handler; }
const FIRST_QR_VALIDITY_MS = 65_000;
const REFRESH_QR_VALIDITY_MS = 25_000;
const SETUP_IO_TIMEOUT_MS = 12_000;
function bounded<T>(work: Promise<T>, timeoutMs: number, issue: WhatsAppSetupIssue): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new WhatsAppPairingError(issue)), timeoutMs);
  })]).finally(() => { if (timer) clearTimeout(timer); });
}
function beginConnect(): Promise<void> {
  if (connecting) return connecting;
  const task = connect().finally(() => { if (connecting === task) connecting = null; });
  connecting = task;
  return task;
}
function directory(): string { return path.join(app.getPath('userData'), 'notifications', 'whatsapp-web'); }
/** Baileys may delete individual session keys as soon as another key rotates. */
function isMissingAuthKey(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}
async function secureAuthMetadata(dir: string): Promise<void> {
  // Baileys multi-file storage uses plain writeFile() and inherits legacy file
  // permissions. Repair metadata before it reads keys, without inspecting contents.
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (!entry.name.endsWith('.json')) continue;
    if (!entry.isFile() || entry.isSymbolicLink()) throw new WhatsAppPairingError('storage_unavailable');
    const filename = path.join(dir, entry.name);
    const stat = await fs.lstat(filename).catch((error: unknown) => {
      if (isMissingAuthKey(error) && entry.name !== 'creds.json') return null;
      throw error;
    });
    if (!stat) continue; // Baileys removed a rotated key after readdir.
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new WhatsAppPairingError('storage_unavailable');
    if ((stat.mode & 0o077) !== 0) await fs.chmod(filename, 0o600).catch((error: unknown) => {
      if (!isMissingAuthKey(error) || entry.name === 'creds.json') throw error;
    });
  }
}
export async function getWhatsAppWebStatus(): Promise<WhatsAppWebStatus> { return status.state === 'connected' ? { ...status, inboundDiagnostics: { ...inboundCounts }, outgoingDiagnostics: { ...deliveryCounts } } : { ...status }; }
function closeSocket(): void {
  if (restart) { clearTimeout(restart); restart = null; }
  if (qrDeadline) { clearTimeout(qrDeadline); qrDeadline = null; }
  if (qrRefreshDeadline) { clearTimeout(qrRefreshDeadline); qrRefreshDeadline = null; }
  if (socket) {
    const previous = socket; socket = null;
    previous.ev.removeAllListeners('connection.update'); previous.ev.removeAllListeners('creds.update');
    previous.ev.removeAllListeners('messages.upsert');
    previous.ev.removeAllListeners('messages.update');
    // Baileys 7 closes asynchronously; never leave an unhandled rejection on a stale socket.
    try {
      const closing = Promise.resolve(previous.ws.close());
      const tracked = closing.then(
        () => { pendingSocketCloses.delete(tracked); },
        () => { socketCloseUncertain = true; pendingSocketCloses.delete(tracked); }
      );
      pendingSocketCloses.add(tracked);
    } catch {
      socketCloseUncertain = true;
    }
  }
  // A new Baileys socket cannot attest delivery for message IDs owned by
  // the old socket. Do not preserve misleading delivery statuses across reconnects.
  deliveryByMessage.clear();
  latestByRecipient.clear();
  recentOutbound.clear();
  for (const key of Object.keys(deliveryCounts) as DeliveryPhase[]) deliveryCounts[key] = 0;
}
function scheduleReconnect(): void {
  if (!wantConnection || restart) return;
  const backoff = Math.min(3000 * 2 ** retryCount++, 30_000);
  restart = setTimeout(() => {
    restart = null;
    void beginConnect().catch(error => {
      if (!wantConnection) return;
      status = { state: 'error', reason: error instanceof WhatsAppPairingError ? error.issue : 'unknown', stage: status.stage };
      // A transient filesystem/network failure on the retry itself must not
      // strand a previously connected session until a manual Connect click.
      scheduleReconnect();
    });
  }, backoff);
  restart.unref();
}
async function connect(): Promise<void> {
  const epoch = ++generation;
  closeSocket();
  status = { state: 'connecting', stage: 'storage' };
  const dir = directory();
  try {
    await bounded(fs.mkdir(dir, { recursive: true, mode: 0o700 }), SETUP_IO_TIMEOUT_MS, 'storage_unavailable');
    const directoryStat = await bounded(fs.lstat(dir), SETUP_IO_TIMEOUT_MS, 'storage_unavailable');
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new WhatsAppPairingError('storage_unavailable');
    await bounded(fs.chmod(dir, 0o700), SETUP_IO_TIMEOUT_MS, 'storage_unavailable');
    await bounded(secureAuthMetadata(dir), SETUP_IO_TIMEOUT_MS, 'storage_unavailable');
  } catch (error) { throw new WhatsAppPairingError(startupIssue(error, 'storage')); }
  // Baileys' multi-file auth reads creds.json here. A rapid retry can otherwise read a
  // partially-written session from the previous socket; never delete or overwrite it.
  await bounded(saving.catch(() => undefined), SETUP_IO_TIMEOUT_MS, 'storage_unavailable');
  if (epoch !== generation || !wantConnection) return;
  status = { state: 'connecting', stage: 'auth' };
  let auth: Awaited<ReturnType<typeof useMultiFileAuthState>>;
  try { auth = await bounded(useMultiFileAuthState(dir), SETUP_IO_TIMEOUT_MS, 'session_invalid'); }
  catch (error) { throw new WhatsAppPairingError(startupIssue(error, 'auth')); }
  const { state, saveCreds } = auth;
  if (epoch !== generation || !wantConnection) return;
  status = { state: 'connecting', stage: 'socket' };
  let active: WASocket;
  try { active = makeWASocket({ auth: state, printQRInTerminal: false, logger: { level: 'silent', child() { return this; }, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} } as never }); }
  catch (error) { throw new WhatsAppPairingError(startupIssue(error, 'runtime')); }
  socket = active;
  status = { state: 'connecting', stage: 'network' };
  active.ev.on('messages.upsert', ({ type, messages }) => {
    if (epoch !== generation) return;
    tally('batches');
    if (status.state !== 'connected') { tally('notLive'); return; }
    if (type !== 'notify') {
      tally('history');
      // Offline/history replays are never commands; record only that a self command was skipped.
      if (messages.some(item => item.key.fromMe && selfChatNumber(item.key, state.creds.me) && duplexCommand(messageText(item.message)))) {
        logInfo('WhatsApp inbound: ignored (not-live-history)');
      }
      return;
    }
    if (!inbound) { tally('noHandler'); logInfo('WhatsApp inbound: ignored (no-handler)'); return; }
    for (const item of messages) {
      const id = item.key.id;
      const text = messageText(item.message);
      const command = duplexCommand(text);
      // Redacted trail: direction, reason and command kind only, never text, ids or numbers.
      const ignore = (reason: InboundReason, why: string, log: boolean): void => {
        tally(reason);
        if (log || command) logInfo(`WhatsApp inbound: ignored (${why})`);
      };
      let number: string | null;
      if (item.key.fromMe) {
        if (id && recentOutbound.has(id)) { ignore('own', 'own-outbound', false); continue; }
        number = selfChatNumber(item.key, state.creds.me);
        // fromMe to anybody else (or in a group) is the owner's own conversation, not a command.
        if (!number) { ignore('own', 'own-other-chat', false); continue; }
        if (!id) { ignore('invalidText', 'no-id', true); continue; }
        if (!text.trim()) { ignore('invalidText', 'self-no-text', true); continue; }
        // Self-chat also holds the app's own notices and the owner's notes: only an exact command.
        if (!command) { ignore('own', 'self-not-command', false); continue; }
      } else {
        if (!id) { ignore('invalidText', 'no-id', false); continue; }
        number = inboundNumber(item.key);
        if (!number) { if (command) logInfo('WhatsApp inbound: ignored (non-direct-or-unresolved)'); continue; }
        if (!text.trim() || text.length > 5000) { ignore('invalidText', 'no-text', false); continue; }
      }
      // Ordinary direct chat from other people is only counted; the owner's channel traffic is logged.
      if (item.key.fromMe || command) logInfo(`WhatsApp inbound: received (${item.key.fromMe ? 'self' : 'direct'}, ${command ?? 'text'})`);
      tally('dispatched');
      void inbound(number, id, text).catch(() => { tally('handlerFailed'); });
    }
  });
  active.ev.on('messages.update', updates => {
    if (epoch !== generation) return;
    for (const item of updates) {
      const key = item.key;
      const record = key.id ? deliveryByMessage.get(key.id) : null;
      if (!record || key.fromMe !== true || key.remoteJid !== `${record.recipient}@s.whatsapp.net`) continue;
      const code = item.update.status;
      const phase: DeliveryPhase | null = code === 0 ? 'failed' : code === 2 ? 'server'
        : code === 3 ? 'delivered' : code === 4 || code === 5 ? 'read' : null;
      if (phase) setDelivery(record.recipient, key.id!, phase);
    }
  });
  // A WebSocket can remain silent without emitting close. This occurs with both
  // new QR pairing and already-registered sessions; a status-only timeout leaves
  // the socket alive and prevents automatic recovery indefinitely.
  qrDeadline = setTimeout(() => {
    if (epoch !== generation || status.state !== 'connecting') return;
    status = state.creds.me?.id
      ? { state: 'error', reason: 'connection_failed', stage: 'network' }
      : { state: 'error', reason: 'qr_timeout', stage: 'qr' };
    closeSocket();
    scheduleReconnect();
  }, 35_000);
  qrDeadline.unref();
  active.ev.on('creds.update', () => {
    if (epoch !== generation || !wantConnection) return;
    saving = saving.catch(() => undefined).then(async () => {
      // Once Baileys emitted a valid auth update, it must be persisted even if
      // graceful shutdown/reconnect revokes this socket before the microtask runs.
      // stop/disconnect both await "saving"; disconnect then deletes the folder.
      await saveCreds();
      // Use the same validated sweep on key rotations. Ignore only ENOENT
      // races, never permission failures, disk I/O errors or symlinks.
      await secureAuthMetadata(dir);
    }).catch(() => {
      storageSaveUncertain = true;
      if (epoch === generation) status = { state: 'error', reason: 'storage_unavailable', stage: 'storage' };
    });
  });
  active.ev.on('connection.update', update => {
    if (epoch !== generation) return;
    // A delayed pairing update must not replace an already authenticated socket
    // with an expiring QR or close that live connection on its expiry timer.
    if (update.qr && status.state !== 'connected') {
      if (qrDeadline) { clearTimeout(qrDeadline); qrDeadline = null; }
      if (qrRefreshDeadline) { clearTimeout(qrRefreshDeadline); qrRefreshDeadline = null; }
      const validity = status.state === 'qr' ? REFRESH_QR_VALIDITY_MS : FIRST_QR_VALIDITY_MS;
      status = { state: 'qr', qr: update.qr, stage: 'qr' };
      retryCount = 0;
      // Baileys 7 supplies the first QR for 60s and rotates later codes after 20s.
      // If the socket stalls, never offer an expired code indefinitely to the user.
      qrRefreshDeadline = setTimeout(() => {
        if (epoch !== generation || status.state !== 'qr') return;
        status = { state: 'error', reason: 'qr_timeout', stage: 'qr' };
        closeSocket();
        scheduleReconnect();
      }, validity);
      qrRefreshDeadline.unref();
    }
    if (update.connection === 'open') {
      if (qrDeadline) { clearTimeout(qrDeadline); qrDeadline = null; }
      if (qrRefreshDeadline) { clearTimeout(qrRefreshDeadline); qrRefreshDeadline = null; }
      status = { state: 'connected', stage: 'ready' };
      retryCount = 0;
    }
    if (update.connection === 'close') {
      // Baileys may still have a transport object; release all listeners/socket
      // before retrying, even when the network closes without a new QR.
      closeSocket();
      const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
      // Never erase authentication automatically: only explicit Disconnect may revoke it.
      if (code === DisconnectReason.loggedOut) { wantConnection = false; status = { state: 'error', reason: 'session_invalid', stage: 'auth' }; return; }
      status = { state: 'error', reason: 'connection_failed', stage: 'network' };
      scheduleReconnect();
    }
  });
}
export async function startWhatsAppWeb(): Promise<WhatsAppWebStatus> {
  // Disconnect owns logout and session removal. A new Connect intent waits for that
  // transition to commit before opening a socket or inspecting saved credentials.
  if (disconnecting) await disconnecting;
  wantConnection = true;
  // A deliberate user retry supersedes the scheduled backoff immediately.
  if (restart) { clearTimeout(restart); restart = null; }
  if (socket && status.state === 'error') closeSocket();
  if (!socket) {
    try { await beginConnect(); }
    catch (error) {
      wantConnection = false;
      const issue = error instanceof WhatsAppPairingError ? error.issue : 'unknown';
      status = { state: 'error', reason: issue, stage: status.stage };
      throw new WhatsAppPairingError(issue);
    }
  }
  return getWhatsAppWebStatus();
}
async function disconnectNow(): Promise<void> {
  const active = socket;
  wantConnection = false;
  ++generation;
  if (restart) { clearTimeout(restart); restart = null; }
  if (active) await Promise.race([active.logout().catch(() => undefined), new Promise<void>(resolve => setTimeout(resolve, 2500))]);
  closeSocket();
  if (connecting) await bounded(connecting.catch(() => undefined), SETUP_IO_TIMEOUT_MS, 'storage_unavailable');
  await bounded(saving.catch(() => undefined), SETUP_IO_TIMEOUT_MS, 'storage_unavailable');
  await fs.rm(directory(), { recursive: true, force: true });
  status = { state: 'disconnected' };
}
export async function disconnectWhatsAppWeb(): Promise<WhatsAppWebStatus> {
  if (!disconnecting) {
    const task = disconnectNow();
    disconnecting = task;
    void task.finally(() => { if (disconnecting === task) disconnecting = null; }).catch(() => undefined);
  }
  await disconnecting;
  return getWhatsAppWebStatus();
}
export async function sendWhatsAppWeb(number: string, message: string): Promise<void> {
  // Disconnect revokes send authority synchronously, before Baileys logout settles.
  if (!wantConnection || !socket || status.state !== 'connected') throw new Error('WhatsApp Web disconnected');
  if (!/^\d{8,15}$/.test(number)) throw new Error('Invalid WhatsApp number');
  const sent = await socket.sendMessage(`${number}@s.whatsapp.net`, { text: message });
  if (sent?.key?.id) {
    recentOutbound.add(sent.key.id);
    if (recentOutbound.size > 256) recentOutbound.delete(recentOutbound.values().next().value!);
  }
  setDelivery(number, sent?.key?.id ?? null, sent?.key?.id ? 'accepted' : 'untracked');
}
/** Reserved for Jarvis once an actual MP3 is produced; never synthesize/claim audio here. */
export async function sendWhatsAppWebMp3(number: string, audio: Buffer): Promise<void> {
  if (!wantConnection || !socket || status.state !== 'connected') throw new Error('WhatsApp Web disconnected');
  if (!/^\d{8,15}$/.test(number)) throw new Error('Invalid WhatsApp number');
  if (!Buffer.isBuffer(audio) || audio.length < 128 || audio.length > 8 * 1024 * 1024 ||
      !(audio.subarray(0, 3).toString('ascii') === 'ID3' || (audio[0] === 0xff && (audio[1]! & 0xe0) === 0xe0))) {
    throw new Error('Invalid MP3 audio');
  }
  await socket.sendMessage(`${number}@s.whatsapp.net`, { audio, mimetype: 'audio/mpeg', ptt: false });
}
/** Strict auth suspension cannot report safe while a socket or credential write is uncertain. */
export async function stopWhatsAppWeb(options: { strict?: boolean } = {}): Promise<void> {
  wantConnection = false; ++generation; closeSocket();
  let uncertain = false;
  if (connecting) {
    try { await bounded(connecting, SETUP_IO_TIMEOUT_MS, 'unknown'); }
    catch { uncertain = true; }
  }
  try { await bounded(saving, SETUP_IO_TIMEOUT_MS, 'storage_unavailable'); }
  catch { uncertain = true; }
  await Promise.all([...pendingSocketCloses]);
  status = { state: 'disconnected' };
  if (options.strict && (uncertain || socketCloseUncertain || storageSaveUncertain || socket !== null || wantConnection)) {
    throw new Error('WhatsApp teardown not confirmed; authentication recovery must terminate the process');
  }
}
export async function resumeWhatsAppWeb(): Promise<void> {
  if (wantConnection || status.state === 'connected' || status.state === 'connecting' || status.state === 'qr') {
    logInfo('WhatsApp resume: already active');
    return;
  }
  const resumeEpoch = generation;
  try {
    const files = await fs.readdir(directory());
    if (!files.includes('creds.json')) {
      logInfo('WhatsApp resume: no saved pairing');
      return;
    }
    const raw = await fs.readFile(path.join(directory(), 'creds.json'), 'utf8');
    if (!hasSavedPairing(JSON.parse(raw) as unknown)) {
      logInfo('WhatsApp resume: no valid saved pairing');
      return;
    }
    if (resumeEpoch !== generation || disconnecting) return;
    logInfo('WhatsApp resume: restoring saved pairing');
    // A resumed pairing is already authorized. Unlike an explicit Connect
    // failure, a transient boot/network error must retain retry intent.
    wantConnection = true;
    try { await beginConnect(); }
    catch (error) {
      if (!wantConnection) return;
      const reason = error instanceof WhatsAppPairingError ? error.issue : 'unknown';
      status = { state: 'error', reason, stage: status.stage };
      logWarn(`WhatsApp resume: attempt failed (${reason})`);
      if (reason !== 'session_invalid') scheduleReconnect();
    }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || error instanceof SyntaxError) logInfo('WhatsApp resume: no valid saved pairing');
    else logWarn('WhatsApp resume: saved pairing could not be inspected');
  }
}
