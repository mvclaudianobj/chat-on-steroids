/**
 * Secondary Setup uses the SAME authored wizard steps as Slot 1, with its own
 * presentation context. The existing global wizard remains the sole owner of
 * legacy key, connection, plugin-install and diagnostic commands. We clone
 * only the step shells, never their controls or bound identities.
 *
 * Actions here are the existing trusted slot Save buttons, handled by the
 * isolated preload and admitted in main. An unavailable F3 or connector test
 * must never be presented as successful or fall back to Slot 1.
 */
import type { ChatSlot, SlotsSnapshot } from '../shared/slots.js';
import { t } from './i18n.js';

/** The non-secret projection owned by the per-slot main runtime contract. */
export type SlotRuntimeState = import('../main/slot-runtime.js').SlotRuntimeState;

type RuntimeAction = 'connect' | 'disconnect' | 'test' | 'activate';
const surfaces = ['core', 'plugins', 'desktop'] as const;
const runtimeLabel = (value: string): string => t(value.charAt(0).toUpperCase() + value.slice(1));

/** Freshness is a native generation-bound receipt, not three old booleans. */
export function slotVerificationProblems(state: SlotRuntimeState, now = Date.now()): string[] {
  const missing: string[] = [];
  const generation = state.connectionGeneration;
  if (!Number.isSafeInteger(generation) || generation === null || generation < 1)
    missing.push(t('Current slot generation unavailable'));
  const valid = (kind: 'account' | 'plugin'): void => {
    const value = state[kind];
    const label = kind === 'account' ? t('Account') : t('Plugin');
    if (value.state !== 'verified' || typeof value.identity !== 'string' || !value.identity.trim())
      missing.push(`${label}: ${t('Not verified')}`);
    if (!Number.isSafeInteger(value.bindingEpoch) || value.bindingEpoch === null || value.bindingEpoch < 0 ||
        (kind === 'plugin' && value.bindingEpoch !== state.account.bindingEpoch))
      missing.push(`${label}: ${t('Verification generation mismatch')}`);
    if (value.verifiedAt === null || !Number.isFinite(value.verifiedAt) || value.verifiedAt <= 0 || value.verifiedAt > now ||
        value.expiresAt === null || !Number.isFinite(value.expiresAt) || value.expiresAt <= now ||
        value.expiresAt <= value.verifiedAt)
      missing.push(`${label}: ${t('Verification expired or missing')}`);
  };
  valid('account'); valid('plugin');
  const last = state.lastTest;
  if (last?.ok && last.connectionGeneration !== generation)
    missing.push(`${t('Last test')}: ${t('Verification generation mismatch')}`);
  if (!last?.ok || last.connectionGeneration !== generation ||
      last.bindingEpoch !== state.account.bindingEpoch ||
      last.accountIdentity !== state.account.identity || last.pluginIdentity !== state.plugin.identity ||
      !Number.isFinite(last.at) || last.at > now ||
      last.at < Math.max(state.account.verifiedAt ?? Infinity, state.plugin.verifiedAt ?? Infinity) ||
      last.at >= Math.min(state.account.expiresAt ?? -Infinity, state.plugin.expiresAt ?? -Infinity))
    missing.push(`${t('Last test')}: ${t('Current verification test required')}`);
  return missing;
}

/** Only a native result may mark a check successful; connected tunnels alone never do. */
export function updateSecondarySetupRuntime(
  wizard: HTMLElement, state: SlotRuntimeState | null, terminal?: { action: RuntimeAction; ok: boolean; error?: string | null }, busy = false
): void {
  const slot = Number(wizard.dataset.slotWizard);
  if (slot !== 2 && slot !== 3) return;
  if (state && (state.slot !== slot || state.setupProfileId !== wizard.dataset.setupProfileId)) return;
  const set = (name: string, value: string): void => {
    const target = wizard.querySelector<HTMLElement>(`[data-slot-runtime-${name}]`);
    if (target && target.textContent !== value) target.textContent = value;
  };
  const statuses = surfaces.map(surface => {
    const status = state?.tunnels[surface];
    const label = surface === 'core' ? 'Core' : surface === 'plugins' ? 'Plugins' : 'Desktop';
    const summary = `${label}: ${status ? runtimeLabel(status.state) : t('Unavailable')}`;
    // Authentication failures carry the actionable fix. Keep it as a separate
    // wrapped line rather than collapsing the full message into a clipped status.
    return status?.detail ? `${summary}\n${t(status.detail)}` : summary;
  });
  set('tunnels', statuses.join('\n\n'));
  set('account', `${t('Account')}: ${state ? runtimeLabel(state.account.state) : t('Unavailable')}`);
  set('plugin', `${t('Plugin')}: ${state ? runtimeLabel(state.plugin.state) : t('Unavailable')}`);
  set('last-test', state?.lastTest ?
    `${t('Last test')}: ${state.lastTest.ok ? t('Passed') : t('Failed')}${state.lastTest.detail ? ` · ${state.lastTest.detail}` : ''}` :
    `${t('Last test')}: ${t('Not verified')}`);
  const missing: string[] = [];
  if (!state) missing.push(t('Slot runtime unavailable'));
  else {
    for (const surface of surfaces) if (state.tunnels[surface].state !== 'connected')
      missing.push(`${surface === 'core' ? 'Core' : surface === 'plugins' ? 'Plugins' : 'Desktop'}: ${runtimeLabel(state.tunnels[surface].state)}`);
    missing.push(...slotVerificationProblems(state));
  }
  // A refused native test must not leave a stale previous success painted green.
  if (terminal?.action === 'test' && !terminal.ok)
    missing.push(`${t('Last test')}: ${terminal.error ? t(terminal.error) : t('Failed')}`);
  const ready = missing.length === 0;
  wizard.dataset.slotRuntimeReady = String(ready);
  set('ready', ready ? t('Ready') : `${t('Not verified')}: ${missing.join(' · ')}`);
  for (const [step, done] of [['connect', surfaces.every(surface => state?.tunnels[surface].state === 'connected')],
    ['chatgpt', state ? slotVerificationProblems(state).length === 0 : false],
    ['ready', ready]] as const) {
    const button = wizard.querySelector<HTMLElement>(`[data-rail-step="${step}"]`);
    const marker = button?.closest('li');
    marker?.classList.toggle('is-done', done);
  }
  const isMoving = !!state && surfaces.some(surface => ['starting', 'stopping'].includes(state.tunnels[surface].state));
  const enabled = wizard.dataset.slotEnabled === 'true';
  const activate = wizard.querySelector<HTMLButtonElement>('[data-slot-wizard-enable]');
  if (activate) { activate.hidden = enabled; activate.disabled = busy || isMoving; }
  for (const button of wizard.querySelectorAll<HTMLButtonElement>('[data-slot-runtime-action]')) {
    const action = button.dataset.slotRuntimeAction;
    // An absent initial observation cannot lock out the very Connect/Test
    // actions that establish it. Main still authorizes every native click.
    button.disabled = busy || isMoving || (action === 'connect' && !enabled) || (action === 'connect' && !!state &&
      surfaces.every(surface => state.tunnels[surface].state === 'connected'));
  }
  if (terminal) set('result', terminal.ok ? `${runtimeLabel(terminal.action)}: ${t('Completed')}` :
    `${runtimeLabel(terminal.action)}: ${terminal.error ? t(terminal.error) : t('Unavailable')}` +
      (terminal.action === 'connect' ? ` · ${t('Slot remains enabled. Review the tunnel states and retry Connect when ready.')}` : ''));
}

export function secondarySlotBrowserStatusText(status: import('../shared/slots.js').SlotBrowserStatus | null): string {
  return status === null ? t('Browser status unavailable') :
    status.state === 'closed' ? t('Browser closed') :
      status.signIn === 'signed-in' ? t(status.visible ? 'Browser open · ChatGPT session detected; account not verified' : 'Browser running in background · ChatGPT session detected; account not verified') :
        status.signIn === 'signed-out' ? t(status.visible ? 'Browser open · ChatGPT not signed in' : 'Browser running in background · ChatGPT not signed in') :
          t(status.visible ? 'Browser open · ChatGPT sign-in not checked' : 'Browser running in background · ChatGPT sign-in not checked');
}

export function updateSecondarySlotBrowserStatus(wizard: HTMLElement, status: import('../shared/slots.js').SlotBrowserStatus | null): void {
  const slot = Number(wizard.dataset.slotWizard);
  if (slot !== 2 && slot !== 3) return;
  const label = secondarySlotBrowserStatusText(status);
  for (const target of wizard.querySelectorAll<HTMLElement>('[data-slot-browser-status]'))
    target.textContent = label;
  for (const button of wizard.querySelectorAll<HTMLButtonElement>('[data-slot-browser-open]')) {
    button.disabled = status === null;
  }
}

type StepName = 'browser' | 'folder' | 'access' | 'tunnel' | 'key' | 'connect' | 'chatgpt' | 'ready';
const ORDER: readonly StepName[] = ['browser', 'folder', 'access', 'tunnel', 'key', 'connect', 'chatgpt', 'ready'];

/** Reuse the canonical #wizard markup and step headings, with no duplicate IDs. */
export function mountSecondarySetupWizard(
  destination: HTMLElement,
  slot: Extract<ChatSlot, 2 | 3>,
  snapshot: SlotsSnapshot,
  parts: {
    browser: HTMLElement;
    tunnel: HTMLElement[];
    key: HTMLElement[];
    plugins: HTMLElement[];
  },
  selectedStep?: string,
  onStepChange?: (step: string) => void
): HTMLElement {
  const source = document.getElementById('wizard');
  if (!source) throw new Error('Setup wizard not found');
  const wrapper = document.createElement('section');
  wrapper.className = 'slot-scoped-wizard';
  wrapper.dataset.slotWizard = String(slot);
  wrapper.dataset.setupProfileId = snapshot.slots[slot].setupProfileId ?? '';
  // The browser partition identity is not the Setup/tunnel profile identity.
  wrapper.dataset.slotProfileId = snapshot.slots[slot].profileId ?? '';
  wrapper.dataset.slotEnabled = String(snapshot.slots[slot].enabled === true);
  const rail = document.querySelector<HTMLElement>('.setup-rail')?.cloneNode(true) as HTMLElement | undefined;
  if (rail) {
    rail.removeAttribute('aria-label');
    rail.setAttribute('aria-label', t('Slot {0}', [slot]));
    wrapper.append(rail);
  }
  const wizard = source.cloneNode(true) as HTMLElement;
  wizard.removeAttribute('id');
  wizard.dataset.ownerSlot = String(slot);
  // A green check inherited from the Slot 1 wizard is NOT a per-slot proof.
  for (const step of wizard.querySelectorAll<HTMLElement>('.step'))
    step.classList.remove('is-done', 'is-current', 'is-open');
  for (const item of rail?.querySelectorAll<HTMLElement>('li') ?? [])
    item.classList.remove('is-done', 'is-current');
  // A clone must not expose legacy handlers or name duplicate form fields.
  for (const element of wizard.querySelectorAll<HTMLElement>('[id]')) element.removeAttribute('id');
  for (const input of wizard.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input,select,textarea')) {
    input.disabled = true;
    input.removeAttribute('name');
  }
  let open: StepName = ORDER.includes(selectedStep as StepName) ? selectedStep as StepName : 'browser';
  const body = (name: StepName): HTMLElement => {
    const step = wizard.querySelector<HTMLElement>(`.step[data-step="${name}"]`)!;
    const panel = step.querySelector<HTMLElement>('.step-body')!;
    panel.replaceChildren();
    return panel;
  };
  const description = (node: HTMLElement, message: string): void => {
    const text = document.createElement('p');
    text.className = 'hint slot-wizard-note';
    text.textContent = t(message);
    node.append(text);
  };
  const browserBody = body('browser');
  browserBody.append(parts.browser);
  const browserStatus = document.createElement('p');
  browserStatus.dataset.slotBrowserStatus = '';
  browserStatus.setAttribute('role', 'status');
  browserBody.append(browserStatus);
  const openBrowser = document.createElement('button');
  openBrowser.type = 'button'; openBrowser.className = 'btn';
  openBrowser.dataset.slotBrowserOpen = String(slot);
  openBrowser.textContent = t('Open Slot {0} browser', [String(slot)]);
  openBrowser.hidden = snapshot.slots[slot].browser !== 'cos';
  browserBody.append(openBrowser);
  description(body('folder'), 'Slot 2/3 use the existing application folder permissions.');
  description(body('access'), 'Slot 2/3 use the existing application access permissions.');
  body('tunnel').append(...parts.tunnel);
  body('key').append(...parts.key);
  const connectionBody = body('connect');
  const connectBrowserStatus = document.createElement('p');
  connectBrowserStatus.dataset.slotBrowserStatus = '';
  connectBrowserStatus.setAttribute('role', 'status');
  connectionBody.append(connectBrowserStatus);
  const connectOpenBrowser = document.createElement('button');
  connectOpenBrowser.type = 'button'; connectOpenBrowser.className = 'btn';
  connectOpenBrowser.dataset.slotBrowserOpen = String(slot);
  connectOpenBrowser.textContent = t('Open Slot {0} browser', [String(slot)]);
  connectOpenBrowser.hidden = snapshot.slots[slot].browser !== 'cos';
  connectionBody.append(connectOpenBrowser);
  const indicator = (target: HTMLElement, name: string): void => {
    const node = document.createElement('p');
    node.dataset[`slotRuntime${name.charAt(0).toUpperCase() + name.slice(1).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())}`] = '';
    node.setAttribute('role', 'status');
    target.append(node);
  };
  indicator(connectionBody, 'tunnels');
  indicator(connectionBody, 'account');
  indicator(connectionBody, 'last-test');
  const controls = document.createElement('div'); controls.className = 'slot-runtime-actions';
  const activate = document.createElement('button'); activate.type = 'button'; activate.className = 'btn btn-solid';
  activate.dataset.slotWizardEnable = String(slot);
  activate.textContent = t('Enable this slot and connect');
  controls.append(activate);
  for (const [action, label] of [['connect', 'Connect this slot'], ['disconnect', 'Disconnect this slot'], ['test', 'Test this slot connection']] as const) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'btn';
    button.dataset.slotRuntimeAction = action;
    // The isolated preload reads this attribute after an isTrusted click.
    button.dataset.slotRuntimeSlot = String(slot);
    button.textContent = t(label);
    button.disabled = true;
    controls.append(button);
  }
  connectionBody.append(controls);
  indicator(connectionBody, 'result');
  const plugins = body('chatgpt');
  indicator(plugins, 'plugin');
  description(plugins, 'Install and test this slot’s plugin in its own ChatGPT account. A Slot 1 test does not verify this slot.');
  plugins.append(...parts.plugins);
  indicator(body('ready'), 'ready');
  const show = (name: StepName): void => {
    open = name;
    onStepChange?.(name);
    for (const step of wizard.querySelectorAll<HTMLElement>('.step[data-step]')) {
      step.hidden = step.dataset.step !== name;
      step.classList.toggle('is-open', step.dataset.step === name);
    }
    for (const button of rail?.querySelectorAll<HTMLButtonElement>('[data-rail-step]') ?? []) {
      if (button.dataset.railStep === name) button.setAttribute('aria-current', 'step');
      else button.removeAttribute('aria-current');
    }
  };
  for (const old of wizard.querySelectorAll<HTMLElement>('.step-nav')) old.remove();
  for (const name of ORDER) {
    const panel = wizard.querySelector<HTMLElement>(`.step[data-step="${name}"] .step-body`)!;
    const nav = document.createElement('div');
    nav.className = 'step-nav';
    for (const [offset, title] of [[-1, 'Back'], [1, 'Next']] as const) {
      const target = ORDER[ORDER.indexOf(name) + offset];
      if (!target) continue;
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'btn';
      button.textContent = t(title);
      button.addEventListener('click', () => show(target));
      nav.append(button);
    }
    panel.append(nav);
  }
  rail?.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-rail-step]');
    if (button && ORDER.includes(button.dataset.railStep as StepName)) show(button.dataset.railStep as StepName);
  });
  wizard.hidden = false;
  wrapper.append(wizard);
  destination.append(wrapper);
  show(open);
  updateSecondarySetupRuntime(wrapper, null);
  return wrapper;
}
