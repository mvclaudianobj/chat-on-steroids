/** Read-only LLM Chat Marks slice 1. Activation, transfers and API are not implemented. */
import type { AppApi } from '../preload/index.js';
import { LOCAL_LLM_MODELS, type LocalLlmFit, type LocalLlmStatus, type LocalLlmRole } from '../shared/local-llm.js';
import { currentLanguage, onLanguageChange, t } from './i18n.js';

const GIB = 1024 ** 3;
const roleKeys: Record<LocalLlmRole, string> = {
  reviewer: 'Reviewer', programmer: 'Programmer', operator: 'CPU operator', reasoning: 'Reasoning alternative'
};
const fitKeys: Record<LocalLlmFit, string> = {
  gpu: 'GPU candidate', hybrid: 'CPU + GPU candidate', cpu: 'CPU candidate',
  insufficient: 'Blocked by preflight', unknown: 'GPU information unavailable'
};

const create = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
};
const gib = (bytes: number): string =>
  new Intl.NumberFormat(currentLanguage(), { maximumFractionDigits: 1 }).format(bytes / GIB);

export function createLocalLlmUi(api: Pick<AppApi, 'localLlmPreflight'>, parent: Element): { refresh(): Promise<void> } {
  const section = create('section', 'appearance-section llm-module');
  section.id = 'localLlmModule';
  const heading = create('header', 'settings-section-head');
  const headingText = create('div');
  const title = create('h2');
  title.textContent = 'LLM Chat Marks';
  title.translate = false;
  const intro = create('p');
  headingText.append(title, intro);
  const refreshButton = create('button', 'btn');
  refreshButton.type = 'button';
  refreshButton.id = 'localLlmRefresh';
  heading.append(headingText, refreshButton);
  const surface = create('div', 'settings-surface modules-service llm-module-content');
  const state = create('span', 'modules-status');
  state.dataset.state = 'stopped';
  state.id = 'localLlmState';
  state.setAttribute('role', 'status');
  const caution = create('p', 'modules-detail');
  const hardwareTitle = create('h3', 'llm-section-heading');
  const hardware = create('p', 'modules-detail llm-hardware');
  hardware.id = 'localLlmHardware';
  hardware.setAttribute('role', 'status');
  const modelsTitle = create('h3', 'llm-section-heading');
  const models = create('div', 'llm-model-grid');
  models.id = 'localLlmModels';
  models.setAttribute('role', 'list');
  const notice = create('p', 'modules-detail');
  const install = create('button', 'btn');
  install.type = 'button';
  install.id = 'localLlmInstall';
  install.disabled = true; // No download/start/upload/enable IPC exists in this slice.
  surface.append(state, caution, hardwareTitle, hardware, modelsTitle, models, notice, install);
  section.append(heading, surface);
  parent.append(section);

  let current: LocalLlmStatus | null = null;
  let error = false;
  let busy = false;

  function paint(): void {
    intro.textContent = t('Offline local models, independent from ChatGPT and CLI engines.');
    refreshButton.textContent = t('Detect hardware');
    refreshButton.disabled = busy;
    state.textContent = t(busy ? 'Checking hardware…' : 'Off by default');
    caution.textContent = t('Preview only. No model, server or local API is started. Downloads and installation require separate approval, artifact SHA-256 verification and license review.');
    hardwareTitle.textContent = t('Hardware and available memory');
    modelsTitle.textContent = t('Model catalog and roles');
    notice.textContent = t('Speed: not measured on this computer for these exact models. Actual speed appears after an approved benchmark.');
    install.textContent = t('Install or download (not available in this stage)');
    const hw = current?.hardware;
    hardware.textContent = busy ? t('Checking hardware…')
      : error ? t('Hardware detection failed. No changes were made.')
        : !hw ? t('Select Detect hardware to inspect RAM and GPU without changing them.')
          : [t('CPU') + ': ' + (hw.cpuModel || t('Unknown')) + ' (' + hw.cpuThreads + ')',
             t('RAM available') + ': ' + gib(hw.ramAvailableBytes) + ' / ' + gib(hw.ramTotalBytes) + ' GiB',
             hw.gpuName && hw.vramTotalBytes !== null && hw.vramFreeBytes !== null
               ? hw.gpuName + ' · ' + t('VRAM free') + ': ' + gib(hw.vramFreeBytes) + ' / ' + gib(hw.vramTotalBytes) + ' GiB'
               : t('GPU information unavailable')].join(' · ');

    models.replaceChildren();
    for (const model of current?.models ?? LOCAL_LLM_MODELS) {
      const item = create('article', 'llm-model');
      item.setAttribute('role', 'listitem');
      const itemTitle = create('strong');
      itemTitle.textContent = model.label;
      itemTitle.translate = false;
      const role = create('span', 'modules-detail');
      role.textContent = t(roleKeys[model.role]);
      const size = create('span', 'modules-detail');
      size.textContent = [model.engine, model.quantization, gib(model.weightBytes) + ' GiB', model.license].join(' · ');
      const fit = create('span', 'modules-detail');
      const view = current?.models.find(m => m.id === model.id);
      fit.textContent = model.integrityBlocked ? t('Checkpoint integrity review required')
        : view ? t(fitKeys[view.fit]) : t('Not evaluated');
      fit.dataset.fit = model.integrityBlocked ? 'blocked' : view?.fit ?? 'unknown';
      const metrics = create('span', 'modules-detail');
      metrics.textContent = t('Tokens/s') + ': ' + t('Not measured') + ' · SHA-256: ' + t('Not verified');
      item.append(itemTitle, role, size, fit, metrics);
      models.append(item);
    }
  }

  async function refresh(): Promise<void> {
    if (busy) return;
    busy = true;
    paint();
    try {
      const result = await api.localLlmPreflight();
      if (!result.ok) throw new Error('preflight unavailable');
      current = result.data;
      error = false;
    } catch {
      current = null;
      error = true; // Do not display raw OS paths, command errors or host identifiers.
    } finally {
      busy = false;
      paint();
    }
  }
  refreshButton.addEventListener('click', () => { void refresh(); });
  onLanguageChange(paint);
  paint();
  return { refresh };
}
