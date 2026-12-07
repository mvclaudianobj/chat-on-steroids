import { registerMarkspanelProtectedIpc } from '../markspanel-ipc-guard.js';
/**
 * Renderer access to Chat Marks API chats and their settings. The key travels in one direction
 * only. Chat actions go through the agent-engine registry: a new chat names its engine
 * (default `cliproxy`), every other chat action is routed by the chat's ledger record.
 */
import { app, dialog, type BrowserWindow } from 'electron';
import { z } from 'zod';
import { markspanelAccessBlocked } from '../markspanel-auth.js';
import { logInfo, logWarn } from '../logger.js';
import { CLI_SUSPICIOUS_NATIVE_PROOF, CLI_SUSPICIOUS_APPROVAL_TTL_MS } from '../agent-engine/approval.js';
import { API_CHAT_APPROVAL_MODES, API_CHAT_EFFORTS, CODEX_PERMISSION_MODES, isApiConversationId } from '../../shared/api-chat.js';
import { AGENT_ENGINE_IDS, AGENT_ENGINE_ROUTES, DEFAULT_AGENT_ENGINE, ROUTED_AGENT_ENGINES } from '../../shared/agent-engine.js';
import { agentEngine, createAgentChat, engineForChat, listAgentEngines, recoverAgentEngines } from '../agent-engine/registry.js';
import { shutdownOpenCodeEngine } from '../agent-engine/opencode.js';
import { getMixedMode, setMixedMode } from '../mixed-mode/store.js';
import { chatEngine } from '../agent-engine/ledger.js';
import { authorizeMixedPlan, mixedRuntimeView, resolveHeldTransition, revokeMixedPlan, setMixedPlan, switchMixedSegment } from '../mixed-mode/runtime.js';
import { plannedIdentities } from '../mixed-mode/runtime-plan.js';
import { mainText } from '../main-texts.js';
import { requireMixedActivationConsent } from '../mixed-mode/activation.js';
import type { MixedStageIdentity } from '../../shared/mixed-runtime.js';
import { getSession } from '../session/store.js';
import { getCompany } from '../company-store.js';
import { companyApprovalOwner } from '../company-coo-approval.js';
import { isCompanyOwnedCodexChat } from '../codex-company-fence.js';
import { mixedChatSchema } from '../../shared/mixed-mode.js';
import { ApiChatHttpError, isRejectedApiKey, streamCompletion } from './client.js';
import { MAX_API_CHAT_INPUT_CHARS } from './executor.js';
import { runSlashCommand } from './slash-commands.js';
import { automationDriver } from './automation.js';
import {
  apiChatCredential, apiChatSettings, apiChatStatus, noteKeyRequired, noteModelAvailability, setApiChatKey,
  toggleFavoriteModel, updateApiChatSettings
} from './settings.js';
import { connectMarksAi, MARKSAI_API_BASE, marksAiCredential, revokeMarksAi, rotateMarksAiCredential } from './marksai-credentials.js';

const TEST_TIMEOUT_MS = 30_000;
const modelId = z.string().min(1).max(200);
const sessionId = z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i);
const engine = z.enum(AGENT_ENGINE_IDS);
const route = z.enum(AGENT_ENGINE_ROUTES);
const nativeSuspiciousRequest = z.object({
  sessionId: z.string().min(8).max(64).regex(/^[0-9a-z-]+$/i),
  approvalId: z.string().uuid()
}).strict();

const request = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status') }).strict(),
  z.object({ action: z.literal('engines') }).strict(),
  z.object({ action: z.literal('setKey'), key: z.string().max(4096) }).strict(),
  z.object({ action: z.literal('marksAiConnect') }).strict(),
  z.object({ action: z.literal('marksAiRevoke') }).strict(),
  z.object({ action: z.literal('setSettings'), settings: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ action: z.literal('toggleFavorite'), model: modelId }).strict(),
  z.object({
    action: z.literal('models'),
    query: z.string().max(100).optional(),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    modality: z.enum(['chat', 'image', 'audio', 'embedding', 'moderation']).optional(),
    refresh: z.boolean().optional(),
    engine: engine.optional(),
    route: route.optional()
  }).strict(),
  z.object({ action: z.literal('test'), model: modelId.optional(), engine: z.enum(['cliproxy', 'marksai']).optional() }).strict(),
  z.object({ action: z.literal('createChat'), projectId: z.string().uuid().nullable().optional(), model: modelId.optional(), engine: engine.optional(), route: route.optional() }).strict(),
  // `takeBackTerminal`: the user chose "Close the terminal and continue here" (Claude Code hand-over).
  z.object({ action: z.literal('send'), sessionId, text: z.string().min(1).max(MAX_API_CHAT_INPUT_CHARS), takeBackTerminal: z.literal(true).optional() }).strict(),
  z.object({ action: z.literal('stop'), sessionId }).strict(),
  // Goal / Loop / Schedule of this chat (api-chat/automation.ts): the header indicator and its buttons.
  z.object({ action: z.literal('automation'), sessionId, op: z.enum(['get', 'pause', 'resume', 'stop']) }).strict(),
  // Slash commands of the composer (shared/slash-commands.ts): the engine's own mechanism or a local entry.
  z.object({ action: z.literal('slash'), sessionId, text: z.string().min(2).max(600) }).strict(),
  z.object({ action: z.literal('chatSettings'), sessionId }).strict(),
  z.object({ action: z.literal('mixedGet'), sessionId }).strict(),
  z.object({ action: z.literal('mixedSet'), sessionId, value: mixedChatSchema.nullable() }).strict(),
  // Mixed runtime: the person's own act (this window) is the CEO authorization; failover is never a renderer action.
  z.object({ action: z.literal('mixedRuntime'), sessionId }).strict(),
  z.object({ action: z.literal('mixedAuthorize'), sessionId }).strict(),
  z.object({ action: z.literal('mixedRevoke'), sessionId }).strict(),
  z.object({ action: z.literal('mixedSwitch'), sessionId, targetIndex: z.number().int().min(0).max(16).optional(), trigger: z.enum(['manual', 'return']).optional() }).strict(),
  z.object({ action: z.literal('mixedResolve'), sessionId, resolution: z.enum(['delivered', 'abandon']) }).strict(),
  // Agent engines: open the chat's backend session in its module terminal (Codex and OpenCode
  // attach live, Claude Code hands over).
  z.object({ action: z.literal('terminal'), sessionId }).strict(),
  z.object({
    action: z.literal('setChatSettings'), sessionId, model: modelId.optional(), effort: z.enum(API_CHAT_EFFORTS).nullable().optional(),
    approval: z.enum(API_CHAT_APPROVAL_MODES).optional(), codexPermissions: z.enum(CODEX_PERMISSION_MODES).optional(),
    codexRevokePrefixes: z.literal(true).optional(),
    claudeNativeLoop: z.boolean().optional(),
    // Codex and Claude Code: direct (the CLI's own account) or through a detected Claude Code Router.
    route: route.optional()
  }).strict(),
  // Chat Marks D4: only this authenticated window answers an approval, never a notification.
  z.object({ action: z.literal('approve'), sessionId, approvalId: z.string().uuid(), decision: z.enum(['approve', 'deny', 'always', 'prefix']) }).strict()
]);

/**
 * Proves the endpoint, key and a model with the smallest real chat request, and records the
 * outcome as that model's availability. The model list alone proves nothing about either the
 * key or the model: CLIProxyAPI lists its models without a key.
 */
export async function testApiChat(model?: string, fetchImpl?: typeof fetch, engine: 'cliproxy' | 'marksai' = 'cliproxy'): Promise<{ model: string }> {
  const settings = await apiChatSettings();
  const target = model ?? settings.model;
  if (!target) throw new Error('Choose a default model first');
  const endpoint = engine === 'marksai' ? MARKSAI_API_BASE : settings.endpoint;
  let key = engine === 'marksai' ? await marksAiCredential(fetchImpl) : await apiChatCredential(endpoint);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TEST_TIMEOUT_MS);
  try {
    const options = { baseUrl: endpoint, key, request: { model: target, messages: [{ role: 'user' as const, content: 'Reply with OK.' }] }, signal: abort.signal, fetchImpl };
    try { await streamCompletion(options); }
    catch (error) {
      if (engine !== 'marksai' || !isRejectedApiKey(error)) throw error;
      key = await rotateMarksAiCredential(fetchImpl, key);
      await streamCompletion({ ...options, key });
    }
    await noteModelAvailability(endpoint, target, { ok: true });
    return { model: target };
  } catch (error) {
    const message = abort.signal.aborted ? 'The API did not answer in time' : error instanceof Error ? error.message : String(error);
    if (engine === 'cliproxy' && !key && error instanceof ApiChatHttpError && error.status === 401) noteKeyRequired(endpoint);
    await noteModelAvailability(endpoint, target, { ok: false, error: message });
    throw new Error(message);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A Mixed mode list belongs to one existing chat (2.1.49.3): an API chat this version can run, or a
 * ChatGPT web chat the session store knows. Nothing else gets a list.
 */
async function mixedModeChat(sessionId: string): Promise<void> {
  if (await chatEngine(sessionId)) return;
  const summary = await getSession(sessionId).catch(() => null);
  if (!summary || isApiConversationId(summary.conversationId)) await engineForChat(sessionId);
}

const MIXED_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

export async function chatAction(input: z.infer<typeof request>, nativeApprovedPlan?: readonly MixedStageIdentity[], nativeApprovedCodexSession?: string): Promise<unknown> {
  switch (input.action) {
    case 'engines': return listAgentEngines();
    case 'models': {
      const { action: _action, engine: id, route: chosen, ...query } = input;
      void _action;
      const owner = agentEngine(id ?? DEFAULT_AGENT_ENGINE);
      return owner.models(chosen && ROUTED_AGENT_ENGINES.has(owner.id) ? { ...query, route: chosen } : query);
    }
    case 'createChat': {
      const chosen = input.engine ?? (await apiChatSettings()).defaultProvider;
      return createAgentChat(chosen, {
      projectId: input.projectId ?? null, ...(input.model ? { model: input.model } : {}), ...(input.route ? { route: input.route } : {})
      });
    }
    // The turn streams on in main; the renderer follows it through session change notices.
    case 'send': {
      const owner = await engineForChat(input.sessionId);
      // A chat in Goal/Loop/Schedule that is busy takes the message into its durable queue (one delivery at the next safe boundary).
      if (await automationDriver().shouldQueue(input.sessionId)) { const { queued } = await automationDriver().queueUserMessage(input.sessionId, input.text); return { turnId: 'queued', queued }; }
      const sent = input.takeBackTerminal ? await owner.send(input.sessionId, input.text, { takeBackTerminal: true }) : await owner.send(input.sessionId, input.text);
      return { turnId: sent.turnId };
    }
    case 'automation': {
      await engineForChat(input.sessionId);
      if (input.op !== 'get') await automationDriver().control(input.sessionId, input.op);
      return automationDriver().view(input.sessionId);
    }
    case 'slash': return runSlashCommand(input.sessionId, input.text);
    case 'stop': return { stopped: await (await engineForChat(input.sessionId)).stop(input.sessionId) };
    case 'chatSettings': return (await engineForChat(input.sessionId)).view(input.sessionId);
    case 'mixedGet':
      await mixedModeChat(input.sessionId);
      return getMixedMode(input.sessionId);
    case 'mixedSet':
      await mixedModeChat(input.sessionId);
      await setMixedMode(input.sessionId, input.value);
      return input.value;
    case 'mixedRuntime': return mixedRuntimeView(input.sessionId);
    case 'mixedAuthorize': {
      // A renderer command, model choice or checkbox alone is never CEO authorization.
      // The handler passes this proof only after a native-window confirmation, and
      // it must still describe precisely the current plan at the point of persistence.
      if (!nativeApprovedPlan) throw new Error('Native Mixed Mode consent is required');
      await mixedModeChat(input.sessionId);
      const identities = await plannedIdentities(input.sessionId);
      if (identities.length < 2) throw new Error('Enable Mixed mode with at least one more engine first.');
      if (JSON.stringify(identities) !== JSON.stringify(nativeApprovedPlan))
        throw new Error('Mixed Mode plan changed after consent');
      await setMixedPlan(input.sessionId, identities);
      await authorizeMixedPlan(input.sessionId, 'local-native-confirmation', MIXED_GRANT_TTL_MS);
      return mixedRuntimeView(input.sessionId);
    }
    case 'mixedRevoke': await revokeMixedPlan(input.sessionId); return mixedRuntimeView(input.sessionId);
    case 'mixedSwitch': {
      await mixedModeChat(input.sessionId);
      const identities = await plannedIdentities(input.sessionId);
      if (identities.length >= 2) await setMixedPlan(input.sessionId, identities);
      const result = await switchMixedSegment(input.sessionId, { trigger: input.trigger ?? 'manual', ...(input.targetIndex !== undefined ? { targetIndex: input.targetIndex } : {}) });
      return { result, view: await mixedRuntimeView(input.sessionId) };
    }
    case 'mixedResolve': await resolveHeldTransition(input.sessionId, input.resolution); return mixedRuntimeView(input.sessionId);
    case 'terminal': {
      const owner = await engineForChat(input.sessionId);
      if (!owner.openTerminal) throw new Error('This chat has no terminal');
      return owner.openTerminal(input.sessionId);
    }
    case 'setChatSettings': {
      const owner = await engineForChat(input.sessionId);
      if (input.route !== undefined && !ROUTED_AGENT_ENGINES.has(owner.id)) throw new Error(`${owner.label} chats have no route`);
      if (input.codexPermissions !== undefined && owner.id !== 'codex') throw new Error('Codex permissions require a Codex chat');
      if (input.codexPermissions === 'full-access' && nativeApprovedCodexSession !== input.sessionId)
        throw new Error('Native CEO confirmation is required for Full Access');
      if (input.codexPermissions === 'full-access' && await isCompanyOwnedCodexChat(input.sessionId))
        throw new Error('Full Access is unavailable for Company-owned chats');
      if (input.codexRevokePrefixes !== undefined && owner.id !== 'codex')
        throw new Error('These sandbox settings require a Codex chat');
      if (input.claudeNativeLoop !== undefined && owner.id !== 'claude')
        throw new Error('Native Claude loop requires a Claude Code chat');
      return owner.setChatSettings(input.sessionId, {
        ...(input.model !== undefined ? { model: input.model } : {}), ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.approval !== undefined ? { approval: input.approval } : {}),
        ...(input.codexPermissions !== undefined ? { codexPermissions: input.codexPermissions } : {}), ...(input.route !== undefined ? { route: input.route } : {}),
        ...(input.codexRevokePrefixes ? { codexRevokePrefixes: true as const } : {}),
        ...(input.claudeNativeLoop !== undefined ? { claudeNativeLoop: input.claudeNativeLoop } : {})
      });
    }
    case 'approve': {
      const owner = await engineForChat(input.sessionId);
      if (input.decision === 'prefix' && owner.id !== 'codex') throw new Error('Command-prefix approvals require a Codex chat');
      return owner.approve(input.sessionId, input.approvalId, input.decision);
    }
    default: throw new Error('Unknown API chat action');
  }
}

/** Validates one renderer request exactly as the IPC handler does. */
export const parseApiChatRequest = (payload: unknown): z.infer<typeof request> => request.parse(payload);

export function registerApiChatIpc(getWindow: () => BrowserWindow | null): void {
  // Turns the previous run left open are closed as interrupted before any new one starts.
  void recoverAgentEngines().catch(error => logWarn(`API chat recovery failed: ${(error as Error).message}`));
  // Quit closes OpenCode event streams; its background service keeps running (opencode/service.ts).
  app.on('before-quit', shutdownOpenCodeEngine);
  // Goal / Loop / Schedule of API/CLI chats: the `app` driver's tick (resumes after a restart from the durable state).
  automationDriver().startDriver();
  app.on('before-quit', () => automationDriver().stopDriver());
  // Only the isolated preload's trusted-click listener uses this channel. It is not
  // exposed through AppApi, ordinary approval IPC, API/MCP, or agent dispatch.
  registerMarkspanelProtectedIpc('marksApiChat:confirmSuspiciousClick', async (event, raw: unknown) => {
    try {
      const target = getWindow();
      if (!target || target.isDestroyed() || event.sender !== target.webContents ||
          event.senderFrame !== target.webContents.mainFrame) throw new Error('Window not authorized');
      const { sessionId: chatId, approvalId } = nativeSuspiciousRequest.parse(raw);
      const owner = await engineForChat(chatId);
      if (owner.id !== 'codex' && owner.id !== 'claude') throw new Error('Only CLI chats have this confirmation');
      const before = (await owner.view(chatId)).pending;
      if (!before || before.approvalId !== approvalId || !before.suspicious ||
          !before.suspiciousReason || !before.suspiciousAction ||
          Date.now() < before.requestedAt ||
          Date.now() - before.requestedAt >= CLI_SUSPICIOUS_APPROVAL_TTL_MS)
        throw new Error('This suspicious approval is no longer pending');
      const result = await dialog.showMessageBox(target, {
        type: 'warning',
        title: mainText('Chat Marks — CLI suspicious action'),
        message: mainText('Approve this exact suspicious action?'),
        detail: `Reason: ${before.suspiciousReason}\n\nTool: ${before.tool}\nFull command/action:\n${before.suspiciousAction}`,
        buttons: [mainText('Deny / Cancel'), mainText('Approve (I confirm it is suspicious)')],
        defaultId: 0, cancelId: 0, noLink: true
      });
      if (result.response !== 1 || markspanelAccessBlocked() || target.isDestroyed() ||
          getWindow() !== target || event.sender !== target.webContents ||
          event.senderFrame !== target.webContents.mainFrame)
        throw new Error('Suspicious action was not authorized');
      const after = (await owner.view(chatId)).pending;
      if (!after || after.approvalId !== approvalId || after.turnId !== before.turnId ||
          after.toolCallId !== before.toolCallId || after.requestedAt !== before.requestedAt ||
          !after.suspicious || after.suspiciousReason !== before.suspiciousReason ||
          after.suspiciousAction !== before.suspiciousAction ||
          Date.now() < after.requestedAt ||
          Date.now() - after.requestedAt >= CLI_SUSPICIOUS_APPROVAL_TTL_MS)
        throw new Error('This suspicious approval is no longer pending');
      // The engine rechecks live turn, exact action hash and approval id; the gate
      // accepts this one-shot proof for 'approve' only. No session grant is created.
      const updated = await owner.approve(chatId, approvalId, 'approve', CLI_SUSPICIOUS_NATIVE_PROOF);
      logInfo(`CLI suspicious approval confirmed locally: engine=${owner.id}, session=${chatId}, approvalId=${approvalId}, reason=${before.suspiciousReason}`);
      return { ok: true, data: updated };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  registerMarkspanelProtectedIpc('marksApiChat:request', async (event, payload: unknown) => {
    try {
      if (markspanelAccessBlocked()) throw new Error('MarksPanel is signing out');
      const target = getWindow();
      if (!target || target.isDestroyed() || event.sender !== target.webContents || event.senderFrame !== target.webContents.mainFrame) throw new Error('Window not authorized');
      const input = parseApiChatRequest(payload);
      const approvedPlan = input.action === 'mixedAuthorize' ? await requireMixedActivationConsent(input.sessionId, async stages => {
        // Explicit native human approval for this exact ordered plan, separate from
        // the per-transfer preview and consent required by the runtime itself.
        const details = stages.map((stage, index) =>
          `${index + 1}. ${JSON.stringify({ engine: stage.engine, model: stage.model, route: stage.route, endpoint: stage.endpointProfile, approval: stage.approval })}`).join('\n');
        const result = await dialog.showMessageBox(target, {
          type: 'warning', title: mainText('Chat Marks — Mixed Mode'),
          message: mainText('Authorize this exact Mixed Mode plan for 24 hours?'),
          detail: `${details}\n\n${mainText('Each transfer still requires a separate payload preview and approval. Unknown usage or identity blocks a switch.')}`,
          buttons: [mainText('Cancel'), mainText('Authorize plan')], defaultId: 0, cancelId: 0, noLink: true
        });
        return result.response === 1 && !markspanelAccessBlocked() && !target.isDestroyed() &&
          getWindow() === target && event.sender === target.webContents && event.senderFrame === target.webContents.mainFrame;
      }) : undefined;
      let approvedCodexSession: string | undefined;
      if (input.action === 'setChatSettings' && input.codexPermissions === 'full-access') {
        const owner = await engineForChat(input.sessionId);
        if (owner.id !== 'codex') throw new Error('Codex permissions require a Codex chat');
        const summary = await getSession(input.sessionId);
        if (!summary || summary.origin?.kind === 'worker' || summary.origin?.kind === 'helper' ||
            await isCompanyOwnedCodexChat(input.sessionId, summary.conversationId) ||
            (summary.conversationId && companyApprovalOwner(await getCompany(), summary.conversationId) !== null))
          throw new Error('Full Access is unavailable for agent, helper or Company-owned chats');
        const before = await owner.view(input.sessionId);
        if (before.running || before.pending) throw new Error('Wait for the Codex turn to finish before enabling Full Access');
        const result = await dialog.showMessageBox(target, {
          type: 'warning', title: mainText('Chat Marks — Codex Full Access'),
          message: mainText('Give this Codex chat full filesystem access?'),
          detail: mainText('Only this chat. Chat Marks still checks secrets, destructive actions and network requests; these may require approval. Full Access is unavailable to agents, helpers and Company chats.'),
          buttons: [mainText('Cancel'), mainText('Enable Full Access')], defaultId: 0, cancelId: 0, noLink: true
        });
        if (result.response !== 1 || markspanelAccessBlocked() || target.isDestroyed() || getWindow() !== target ||
            event.sender !== target.webContents || event.senderFrame !== target.webContents.mainFrame) throw new Error('Full Access was not authorized');
        const [after, currentSummary] = await Promise.all([owner.view(input.sessionId), getSession(input.sessionId)]);
        if (after.running || after.pending) throw new Error('Wait for the Codex turn to finish before enabling Full Access');
        if (!currentSummary || currentSummary.origin?.kind === 'worker' || currentSummary.origin?.kind === 'helper' ||
            await isCompanyOwnedCodexChat(input.sessionId, currentSummary.conversationId) ||
            (currentSummary.conversationId && companyApprovalOwner(await getCompany(), currentSummary.conversationId) !== null))
          throw new Error('Full Access is unavailable for Company-owned chats');
        approvedCodexSession = input.sessionId;
      }
      const data = input.action === 'status' ? await apiChatStatus()
        : input.action === 'setKey' ? (await setApiChatKey(input.key), await apiChatStatus())
          : input.action === 'marksAiConnect' ? (await connectMarksAi(), await apiChatStatus())
            : input.action === 'marksAiRevoke' ? await (async () => { const result = await revokeMarksAi(); return { status: await apiChatStatus(), ...result }; })()
          : input.action === 'setSettings' ? (await updateApiChatSettings(input.settings), await apiChatStatus())
            : input.action === 'toggleFavorite' ? (await toggleFavoriteModel(input.model), await apiChatStatus())
                : input.action === 'test' ? await testApiChat(input.model, undefined, input.engine ?? (await apiChatSettings()).defaultProvider)
                : await chatAction(input, approvedPlan, approvedCodexSession);
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
