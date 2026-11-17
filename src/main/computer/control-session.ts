import { effectiveCapabilities, getConfig } from '../config.js';
import { getSession, readRecentEvents } from '../session/store.js';
import { resumeLinuxInput, stopLinuxInput, startLinuxEscapeListener, stopLinuxEscapeListener } from './linux-native.js';
import { logInfo } from '../logger.js';

export type ComputerControlMode = 'safe' | 'complete';
export interface ComputerControlState {
  sessionId: string;
  conversationId: string;
  mode: ComputerControlMode;
  generation: number;
  enabledAt: number;
}

const sessions = new Map<string, ComputerControlState>();
const safeWindows = new Map<string, Set<string>>();
const inFlight = new Map<string, Set<AbortController>>();
let generation = 0;
let activationGeneration = 0;
let activationSessionId: string | null = null;
let emergencyStopEpoch = 0;
let emergencyStopped = false;

function desktopPermissionAvailable(): boolean {
  const config = getConfig();
  const caps = effectiveCapabilities(config);
  return process.platform === 'linux' && config.ui.linuxDesktopEnabled === true &&
    !config.readOnly && caps.screen && caps.control;
}

export async function enableComputerControl(sessionId: string, conversationId: string,
  mode: ComputerControlMode): Promise<ComputerControlState> {
  const activation = ++activationGeneration;
  activationSessionId = sessionId;
  const emergencyEpoch = emergencyStopEpoch;
  let committed = false;
  try {
  if (!desktopPermissionAvailable()) throw new Error('Desktop permission is not active. Enable Linux Desktop, Screen and Control permissions first.');
  const summary = await getSession(sessionId);
  if (!summary || summary.endedAt !== null || summary.conversationId !== conversationId)
    throw new Error('The selected chat changed or is no longer active.');
  if (!desktopPermissionAvailable()) throw new Error('Desktop permission was revoked before control could start.');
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
  const finalSummary = await getSession(sessionId);
  if (activation !== activationGeneration || emergencyEpoch !== emergencyStopEpoch || !finalSummary || finalSummary.endedAt !== null ||
      finalSummary.conversationId !== conversationId || !desktopPermissionAvailable())
    throw new Error('The selected chat or Desktop permission changed before control could start.');
  // Only a fresh, explicit slash command can re-arm control after the global stop.
  emergencyStopped = false;
  resumeLinuxInput();
  const state: ComputerControlState = { sessionId, conversationId, mode, generation: ++generation, enabledAt: Date.now() };
  sessions.set(sessionId, state);
  logInfo(`computer control activated: mode=${mode}`);
  if (activation === activationGeneration && activationSessionId === sessionId) activationSessionId = null;
  safeWindows.delete(sessionId);
  committed = true;
  return { ...state };
  } finally {
    // Failed or revoked activations must not leave an unowned Escape listener
    // or a stale pending-activation marker behind. A newer activation owns its
    // own listener and must not be torn down by this obsolete continuation.
    if (!committed && activation === activationGeneration && activationSessionId === sessionId) {
      activationSessionId = null;
      stopLinuxInput();
      if (!sessions.size) stopLinuxEscapeListener();
    }
  }
}

export function computerControlState(sessionId: string, conversationId: string): ComputerControlState | null {
  if (emergencyStopped) return null;
  const state = sessions.get(sessionId);
  if (!state || state.conversationId !== conversationId || !desktopPermissionAvailable()) {
    if (state) stopComputerControl(sessionId, 'chat_invalidated');
    return null;
  }
  return { ...state };
}

export async function currentComputerControl(sessionId: string, conversationId: string): Promise<ComputerControlState | null> {
  const state = computerControlState(sessionId, conversationId);
  if (!state) return null;
  const summary = await getSession(sessionId).catch(() => null);
  if (!summary || summary.endedAt !== null || summary.conversationId !== conversationId) {
    stopComputerControl(sessionId, 'chat_invalidated');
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
  return events.some(event => event.kind === 'tool_call' &&
    ['linux_observe', 'linux_act', 'linux_open'].includes(event.call.tool) &&
    event.call.attributionMethod === 'request_id' && event.call.conversationId === conversationId);
}

export function stopComputerControl(sessionId: string, reason: 'chat_stop' | 'chat_invalidated' = 'chat_stop'): boolean {
  abortSessionActions(sessionId);
  safeWindows.delete(sessionId);
  const stopped = sessions.delete(sessionId);
  const pendingActivation = activationSessionId === sessionId;
  if (stopped || pendingActivation) {
    if (stopped || pendingActivation) logInfo(`computer control deactivated: reason=${reason}`);
    activationGeneration++;
    if (pendingActivation) activationSessionId = null;
    stopLinuxInput();
  }
  if (!sessions.size) stopLinuxEscapeListener();
  return stopped;
}

export function stopAllComputerControl(reason: 'permission_revoked' | 'global_stop' | 'emergency_escape' = 'global_stop'): void {
  const hadControl = sessions.size > 0 || activationSessionId !== null;
  for (const sessionId of [...inFlight.keys()]) abortSessionActions(sessionId);
  sessions.clear(); safeWindows.clear(); generation++; activationGeneration++;
  activationSessionId = null;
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
  sessions.clear(); safeWindows.clear(); generation = 0; activationGeneration = 0; activationSessionId = null; emergencyStopEpoch = 0; emergencyStopped = false;
  stopLinuxInput(); stopLinuxEscapeListener();
}
