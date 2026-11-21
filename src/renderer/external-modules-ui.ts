/** Optional third-party clients. Neither a VPN route nor a remote session is started on navigation. */
import type { AppApi } from '../preload/index.js';
import type { MarksModuleId, MarksModuleState } from '../shared/modules.js';
import { t } from './i18n.js';
import { askConfirm } from './ask-dialog.js';

const external: readonly MarksModuleId[] = ['firefox-vpn', 'twindesk', 'voice-studio'];
export function createExternalModulesUi(api: AppApi, parent: Element): { refresh(): Promise<void>; applyStatuses(modules: MarksModuleState[]): void } {
  const elements = new Map<string, { badge: HTMLElement; detail: HTMLElement; buttons: HTMLButtonElement[]; error: HTMLElement }>();
  let busy = false;
  let statuses: MarksModuleState[] = [];
  for (const id of external) {
    const section = document.createElement('section'); section.className = 'appearance-section'; section.dataset.module = id;
    const heading = document.createElement('header'); heading.className = 'settings-section-head';
    const title = document.createElement('h2');
    title.textContent = id === 'twindesk' ? 'TwinDesk' : id === 'voice-studio' ? t('VoiceStudio · Voice studio') : id === 'mesh-llm' ? 'Mesh-LLM (local)' : 'Firefox VPN';
    const explanation = document.createElement('p');
    explanation.textContent = id === 'voice-studio'
      ? t('Standalone AGPL-3.0 module for local voice cloning, TTS and STT. Requires Git, Bun, Python/uv and approximately 10 GB. Tested on Linux; support on other platforms has not been verified.')
      : id === 'mesh-llm' ? 'Apache-2.0. Modelo GGUF em um nó; API local em 127.0.0.1:9337. Supply chain ainda não atestada: ações de execução permanecem bloqueadas.'
      : id === 'twindesk' ? 'Acesso visual remoto assistido. O aplicativo separado exige pareamento próprio; nenhum dispositivo recebe acesso ao Chat Marks automaticamente.'
      : 'VPN e proxy independentes. O aplicativo separado gerencia contas, DNS, conexões e rotas; o Chat Marks não modifica a rede.';
    const label = document.createElement('div'); label.append(title, explanation); heading.append(label);
    const surface = document.createElement('div'); surface.className = 'settings-surface modules-service';
    const badge = document.createElement('span'); badge.className = 'modules-status'; badge.setAttribute('role', 'status'); badge.textContent = t('Checking status…');
    const detail = document.createElement('p'); detail.className = 'modules-detail';
    const actions = document.createElement('div'); actions.className = 'modules-service-actions';
    const buttons: HTMLButtonElement[] = [];
    if (id === 'mesh-llm') {
      const use = document.createElement('button'); use.type = 'button'; use.className = 'btn'; use.textContent = 'Usar nos chats API';
      use.addEventListener('click', async () => {
        if (busy) return;
        busy = true; paint();
        try { const answer = await api.apiChatSetSettings({ endpoint: 'http://127.0.0.1:9337/v1', model: null, effort: null }); if (!answer.ok) throw new Error(answer.error); error.hidden = true; detail.textContent = 'Endpoint Mesh-LLM selecionado nos chats API; runtime continua sujeito ao gate de supply chain.'; }
        catch (cause) { error.textContent = cause instanceof Error ? cause.message : 'Não foi possível escolher o endpoint.'; error.hidden = false; }
        finally { busy = false; paint(); }
      }); buttons.push(use); actions.append(use);
    }
    const choices: ReadonlyArray<readonly [string, import('../shared/modules.js').MarksModuleAction]> = id === 'voice-studio'
      ? [['Install VoiceStudio', 'install'], ['Update VoiceStudio', 'update'], ['Start VoiceStudio', 'start'], ['Stop VoiceStudio', 'stop'], ['Open VoiceStudio', 'open'], ['Uninstall VoiceStudio (keep voices)', 'uninstall']]
      : id === 'mesh-llm' ? [['Instalar', 'install'], ['Atualizar', 'update'], ['Selecionar GGUF', 'configure'], ['Iniciar', 'start'], ['Parar', 'stop']]
      : [['Installation guide', 'install'], ['Update from GitHub', 'update'], ['Open application', 'open']];
    for (const [name, action] of choices) {
      const button = document.createElement('button'); button.className = 'btn'; button.type = 'button'; button.textContent = t(name); button.disabled = true; button.dataset.action = action;
      button.addEventListener('click', async () => {
        if (busy) return;
        if (id === 'voice-studio' && ['install', 'update', 'uninstall'].includes(action)) {
          const destructive = action === 'uninstall';
          if (!await askConfirm(t(destructive ? 'Confirm VoiceStudio removal' : action === 'update' ? 'Confirm VoiceStudio update' : 'Confirm VoiceStudio installation'),
            t(destructive ? 'Uninstall VoiceStudio? Saved voice profiles will be preserved.' : 'VoiceStudio is licensed under AGPL-3.0. Installing or updating may download large dependencies.'),
            t(destructive ? 'Uninstall' : action === 'update' ? 'Update' : 'Install'), destructive)) return;
        }
        if (id === 'mesh-llm') {
          if (['install', 'update'].includes(action) &&
            !window.confirm('Baixar Mesh-LLM v0.77.0 oficial? A cadeia de fornecimento não está atestada; o main process deve recusar install/update/start/configure.')) return;
        }
        if (id !== 'voice-studio' && id !== 'mesh-llm' && action === 'open' && !await askConfirm(t('Confirm'), id === 'twindesk'
          ? 'Abrir o TwinDesk instalado? Qualquer pareamento ou acesso remoto exige sua autorização no próprio TwinDesk.'
          : 'Abrir o painel local do Firefox VPN? Alterações de rota ou conexão são feitas no próprio cliente.')) return;
        busy = true; paint();
        try {
          const response = await api.moduleAction(id as MarksModuleId, action);
          if (!response.ok) throw new Error(response.error);
          if (!Array.isArray(response.data)) throw new Error(t('Status unavailable'));
          statuses = response.data; error.hidden = true;
        } catch (cause) { error.textContent = cause instanceof Error ? cause.message : 'Operation failed.'; error.hidden = false; }
        finally { busy = false; paint(); }
      });
      buttons.push(button); actions.append(button);
    }
    const error = document.createElement('p'); error.className = 'modules-error'; error.setAttribute('role', 'alert'); error.hidden = true;
    surface.append(badge, detail, actions, error); section.append(heading, surface); parent.append(section);
    elements.set(id, { badge, detail, buttons, error });
  }
  function paint(): void {
    for (const id of external) {
      const view = elements.get(id)!; const state = statuses.find(item => item && item.id === id);
      view.badge.dataset.state = !state ? 'unknown' : !state.installed ? 'missing' : state.running ? 'running' : 'stopped';
      view.badge.textContent = !state ? t('Status unavailable') : state.running ? (id === 'voice-studio' ? t('Running') : 'Em execução') : state.installed ? t('Installed') : t('Not installed');
      view.detail.textContent = (state?.detail ?? '') + (id === 'mesh-llm' && state?.modelName ? ` Modelo: ${state.modelName}` : '');
      for (const button of view.buttons) button.disabled = busy || (button.dataset.action === 'open' && (!state?.supported || !state.installed || (id === 'voice-studio' && !state.consoleAvailable)))
        || (id === 'voice-studio' && !state?.supported)
        || (id === 'mesh-llm' && (!state?.supported || (['start', 'stop', 'update'].includes(button.dataset.action ?? '') && !state.installed)));
    }
  }
  async function refresh(): Promise<void> {
    if (busy) return;
    try { const reply = await api.modulesStatus(); statuses = reply.ok && Array.isArray(reply.data) ? reply.data : []; }
    catch { statuses = []; }
    paint();
  }
  paint();
  return { refresh, applyStatuses(modules) { statuses = modules; paint(); } };
}
