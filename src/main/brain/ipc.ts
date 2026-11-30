import { registerMarkspanelProtectedIpc } from '../markspanel-ipc-guard.js';
import { requireMarkspanelAccess } from '../markspanel-ipc-guard.js';
/** Chat Marks: fixed, validated local Brain IPC on the main window only. */
import { BrowserWindow, dialog } from 'electron';
import { requireMarksFeature } from '../platform.js';
import { z } from 'zod';
import { dialogLabel, mainText } from '../main-texts.js';
import { BRAIN_PROVIDER_IDS, brainSaveSchema } from '../../shared/brain.js';
import { logInfo, logWarn } from '../logger.js';
import { claudeMemSearch, combinedRecall, deleteRemoteCopy, providerStatuses, syncSavedMemory } from './recall.js';
import { importMarksCodeCredential, storeProviderKey } from './provider-keys.js';
import { brainPendingApprovals, decideBrainSaveApproval, onBrainApprovalsChanged } from './approval.js';
import { brainClaudeMemSavedPendingCount, brainDelete, brainDoctor, brainGet, brainList, brainListAuto, brainUndoableDeleteAuto, brainRestoreAuto, brainSave, brainSearch, brainStatus, brainUpdate } from './store.js';
import { getBrainSettings, setBrainSettings } from './settings.js';
import { BRAIN_IMPORT_ACTIONS } from '../../shared/brain-import.js';
import { claudeMemImportStatus, runClaudeMemImportBatch, cancelClaudeMemImport } from './claude-mem-import.js';
import { applyClaudeMemCliHooks, claudeMemCliHooksPlan, claudeMemRuntimeStatus, undoClaudeMemCliHooks, validateSelectedCliHooks } from './claude-mem-runtime.js';
import { isBrainImportAction, runBrainImport } from './import/ipc.js';
import { brainChatOf, brainChatTools, brainLatestAnswer } from './chat-memory.js';
import { onBrainAutoSaved, brainAutoHealth } from './auto-capture.js';
import { brainAgentForChat, brainAgentKind, assertBrainAgentOwner } from './agent-identity.js';
import { brainSaveAgent } from './store.js';
import { claudeMemObserverHasKey, isExternalClaudeMemObserver, storeClaudeMemObserverKey } from './claude-mem-provider.js';
import { restartClaudeMemRuntime } from './claude-mem-runtime.js';

const empty = z.object({}).strict();
const query = z.object({ query: z.string().min(1).max(1000), limit: z.number().int().min(1).max(100).optional() }).strict();
const identifier = z.object({ id: z.string().uuid() }).strict();
const save = brainSaveSchema.omit({ provenance: true });
/** `/remember` in a chat: the text, and the chat whose provenance and project scope it gets. */
const chatSave = save.omit({ scope: true }).extend({ sessionId: z.string().min(1).max(120) }).strict();
const chatOnly = z.object({ sessionId: z.string().min(1).max(120) }).strict();
const actionSchema = z.enum(['status','doctor','sources','settings.get','settings.set','recall','memories.list','memories.autoList','memories.autoDelete','memories.autoUndo','memories.search','memories.get','memories.save','chat.tools','chat.save','chat.saveLatestAnswer','memories.update','memories.delete','memories.export','pending.list','pending.decide','providers.test','providers.setKey','providers.importMarksCode', ...BRAIN_IMPORT_ACTIONS, 'claudeMem.status', 'claudeMem.runtime', 'claudeMem.search', 'claudeMem.observer.status', 'claudeMem.observer.configure', 'claudeMem.observer.setKey', 'claudeMem.hooks.status', 'claudeMem.hooks.plan', 'claudeMem.hooks.apply', 'claudeMem.hooks.undo', 'claudeMem.batch', 'claudeMem.cancel']);
const providerId = z.enum(BRAIN_PROVIDER_IDS);
/** Chat Marks H1b: whether ChatGPT still has to refresh the Core plugin to see the Brain tools. */
async function chatgptRefreshState(): Promise<string | null> {
  if (!getBrainSettings().chatgptTools) return null;
  try {
    const { pluginRefreshStatuses } = await import('../plugin-refresh.js');
    return (await pluginRefreshStatuses()).core?.state ?? 'unpublished';
  } catch { return 'unknown'; }
}

export function registerBrainIpc(getWindow: () => BrowserWindow | null): void {
  onBrainAutoSaved(() => {
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send('marksBrain:autoSaved');
  });
  onBrainApprovalsChanged(() => {
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send('marksBrain:approvalsChanged');
  });
  registerMarkspanelProtectedIpc('marksBrain:request', async (event, input: unknown) => {
    const window = getWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      return { ok: false, error: 'Unauthorized window' };
    try {
      const request = z.object({ action: actionSchema, payload: z.unknown().optional() }).strict().parse(input);
      const { action, payload } = request;
      if (!['status', 'doctor', 'sources'].includes(action)) requireMarksFeature('brain');
      // Chat Marks H2: old-history search and confirmed imports (main/brain/import).
      if (isBrainImportAction(action)) return await runBrainImport(action, payload, event => { if (!window.isDestroyed()) window.webContents.send('marksBrain:progress', event); });
      let data: unknown;
      switch (action) {
        case 'claudeMem.status': empty.parse(payload ?? {}); data = await claudeMemImportStatus(); break;
        case 'claudeMem.runtime': empty.parse(payload ?? {}); data = await claudeMemRuntimeStatus(); break;
        case 'claudeMem.observer.status': {
          empty.parse(payload ?? {});
          const observer = getBrainSettings().claudeMemObserver;
          data = { provider: observer.provider, consented: observer.provider === 'chatmarks' || observer.consentFor === observer.provider,
            hasKey: await claudeMemObserverHasKey(observer) };
          break;
        }
        case 'claudeMem.observer.configure': {
          const input = z.object({ provider: z.enum(['chatmarks', 'gemini', 'openrouter', 'anthropic']), model: z.string().trim().max(160).default('') }).strict().parse(payload);
          let consentFor: 'gemini' | 'openrouter' | 'anthropic' | null = null;
          if (isExternalClaudeMemObserver(input.provider)) {
            const label = input.provider === 'anthropic' ? 'Anthropic API key (paid API usage may be billed separately)' : input.provider === 'gemini' ? 'Google Gemini API key' : 'OpenRouter API key';
            const confirmation = await dialog.showMessageBox(window, { type: 'warning', title: mainText('External memory observer'),
              message: mainText('Allow claude-mem to send conversation text to this provider?'),
              detail: `${label}\n\n${mainText('Only new memory observations are sent. Private blocks and detected credentials are removed before capture. This provider may charge for usage. Chat Marks will not sign in to a trial or subscription.')}`,
              buttons: [mainText('Cancel'), mainText('Allow this provider')], defaultId: 0, cancelId: 0, noLink: true });
            if (confirmation.response !== 1) { data = { cancelled: true }; break; }
            consentFor = input.provider;
          }
          await setBrainSettings({ claudeMemObserver: { provider: input.provider, model: input.model, consentFor } });
          data = { cancelled: false, provider: input.provider, consented: input.provider === 'chatmarks' || consentFor === input.provider };
          break;
        }
        case 'claudeMem.observer.setKey': {
          const input = z.object({ provider: z.enum(['gemini', 'openrouter', 'anthropic']), value: z.string().trim().min(8).max(16384), password: z.string().min(12).max(1024) }).strict().parse(payload);
          const observer = getBrainSettings().claudeMemObserver;
          if (observer.provider !== input.provider || observer.consentFor !== input.provider) throw new Error('Select and explicitly approve this observer before saving its key');
          await storeClaudeMemObserverKey(input.provider, input.value, input.password);
          if (getBrainSettings().claudeMemEnabled) await restartClaudeMemRuntime(observer);
          data = true;
          break;
        }
        case 'claudeMem.hooks.status': empty.parse(payload ?? {}); data = await claudeMemRuntimeStatus(); break;
        case 'claudeMem.hooks.plan': {
          const input = z.object({ selected: z.array(z.enum(['claude', 'codex', 'opencode'])).min(1).max(3) }).strict().parse(payload);
          validateSelectedCliHooks(input.selected);
          data = await claudeMemCliHooksPlan(input.selected);
          break;
        }
        case 'claudeMem.hooks.apply': {
          const input = z.object({ selected: z.array(z.enum(['claude', 'codex', 'opencode'])).min(1).max(3) }).strict().parse(payload);
          validateSelectedCliHooks(input.selected);
          const plan = await claudeMemCliHooksPlan(input.selected);
          const targets = plan.targets.filter(target => target.status !== 'unsafe');
          if (!targets.length) throw new Error('No selected CLI hook targets are safe to change');
          const detail = targets.map(target => {
            const change = target.id === 'claude-settings' ? mainText('Add managed SessionStart, UserPromptSubmit, PostToolUse, and Stop hooks.')
              : target.id === 'codex-hooks' ? mainText('Add managed Codex lifecycle hooks from the staged v16.1.3 event contract.')
              : target.id === 'codex-config' ? mainText('Enable Codex native hooks with codex_hooks = true.')
              : target.id === 'opencode-plugin' ? mainText('Install a managed OpenCode V1 plugin for session context, prompts, and completed tools.')
              : target.id === 'opencode-config' ? mainText('Register the managed file plugin while preserving other OpenCode plugins.') : target.change;
            return `${target.file}\n  ${change}${target.status === 'missing' ? ` (${mainText('This target will be created.')})` : ''}`;
          }).join('\n\n');
          const confirmation = await dialog.showMessageBox(window, { type: 'warning', title: mainText('Configure CLI memory hooks'),
            message: mainText('Confirm the selected CLI configuration changes'), detail,
            buttons: [mainText('Cancel'), mainText('Apply')], defaultId: 0, cancelId: 0, noLink: true });
          if (confirmation.response !== 1) { data = { applied: [], skipped: [], cancelled: true }; break; }
          data = await applyClaudeMemCliHooks(input.selected);
          break;
        }
        case 'claudeMem.hooks.undo': {
          empty.parse(payload ?? {});
          const confirmation = await dialog.showMessageBox(window, { type: 'warning', title: mainText('Undo CLI memory hooks'),
            message: mainText('Restore the saved CLI configurations?'),
            detail: mainText('Files changed after integration will be left untouched.'),
            buttons: [mainText('Cancel'), mainText('Undo')], defaultId: 0, cancelId: 0, noLink: true });
          data = confirmation.response === 1 ? await undoClaudeMemCliHooks() : { restored: [], skipped: [], cancelled: true };
          break;
        }
        case 'claudeMem.search': {
          const input = z.object({ slot: z.union([z.literal(1), z.literal(2), z.literal(3)]), query: z.string().trim().min(1).max(1000),
            limit: z.number().int().min(1).max(12).default(6), includeHistory: z.boolean().default(false) }).strict().parse(payload);
          data = await claudeMemSearch(input.slot, input.query, input.limit, input.includeHistory);
          break;
        }
        case 'claudeMem.batch': { const { limit } = z.object({ limit: z.number().int().min(1).max(256).default(64) }).strict().parse(payload ?? {}); data = await runClaudeMemImportBatch(limit); break; }
        case 'claudeMem.cancel': empty.parse(payload ?? {}); cancelClaudeMemImport(); data = true; break;
        case 'status': empty.parse(payload ?? {}); data = { ...await brainStatus(), claudeMemSavedPending: await brainClaudeMemSavedPendingCount().catch(() => null), autoCaptureHealth: await brainAutoHealth(), chatgptRefresh: await chatgptRefreshState() }; break;
        case 'doctor': empty.parse(payload ?? {}); data = { ...await brainDoctor(), providers: await providerStatuses(true), chatgptRefresh: await chatgptRefreshState() }; break;
        case 'sources': empty.parse(payload ?? {}); data = await providerStatuses(false); break;
        case 'providers.test': {
          const { id } = z.object({ id: providerId }).strict().parse(payload);
          data = (await providerStatuses(true)).find(row => row.id === id);
          break;
        }
        case 'providers.setKey': {
          const input = z.object({ id: providerId, value: z.string().trim().min(1).max(16384), password: z.string().min(12).max(1024) }).strict().parse(payload);
          await storeProviderKey(input.id, input.value, input.password);
          data = true;
          break;
        }
        case 'providers.importMarksCode': {
          const input = z.object({ id: z.enum(['aiMemory', 'marksApi']), password: z.string().min(12).max(1024) }).strict().parse(payload);
          data = await importMarksCodeCredential(input.id, input.password);
          break;
        }
        case 'settings.get': empty.parse(payload ?? {}); data = getBrainSettings(); break;
        case 'settings.set': {
          if (payload && typeof payload === 'object' && !Array.isArray(payload) && Object.hasOwn(payload, 'claudeMemObserver'))
            throw new Error('Use the native observer consent flow to change the claude-mem provider');
          data = await setBrainSettings(payload); break;
        }
        case 'recall': {
          const input = query.parse(payload);
          data = await combinedRecall(input.query, { limit: Math.min(input.limit ?? 8, 12) });
          break;
        }
        case 'memories.search': {
          const input = query.parse(payload);
          data = await brainSearch(input.query, input.limit ?? 6);
          break;
        }
        case 'memories.list': empty.parse(payload ?? {}); data = await brainList(); break;
        case 'memories.autoList': empty.parse(payload ?? {}); data = await brainListAuto(); break;
        case 'memories.autoDelete': data = await brainUndoableDeleteAuto(identifier.parse(payload).id); break;
        case 'memories.autoUndo': data = await brainRestoreAuto(identifier.parse(payload).id); break;
        case 'memories.get': data = await brainGet(identifier.parse(payload).id); break;
        case 'memories.save': {
          const memory = await brainSave({ ...save.parse(payload), provenance: { source: 'user' } }, requireMarkspanelAccess);
          logInfo(`brain: saved memory (source=user, ${memory.content.length} chars)`);
          requireMarkspanelAccess();
          const synced = await syncSavedMemory(memory);
          data = { ...memory, synced };
          break;
        }
        // Chat Marks: `/remember` in a chat. Main resolves the chat; the renderer names only its id.
        case 'chat.tools': {
          const chat = await brainChatOf(chatOnly.parse(payload).sessionId);
          if (!chat) throw new Error('chat not found');
          data = await brainChatTools(chat);
          break;
        }
        case 'chat.save':
        case 'chat.saveLatestAnswer': {
          const input = action === 'chat.save' ? chatSave.parse(payload) : chatOnly.parse(payload);
          const chat = await brainChatOf(input.sessionId);
          if (!chat) throw new Error('chat not found');
          const answer = action === 'chat.saveLatestAnswer' ? await brainLatestAnswer(chat.sessionId) : null;
          // No finished answer yet: nothing to save, which the renderer says in the user's language.
          if (action === 'chat.saveLatestAnswer' && !answer) { data = null; break; }
          const { sessionId: _sessionId, ...fields } = input as z.infer<typeof chatSave>;
          void _sessionId;
          const session = await (await import('../session/store.js')).getSession(chat.sessionId);
          const agent = session?.conversationId ? await brainAgentForChat(chat.sessionId, session.conversationId) : null;
          const memory = agent
            ? await brainSaveAgent(agent, brainAgentKind(answer ? ['chat'] : (fields as z.infer<typeof chatSave>).tags ?? []),
              answer ?? (fields as z.infer<typeof chatSave>).content,
              { title: answer ? chat.title : (fields as z.infer<typeof chatSave>).title, sessionId: chat.sessionId,
                conversationId: session?.conversationId ?? undefined, engine: chat.engine,
                ...((session?.slot === 1 || session?.slot === 2 || session?.slot === 3) && session.slotAuthorityEpoch
                  ? { slot: session.slot, slotAuthorityEpoch: session.slotAuthorityEpoch } : {}) },
              () => { requireMarkspanelAccess(); assertBrainAgentOwner(agent, chat.sessionId, session!.conversationId!); })
            : await brainSave({ ...(answer ? { content: answer, title: chat.title || undefined } : fields),
              scope: chat.scope, provenance: { source: 'chat', sessionId: chat.sessionId, engine: chat.engine,
                ...((session?.slot === 1 || session?.slot === 2 || session?.slot === 3) && session.slotAuthorityEpoch
                  ? { slot: session.slot, slotAuthorityEpoch: session.slotAuthorityEpoch } : {}) } }, requireMarkspanelAccess);
          logInfo(`brain: saved memory (source=chat, ${action === 'chat.save' ? 'typed' : 'latest answer'}, ${memory.content.length} chars)`);
          requireMarkspanelAccess();
          const synced = agent ? [] : await syncSavedMemory(memory);
          data = { ...memory, synced };
          break;
        }
        case 'memories.update': {
          const input = save.partial().extend({ id: z.string().uuid() }).strict().parse(payload);
          const { id, ...changes } = input;
          data = await brainUpdate(id, changes);
          if (data) {
            requireMarkspanelAccess();
            const synced = await syncSavedMemory(data as Awaited<ReturnType<typeof brainSave>>);
            data = { ...(data as object), synced };
          }
          break;
        }
        case 'memories.delete': {
          const id = identifier.parse(payload).id;
          const prior = await brainGet(id);
          requireMarkspanelAccess();
          data = await brainDelete(id);
          if (data) {
            logInfo('brain: deleted memory');
            if (!(prior?.provenance.source === 'chat' && prior.tags.includes('auto'))) await deleteRemoteCopy(prior);
          }
          break;
        }
        case 'memories.export': {
          empty.parse(payload ?? {});
          const target = await dialog.showSaveDialog(window, { ...dialogLabel('Export Brain memories'), defaultPath: 'chat-marks-brain.jsonl', filters: [{ name: mainText('JSON Lines'), extensions: ['jsonl'] }] });
          if (target.canceled || !target.filePath) { data = false; break; }
          const { writeFile } = await import('node:fs/promises');
          const records = await brainList(10000);
          requireMarkspanelAccess();
          await writeFile(target.filePath, records.map(record => JSON.stringify(record)).join('\n') + '\n', { mode: 0o600, flag: 'wx' });
          data = true;
          break;
        }
        case 'pending.list': empty.parse(payload ?? {}); data = brainPendingApprovals(); break;
        case 'pending.decide': {
          const value = z.object({ id: z.string().uuid(), accepted: z.boolean() }).strict().parse(payload);
          data = decideBrainSaveApproval(value.id, value.accepted);
          logInfo(`brain: pending save ${value.accepted ? 'approved' : 'denied'} in the Brain page`);
          break;
        }
      }
      return { ok: true, data };
    } catch (error) {
      // Chat Marks H1b: a short reason, never content or credentials (provider errors are pre-sanitised).
      const reason = error instanceof z.ZodError ? 'invalid input' : (error as Error)?.message?.slice(0, 200) || 'failed';
      logWarn(`brain: request ${String((input as { action?: unknown })?.action ?? '?').slice(0, 40)} failed: ${reason}`);
      return { ok: false, error: reason === 'invalid input' ? 'Brain request failed or input was invalid' : `Brain: ${reason}` };
    }
  });
}
