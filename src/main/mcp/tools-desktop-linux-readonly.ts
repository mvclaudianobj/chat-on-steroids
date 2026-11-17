/** Opt-in Linux desktop tools: AT-SPI semantics plus explicitly authorized X11/XTest input. */
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { getConfig, effectiveCapabilities } from '../config.js';
import { isBrowserProcess } from '../computer/browser-chords.js';
import { checkLinuxDesktopVersion, runLinuxDesktop, type LinuxDesktopEnvelope } from '../computer/linux-agent-desktop.js';
import { LINUX_DESKTOP_REF_PATTERN, MAX_LINUX_DESKTOP_REF_LENGTH, validLinuxDesktopRef } from '../computer/linux-desktop-ref.js';
import { parseLinuxScreenshot, LinuxScreenshotError } from '../computer/linux-screenshot.js';
import { MAX_VIEW_IMAGE_BYTES, validateImageBytes } from '../codex/view-image.js';
import sharp from 'sharp';
import { askBeforeDesktopStep, desktopStepEnded } from '../desktop-ask-window.js';
import { currentCaller } from './call-context.js';
import { requestCorrelation } from '../session/correlation.js';
import { fail, type SurfaceRegistrar, type ToolResult } from './kernel.js';
import { toolDeclaration } from './tool-declarations.js';
import { logInfo } from '../logger.js';
import { currentComputerControl, computerWindowAllowed, recordComputerWindowOpened, beginComputerAction, isComputerActionCurrent } from '../computer/control-session.js';
import { linuxAct, linuxCapture, linuxSession, type LinuxAction } from '../computer/linux-native.js';

interface WindowRow { id: string; app_name: string; pid: number; process_instance: string; x?: number; y?: number; width?: number; height?: number }
interface Observation { window: WindowRow; session: string; refs: Set<string>; observedAt: number }
interface PhysicalFrame { frameId: number; window: WindowRow | null; x: number; y: number; width: number; height: number; generation: number; observedAt: number }
interface PhysicalCapture { frame: PhysicalFrame; image: Buffer; width: number; height: number; sourceWidth: number; sourceHeight: number; screenOrigin: { x: number; y: number } }
const observations = new Map<string, Observation>();
const physicalFrames = new Map<string, PhysicalFrame>();
let physicalFrameId = 0;
let linuxLaunchQueue: Promise<void> = Promise.resolve();
const MAX_OWNERS = 32;
const MAX_JSON = 900_000;
/** A ref is not evidence that the same UI still exists indefinitely. */
const MAX_REF_AGE_MS = 120_000;
const MAX_PHYSICAL_SEQUENCE_STEPS = 6;
const MAX_PHYSICAL_SEQUENCE_DURATION_MS = 45_000;
const MAX_PHYSICAL_SEQUENCE_WAIT_MS = 2_000;
const MAX_PHYSICAL_SEQUENCE_RESPONSE_BYTES = 8 * 1024 * 1024 - 64 * 1024;
const MAX_PHYSICAL_SEQUENCE_IMAGE_WIRE_BYTES = 7 * 1024 * 1024;
// An error `code` comes from the native backend too; length limiting alone
// cannot prevent it from carrying private application/window text. Forward
// only exact stable codes whose meaning is known, never arbitrary strings.
const SAFE_BACKEND_ERRORS = new Set(['DENIED', 'PERM_DENIED', 'STALE_REF']);

function provenPrincipal(): { key: string; sessionId: string | null; conversationId: string | null } | null {
  const caller = currentCaller();
  const correlated = caller.requestId ? requestCorrelation(caller.requestId) : null;
  // A bound request cannot borrow the snapshot of a different proven chat.
  if (correlated?.conversationId && caller.conversationId && correlated.conversationId !== caller.conversationId) return null;
  if (correlated?.sessionId && caller.sessionId && correlated.sessionId !== caller.sessionId) return null;
  const session = caller.sessionId ?? correlated?.sessionId ?? null;
  const conversation = caller.conversationId ?? correlated?.conversationId ?? null;
  if (!session && !conversation) return null;
  // A session may later rebind to a different ChatGPT conversation, and an
  // app can have multiple Setup profiles. Neither transition may inherit a
  // previous chat's accessibility refs or the backend snapshot namespace.
  return { key: JSON.stringify([caller.setupProfileId ?? null, session, conversation]), sessionId: session, conversationId: conversation };
}
function principal(): string | null { return provenPrincipal()?.key ?? null; }
function sessionFor(principal: string): string {
  return `cos-${createHash('sha256').update(principal).digest('hex').slice(0, 40)}`;
}
function refusal(control: boolean): ToolResult | null {
  const config = getConfig();
  if (config.ui.linuxDesktopEnabled !== true) return fail('LINUX_DESKTOP_DISABLED: Enable native Linux Desktop access in Settings. Browser permissions alone cannot enable it.');
  if (control && config.readOnly) return fail('TOOL_DISABLED: Read-only mode forbids native Linux input.');
  if (!effectiveCapabilities(config)[control ? 'control' : 'screen']) return fail(`TOOL_DISABLED: Live ${control ? 'control' : 'screen'} permission is required for native Linux Desktop.`);
  return null;
}
function freshObservation(observation: Observation): boolean {
  const age = Date.now() - observation.observedAt;
  return age >= 0 && age <= MAX_REF_AGE_MS;
}
function successful(envelope: LinuxDesktopEnvelope): ToolResult {
  if (!envelope.ok) {
    // The backend's error message may include an application title or sensitive
    // accessibility text. Emit a stable bounded code only, not its raw payload.
    const code = (envelope.error as { code?: unknown } | null)?.code;
    return fail('LINUX_DESKTOP_BACKEND: ' + (typeof code === 'string' && SAFE_BACKEND_ERRORS.has(code) ? code : 'UNKNOWN'));
  }
  const data = envelope.data ?? null;
  const json = JSON.stringify(data);
  if (json.length > MAX_JSON) return fail('DESKTOP_RESULT_TOO_LARGE: use a smaller or more specific window snapshot.');
  return { content: [{ type: 'text', text: json }], structuredContent: { value: data } };
}
function actionReceipt(outcome: 'delivered' | 'refused' | 'unknown', reason: string, data?: unknown): ToolResult {
  const value = { outcome, reason: reason.slice(0, 180), ...(data !== undefined ? { data } : {}) };
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: { value } };
}
function auditAction(tool: string, type: string, window: string, result?: ToolResult): void {
  const value = result?.structuredContent?.value;
  const receipt = value && typeof value === 'object' ? value as Record<string, unknown> : null;
  const outcome = receipt && ['delivered', 'refused', 'unknown'].includes(String(receipt.outcome))
    ? String(receipt.outcome) : result?.isError ? 'refused' : 'unknown';
  const reason = typeof receipt?.reason === 'string' ? receipt.reason.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 80) : 'no_receipt';
  const windowFingerprint = window && window !== 'unknown'
    ? createHash('sha256').update(window).digest('hex').slice(0, 12) : 'unknown';
  const safeType = type.replace(/[^a-zA-Z0-9_,.-]/g, '').slice(0, 80) || 'unknown';
  logInfo(`linux desktop action: tool=${tool} type=${safeType} window=${windowFingerprint} result=${outcome} reason=${reason}`);
}
function physicalActionTypes(action: z.infer<typeof physicalAction>): string {
  const types = new Set<string>();
  const visit = (step: z.infer<typeof physicalAction>): void => {
    if (step.type === 'sequence') for (const child of step.steps) visit(child.action);
    else types.add(step.type);
  };
  visit(action);
  return [...types].sort().join(',') || 'unknown';
}
function safeErrorText(result: ToolResult | null): string | undefined {
  const first = result?.content?.[0];
  return first?.type === 'text' ? first.text : undefined;
}
function windowKey(window: WindowRow): string { return `${window.id}\0${window.pid}\0${window.process_instance}`; }
function windowRows(data: unknown): WindowRow[] {
  if (!Array.isArray(data)) return [];
  return data.flatMap(row => {
    if (!row || typeof row !== 'object') return [];
    const value = row as Record<string, unknown>;
    if (typeof value.id !== 'string' || typeof value.app_name !== 'string' || !Number.isInteger(value.pid) || typeof value.process_instance !== 'string') return [];
    const bounds = value.bounds && typeof value.bounds === 'object' ? value.bounds as Record<string, unknown> : value;
    const x = Number(bounds.x), y = Number(bounds.y), width = Number(bounds.width), height = Number(bounds.height);
    return [{ id: value.id, app_name: value.app_name, pid: value.pid as number, process_instance: value.process_instance,
      ...(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
        ? { x, y, width, height } : {}) }];
  });
}
function safeWindow(row: WindowRow): boolean {
  // Unknown application ownership cannot be assumed safe just because a title looks harmless.
  // Linux may report reverse-DNS application IDs (org.mozilla.firefox) rather than
  // executable names; treating dots as ordinary letters would permit browser refs.
  const appId = row.app_name.replace(/[./\\]/g, ' ');
  // Never let a chat inspect or control CoS itself: it could read other chats
  // or click the app's own Desktop Ask / Settings controls to grant permission.
  // Other running CoS copies have different PIDs, so also reject the packaged
  // desktop ID and the app's common executable/display-name variants.
  const normalizedAppId = row.app_name.toLowerCase().replace(/[^a-z0-9]/g, '');
  const isOwnApp = normalizedAppId === 'chatonsteroids' ||
    normalizedAppId === 'comchatonsteroidsapp' ||
    normalizedAppId === 'comchatonsteroidsappdesktop';
  return row.id.length > 0 && row.app_name.length > 0 && row.process_instance.length > 0 && row.pid > 0 &&
    row.pid !== process.pid && !isOwnApp &&
    !isBrowserProcess(appId) && !/(^|[\s_-])(epiphany|qutebrowser|librewolf|waterfox|torbrowser|falkon|midori)([\s_-]|$)/i.test(appId);
}
function completeWindow(row: WindowRow): boolean {
  const normalized = row.app_name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return row.id.length > 0 && row.app_name.length > 0 && row.process_instance.length > 0 && row.pid > 0 &&
    row.pid !== process.pid && normalized !== 'chatonsteroids' && normalized !== 'comchatonsteroidsapp' &&
    normalized !== 'comchatonsteroidsappdesktop';
}
function modeWindowAllowed(row: WindowRow, mode: 'safe' | 'complete', sessionId: string, conversationId: string): boolean {
  return mode === 'complete' ? completeWindow(row) : safeWindow(row) &&
    computerWindowAllowed(sessionId, conversationId, windowKey(row));
}
async function inventory(signal?: AbortSignal): Promise<WindowRow[] | ToolResult> {
  try {
    const response = await runLinuxDesktop({ kind: 'windows' }, undefined, signal);
    if (!response.ok) return successful(response);
    if (!Array.isArray(response.data)) return fail('DESKTOP_BACKEND_INVALID: window inventory is missing.');
    return windowRows(response.data);
  } catch {
    return fail(signal?.aborted
      ? 'CHAT_CONTROL_REVOKED: window inventory was cancelled.'
      : 'WINDOW_INVENTORY_UNAVAILABLE: window identity could not be verified.');
  }
}
function identityStillMatches(earlier: WindowRow, current: WindowRow[], mode: 'safe' | 'complete' = 'safe'): boolean {
  const matched = current.filter(w => w.id === earlier.id);
  return matched.length === 1 && (mode === 'complete' ? completeWindow(matched[0]!) : safeWindow(matched[0]!)) && matched[0]!.app_name === earlier.app_name &&
    matched[0]!.pid === earlier.pid && matched[0]!.process_instance === earlier.process_instance;
}
function windowGeometryMatches(earlier: WindowRow, current: WindowRow): boolean {
  return earlier.x === current.x && earlier.y === current.y &&
    earlier.width === current.width && earlier.height === current.height;
}
function collectRefs(tree: unknown, snapshot: string): Set<string> | null {
  const refs = new Set<string>();
  let complete = true;
  const walk = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object' || !complete) return;
    if (depth > 24) { complete = false; return; }
    const entry = node as { ref_id?: unknown; children?: unknown };
    if (typeof entry.ref_id === 'string') {
      if (!validLinuxDesktopRef(entry.ref_id) || !entry.ref_id.startsWith(`@${snapshot}:`)) { complete = false; return; }
      refs.add(entry.ref_id);
      if (refs.size > 512) { complete = false; return; }
    }
    if (Array.isArray(entry.children)) {
      if (entry.children.length > 200) { complete = false; return; }
      for (const child of entry.children) walk(child, depth + 1);
    }
  };
  if (!tree || typeof tree !== 'object') return null;
  walk(tree, 0);
  return complete ? refs : null;
}

const observeSchema = z.discriminatedUnion('what', [
  z.object({ what: z.literal('windows') }).strict(),
  z.object({ what: z.literal('apps') }).strict(),
  z.object({ what: z.literal('displays') }).strict(),
  z.object({ what: z.literal('snapshot'), window_id: z.string().min(1).max(128) }).strict(),
  z.object({ what: z.literal('screenshot'), display: z.literal(0).default(0), window_id: z.string().min(1).max(128).optional() }).strict()
]);
const point = z.object({ x: z.number().int().min(0).max(16383), y: z.number().int().min(0).max(16383) }).strict();
const physicalLeaf = z.discriminatedUnion('type', [
  z.object({ type: z.literal('move'), ...point.shape }).strict(),
  z.object({ type: z.literal('click'), ...point.shape, button: z.enum(['left','middle','right']).optional(), count: z.number().int().min(1).max(3).optional() }).strict(),
  z.object({ type: z.literal('double_click'), ...point.shape, button: z.enum(['left','middle','right']).optional() }).strict(),
  z.object({ type: z.literal('scroll'), ...point.shape, scroll_x: z.number().int().min(-100).max(100).optional(), scroll_y: z.number().int().min(-100).max(100).optional() }).strict(),
  z.object({ type: z.literal('drag'), path: z.array(point).min(2).max(200), button: z.enum(['left','middle','right']).optional(), duration_ms: z.number().int().min(0).max(10000).optional(), steps: z.number().int().min(1).max(200).optional() }).strict(),
  z.object({ type: z.literal('brush_stroke'), path: z.array(point).min(2).max(200), duration_ms: z.number().int().min(0).max(10000).optional(), sample_interval_ms: z.number().int().min(1).max(100).optional() }).strict(),
  z.object({ type: z.literal('keypress'), keys: z.array(z.string().min(1).max(20)).min(1).max(6) }).strict(),
  z.object({ type: z.literal('type'), text: z.string().max(4000) }).strict()
]);
const physicalSequenceLeaf = z.discriminatedUnion('type', [
  z.object({ type: z.literal('move'), ...point.shape }).strict(),
  z.object({ type: z.literal('click'), ...point.shape, button: z.enum(['left','middle','right']).optional(), count: z.number().int().min(1).max(3).optional() }).strict(),
  z.object({ type: z.literal('double_click'), ...point.shape, button: z.enum(['left','middle','right']).optional() }).strict(),
  z.object({ type: z.literal('scroll'), ...point.shape, scroll_x: z.number().int().min(-100).max(100).optional(), scroll_y: z.number().int().min(-100).max(100).optional() }).strict(),
  z.object({ type: z.literal('drag'), path: z.array(point).min(2).max(200), button: z.enum(['left','middle','right']).optional(), duration_ms: z.number().int().min(0).max(10000).optional(), steps: z.number().int().min(1).max(200).optional() }).strict(),
  z.object({ type: z.literal('brush_stroke'), path: z.array(point).min(2).max(200)
    .describe('Window-image pixel coordinates. Use multiple points for one smooth curve.'),
    duration_ms: z.number().int().min(0).max(10000).optional().describe('Duration for the complete stroke in milliseconds, typically 300-900.'),
    sample_interval_ms: z.number().int().min(1).max(100).optional().describe('Interval between XTest path samples in milliseconds; 12-20 is a useful default.') }).strict(),
  z.object({ type: z.literal('keypress'), keys: z.array(z.string().min(1).max(20)).min(1).max(6) }).strict()
]);
const physicalAction = z.union([physicalLeaf,
  z.object({ type: z.literal('sequence'), steps: z.array(z.object({
    wait_ms: z.number().int().min(0).max(MAX_PHYSICAL_SEQUENCE_WAIT_MS).optional(), action: physicalSequenceLeaf
  }).strict()).min(1).max(MAX_PHYSICAL_SEQUENCE_STEPS)
    .describe('Short ordered batch. Every action gets a new screenshot and receipt; inspect each returned image before sending another batch.') }).strict()
]);
const actSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('click'), ref: z.string().max(MAX_LINUX_DESKTOP_REF_LENGTH).regex(LINUX_DESKTOP_REF_PATTERN) }).strict(),
  z.object({ action: z.literal('set_value'), ref: z.string().max(MAX_LINUX_DESKTOP_REF_LENGTH).regex(LINUX_DESKTOP_REF_PATTERN), value: z.string().max(4000) }).strict(),
  z.object({ action: z.literal('physical'), frame_id: z.number().int().positive(), window_id: z.string().min(1).max(128).optional(), input: physicalAction }).strict()
]);
const openSchema = z.object({ appId: z.string().trim().min(1).max(120).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/) }).strict();

type LinuxSequenceLeaf = Extract<LinuxAction, { type: 'move' | 'click' | 'double_click' | 'scroll' | 'drag' | 'brush_stroke' | 'keypress' }>;
type LinuxPhysicalStep = LinuxSequenceLeaf | Extract<LinuxAction, { type: 'type' }>;
function translatePhysicalAction(action: z.infer<typeof physicalAction>, x: number, y: number): LinuxAction {
  if (action.type === 'sequence') return { type: 'sequence', steps: action.steps.map(step => ({
    ...(step.wait_ms !== undefined ? { wait_ms: step.wait_ms } : {}),
    action: translatePhysicalAction(step.action, x, y) as LinuxSequenceLeaf
  })) };
  if ('x' in action && 'y' in action) return { ...action, x: action.x + x, y: action.y + y } as LinuxAction;
  if ('path' in action) return { ...action, path: action.path.map(point => ({ x: point.x + x, y: point.y + y })) } as LinuxAction;
  return action as LinuxAction;
}

function flattenPhysicalSequence(action: z.infer<typeof physicalAction>): Array<{ action: LinuxPhysicalStep; waitMs: number }> {
  if (action.type !== 'sequence') return [{ action: action as LinuxPhysicalStep, waitMs: 0 }];
  return action.steps.map(step => ({ action: step.action as LinuxPhysicalStep, waitMs: step.wait_ms ?? 0 }));
}

function sequenceInputDuration(steps: ReturnType<typeof flattenPhysicalSequence>): number {
  return steps.reduce((total, step) => total + step.waitMs +
    (step.action.type === 'brush_stroke' || step.action.type === 'drag' ? step.action.duration_ms ?? 500 : 0), 0);
}

function physicalAskWords(actions: readonly LinuxPhysicalStep[]): 'click' | 'double-click' | 'type' | 'keys' | 'scroll' | 'drag' | 'move' | 'input' {
  const words = new Set(actions.map(action => action.type === 'double_click' ? 'double-click'
    : action.type === 'keypress' ? 'keys'
      : action.type === 'brush_stroke' || action.type === 'drag' ? 'drag' : action.type));
  return words.size === 1 ? [...words][0]! as ReturnType<typeof physicalAskWords> : 'input';
}

async function capturePhysicalFrame(frame: PhysicalFrame, signal: AbortSignal): Promise<PhysicalCapture | ToolResult> {
  if (signal.aborted) return fail('CHAT_CONTROL_REVOKED: no post-action frame was captured.');
  const deniedBeforeCapture = refusal(false); if (deniedBeforeCapture) return deniedBeforeCapture;
  try {
    const capture = await linuxCapture(16384);
    if (signal.aborted) return fail('CHAT_CONTROL_REVOKED: no post-action frame was published.');
    const deniedAfterCapture = refusal(false); if (deniedAfterCapture) return deniedAfterCapture;
    let png = Buffer.from(capture.data, 'base64');
    let origin = { x: 0, y: 0 };
    let width = capture.width;
    let height = capture.height;
    if (frame.window) {
      const bounds = frame.window;
      const left = Math.floor(bounds.x ?? -1), top = Math.floor(bounds.y ?? -1);
      width = Math.floor(bounds.width ?? 0); height = Math.floor(bounds.height ?? 0);
      if (left < 0 || top < 0 || width < 1 || height < 1 || left + width > capture.nativeWidth || top + height > capture.nativeHeight)
        return fail('WINDOW_BOUNDS_INVALID: the complete window no longer fits the X11 desktop; observe it again.');
      png = await sharp(png).extract({ left, top, width, height }).png().toBuffer();
      origin = { x: left, y: top };
    }
    if (signal.aborted) return fail('CHAT_CONTROL_REVOKED: no post-action frame was published.');
    if (png.length > MAX_VIEW_IMAGE_BYTES || await validateImageBytes(png) !== 'image/png')
      return fail('DESKTOP_IMAGE_INVALID: post-action PNG did not pass image validation.');
    const meta = await sharp(png).metadata();
    if (signal.aborted) return fail('CHAT_CONTROL_REVOKED: no post-action frame was published.');
    const deniedBeforePublish = refusal(false); if (deniedBeforePublish) return deniedBeforePublish;
    const frameId = ++physicalFrameId;
    const nextFrame: PhysicalFrame = { ...frame, frameId, x: origin.x, y: origin.y,
      width: meta.width ?? width, height: meta.height ?? height, observedAt: Date.now() };
    return { frame: nextFrame, image: png, width: meta.width ?? width, height: meta.height ?? height,
      sourceWidth: capture.nativeWidth, sourceHeight: capture.nativeHeight, screenOrigin: origin };
  } catch {
    return fail('DESKTOP_CAPTURE_FAILED: the action may have run, but its result could not be observed. Do not retry it; call linux_observe.');
  }
}

export function registerLinuxDesktopTools(reg: SurfaceRegistrar, options: { includeOpen?: boolean } = {}): void {
  if (process.platform !== 'linux' || !(reg.ctx.exposedLinuxDesktop ?? getConfig().ui.linuxDesktopEnabled)) return;
  if (reg.exposedCaps.screen) reg.register('linux_observe', toolDeclaration('linux_observe', () => ({
    description: 'Linux desktop observation exposes running applications, windows, displays, accessibility trees and DISPLAY screenshots through the Wayland portal. The tool is available with Linux Desktop opt-in and live screen permission. Observations without proven chat identity are inspection-only; their refs are not actionable.',
    inputSchema: observeSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }), 'linux'), async input => reg.guarded('screen', 'linux_observe', async () => {
    const denied = refusal(false); if (denied) return denied;
    const attributed = provenPrincipal();
    const control = attributed?.sessionId && attributed.conversationId
      ? await currentComputerControl(attributed.sessionId, attributed.conversationId) : null;
    if (input.what === 'screenshot' && input.display !== 0)
      return fail('LINUX_SCREENSHOT_DISPLAY_UNSUPPORTED: only display 0 is available.');
    await checkLinuxDesktopVersion();
    const again = refusal(false); if (again) return again;
    if (input.what === 'windows' || input.what === 'displays' || input.what === 'apps') {
      const value = await runLinuxDesktop({ kind: input.what });
      const revoked = refusal(false); if (revoked) return revoked;
      if (!value.ok) return successful(value);
      const rows = input.what === 'apps' && value.data && typeof value.data === 'object'
        ? (value.data as { apps?: unknown }).apps : value.data;
      if (!Array.isArray(rows)) return fail('DESKTOP_BACKEND_INVALID: expected inventory array.');
      const visibleRows = input.what === 'windows' && control && attributed?.sessionId && attributed.conversationId
        ? rows.filter(row => {
          const parsed = windowRows([row])[0];
          return !!parsed && modeWindowAllowed(parsed, control.mode, attributed.sessionId!, attributed.conversationId!);
        }) : rows;
      return successful({ ...value, data: { items: visibleRows.slice(0, 80), total: visibleRows.length, truncated: visibleRows.length > 80 } });
    }
    if (input.what === 'screenshot') {
      if (control?.mode === 'safe' && !input.window_id)
        return fail('SAFE_MODE_WINDOW_CAPTURE_REQUIRED: Safe mode only observes a window opened by this chat; pass window_id.');
      if (input.window_id && (!control || !attributed?.sessionId || !attributed.conversationId))
        return fail('CHAT_CONTROL_NOT_ENABLED: a window-scoped screenshot requires /controlar-maquina.');
      let target: WindowRow | null = null;
      if (input.window_id) {
        const rows = await inventory(); if (!Array.isArray(rows)) return rows;
        const matches = rows.filter(row => row.id === input.window_id);
        if (matches.length !== 1 || !modeWindowAllowed(matches[0]!, control!.mode, attributed!.sessionId!, attributed!.conversationId!))
          return fail('DESKTOP_TARGET_UNPROVEN: screenshot window is outside this chat control mode.');
        target = matches[0]!;
        if (![target.x, target.y, target.width, target.height].every(Number.isFinite))
          return fail('WINDOW_BOUNDS_UNAVAILABLE: this agent-desktop build did not report exact window bounds.');
      }
      if (linuxSession() === 'x11') {
        const capture = await linuxCapture(8192);
        const revoked = refusal(false); if (revoked) return revoked;
        if (capture.width !== capture.nativeWidth || capture.height !== capture.nativeHeight)
          return fail('X11_CAPTURE_SCALE_UNSUPPORTED: physical input requires a 1:1 native screenshot coordinate frame.');
        if (control && (!attributed || !await currentComputerControl(attributed.sessionId!, attributed.conversationId!) ||
            !isComputerActionCurrent(attributed.sessionId!, attributed.conversationId!, control.generation)))
          return fail('CHAT_CONTROL_REVOKED: observe again after re-enabling computer control.');
        let png = Buffer.from(capture.data, 'base64');
        let origin = { x: 0, y: 0 };
        if (target) {
          const left = Math.floor(target.x!), top = Math.floor(target.y!);
          const width = Math.floor(target.width!), height = Math.floor(target.height!);
          // Never silently clip a window to the root display: that would make
          // screenshot coordinates and the claimed window viewport disagree.
          if (left < 0 || top < 0 || width < 1 || height < 1 ||
              left + width > capture.nativeWidth || top + height > capture.nativeHeight)
            return fail('WINDOW_BOUNDS_INVALID: the complete window is not inside the captured X11 display.');
          png = await sharp(png).extract({ left, top, width, height }).png().toBuffer();
          origin = { x: left, y: top };
        }
        const metadata = await sharp(png).metadata();
        const revokedAfterCrop = refusal(false); if (revokedAfterCrop) return revokedAfterCrop;
        if (png.length > MAX_VIEW_IMAGE_BYTES || await validateImageBytes(png) !== 'image/png')
          return fail('DESKTOP_IMAGE_INVALID: bounded X11 screenshot could not be validated.');
        const frameId = ++physicalFrameId;
        if (control && attributed) {
          physicalFrames.delete(attributed.key);
          physicalFrames.set(attributed.key, { frameId, window: target, x: origin.x, y: origin.y,
            width: metadata.width ?? 0, height: metadata.height ?? 0, generation: control.generation, observedAt: Date.now() });
          while (physicalFrames.size > MAX_OWNERS) physicalFrames.delete(physicalFrames.keys().next().value!);
        }
        const dimensions = { scope: target ? 'window' : 'display', window_id: target?.id ?? null, frame_id: frameId,
          mimeType: 'image/png', width: metadata.width, height: metadata.height, sourceWidth: capture.nativeWidth,
          sourceHeight: capture.nativeHeight, screenOrigin: origin };
        return { content: [{ type: 'text', text: JSON.stringify(dimensions) },
          { type: 'image', mimeType: 'image/png', data: png.toString('base64') }], structuredContent: { value: dimensions } };
      }
      const value = await runLinuxDesktop({ kind: 'screenshot', display: input.display });
      // A person can revoke screen access while the portal prompt waits. A
      // successful portal capture is not permission to publish after revocation.
      const revoked = refusal(false); if (revoked) return revoked;
      if (!value.ok) return successful(value);
      try {
        const screenshot = await parseLinuxScreenshot(value);
        let png = screenshot.png;
        let resized = false;
        // The Desktop connector has the same 8 MiB *wire* budget as view_image,
        // not the backend's 8 MiB raw capture limit. On a large display shrink
        // the already-authorized PNG in memory; never repeat the portal request.
        if (png.length > MAX_VIEW_IMAGE_BYTES) {
          resized = true;
          for (const width of [2560, 1920, 1280]) {
            png = await sharp(screenshot.png)
              .resize({ width, withoutEnlargement: true })
              .png({ compressionLevel: 9 }).toBuffer();
            if (png.length <= MAX_VIEW_IMAGE_BYTES) break;
          }
        }
        if (png.length > MAX_VIEW_IMAGE_BYTES) return fail('DESKTOP_IMAGE_TOO_LARGE: display PNG does not fit the bounded MCP image transport.');
        if (await validateImageBytes(png) !== 'image/png') return fail('DESKTOP_IMAGE_INVALID: expected PNG pixels.');
        const metadata = await sharp(png).metadata();
        const revokedAfterProcessing = refusal(false); if (revokedAfterProcessing) return revokedAfterProcessing;
        const dimensions = { scope: 'display', display: input.display, frame_id: null, mimeType: 'image/png',
          width: metadata.width, height: metadata.height, sourceWidth: screenshot.width,
          sourceHeight: screenshot.height, resized };
        return { content: [{ type: 'text', text: JSON.stringify(dimensions) },
          { type: 'image', mimeType: 'image/png', data: resized ? png.toString('base64') : screenshot.base64 }],
          structuredContent: { value: dimensions } };
      } catch (error) {
        return fail(`DESKTOP_IMAGE_INVALID: ${error instanceof LinuxScreenshotError ? error.code : 'PNG_PROCESSING_FAILED'}; no image was emitted.`);
      }
    }
    const windows = await inventory(); if (!Array.isArray(windows)) return windows;
    // The inventory subprocess may outlive a Screen-permission grant. Refuse
    // before starting an accessibility-tree read, not just before publishing it.
    const revokedBeforeSnapshot = refusal(false);
    if (revokedBeforeSnapshot) {
      logInfo('linux desktop snapshot: refused because Screen permission changed during window inventory');
      return revokedBeforeSnapshot;
    }
    const matches = windows.filter(row => row.id === input.window_id);
    if (matches.length !== 1 || (control && attributed?.sessionId && attributed.conversationId &&
        !modeWindowAllowed(matches[0]!, control.mode, attributed.sessionId, attributed.conversationId)))
      return fail('DESKTOP_TARGET_UNPROVEN: window is outside this chat control mode or is missing/ambiguous.');
    const owner = principal();
    // Unowned observations get a single-use private namespace; no shared anonymous
    // snapshot store and no route from these refs into linux_act.
    const session = sessionFor(owner ?? `unattributed-observation:${randomUUID()}`);
    const result = await runLinuxDesktop({ kind: 'snapshot', windowId: input.window_id, session });
    const revoked = refusal(false); if (revoked) return revoked;
    // A request can acquire or lose exact attribution while the backend is
    // reading the tree. Do not issue reusable refs under its previous owner.
    if (owner !== principal()) return fail('DESKTOP_IDENTITY_CHANGED: chat ownership changed during the Linux snapshot; observe again.');
    if (!result.ok) return successful(result);
    const data = result.data as { snapshot_id?: unknown; complete?: unknown; window?: { id?: unknown }; tree?: unknown } | null;
    const refs = typeof data?.snapshot_id === 'string' ? collectRefs(data.tree, data.snapshot_id) : null;
    if (data?.window?.id !== input.window_id || data?.complete !== true || refs === null) {
      // Never log backend refs, UI labels or app/window names; rejected trees
      // may contain private data. Nothing from this snapshot is published.
      logInfo('linux desktop snapshot: rejected incomplete, mismatched or invalid accessibility refs');
      return fail('DESKTOP_SNAPSHOT_UNPROVEN: incomplete or mismatched accessibility snapshot; no refs issued.');
    }
    if (owner) {
      observations.delete(owner);
      observations.set(owner, { window: matches[0]!, session, refs, observedAt: Date.now() });
      while (observations.size > MAX_OWNERS) observations.delete(observations.keys().next().value!);
    }
    return successful(result);
  }));
  if (reg.exposedCaps.control) reg.register('linux_act', toolDeclaration('linux_act', () => ({
    description: 'Performs Linux input through AT-SPI refs or X11/XTest coordinates. Physical input requires /controlar-maquina, a fresh single-use frame_id, exact Safe-mode window ownership, live Screen+Control permission and Read-only off. A physical action returns a receipt and a new screenshot/frame_id. A short sequence accepts up to 6 ordered actions, each with its own receipt and screenshot; it stops on refused/unknown outcome, capture failure, Stop, Esc×3 or permission revocation. Coordinates are pixels in the observed window image. Example: {type:"brush_stroke",path:[{x:180,y:240},{x:195,y:220},{x:220,y:215},{x:245,y:230}],duration_ms:650,sample_interval_ms:16}. Compare every returned image with the expected result before continuing; never retry unknown actions. Browser windows and Chat Marks are excluded from Safe mode. XTest has no pen pressure.',
    inputSchema: actSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }), 'linux'), async input => {
    const owner = principal();
    const frameTarget = owner ? physicalFrames.get(owner)?.window : undefined;
    const observedTarget = owner ? observations.get(owner)?.window : undefined;
    const actionType = input.action === 'physical' ? physicalActionTypes(input.input) : input.action;
    let result: ToolResult | undefined;
    try {
      result = await reg.guarded('control', 'linux_act', async () => {
    const screenDenied = refusal(false);
    if (screenDenied) return actionReceipt('refused', 'DESKTOP_SCREEN_PERMISSION_REQUIRED', safeErrorText(screenDenied));
    const denied = refusal(true); if (denied) return actionReceipt('refused', 'DESKTOP_PERMISSION_REQUIRED', safeErrorText(denied));
    const attributed = provenPrincipal();
    if (!attributed) return actionReceipt('refused', 'DESKTOP_IDENTITY_REQUIRED');
    const control = await currentComputerControl(attributed.sessionId ?? '', attributed.conversationId ?? '');
    if (!control)
      return actionReceipt('refused', 'CHAT_CONTROL_NOT_ENABLED: Ative /controlar-maquina neste chat.');
    const owner = attributed.key;
    if (input.action === 'physical') {
      const frame = physicalFrames.get(owner);
      if (!frame || frame.frameId !== input.frame_id || Date.now() - frame.observedAt < 0 || Date.now() - frame.observedAt > MAX_REF_AGE_MS)
        return actionReceipt('refused', 'STALE_OR_MISSING_PHYSICAL_FRAME');
      if (frame.generation !== control.generation) return actionReceipt('refused', 'CONTROL_GENERATION_CHANGED');
      if (frame.window) {
        if (input.window_id !== frame.window.id || !computerWindowAllowed(attributed.sessionId ?? '', attributed.conversationId ?? '', windowKey(frame.window)))
          return actionReceipt('refused', 'SAFE_MODE_WINDOW_NOT_OWNED');
      } else if (control.mode !== 'complete' || input.window_id) return actionReceipt('refused', 'SAFE_MODE_WINDOW_FRAME_REQUIRED');
      const steps = flattenPhysicalSequence(input.input);
      if (steps.length > MAX_PHYSICAL_SEQUENCE_STEPS || sequenceInputDuration(steps) > MAX_PHYSICAL_SEQUENCE_DURATION_MS)
        return actionReceipt('refused', 'PHYSICAL_SEQUENCE_LIMIT: use at most 6 actions and 45 seconds of drawing time per call.');
      if (steps.some(step => step.action.type === 'type') && !effectiveCapabilities(getConfig()).clipboardWrite)
        return actionReceipt('refused', 'CLIPBOARD_WRITE_PERMISSION_REQUIRED');
      const lease = beginComputerAction(attributed.sessionId ?? '', attributed.conversationId ?? '');
      if (!lease || lease.state.generation !== control.generation) { lease?.finish(); return actionReceipt('refused', 'CHAT_CONTROL_REVOKED'); }
      physicalFrames.delete(owner); // Coordinate frames are single-use, including unknown outcomes.
      let attemptedInput = false;
      try {
        const asked = await askBeforeDesktopStep(physicalAskWords(steps.map(step => step.action)), frame.window?.app_name ?? 'Linux desktop', {
          sessionId: attributed.sessionId, conversationId: attributed.conversationId, scopedPrincipal: owner
        });
        if (asked) return actionReceipt('refused', 'DESKTOP_ASK_REFUSED');
        const authorize = async (expectedWindow: WindowRow | null): Promise<boolean> => {
          if (lease.signal.aborted || principal() !== owner || refusal(true) || refusal(false) ||
              !isComputerActionCurrent(attributed.sessionId ?? '', attributed.conversationId ?? '', lease.state.generation)) return false;
          const latest = await currentComputerControl(attributed.sessionId ?? '', attributed.conversationId ?? '');
          if (!latest || latest.generation !== lease.state.generation || latest.mode !== control.mode) return false;
          if (expectedWindow) {
            if (!computerWindowAllowed(attributed.sessionId ?? '', attributed.conversationId ?? '', windowKey(expectedWindow))) return false;
            const currentWindows = await inventory(lease.signal);
            if (!Array.isArray(currentWindows) || !identityStillMatches(expectedWindow, currentWindows, control.mode)) return false;
            const currentWindow = currentWindows.find(row => row.id === expectedWindow.id);
            // The XTest coordinates were translated from the observed frame's
            // origin. A reused window ID/PID is not enough: a move/resize must
            // invalidate that coordinate frame before every native dispatch.
            if (!currentWindow || !windowGeometryMatches(expectedWindow, currentWindow)) return false;
            const afterInventory = await currentComputerControl(attributed.sessionId ?? '', attributed.conversationId ?? '');
            if (!afterInventory || afterInventory.generation !== lease.state.generation || refusal(true) || refusal(false)) return false;
          } else if (latest.mode !== 'complete') return false;
          return !lease.signal.aborted && principal() === owner && !refusal(true) && !refusal(false) &&
            isComputerActionCurrent(attributed.sessionId ?? '', attributed.conversationId ?? '', lease.state.generation);
        };
        const content: ToolResult['content'] = [];
        const receipts: Array<{ index: number; type: string; outcome: 'delivered' | 'refused' | 'unknown'; reason?: string; frame_id?: number }> = [];
        let responseBytes = 0;
        let currentFrame = frame;
        let currentWindow = frame.window;
        let inputDuration = 0;
        for (let index = 0; index < steps.length; index++) {
          const step = steps[index]!;
          if (lease.signal.aborted || !await authorize(currentWindow)) {
            physicalFrames.delete(owner);
            receipts.push({ index, type: step.action.type, outcome: 'refused', reason: 'COMPUTER_CONTROL_REVOKED' });
            for (let later = index + 1; later < steps.length; later++) receipts.push({ index: later, type: steps[later]!.action.type, outcome: 'refused', reason: 'PREVIOUS_ACTION_NOT_COMPLETED' });
            break;
          }
          if (step.waitMs) await new Promise(resolve => setTimeout(resolve, step.waitMs));
          if (lease.signal.aborted || !await authorize(currentWindow)) {
            physicalFrames.delete(owner);
            receipts.push({ index, type: step.action.type, outcome: 'refused', reason: 'COMPUTER_CONTROL_REVOKED' });
            for (let later = index + 1; later < steps.length; later++) receipts.push({ index: later, type: steps[later]!.action.type, outcome: 'refused', reason: 'PREVIOUS_ACTION_NOT_COMPLETED' });
            break;
          }
          const translated = translatePhysicalAction(step.action as z.infer<typeof physicalAction>, currentFrame.x, currentFrame.y);
          const duration = step.action.type === 'brush_stroke' || step.action.type === 'drag' ? step.action.duration_ms ?? 500 : 0;
          inputDuration += step.waitMs + duration;
          if (inputDuration > MAX_PHYSICAL_SEQUENCE_DURATION_MS) {
            receipts.push({ index, type: step.action.type, outcome: 'refused', reason: 'PHYSICAL_SEQUENCE_TIME_BUDGET_EXCEEDED' });
            for (let later = index + 1; later < steps.length; later++) receipts.push({ index: later, type: steps[later]!.action.type, outcome: 'refused', reason: 'PREVIOUS_ACTION_NOT_COMPLETED' });
            break;
          }
          attemptedInput = true;
          const dispatched = await linuxAct([translated], { signal: lease.signal, authorize: () => authorize(currentWindow) });
          const receipt = dispatched.receipts[0];
          const outcome = receipt?.outcome ?? 'unknown';
          if (outcome !== 'delivered') {
            physicalFrames.delete(owner);
            receipts.push({ index, type: step.action.type, outcome, reason: receipt?.reason ?? 'XTEST_OUTCOME_UNKNOWN' });
            for (let later = index + 1; later < steps.length; later++) receipts.push({ index: later, type: steps[later]!.action.type, outcome: 'refused', reason: outcome === 'unknown' ? 'PREVIOUS_ACTION_UNKNOWN' : 'PREVIOUS_ACTION_REFUSED' });
            break;
          }
          if (lease.signal.aborted || !await authorize(currentWindow)) {
            physicalFrames.delete(owner);
            receipts.push({ index, type: step.action.type, outcome: 'unknown', reason: 'CONTROL_REVOKED_AFTER_INPUT' });
            for (let later = index + 1; later < steps.length; later++) receipts.push({ index: later, type: steps[later]!.action.type, outcome: 'refused', reason: 'PREVIOUS_ACTION_UNKNOWN' });
            break;
          }
          const captured = await capturePhysicalFrame(currentFrame, lease.signal);
          if (!('frame' in captured)) {
            physicalFrames.delete(owner);
            receipts.push({ index, type: step.action.type, outcome: 'unknown', reason: 'POST_ACTION_CAPTURE_FAILED' });
            content.push(...(captured.content ?? []));
            for (let later = index + 1; later < steps.length; later++) receipts.push({ index: later, type: steps[later]!.action.type, outcome: 'refused', reason: 'PREVIOUS_ACTION_UNKNOWN' });
            break;
          }
          currentFrame = captured.frame;
          physicalFrames.delete(owner);
          physicalFrames.set(owner, currentFrame);
          const stepMeta = { index, type: step.action.type, outcome: 'delivered' as const, frame_id: currentFrame.frameId,
            scope: currentFrame.window ? 'window' : 'display', window_id: currentFrame.window?.id ?? null,
            width: captured.width, height: captured.height, sourceWidth: captured.sourceWidth, sourceHeight: captured.sourceHeight,
            screenOrigin: captured.screenOrigin, compareBeforeContinuing: true };
          const stepText = JSON.stringify(stepMeta);
          const imageWireBytes = Math.ceil(captured.image.length * 4 / 3);
          const stepBytes = Buffer.byteLength(stepText, 'utf8') + imageWireBytes;
          if (responseBytes + stepBytes > MAX_PHYSICAL_SEQUENCE_RESPONSE_BYTES ||
              responseBytes + imageWireBytes > MAX_PHYSICAL_SEQUENCE_IMAGE_WIRE_BYTES) {
            physicalFrames.delete(owner);
            receipts.push({ index, type: step.action.type, outcome: 'unknown', reason: 'POST_ACTION_CAPTURE_EXCEEDS_RESPONSE_BUDGET' });
            for (let later = index + 1; later < steps.length; later++) receipts.push({ index: later, type: steps[later]!.action.type, outcome: 'refused', reason: 'PREVIOUS_ACTION_UNKNOWN' });
            break;
          }
          if (currentWindow) {
            const afterCapture = await inventory(lease.signal);
            if (!Array.isArray(afterCapture) || !identityStillMatches(currentWindow, afterCapture, control.mode)) {
              physicalFrames.delete(owner);
              receipts.push({ index, type: step.action.type, outcome: 'unknown', reason: 'WINDOW_IDENTITY_CHANGED_AFTER_CAPTURE' });
              for (let later = index + 1; later < steps.length; later++) receipts.push({ index: later, type: steps[later]!.action.type, outcome: 'refused', reason: 'PREVIOUS_ACTION_UNKNOWN' });
              break;
            }
            const updated = afterCapture.find(row => row.id === currentWindow!.id)!;
            if (!windowGeometryMatches(currentWindow, updated)) {
              physicalFrames.delete(owner);
              receipts.push({ index, type: step.action.type, outcome: 'unknown', reason: 'WINDOW_GEOMETRY_CHANGED_AFTER_CAPTURE' });
              for (let later = index + 1; later < steps.length; later++) receipts.push({ index: later, type: steps[later]!.action.type, outcome: 'refused', reason: 'PREVIOUS_ACTION_UNKNOWN' });
              break;
            }
          }
          const screenDeniedAfterCapture = refusal(false);
          if (screenDeniedAfterCapture) {
            physicalFrames.delete(owner);
            receipts.push({ index, type: step.action.type, outcome: 'unknown', reason: 'DESKTOP_SCREEN_PERMISSION_REVOKED_AFTER_CAPTURE' });
            for (let later = index + 1; later < steps.length; later++) receipts.push({ index: later, type: steps[later]!.action.type, outcome: 'refused', reason: 'PREVIOUS_ACTION_UNKNOWN' });
            break;
          }
          responseBytes += stepBytes;
          content.push({ type: 'text', text: stepText }, { type: 'image', mimeType: 'image/png', data: captured.image.toString('base64') });
          receipts.push({ index, type: step.action.type, outcome: 'delivered', frame_id: currentFrame.frameId });
        }
        const resultValue = { receipts, stopped: receipts.some(row => row.outcome !== 'delivered'),
          instruction: 'Compare each image with the expected state before continuing. If the observed image differs, stop and call linux_observe. Never retry an unknown action.' };
        content.unshift({ type: 'text', text: JSON.stringify(resultValue) });
        return { content, structuredContent: { value: resultValue } };
      } finally {
        lease.finish();
        if (attemptedInput) desktopStepEnded();
      }
    }
    const observed = observations.get(owner);
    if (!observed || !observed.refs.has(input.ref)) return actionReceipt('refused', 'STALE_OR_FOREIGN_REF');
    if (!freshObservation(observed)) {
      observations.delete(owner);
      return actionReceipt('refused', 'OBSERVATION_EXPIRED');
    }
    if (!computerWindowAllowed(attributed.sessionId ?? '', attributed.conversationId ?? '', windowKey(observed.window)))
      return actionReceipt('refused', 'SAFE_MODE_WINDOW_NOT_OWNED');
    const lease = beginComputerAction(attributed.sessionId ?? '', attributed.conversationId ?? '');
    if (!lease || lease.state.generation !== control.generation) { lease?.finish(); return actionReceipt('refused', 'CHAT_CONTROL_REVOKED'); }
    let attemptedInput = false;
    try {
      const sameRefControl = async (): Promise<boolean> => {
        if (lease.signal.aborted || principal() !== owner || refusal(true)) return false;
        const current = await currentComputerControl(attributed.sessionId ?? '', attributed.conversationId ?? '');
        return !!current && current.generation === lease.state.generation && current.mode === control.mode &&
          !lease.signal.aborted && principal() === owner && !refusal(true);
      };
      try { await checkLinuxDesktopVersion(undefined, lease.signal); }
      catch { return actionReceipt('refused', lease.signal.aborted ? 'CHAT_CONTROL_REVOKED' : 'DESKTOP_BACKEND_UNAVAILABLE'); }
      if (!await sameRefControl()) return actionReceipt('refused', 'CHAT_CONTROL_REVOKED_AFTER_VERSION_CHECK');
      const asked = await askBeforeDesktopStep(input.action === 'click' ? 'click' : 'type', observed.window.app_name, {
        sessionId: attributed.sessionId, conversationId: attributed.conversationId, scopedPrincipal: owner
      });
      if (asked) return actionReceipt('refused', 'DESKTOP_ASK_REFUSED');
      const revokedAfterAsk = refusal(true);
      if (revokedAfterAsk) return actionReceipt('refused', 'DESKTOP_PERMISSION_REVOKED', safeErrorText(revokedAfterAsk));
      if (!await sameRefControl()) return actionReceipt('refused', 'CHAT_CONTROL_REVOKED_AFTER_CONFIRMATION');
      // Recheck live authority AND the exact window's process incarnation AFTER all waits.
      const current = await inventory(); if (!Array.isArray(current)) return actionReceipt('refused', 'WINDOW_INVENTORY_UNAVAILABLE');
      const freshOwner = principal();
      if (freshOwner !== owner || observations.get(owner) !== observed || !freshObservation(observed) ||
          !identityStillMatches(observed.window, current, control.mode) || !observed.refs.has(input.ref) ||
          !modeWindowAllowed(observed.window, control.mode, attributed.sessionId ?? '', attributed.conversationId ?? ''))
        return actionReceipt('refused', 'DESKTOP_TARGET_UNPROVEN');
      const revoked = refusal(true); if (revoked) return actionReceipt('refused', 'DESKTOP_PERMISSION_REVOKED', safeErrorText(revoked));
      if (!await sameRefControl()) return actionReceipt('refused', 'CHAT_CONTROL_REVOKED_BEFORE_INPUT');
      if (!computerWindowAllowed(attributed.sessionId ?? '', attributed.conversationId ?? '', windowKey(observed.window)))
        return actionReceipt('refused', 'SAFE_MODE_WINDOW_NOT_OWNED');
      observations.delete(owner); // Every action consumes its refs, including unknown delivery.
      attemptedInput = true;
      try {
        const value = input.action === 'click'
          ? await runLinuxDesktop({ kind: 'click', ref: input.ref, session: observed.session }, undefined, lease.signal)
          : await runLinuxDesktop({ kind: 'setValue', ref: input.ref, session: observed.session, value: input.value }, undefined, lease.signal);
        if (!await sameRefControl()) return actionReceipt('unknown', 'CHAT_CONTROL_REVOKED_DURING_INPUT');
        if (value.ok) return actionReceipt('delivered', 'BACKEND_ACCEPTED', value.data ?? null);
        const disposition = (value.error as { disposition?: unknown } | null)?.disposition;
        return actionReceipt(disposition === 'not_delivered' ? 'refused' : 'unknown',
          disposition === 'not_delivered' ? 'BACKEND_REFUSED' : 'BACKEND_DELIVERY_UNKNOWN');
      } catch {
        return actionReceipt('unknown', 'BACKEND_MAY_HAVE_DELIVERED');
      }
    } finally { lease.finish(); if (attemptedInput) desktopStepEnded(); }
      });
      return result;
    } finally {
      const target = frameTarget ?? observedTarget;
      auditAction('linux_act', actionType, target ? `${target.app_name}#${target.id}` : 'unknown', result);
    }
  });
  if (options.includeOpen !== false && reg.exposedCaps.control) reg.register('linux_open', toolDeclaration('linux_open', () => ({
    description: 'Opens an installed Linux desktop application by desktop-file app ID. Safe mode currently allowlists GIMP and registers its window only when the exact launched process is observed; Complete mode accepts any valid desktop app ID. The launch is scoped to the proven chat. An unknown delivery result does not establish whether the application opened. Requires Linux Desktop opt-in, live Control permission and Read-only off.',
    inputSchema: openSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }), 'linux'), async input => {
    let result: ToolResult | undefined;
    try {
      result = await reg.guarded('control', 'linux_open', async () => {
    const denied = refusal(true); if (denied) return actionReceipt('refused', 'DESKTOP_PERMISSION_REQUIRED', safeErrorText(denied));
    const attributed = provenPrincipal();
    if (!attributed?.sessionId || !attributed.conversationId) return actionReceipt('refused', 'DESKTOP_IDENTITY_REQUIRED');
    const lease = beginComputerAction(attributed.sessionId, attributed.conversationId);
    if (!lease) return actionReceipt('refused', 'CHAT_CONTROL_NOT_ENABLED');
    const previousLaunch = linuxLaunchQueue;
    let releaseLaunch!: () => void;
    linuxLaunchQueue = new Promise<void>(resolve => { releaseLaunch = resolve; });
    try {
    await previousLaunch;
    const state = lease.state;
    const sameControl = async (): Promise<boolean> => {
      if (lease.signal.aborted || principal() !== attributed.key || refusal(true)) return false;
      const latest = await currentComputerControl(attributed.sessionId!, attributed.conversationId!);
      return !!latest && latest.generation === state.generation && latest.mode === state.mode && !lease.signal.aborted && !refusal(true);
    };
    if (!await sameControl()) return actionReceipt('refused', 'COMPUTER_CONTROL_REVOKED_BEFORE_LAUNCH');
      const before = await inventory(lease.signal);
    if (!Array.isArray(before)) return actionReceipt('refused', 'WINDOW_INVENTORY_UNAVAILABLE');
    if (!await sameControl()) return actionReceipt('refused', 'COMPUTER_CONTROL_REVOKED_BEFORE_LAUNCH');
    const safeExecutable: Record<string, string> = { gimp: 'gimp', 'org.gimp.GIMP': 'gimp' };
    const executable = state.mode === 'safe' ? safeExecutable[input.appId] : 'gtk-launch';
    if (!executable) return actionReceipt('refused', 'SAFE_LAUNCHER_NOT_ALLOWLISTED');
    if (!await sameControl()) return actionReceipt('refused', 'COMPUTER_CONTROL_REVOKED_BEFORE_LAUNCH');
    const child = spawn(executable, state.mode === 'safe' ? [] : [input.appId],
      { shell: false, detached: true, stdio: 'ignore' });
    const spawned = await new Promise<'spawned' | 'refused' | 'unknown'>(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: 'spawned' | 'refused' | 'unknown'): void => {
        if (settled) return; settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      child.once('spawn', () => finish(lease.signal.aborted ? 'unknown' : 'spawned'));
      child.once('error', () => finish('refused'));
      lease.signal.addEventListener('abort', () => finish('unknown'), { once: true });
      timer = setTimeout(() => finish('unknown'), 1500);
      timer.unref();
    });
    if (spawned === 'refused') return actionReceipt('refused', 'APP_LAUNCH_NOT_DELIVERED');
    if (spawned === 'unknown') return actionReceipt('unknown', 'APP_LAUNCH_SPAWN_STATUS_UNKNOWN');
    child.unref();
    if (!await sameControl()) return actionReceipt('unknown', 'CONTROL_REVOKED_DURING_LAUNCH');
    await new Promise(resolve => setTimeout(resolve, 1200));
    if (!await sameControl())
      return actionReceipt('unknown', 'CONTROL_REVOKED_AFTER_LAUNCH');
    const after = await inventory(lease.signal);
    if (!Array.isArray(after)) return actionReceipt('unknown', 'APP_LAUNCH_WINDOW_UNKNOWN');
    if (!await sameControl()) return actionReceipt('unknown', 'CONTROL_REVOKED_DURING_WINDOW_DISCOVERY');
    const prior = new Set(before.map(windowKey));
    const token = input.appId.split('.').at(-1)!.replace(/[^a-z0-9]/gi, '').toLowerCase();
    const added = after.filter(window => !prior.has(windowKey(window)) &&
      (state.mode === 'complete' ? completeWindow(window) : safeWindow(window)) &&
      (state.mode === 'complete' || (typeof child.pid === 'number' && window.pid === child.pid)) &&
      window.app_name.replace(/[^a-z0-9]/gi, '').toLowerCase().includes(token));
    if (added.length !== 1) return actionReceipt('unknown', added.length ? 'APP_LAUNCH_AMBIGUOUS_WINDOW' : 'APP_LAUNCH_WINDOW_NOT_OBSERVED');
    if (state.mode === 'safe' && !recordComputerWindowOpened(attributed.sessionId, attributed.conversationId, windowKey(added[0]!)))
      return actionReceipt('unknown', 'WINDOW_OWNERSHIP_NOT_RECORDED');
    return actionReceipt('delivered', 'APP_WINDOW_OPENED', { app: input.appId, window: added[0]!.app_name });
    } finally { lease.finish(); releaseLaunch(); }
      });
      return result;
    } finally {
      const receipt = result?.structuredContent?.value;
      const window = receipt && typeof receipt === 'object' && 'data' in receipt && receipt.data &&
        typeof receipt.data === 'object' && 'window' in receipt.data && typeof receipt.data.window === 'string'
        ? receipt.data.window : 'unknown';
      auditAction('linux_open', 'open', window, result);
    }
  });
}
