/** Local MarksLLM through the same durable API-chat executor and authenticated loopback facade. */
import { AGENT_ENGINE_LABELS } from '../../shared/agent-engine.js';
import { marksLlmStatus, listMarksLlmApiModels } from '../marksllm-runtime.js';
import { apiChatView, approveApiChat, createApiChat, recoverApiChats, sendApiChat, setApiChatSettings, stopApiChat } from '../api-chat/executor.js';
import type { AgentEngine } from './types.js';

export const marksLlmEngine: AgentEngine = {
  id: 'marksllm',
  label: AGENT_ENGINE_LABELS.marksllm,
  terminalMode: null,
  async status() {
    const status = await marksLlmStatus();
    const available = status.enabled && status.apiListening && status.ollamaRunning &&
      !!status.selectedModel && status.installedModels.includes(status.selectedModel);
    return { available, detail: available ? 'MarksLLM local ready' : 'Enable MarksLLM and select an installed model in Settings > Modules' };
  },
  async models(query) {
    const names = await listMarksLlmApiModels();
    const needle = query.query?.trim().toLowerCase() ?? '';
    const filtered = names.filter(name => !needle || name.toLowerCase().includes(needle));
    const offset = Math.max(0,query.offset ?? 0), limit = Math.max(1,Math.min(200,query.limit ?? 50));
    return { total: query.modality && query.modality !== 'chat' ? 0 : filtered.length,
      models: query.modality && query.modality !== 'chat' ? [] : filtered.slice(offset,offset+limit).map(id => ({
        id,ownedBy:'marksllm',modality:'chat' as const,favorite:false,recent:false,availability:null
      })) };
  },
  async create(options) {
    const names = await listMarksLlmApiModels();
    const model = options.model ?? (await marksLlmStatus()).selectedModel;
    if(!model||!names.includes(model))throw Error('Select an installed MarksLLM model first');
    return createApiChat({engine:'marksllm',projectId:options.projectId,model,...(options.sessionId?{sessionId:options.sessionId}:{})});
  },
  view: id => apiChatView(id,'marksllm'),
  send: async (id,text) => ({turnId:(await sendApiChat(id,text,undefined,'marksllm')).turnId}),
  stop: async id => {await apiChatView(id,'marksllm');return stopApiChat(id);},
  approve: (id,approvalId,decision)=>approveApiChat(id,approvalId,decision,'marksllm'),
  setChatSettings: (id,patch)=>setApiChatSettings(id,patch,'marksllm'),
  recover: ()=>recoverApiChats()
};
