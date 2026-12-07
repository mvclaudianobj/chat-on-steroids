/** MarksAI uses the API-chat executor and catalogue with installation-scoped account credentials. */
import { AGENT_ENGINE_LABELS } from '../../shared/agent-engine.js';
import { listApiChatModels } from '../api-chat/catalog.js';
import { apiChatView, approveApiChat, createApiChat, recoverApiChats, sendApiChat, setApiChatSettings, stopApiChat } from '../api-chat/executor.js';
import { marksAiStatus } from '../api-chat/marksai-credentials.js';
import type { AgentEngine } from './types.js';

export const marksAiEngine: AgentEngine = {
  id: 'marksai',
  label: AGENT_ENGINE_LABELS.marksai,
  terminalMode: null,
  async status() {
    const status = await marksAiStatus();
    return status.connected ? { available: true, detail: `${status.plan ?? 'MarksAI'} account` }
      : { available: false, detail: 'Connect a MarksPanel account in Settings > Models to use MarksAI' };
  },
  models: query => listApiChatModels({ ...query, engine: 'marksai' }),
  create: options => createApiChat({ projectId: options.projectId, ...(options.model ? { model: options.model } : {}), ...(options.sessionId ? { sessionId: options.sessionId } : {}), engine: 'marksai' }),
  view: sessionId => apiChatView(sessionId, 'marksai'),
  send: async (sessionId, text) => ({ turnId: (await sendApiChat(sessionId, text, undefined, 'marksai')).turnId }),
  stop: async sessionId => { await apiChatView(sessionId, 'marksai'); return stopApiChat(sessionId); },
  approve: (sessionId, approvalId, decision) => approveApiChat(sessionId, approvalId, decision, 'marksai'),
  setChatSettings: (sessionId, patch) => setApiChatSettings(sessionId, patch, 'marksai'),
  recover: () => recoverApiChats(),
  terminal: () => null
};
