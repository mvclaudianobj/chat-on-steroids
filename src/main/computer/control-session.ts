import { randomUUID } from 'node:crypto';
import { effectiveCapabilities, getConfig } from '../config.js';
import { linuxSession } from './linux-availability.js';
import { resolveLinuxMonitorIds, linuxMonitorTopologyFingerprint } from '../../shared/linux-monitors.js';
import { mainText } from '../main-texts.js';
import { getSession, readRecentEvents } from '../session/store.js';
import { linuxMonitors, resumeLinuxInput, stopLinuxInput, startLinuxEscapeListener, stopLinuxEscapeListener } from './linux-native.js';
import { logInfo } from '../logger.js';
import { checkLinuxDesktopVersion } from './linux-agent-desktop.js';
import { LINUX_DESKTOP_BACKEND_UNAVAILABLE } from '../../shared/computer-control.js';

export type ComputerControlMode = 'safe' | 'complete';
export interface ComputerControlState {
  sessionId: string;
  conversationId: string;
  mode: ComputerControlMode;
  monitorIds: string[];
  generation: number;
  enabledAt: number;
}

const sessions = new Map<string, ComputerControlState>();
const safeWindows = new Map<string, Set<string>>();
const inFlight = new Map<string, Set<AbortController>>();
const commandTickets = new Map<string, { sessionId: string; conversationId: string; expiresAt: number }>();
let generation = 0;
let activationGeneration = 0;
let activationSessionId: string | null = null;
let activationConversationId: string | null = null;
let emergencyStopEpoch = 0;
let emergencyStopped = false;

function desktopPermissionAvailable(): boolean {
  const config = getConfig();
  const caps = effectiveCapabilities(config);
  return process.platform === 'linux' && config.ui.linuxDesktopEnabled === true &&
    !config.readOnly && caps.screen && caps.control;
}

export async function enableComputerControl(sessionId: string, conversationId: string,
  mode: ComputerControlMode, requestedMonitorIds?: readonly string[]): Promise<ComputerControlState> {
  const activation = ++activationGeneration;
  activationSessionId = sessionId;
  activationConversationId = conversationId;
  const emergencyEpoch = emergencyStopEpoch;
  let committed = false;
  try {
  if (!desktopPermissionAvailable()) throw new Error('Desktop permission is not active. Enable Linux Desktop, Screen and Control permissions first.');
  const x11 = linuxSession() === 'x11';
  const initialMonitors = x11 ? await linuxMonitors() : [];
  const globalMonitorIds = x11 ? resolveLinuxMonitorIds(initialMonitors, getConfig().ui.linuxAllowedMonitors) : [];
  const primaryId = initialMonitors.find(monitor => monitor.primary)?.id;
  const monitorIds = !x11 ? [] : requestedMonitorIds === undefined
    ? (primaryId && globalMonitorIds.includes(primaryId) ? [primaryId] : [])
    : [...new Set(requestedMonitorIds)];
  if (x11 && (!monitorIds.length || monitorIds.length !== (requestedMonitorIds?.length ?? monitorIds.length) ||
      monitorIds.some(id => !globalMonitorIds.includes(id)))) {
    throw new Error(mainText('No X11 monitor is available for desktop control.'));
  }
  const initialTopology = x11 ? linuxMonitorTopologyFingerprint(initialMonitors) : '';
  const summary = await getSession(sessionId);
  if (!summary || summary.endedAt !== null || summary.conversationId !== conversationId)
    throw new Error('The selected chat changed or is no longer active.');
  if (!desktopPermissionAvailable()) throw new Error('Desktop permission was revoked before control could start.');
  try {
    await checkLinuxDesktopVersion();
  } catch {
    logInfo('computer control activation refused: verified Linux desktop backend unavailable');
    throw new Error(LINUX_DESKTOP_BACKEND_UNAVAILABLE);
  }
  const latest = await getSession(sessionId);
  if (!latest || latest.endedAt !== null || latest.conversationId !== conversationId || !desktopPermissionAvailable())
    throw new Error('The selected chat or Desktop permission changed before control could start.');
  // Physical X11 input is a single global device stream. Never leave another
  // chat's control lease alive when a new chat explicitly takes control.
  for (const active of [...sessions.keys()]) {
    if (active === sessionId) continue;
    abortSessionActions(active); sessions.delete(active); safeWindows.delete(active);
  }
  // Re-arming this same chat is also a new lease. Do not leave the previous
  // lease visible while its listener/input backend is being replaced; if the
  // replacement fails, the old state must not claim that control is active.
  sessions.delete(sessionId);
  safeWindows.delete(sessionId);
  abortSessionActions(sessionId);
  stopLinuxInput(); stopLinuxEscapeListener();
  if (!await startLinuxEscapeListener(emergencyStopComputerControl))
    throw new Error('Physical emergency stop is unavailable. Install xinput and use an active Linux X11 session before enabling computer control.');
  const finalMonitors = x11 ? await linuxMonitors() : [];
  if (x11 && (linuxMonitorTopologyFingerprint(finalMonitors) !== initialTopology ||
      monitorIds.some(id => !resolveLinuxMonitorIds(finalMonitors, getConfig().ui.linuxAllowedMonitors).includes(id)))) {
    throw new Error(mainText('The selected monitor set changed; choose the monitors again.'));
  }
  const finalSummary = await getSession(sessionId);
  if (activation !== activationGeneration || emergencyEpoch !== emergencyStopEpoch || !finalSummary || finalSummary.endedAt !== null ||
      finalSummary.conversationId !== conversationId || !desktopPermissionAvailable())
    throw new Error('The selected chat or Desktop permission changed before control could start.');
  // Only a fresh, explicit slash command can re-arm control after the global stop.
  emergencyStopped = false;
  resumeLinuxInput();
  const state: ComputerControlState = { sessionId, conversationId, mode, monitorIds, generation: ++generation, enabledAt: Date.now() };
  sessions.set(sessionId, state);
  logInfo(`computer control activated: mode=${mode}`);
  if (activation === activationGeneration && activationSessionId === sessionId && activationConversationId === conversationId) {
    activationSessionId = null;
    activationConversationId = null;
  }
  safeWindows.delete(sessionId);
  committed = true;
  return { ...state };
  } finally {
    // Failed or revoked activations must not leave an unowned Escape listener
    // or a stale pending-activation marker behind. A newer activation owns its
    // own listener and must not be torn down by this obsolete continuation.
    if (!committed && activation === activationGeneration && activationSessionId === sessionId && activationConversationId === conversationId) {
      activationSessionId = null;
      activationConversationId = null;
      stopLinuxInput();
      if (!sessions.size) stopLinuxEscapeListener();
    }
  }
}

/**
 * Issues a short-lived, one-use authorization for the explicit /controlar-maquina
 * renderer command. The IPC layer only exposes this to the authenticated app frame;
 * the ticket is bound to the exact local session and ChatGPT conversation.
 */
export async function issueComputerControlCommandTicket(sessionId: string, conversationId: string): Promise<string | null> {
  const summary = await getSession(sessionId).catch(() => null);
  if (!summary || summary.endedAt !== null || summary.conversationId !== conversationId || !desktopPermissionAvailable()) return null;
  const now = Date.now();
  for (const [token, ticket] of commandTickets) if (ticket.expiresAt < now) commandTickets.delete(token);
  while (commandTickets.size >= 64) commandTickets.delete(commandTickets.keys().next().value!);
  const token = randomUUID();
  commandTickets.set(token, { sessionId, conversationId, expiresAt: now + 30_000 });
  return token;
}

/** Consume exactly once, before any confirmation dialog or asynchronous activation work. */
export function consumeComputerControlCommandTicket(token: string, sessionId: string, conversationId: string): boolean {
  const ticket = commandTickets.get(token);
  commandTickets.delete(token);
  return !!ticket && ticket.expiresAt >= Date.now() &&
    ticket.sessionId === sessionId && ticket.conversationId === conversationId;
}

export function computerControlState(sessionId: string, conversationId: string): ComputerControlState | null {
  if (emergencyStopped) return null;
  const state = sessions.get(sessionId);
  if (!state || state.conversationId !== conversationId) return null;
  if (!desktopPermissionAvailable()) {
    stopComputerControl(sessionId, 'chat_invalidated', conversationId);
    return null;
  }
  return { ...state };
}

export async function currentComputerControl(sessionId: string, conversationId: string): Promise<ComputerControlState | null> {
  const state = computerControlState(sessionId, conversationId);
  if (!state) return null;
  if (linuxSession() === 'x11') {
    const monitors = await linuxMonitors().catch(() => []);
    const globalMonitorIds = resolveLinuxMonitorIds(monitors, getConfig().ui.linuxAllowedMonitors);
    if (!state.monitorIds.length || state.monitorIds.some(id => !globalMonitorIds.includes(id))) {
      stopComputerControl(sessionId, 'chat_invalidated', conversationId);
      return null;
    }
  }
  const summary = await getSession(sessionId).catch(() => null);
  const latest = sessions.get(sessionId);
  if (!latest || latest.generation !== state.generation || latest.conversationId !== conversationId) return null;
  if (!summary || summary.endedAt !== null || summary.conversationId !== conversationId) {
    stopComputerControl(sessionId, 'chat_invalidated', conversationId);
    return null;
  }
  return computerControlState(sessionId, conversationId);
}

/**
 * Whether this exact chat has actually used the native Linux Desktop connector.
 * MCP tools/list is connector-scoped, not chat-scoped, so the app cannot prove
 * that a connector is attached until a Desktop tool call is recorded. This is
 * deliberately an advisory check only; the native tool handlers remain the
 * authority for every screen/input operation.
 */
export async function desktopConnectorUsedInChat(sessionId: string, conversationId: string): Promise<boolean> {
  const session = await getSession(sessionId).catch(() => null);
  if (!session || session.endedAt !== null || session.conversationId !== conversationId) return false;
  const events = await readRecentEvents(sessionId, 500, { kinds: ['tool_call'] }).catch(() => []);
  const latest = await getSession(sessionId).catch(() => null);
  if (!latest || latest.endedAt !== null || latest.conversationId !== conversationId) return false;
  return events.some(event => event.kind === 'tool_call' &&
    ['linux_observe', 'linux_act', 'linux_open'].includes(event.call.tool) &&
    event.call.attributionMethod === 'request_id' && event.call.conversationId === conversationId);
}

export function stopComputerControl(sessionId: string, reason: 'chat_stop' | 'chat_invalidated' = 'chat_stop', expectedConversationId?: string): boolean {
  const current = sessions.get(sessionId);
  const matchesCurrent = !!current && (!expectedConversationId || current.conversationId === expectedConversationId);
  const pendingActivation = activationSessionId === sessionId &&
    (!expectedConversationId || activationConversationId === expectedConversationId);
  if (expectedConversationId && !matchesCurrent && !pendingActivation) return false;
  if (matchesCurrent) abortSessionActions(sessionId);
  if (matchesCurrent) safeWindows.delete(sessionId);
  const stopped = matchesCurrent ? sessions.delete(sessionId) : false;
  if (stopped || pendingActivation) {
    if (stopped || pendingActivation) logInfo(`computer control deactivated: reason=${reason}`);
    activationGeneration++;
    if (pendingActivation) { activationSessionId = null; activationConversationId = null; }
    stopLinuxInput();
  }
  if (!sessions.size) stopLinuxEscapeListener();
  return stopped;
}

export function stopAllComputerControl(reason: 'permission_revoked' | 'global_stop' | 'emergency_escape' = 'global_stop'): void {
  const hadControl = sessions.size > 0 || activationSessionId !== null;
  for (const sessionId of [...inFlight.keys()]) abortSessionActions(sessionId);
  sessions.clear(); safeWindows.clear(); generation++; activationGeneration++;
  activationSessionId = null; activationConversationId = null;
  stopLinuxInput(); stopLinuxEscapeListener();
  if (hadControl) logInfo(`computer control deactivated: reason=${reason}`);
}

function abortSessionActions(sessionId: string): void {
  const controllers = inFlight.get(sessionId);
  if (!controllers) return;
  for (const controller of controllers) controller.abort();
  inFlight.delete(sessionId);
}

export function beginComputerAction(sessionId: string, conversationId: string): {
  state: ComputerControlState; signal: AbortSignal; finish: () => void
} | null {
  const state = computerControlState(sessionId, conversationId);
  if (!state) return null;
  const controller = new AbortController();
  const controllers = inFlight.get(sessionId) ?? new Set<AbortController>();
  controllers.add(controller); inFlight.set(sessionId, controllers);
  return { state, signal: controller.signal, finish: () => {
    controllers.delete(controller);
    if (!controllers.size) inFlight.delete(sessionId);
  } };
}

export function isComputerActionCurrent(sessionId: string, conversationId: string, expectedGeneration: number): boolean {
  const current = computerControlState(sessionId, conversationId);
  return !!current && current.generation === expectedGeneration;
}

/** Global emergency-stop latch. Jarvis's physical Escape listener calls this on Esc x3. */
export function emergencyStopComputerControl(): void {
  emergencyStopEpoch++;
  emergencyStopped = true;
  stopAllComputerControl('emergency_escape');
}

/** Only the chat that launched a window can add it to its Safe-mode allowlist. */
export function recordComputerWindowOpened(sessionId: string, conversationId: string, windowKey: string): boolean {
  const state = computerControlState(sessionId, conversationId);
  if (!state || state.mode !== 'safe' || !windowKey || windowKey.length > 256) return false;
  const owned = safeWindows.get(sessionId) ?? new Set<string>();
  owned.add(windowKey); safeWindows.set(sessionId, owned);
  return true;
}

export function computerWindowAllowed(sessionId: string, conversationId: string,
  windowKey: string): boolean {
  const state = computerControlState(sessionId, conversationId);
  if (!state) return false;
  return state.mode === 'complete' || safeWindows.get(sessionId)?.has(windowKey) === true;
}

export function resetComputerControlForTests(): void {
  for (const sessionId of [...inFlight.keys()]) abortSessionActions(sessionId);
  sessions.clear(); safeWindows.clear(); commandTickets.clear(); generation = 0; activationGeneration = 0; activationSessionId = null; activationConversationId = null; emergencyStopEpoch = 0; emergencyStopped = false;
  stopLinuxInput(); stopLinuxEscapeListener();
}
