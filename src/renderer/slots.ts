/**
 * Browser slot settings: display/edits only. The isolated preload witnesses a
 * real Save click; main alone validates, confirms natively and persists.
 * Connection observations never establish a ChatGPT account identity.
 */
import type { AppApi } from '../preload/index.js';
import { CHAT_SLOTS, slotAllowsExternalBrowser, type ChatSlot, type SlotConfig, type SlotsSnapshot } from '../shared/slots.js';
import { onLanguageChange, t } from './i18n.js';
import { mountSecondarySetupWizard, secondarySlotBrowserStatusText, updateSecondarySetupRuntime, updateSecondarySlotBrowserStatus, type SlotRuntimeState } from './slot-setup-wizard.js';

type RuntimeReply = { ok: true; data: SlotRuntimeState } | { ok: false; error: string };
type SlotsApi = Pick<AppApi, 'slotsGet'> & {
  slotsRevokeExternal?: AppApi['slotsRevokeExternal'];
  /** Read-only IPC projection. Mutations are exclusively witnessed by preload clicks. */
  slotsRuntimeState?: (slot: ChatSlot) => Promise<RuntimeReply>;
  slotsBrowserStatus?: (slot: 2 | 3) => Promise<{ ok: true; data: import('../shared/slots.js').SlotBrowserStatus } | { ok: false; error: string }>;
};
type Options = { toast(text: string): void; selectedSetupSlot?(slot: ChatSlot): void };

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
};

const labelRow = (title: string, field: HTMLElement): HTMLLabelElement => {
  const label = make('label', 'setting slot-field');
  const span = make('span', 'setting-text');
  const bold = make('b'); bold.textContent = title;
  span.append(bold);
  label.append(span, field);
  return label;
};

const textInput = (key: string, value: string, maxLength: number): HTMLInputElement => {
  const input = make('input'); input.type = 'text'; input.maxLength = maxLength;
  input.dataset.slotField = key; input.value = value;
  input.autocomplete = 'off';
  return input;
};

const numberInput = (key: string, value: number | null, min: number, max: number): HTMLInputElement => {
  const input = make('input'); input.type = 'number';
  input.min = String(min); input.max = String(max); input.step = '1';
  input.dataset.slotField = key; input.value = value === null ? '' : String(value);
  return input;
};

export function initSlots(api: SlotsApi, options: Options): {
  refresh(force?: boolean, paint?: boolean): Promise<void>;
  syncConfigured(slots: SlotsSnapshot['slots'] | undefined): void;
} {
  let snapshot: SlotsSnapshot | null = null;
  let generation = 0;
  // A baseline belongs to the actual mounted control, not to the latest push.
  // A second push cannot turn a previously dirty draft into an apparently clean field.
  const controlBaselines = new WeakMap<Element, string | boolean>();
  const setupDetails = document.getElementById('setupSlotDetails');
  const setupTabs = document.getElementById('setupSlotTabs');
  const setupWizardHome = document.getElementById('setupWizardHome') ?? (() => {
    const home = make('div'); home.id = 'setupWizardHome'; home.hidden = true;
    document.body.append(home); return home;
  })();
  const canonicalWizard = document.getElementById('wizard');
  const canonicalTrack = document.querySelector<HTMLElement>('.setup-track');
  const parkCanonicalWizard = (): void => {
    if (canonicalTrack) setupWizardHome.append(canonicalTrack);
    if (canonicalWizard) setupWizardHome.append(canonicalWizard);
  };
  let selectedSetupSlot: ChatSlot = 1;
  const secondaryWizardSteps = new Map<ChatSlot, string>();
  const setupAccordionOpen = new Map<ChatSlot, boolean>();
  const runtimeStates = new Map<ChatSlot, SlotRuntimeState>();
  const runtimeReadGeneration = new Map<ChatSlot, number>();
  const highestRuntimeGeneration = new Map<ChatSlot, number>();
  const highestRuntimeRevision = new Map<ChatSlot, number>();
  const busyRuntime = new Set<ChatSlot>();
  const expiryTimers = new Map<ChatSlot, ReturnType<typeof setTimeout>>();
  const failedNativeTests = new Map<ChatSlot, number>();
  // An inactive slot's secret operation must not supersede a read in the
  // currently selected tab. Refresh that slot when the CEO selects it again.
  const pendingVaultRefresh = new Set<ChatSlot>();
  const pickerBox = byId<HTMLElement>('newChatSlotChoice');
  const picker = byId<HTMLSelectElement>('newChatSlot');
  const safeSlot = (slot: number): slot is ChatSlot => CHAT_SLOTS.some(candidate => candidate === slot);
  function acceptRuntime(slot: ChatSlot, incoming: SlotRuntimeState): boolean {
    if (!snapshot || !incoming || typeof incoming !== 'object' || !incoming.tunnels ||
        !incoming.tunnels.core || !incoming.tunnels.plugins || !incoming.tunnels.desktop ||
        !incoming.account || !incoming.plugin || incoming.slot !== slot ||
        incoming.setupProfileId !== (snapshot.slots[slot]?.setupProfileId ?? null)) return false;
    const generation = incoming.connectionGeneration;
    if (!Number.isSafeInteger(generation) || generation === null || generation < 1) return false;
    if (!Number.isSafeInteger(incoming.revision) || incoming.revision < 1 ||
        incoming.revision <= (highestRuntimeRevision.get(slot) ?? 0)) return false;
    if (generation < (highestRuntimeGeneration.get(slot) ?? 0)) return false;
    if (generation > (highestRuntimeGeneration.get(slot) ?? 0)) failedNativeTests.delete(slot);
    highestRuntimeGeneration.set(slot, generation);
    highestRuntimeRevision.set(slot, incoming.revision);
    runtimeStates.set(slot, structuredClone(incoming));
    return true;
  }
  function runtimeWizard(slot: ChatSlot): HTMLElement | null {
    if (slot === 1 || selectedSetupSlot !== slot) return null;
    const wizard = setupDetails?.querySelector<HTMLElement>(`[data-slot-wizard="${slot}"]`) ?? null;
    return wizard && wizard.dataset.setupProfileId === (snapshot?.slots[slot]?.setupProfileId ?? '') ? wizard : null;
  }
  function paintRuntime(slot: ChatSlot, terminal?: { action: 'connect' | 'disconnect' | 'test' | 'activate'; ok: boolean; error?: string | null }): void {
    const wizard = runtimeWizard(slot);
    if (snapshot) paintConnectionBadges(snapshot.connections, snapshot.externalConnections);
    const oldTimer = expiryTimers.get(slot);
    if (oldTimer) { clearTimeout(oldTimer); expiryTimers.delete(slot); }
    if (!wizard) return;
    const live = runtimeStates.get(slot) ?? null;
    const generation = live?.connectionGeneration;
    const failed = generation !== null && generation !== undefined && failedNativeTests.get(slot) === generation;
    updateSecondarySetupRuntime(wizard, live, failed && !terminal
      ? { action: 'test', ok: false, error: 'Native verification unavailable' }
      : terminal, busyRuntime.has(slot));
    const now = Date.now();
    const expiry = live ? Math.min(live.account.expiresAt ?? Infinity, live.plugin.expiresAt ?? Infinity) : Infinity;
    if (expiry > now && Number.isFinite(expiry)) {
      const timer = setTimeout(() => paintRuntime(slot), Math.min(2147483647, Math.max(1, expiry - now + 1)));
      // A JSDOM/Vitest timer should not hold the test process alive.
      if (typeof timer === 'object' && 'unref' in timer) timer.unref();
      expiryTimers.set(slot, timer);
    }
  }
  async function refreshRuntime(slot: ChatSlot): Promise<void> {
    if (slot === 1 || !api.slotsRuntimeState) return;
    const generation = (runtimeReadGeneration.get(slot) ?? 0) + 1;
    runtimeReadGeneration.set(slot, generation);
    const profileId = snapshot?.slots[slot]?.setupProfileId ?? null;
    try {
      const reply = await api.slotsRuntimeState(slot);
      if (runtimeReadGeneration.get(slot) !== generation ||
          (snapshot?.slots[slot]?.setupProfileId ?? null) !== profileId) return;
      if (reply.ok && reply.data.slot === slot && reply.data.setupProfileId === profileId) {
        if (!acceptRuntime(slot, reply.data)) return;
      } else runtimeStates.delete(slot);
      paintRuntime(slot);
    } catch { // The runtime may not yet be installed: fail closed, never fall back to Slot 1.
      if (runtimeReadGeneration.get(slot) !== generation) return;
      runtimeStates.delete(slot);
      paintRuntime(slot);
    }
  }
  async function refreshBrowserStatus(slot: ChatSlot): Promise<void> {
    if (slot === 1 || !api.slotsBrowserStatus) return;
    const wizard = runtimeWizard(slot);
    try {
      const reply = await api.slotsBrowserStatus(slot);
      if (wizard && runtimeWizard(slot) === wizard)
        updateSecondarySlotBrowserStatus(wizard, reply.ok ? reply.data : null);
      const selected = document.querySelector<HTMLElement>('.sess.is-sel[data-slot]');
      if (Number(selected?.dataset.slot) === slot)
        byId<HTMLElement>('slotDisconnectedBrowserStatus').textContent = secondarySlotBrowserStatusText(reply.ok ? reply.data : null);
    } catch {
      if (wizard && runtimeWizard(slot) === wizard) updateSecondarySlotBrowserStatus(wizard, null);
      const selected = document.querySelector<HTMLElement>('.sess.is-sel[data-slot]');
      if (Number(selected?.dataset.slot) === slot)
        byId<HTMLElement>('slotDisconnectedBrowserStatus').textContent = secondarySlotBrowserStatusText(null);
    }
  }
  const updatePickerHelp = (): void => {
    const description = picker.selectedOptions[0]?.title || t('Slot {0}', [picker.value]);
    picker.title = description;
    picker.setAttribute('aria-label', `${t('New chat browser slot')} · ${description}`);
  };
  picker.addEventListener('change', updatePickerHelp);

  function syncConfigured(slots: SlotsSnapshot['slots'] | undefined): void {
    const previouslyChosen = Number(picker.value);
    const usable = CHAT_SLOTS.filter(slot => slot === 1 || slots?.[slot]?.enabled === true);
    picker.replaceChildren(...usable.map(slot => {
      const option = make('option'); option.value = String(slot);
      option.textContent = t('Slot {0}', [String(slot)]);
      option.title = t('Slot {0}: {1}', [String(slot), slots?.[slot]?.label || `Slot ${slot}`]);
      return option;
    }));
    pickerBox.hidden = usable.length === 1 || byId<HTMLButtonElement>('newChat').hidden;
    const next = safeSlot(previouslyChosen) && usable.includes(previouslyChosen) ? previouslyChosen : 1;
    picker.value = String(next);
    updatePickerHelp();
    pickerBox.querySelector('span')!.textContent = t('Change slot');
  }

  function buildSlotCard(slot: ChatSlot): HTMLElement {
      if (!snapshot) throw new Error('Slots not loaded');
      const config: SlotConfig = snapshot!.slots[slot];
      const connection = snapshot!.connections[slot];
      const card = make('section', 'slot-settings-card');
      card.dataset.slotCard = String(slot);
      const head = make('div', 'slot-settings-head');
      const name = make('strong'); name.textContent = t('Slot {0}', [String(slot)]);
      const state = make('span', 'slot-connection-state');
      state.dataset.connection = connection.state;
      const observation = connection.state === 'connected' ? connectedLabel(slot)
        : connection.seenAt === null ? t('Connection not verified') : t('Disconnected');
      state.textContent = observation;
      state.setAttribute('role', 'status');
      head.append(name, state);
      const form = make('div', 'slot-settings-fields');
      const external = slot === 1 ? undefined : snapshot.externalConnections?.[slot];
      if (slot !== 1 && slotAllowsExternalBrowser(config)) {
        const externalState = make('span', 'slot-connection-state');
        externalState.dataset.externalConnection = String(slot);
        externalState.dataset.connection = external?.state ?? 'disconnected';
        externalState.textContent = t(external?.state === 'connected' ? 'External browser connected' : 'External browser disconnected');
        externalState.setAttribute('role', 'status');
        head.append(externalState);
      }
      form.append(
        labelRow(t('Slot label'), textInput('label', config.label, 60)),
        labelRow(t('Browser'), (() => {
          const select = make('select'); select.dataset.slotField = 'browser';
          for (const [id, text] of [
            ['cos', t('Built-in browser')], ['chrome', 'Chrome'],
            ['edge', 'Edge'], ['brave', 'Brave'], ['firefox', 'Firefox']
          ] as Array<[string, string]>) {
            const option = make('option'); option.value = id; option.textContent = text; select.append(option);
          }
          select.value = config.browser;
          return select;
        })()),
        labelRow(t('Browser profile / partition'), textInput('profileId', config.profileId ?? '', 128)),
        labelRow(t('Maximum open pages (empty = automatic)'), numberInput('tabsToKeepOpen', config.tabsToKeepOpen, 1, 50)),
        labelRow(t('Close idle pages after minutes (empty = never)'), numberInput('closeIdleTabsMinutes', config.closeIdleTabsMinutes, 1, 1440)),
        labelRow(t('History reads per minute'), numberInput('historyReadBudgetPerMinute', config.historyReadBudgetPerMinute, 1, 120))
      );
      if (slot !== 1) {
        const enabled = make('input'); enabled.type = 'checkbox'; enabled.dataset.slotField = 'enabled';
        enabled.checked = config.enabled === true;
        form.prepend(labelRow(t('Enable this slot (CEO only)'), enabled));
        if (config.browser === 'cos') {
          const allowExternal = make('input'); allowExternal.type = 'checkbox';
          allowExternal.dataset.slotField = 'externalBrowserEnabled';
          allowExternal.checked = config.externalBrowserEnabled === true;
          form.append(labelRow(t('Allow Chrome extension on this slot'), allowExternal));
          const externalHelp = make('p', 'slot-settings-note');
          externalHelp.textContent = t('This pairs a separate Chrome extension profile alongside the built-in browser. Each connection has its own authorization.');
          form.append(externalHelp);
        }
      }
      const save = make('button', 'btn btn-solid'); save.type = 'button';
      save.dataset.slotSave = String(slot);
      save.textContent = t(slot === 1 ? 'Save' : 'Save slot settings');
      const note = make('p', 'slot-settings-note');
      note.textContent = t('A slot is a browser partition, not proof of the signed-in account.') +
        (slot !== 1 && !config.setupProfileId ? ' ' +
          t('Create a Setup profile and select it in Setup → Slot {0} before enabling.', [slot]) : '');
      card.append(head, form, note, save);
      const revokeExternal = api.slotsRevokeExternal;
      if (slotAllowsExternalBrowser(config) && revokeExternal) {
        const revoke = make('button', 'btn'); revoke.type = 'button';
        revoke.textContent = t('Revoke external browser profile');
        revoke.addEventListener('click', async () => {
          revoke.disabled = true;
          try {
            const result = await revokeExternal(slot);
            if (!result.ok) options.toast(result.error || t('External browser could not be disconnected'));
            else { options.toast(t('External browser profile revoked')); void refresh(); }
          } finally { revoke.disabled = false; }
        });
        card.append(revoke);
      }
      return card;
  }
  function render(): void {
    if (!snapshot) return;
    syncConfigured(snapshot.slots);
    // Slot settings belong to the selected Setup tab; no independent Slots page.
    // The full set of cards is built from the same durable snapshot but only the
    // active slot's card is ever mounted for the person to edit.
    syncNotice();
    renderSetup();
  }

  /** Setup binds an EXISTING profile; no browser profile or key is copied. */
  function renderSetup(): void {
    if (!setupDetails || !setupTabs || !snapshot) return;
    // Keep the canonical wizard mounted with its original listeners while the selected slot UI rebuilds.
    parkCanonicalWizard();
    const slot = selectedSetupSlot;
    // Status pushes may rebuild the view but must not restart the selected
    // secondary wizard at its first step.
    const currentSecondaryStep = secondaryWizardSteps.get(slot);
    // Until the shared Setup wizard has slot-scoped persistence and F3's
    // vault admission, never display Slot 1's key/connect actions under the
    // secondary tabs: that could mutate the active global credentials.
    options.selectedSetupSlot?.(slot);
    const choice = snapshot.slots[slot];
    const connection = snapshot.connections[slot];
    const profiles = snapshot.setup?.profiles ?? [];
    const plugins = snapshot.setup?.plugins.filter(plugin => plugin.enabled) ?? [];
    for (const tab of setupTabs.querySelectorAll<HTMLButtonElement>('[data-setup-slot]')) {
      const current = Number(tab.dataset.setupSlot) === slot;
      tab.setAttribute('aria-selected', String(current));
      tab.tabIndex = current ? 0 : -1;
      tab.textContent = t('Slot {0}', [tab.dataset.setupSlot ?? '']);
      tab.setAttribute('aria-controls', 'setupSlotDetails');
    }
    setupDetails.setAttribute('aria-labelledby', 'setupSlotTab' + slot);
    setupDetails.replaceChildren();
    const browserLabel = choice.browser === 'cos' ? t('Built-in browser') : choice.browser === 'firefox'
      ? 'Firefox' : choice.browser === 'edge' ? 'Edge' : choice.browser === 'brave' ? 'Brave' : 'Chrome';
    const summaryProfile = profiles.find(row => row.id === choice.setupProfileId) ??
      (slot === 1 ? profiles[0] : undefined);
    const connectionLabel = connection.state === 'connected' ? connectedLabel(slot)
      : connection.seenAt === null ? t('Connection not verified') : t('Disconnected');
    const accordion = make('details', 'slot-setup-accordion');
    accordion.id = `slotSetupAccordion${slot}`;
    accordion.dataset.slotAccordion = String(slot);
    const accordionHead = make('summary', 'slot-setup-accordion-head');
    accordionHead.setAttribute('aria-controls', `slotSetupContent${slot}`);
    const accordionTitle = make('strong', 'slot-setup-accordion-title');
    accordionTitle.textContent = t('Configuration for Slot {0}', [String(slot)]);
    const accordionSummary = make('span', 'slot-setup-accordion-summary');
    accordionSummary.textContent = `${t('Browser')}: ${browserLabel} · ${t('Setup profile')}: ${summaryProfile?.name ?? '—'} · ${connectionLabel}`;
    accordionHead.append(accordionTitle, accordionSummary);
    const accordionContent = make('div', 'slot-setup-accordion-content');
    accordionContent.id = `slotSetupContent${slot}`;
    accordion.open = setupAccordionOpen.get(slot) ?? false;
    accordionHead.setAttribute('aria-expanded', String(accordion.open));
    accordion.addEventListener('toggle', () => {
      accordionHead.setAttribute('aria-expanded', String(accordion.open));
      setupAccordionOpen.set(slot, accordion.open);
      if (accordion.open) options.selectedSetupSlot?.(slot);
    });
    accordion.append(accordionHead, accordionContent);
    setupDetails.append(accordion);
    if (!snapshot.setup) {
      const unavailable = make('p');
      unavailable.textContent = t('Unavailable');
      accordionContent.append(unavailable, buildSlotCard(slot));
      return;
    }
    const boundProfile = slot === 1
      ? profiles.find(row => row.id === (choice.setupProfileId ?? profiles[0]?.id))
      : profiles.find(row => row.id === choice.setupProfileId && row.id !== profiles[0]?.id &&
        !CHAT_SLOTS.some(other => other !== slot && snapshot!.slots[other].setupProfileId === row.id));
    if (slot !== 1 && !boundProfile && choice.setupProfileId) {
      const warning = make('p', 'slot-setup-warning');
      warning.setAttribute('role', 'alert');
      warning.textContent = t('This slot has an invalid Setup profile binding. Restart to repair it before selecting a profile.');
      const slotCard = buildSlotCard(slot);
      accordionContent.append(warning, slotCard);
      const keyStatus = make('p'); keyStatus.textContent = t('Unavailable');
      const pluginStatus = make('p'); pluginStatus.textContent = t('Unavailable');
      const browserInfo = make('p', 'slot-wizard-browser-summary');
      browserInfo.textContent = `${t('Browser')}: ${browserLabel} · ${t('Setup profile')}: ${t('Unavailable')}`;
      const wizardSection = make('section', 'slot-setup-wizard-section');
      accordionContent.append(wizardSection);
      mountSecondarySetupWizard(wizardSection, slot, snapshot, {
        browser: browserInfo, tunnel: [warning.cloneNode(true) as HTMLElement], key: [keyStatus], plugins: [pluginStatus]
      }, currentSecondaryStep, step => secondaryWizardSteps.set(slot, step));
      paintRuntime(slot); void refreshBrowserStatus(slot); void refreshRuntime(slot);
      return;
    }
    if (slot !== 1 && !boundProfile) {
      // Unbound secondary slots may create a profile or adopt an unowned one.
      const creation = make('div', 'slot-setup-create-first');
      const name = textInput('setupName', '', 80);
      name.dataset.slotSetupName = String(slot);
      name.placeholder = t('Setup profile name');
      const create = make('button', 'btn btn-solid');
      create.type = 'button'; create.dataset.slotSetupCreate = String(slot);
      create.textContent = t('Create profile for Slot {0}', [slot]);
      creation.append(create, labelRow(t('Setup profile name'), name));
      const unowned = profiles.filter(profile => profile.id !== profiles[0]?.id &&
        !CHAT_SLOTS.some(other => snapshot!.slots[other].setupProfileId === profile.id));
      if (unowned.length) {
        const existing = make('div', 'slot-setup-unowned');
        const select = make('select'); select.dataset.slotSetupOrphan = '';
        for (const profile of unowned) {
          const option = make('option'); option.value = profile.id;
          const mask = (id: string) => id ? `${id.slice(0, 8)}…${id.slice(-4)}` : '—';
          option.textContent = `${profile.name} · Core ${mask(profile.tunnelId)} · Desktop ${mask(profile.desktopTunnelId)} · Plugins ${mask(profile.pluginsTunnelId)}`;
          select.append(option);
        }
        const use = make('button', 'btn btn-solid');
        use.type = 'button'; use.dataset.slotSetupAdopt = String(slot);
        use.textContent = t('Use existing Setup profile');
        existing.append(labelRow(t('Existing unassigned Setup profiles'), select), use);
        creation.append(existing);
      }
      const slotCard = buildSlotCard(slot);
      accordionContent.append(creation, slotCard);
      const keyStatus = make('p'); keyStatus.textContent = t('Unavailable');
      const pluginStatus = make('p'); pluginStatus.textContent = t('Unavailable');
      const browserInfo = make('p', 'slot-wizard-browser-summary');
      browserInfo.textContent = `${t('Browser')}: ${browserLabel} · ${t('Setup profile')}: —`;
      const setupInfo = make('p');
      setupInfo.textContent = `${t('Setup profile')}: —`;
      const wizardSection = make('section', 'slot-setup-wizard-section');
      accordionContent.append(wizardSection);
      mountSecondarySetupWizard(wizardSection, slot, snapshot, {
        browser: browserInfo, tunnel: [setupInfo], key: [keyStatus], plugins: [pluginStatus]
      }, currentSecondaryStep, step => secondaryWizardSteps.set(slot, step));
      paintRuntime(slot); void refreshBrowserStatus(slot); void refreshRuntime(slot);
      return;
    }
    const heading = make('strong');
    heading.textContent = t('Slot {0}', [String(slot)]);
    const status = make('p');
    status.dataset.slotConnectionSummary = String(slot);
    status.textContent = connection.state === 'connected'
      ? connectedLabel(slot) : t('Connection not verified');
    status.setAttribute('role', 'status');
    const selector = make('select');
    selector.dataset.slotSetupProfile = '';
    selector.setAttribute('aria-label', t('Setup profile'));
    for (const profile of profiles.filter(profile => slot === 1 || profile.id === boundProfile?.id)) {
      const option = make('option');
      option.value = profile.id;
      option.textContent = profile.name;
      selector.append(option);
    }
    const currentProfile = choice.setupProfileId ?? (slot === 1 ? profiles[0]?.id : undefined);
    if (currentProfile && profiles.some(profile => profile.id === currentProfile))
      selector.value = currentProfile;
    else selector.selectedIndex = -1;
    selector.disabled = slot === 1;
    const fields = make('div', 'slot-settings-fields');
    const profileSelectorRow = labelRow(t('Setup profile'), selector);
    if (slot !== 1) profileSelectorRow.hidden = true;
    fields.append(profileSelectorRow);
    const statusText = make('p');
    const summary = make('div', 'slot-setup-summary');
    const editor = make('div', 'slot-settings-fields');
    const warning = make('p', 'slot-setup-warning');
    warning.setAttribute('role', 'status');
    const tunnels = [
      [t('Core tunnel ID'), 'tunnelId'], [t('Desktop tunnel ID'), 'desktopTunnelId'], [t('Plugins tunnel ID'), 'pluginsTunnelId']
    ] as const;
    const paintProfile = (): void => {
      const profile = profiles.find(row => row.id === selector.value);
      summary.replaceChildren();
      for (const [surface, field] of tunnels) {
        const row = make('div', 'slot-setup-tunnel');
        const name = make('span'); name.textContent = surface;
        const id = make('code');
        id.textContent = profile?.[field] || '—';
        const digest = profile?.tunnelFingerprints?.[field];
        if (digest) {
          const fingerprint = make('small');
          fingerprint.textContent = ` · SHA-256 ${digest}`;
          id.append(fingerprint);
        }
        row.append(name, id); summary.append(row);
      }
      const api = make('p');
      api.textContent = t('API key in secure vault') + ' · ' +
        (profile?.hasApiKey === true ? t('Saved') :
          profile?.hasApiKey === false ? t('Not connected') : t('Unavailable'));
      summary.append(api);
      editor.replaceChildren();
      if (slot !== 1 && profile && profile.id !== profiles[0]?.id) {
        const name = textInput('name', profile.name, 80);
        name.dataset.slotProfileNameEdit = '';
        editor.append(labelRow(t('Setup profile name'), name));
        for (const [surface, field] of tunnels) {
          const input = textInput(field, profile[field], 128);
          input.dataset.slotTunnelField = field;
          input.disabled = choice.enabled === true;
          editor.append(labelRow(surface, input));
        }
        const saveTunnels = make('button', 'btn btn-solid');
        saveTunnels.type = 'button';
        saveTunnels.dataset.slotSetupTunnelsSave = String(slot);
        saveTunnels.textContent = t('Save profile settings');
        editor.append(saveTunnels);
        const hint = make('p');
        hint.dataset.slotTunnelEditWarning = '';
        hint.tabIndex = -1;
        hint.hidden = choice.enabled !== true;
        hint.textContent = choice.enabled === true
          ? t('Saving changed tunnel IDs will reconnect this slot with the updated Setup profile.') : '';
        editor.append(hint);
      }
      const other = CHAT_SLOTS.filter(candidate => candidate !== slot);
      const duplicateProfile = other.some(candidate => snapshot?.slots[candidate].setupProfileId === selector.value);
      const duplicateTunnel = profile && (slot === 1 || choice.enabled === true) && other.some(candidate => {
        const otherConfig = snapshot!.slots[candidate];
        if (candidate !== 1 && otherConfig.enabled !== true) return false;
        const peer = profiles.find(row => row.id === otherConfig.setupProfileId);
        return !!peer && tunnels.some(([, field]) => !!profile[field] &&
          tunnels.some(([, peerField]) => profile[field] === peer[peerField]));
      });
      warning.textContent = duplicateTunnel ? t('Tunnel IDs must be unique across active slots.')
        : duplicateProfile ? t('Setup profile is already assigned to another slot.') : '';
    };
    selector.addEventListener('change', paintProfile);
    const pluginsLabel = make('strong');
    pluginsLabel.textContent = t('Plugins');
    const pluginsBox = make('div', 'slot-setup-plugin-list');
    for (const plugin of plugins) {
      const label = make('label');
      const checkbox = make('input');
      checkbox.type = 'checkbox'; checkbox.dataset.slotPluginId = plugin.id;
      const blockedRemote = slot !== 1 && plugin.remote === true;
      checkbox.checked = !blockedRemote && (choice.allowedPlugins?.includes(plugin.id) ?? slot === 1);
      checkbox.disabled = blockedRemote;
      const name = make('span'); name.textContent = plugin.name;
      label.append(checkbox, name);
      if (blockedRemote) {
        const notice = make('small', 'slot-setup-plugin-blocked');
        notice.dataset.slotRemotePluginBlocked = plugin.id;
        notice.setAttribute('role', 'status');
        notice.textContent = t('Remote plugin blocked for Slots 2 and 3: an independent endpoint per slot is not yet verified.');
        label.append(notice);
      }
      pluginsBox.append(label);
      if (slot !== 1 && boundProfile && !blockedRemote) {
        for (const field of plugin.secretFields ?? []) {
          const credential = make('div', 'slot-setup-plugin-secret');
          credential.dataset.slotPluginSecretRow = '';
          credential.dataset.slotPluginSecretPlugin = plugin.id;
          credential.dataset.slotPluginSecretField = field.key;
          // Only persisted plugin permissions admit credential writes. Do not
          // make a newly checked, unsaved plugin look authorized.
          credential.hidden = !(choice.allowedPlugins?.includes(plugin.id) ?? false);
          const status = make('p', 'slot-setup-key-status');
          status.dataset.slotPluginSecretStatus = '';
          status.setAttribute('role', 'status');
          const presence = field.savedBySlot[slot];
          status.textContent = (field.label || field.key) + ' · ' +
            t(presence === true ? 'Saved' : presence === false ? 'Not connected' : 'Unavailable');
          const secret = make('input');
          secret.type = 'password'; secret.autocomplete = 'new-password'; secret.maxLength = 16384;
          secret.dataset.slotPluginSecretInput = '';
          secret.placeholder = t('Plugin secret');
          const saveSecret = make('button', 'btn btn-solid');
          saveSecret.type = 'button'; saveSecret.dataset.slotPluginSecretSave = '';
          saveSecret.textContent = t('Save plugin secret for this slot');
          const removeSecret = make('button', 'btn btn-solid');
          removeSecret.type = 'button'; removeSecret.dataset.slotPluginSecretRemove = '';
          removeSecret.textContent = t('Remove plugin secret for this slot');
          secret.disabled = saveSecret.disabled = removeSecret.disabled = presence === null;
          credential.append(status, labelRow(field.label || field.key, secret), saveSecret, removeSecret);
          pluginsBox.append(credential);
        }
      }
    }
    if (!plugins.length) {
      const empty = make('p'); empty.textContent = t('No enabled plugins.');
      pluginsBox.append(empty);
    }
    const save = make('button', 'btn btn-solid');
    save.type = 'button';
    save.dataset.slotSetupSave = String(slot);
    save.textContent = t(slot === 1 ? 'Apply plugin access' : 'Save Setup profile and plugins');
    save.disabled = !profiles.length;
    statusText.textContent = slot === 1
      ? t('Slot 1 uses the active Setup profile.') : boundProfile?.name ?? '';
    accordionContent.append(heading, status, fields, statusText, summary, editor, warning);
    const slotCard = buildSlotCard(slot);
    paintProfile();
    if (slot === 2 || slot === 3) {
      const keyArea = make('div', 'slot-settings-fields slot-setup-key');
      const keyStatus = make('p', 'slot-setup-key-status');
      keyStatus.dataset.slotSetupKeyStatus = String(slot);
      keyStatus.setAttribute('role', 'status');
      keyStatus.textContent = t('API key in secure vault') + ' · ' +
        (boundProfile?.hasApiKey === true ? t('Saved') :
          boundProfile?.hasApiKey === false ? t('Not connected') : t('Unavailable'));
      const secret = make('input');
      secret.type = 'password'; secret.maxLength = 500; secret.autocomplete = 'new-password';
      secret.dataset.slotSetupKeyInput = '';
      secret.placeholder = t('API key');
      const saveKey = make('button', 'btn btn-solid');
      saveKey.type = 'button'; saveKey.dataset.slotSetupKeySave = '';
      saveKey.textContent = t('Save API key for this slot');
      const clearKey = make('button', 'btn btn-solid');
      clearKey.type = 'button'; clearKey.dataset.slotSetupKeyRemove = '';
      clearKey.textContent = t('Remove API key for this slot');
      const unavailable = boundProfile?.hasApiKey === null;
      secret.disabled = saveKey.disabled = clearKey.disabled = unavailable;
      keyArea.append(keyStatus, labelRow(t('API key'), secret), saveKey, clearKey);
      accordionContent.append(keyArea, pluginsLabel, pluginsBox, save, slotCard);
      const browserInfo = make('p', 'slot-wizard-browser-summary');
      browserInfo.textContent = `${t('Browser')}: ${browserLabel} · ${t('Setup profile')}: ${boundProfile?.name ?? '—'}`;
      const keyInfo = keyStatus.cloneNode(true) as HTMLElement;
      const pluginInfo = make('p');
      pluginInfo.textContent = plugins.length ? plugins.map(plugin => plugin.name).join(' · ') : t('No enabled plugins.');
      const wizardSection = make('section', 'slot-setup-wizard-section');
      accordionContent.append(wizardSection);
      mountSecondarySetupWizard(wizardSection, slot, snapshot, {
        browser: browserInfo,
        tunnel: [summary.cloneNode(true) as HTMLElement],
        key: [keyInfo],
        plugins: [pluginInfo]
      }, currentSecondaryStep, step => secondaryWizardSteps.set(slot, step));
      paintRuntime(slot);
      void refreshBrowserStatus(slot);
      void refreshRuntime(slot);
    } else {
      accordionContent.append(pluginsLabel, pluginsBox, save, slotCard);
      const wizardSection = make('section', 'slot-setup-wizard-section');
      accordionContent.append(wizardSection);
      const wizardFrame = make('div', 'slot-scoped-wizard');
      wizardSection.append(wizardFrame);
      if (canonicalTrack) wizardFrame.append(canonicalTrack);
      if (canonicalWizard) wizardFrame.append(canonicalWizard);
    }
  }

  setupTabs?.addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-setup-slot]');
    const slot = Number(button?.dataset.setupSlot);
    if (!safeSlot(slot)) return;
    selectedSetupSlot = slot;
    renderSetup();
    setupTabs.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
    if (pendingVaultRefresh.delete(slot)) void refresh();
  });
  setupTabs?.addEventListener('keydown', event => {
    const tab = (event.target as Element).closest<HTMLButtonElement>('[data-setup-slot]');
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const at = Number(tab.dataset.setupSlot);
    selectedSetupSlot = event.key === 'Home' ? 1 : event.key === 'End' ? 3 :
      event.key === 'ArrowLeft' ? (at === 1 ? 3 : at - 1) as ChatSlot :
        (at === 3 ? 1 : at + 1) as ChatSlot;
    renderSetup();
    setupTabs.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
    if (pendingVaultRefresh.delete(selectedSetupSlot)) void refresh();
  });
  // The preload forwards a non-secret main-owned push; a push from another slot
  // cannot repaint the selected wizard or validate its account/plugin.
  // Visual busy state only. The preload independently requires isTrusted and
  // performs the actual authenticated IPC invocation.
  document.addEventListener('click', event => {
    if (!event.isTrusted) return;
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>(
      '#setupSlotDetails [data-slot-runtime-action], #setupSlotDetails [data-slot-wizard-enable]');
    if (!button) return; // preload may already have disabled it in the capture phase
    const slot = Number(button.dataset.slotRuntimeSlot ?? button.dataset.slotWizardEnable);
    if (!safeSlot(slot) || slot === 1 || !runtimeWizard(slot)) return;
    busyRuntime.add(slot);
    paintRuntime(slot);
  });
  const onRuntimeChanged = (event: Event): void => {
    const detail = (event as CustomEvent<{ slot: number; state: SlotRuntimeState }>).detail;
    if (!detail || !safeSlot(detail.slot) || detail.slot === 1 ||
        detail.state?.slot !== detail.slot ||
        detail.state.setupProfileId !== (snapshot?.slots[detail.slot]?.setupProfileId ?? null)) return;
    const oldAccountState = runtimeStates.get(detail.slot)?.account.state;
    if (!acceptRuntime(detail.slot, detail.state)) return;
    runtimeReadGeneration.set(detail.slot, (runtimeReadGeneration.get(detail.slot) ?? 0) + 1);
    paintRuntime(detail.slot);
    if (runtimeStates.get(detail.slot)?.account.state !== oldAccountState)
      void refreshBrowserStatus(detail.slot);
  };
  // The written contract names slot-runtime:changed; Steve's current isolated
  // preload forwards slots:runtime-changed. Both carry the same native projection.
  document.addEventListener('slot-runtime:changed', onRuntimeChanged);
  document.addEventListener('slots:runtime-changed', onRuntimeChanged);
  document.addEventListener('slots:runtime-result', event => {
    const detail = (event as CustomEvent<{
      slot: number; action: 'connect' | 'disconnect' | 'test'; ok: boolean;
      error?: string | null; state?: SlotRuntimeState
    }>).detail;
    if (!detail || !safeSlot(detail.slot) || detail.slot === 1 ||
        !['connect', 'disconnect', 'test'].includes(detail.action)) return;
    busyRuntime.delete(detail.slot);
    if (detail.state) {
      if (!acceptRuntime(detail.slot, detail.state)) {
        // Even a successful native operation may finish after a new generation
        // took ownership. Never display that obsolete result as Completed.
        paintRuntime(detail.slot, { action: detail.action, ok: false,
          error: 'Outdated slot result ignored' });
        return;
      }
      runtimeReadGeneration.set(detail.slot, (runtimeReadGeneration.get(detail.slot) ?? 0) + 1);
    }
    if (detail.action === 'test') {
      const currentGeneration = runtimeStates.get(detail.slot)?.connectionGeneration;
      if (!detail.ok && currentGeneration !== null && currentGeneration !== undefined)
        failedNativeTests.set(detail.slot, currentGeneration);
      if (detail.ok && detail.state && detail.state.connectionGeneration === currentGeneration &&
          detail.state.lastTest?.ok === true)
        failedNativeTests.delete(detail.slot);
    }
    paintRuntime(detail.slot, detail);
    if (!detail.state) {
      // A failed Connect may still have enabled the slot and brought up only
      // some tunnels. Read the real per-slot state so Connect remains retryable.
      void refreshRuntime(detail.slot).finally(() => paintRuntime(detail.slot as ChatSlot, detail));
    }
  });
  document.addEventListener('slots:activate-connect-result', event => {
    const detail = (event as CustomEvent<{ slot: number; ok: boolean; error?: string | null }>).detail;
    if (!detail || !safeSlot(detail.slot) || detail.slot === 1) return;
    busyRuntime.delete(detail.slot);
    paintRuntime(detail.slot, { action: 'activate', ok: detail.ok, error: detail.error });
  });
  document.addEventListener('slots:browser-changed', event => {
    const detail = (event as CustomEvent<{ slot: number; state: import('../shared/slots.js').SlotBrowserStatus }>).detail;
    if (!detail || !safeSlot(detail.slot) || detail.slot === 1) return;
    if (selectedSetupSlot === detail.slot) {
      const wizard = runtimeWizard(detail.slot);
      if (wizard) updateSecondarySlotBrowserStatus(wizard, detail.state);
    }
    const selected = document.querySelector<HTMLElement>('.sess.is-sel[data-slot]');
    if (Number(selected?.dataset.slot) === detail.slot)
      byId<HTMLElement>('slotDisconnectedBrowserStatus').textContent = secondarySlotBrowserStatusText(detail.state);
  });
  document.addEventListener('slots:browser-open-result', event => {
    const detail = (event as CustomEvent<{ slot: number; ok: boolean; error?: string | null }>).detail;
    if (!detail || !safeSlot(detail.slot) || detail.slot === 1) return;
    if (!detail.ok) options.toast(detail.error || t('Slot browser could not be opened.'));
    void refreshBrowserStatus(detail.slot);
  });
  function syncNotice(): void {
    const notice = byId<HTMLElement>('slotDisconnectedNotice');
    const selected = document.querySelector<HTMLElement>('.sess.is-sel[data-slot]');
    const slot = Number(selected?.dataset.slot);
    const valid = safeSlot(slot) && slot !== 1 && snapshot?.slots[slot]?.enabled === true &&
      snapshot.connections[slot]?.state !== 'connected';
    notice.hidden = !valid;
    const openBrowser = notice.querySelector<HTMLButtonElement>('[data-slot-browser-open]');
    if (openBrowser) {
      openBrowser.dataset.slotBrowserOpen = valid ? String(slot) : '';
      if (valid) openBrowser.textContent = t('Open Slot {0} browser', [String(slot)]);
      openBrowser.hidden = !valid || snapshot?.slots[slot]?.browser !== 'cos';
      openBrowser.disabled = !valid || snapshot?.slots[slot]?.browser !== 'cos';
    }
    if (valid) byId<HTMLElement>('slotDisconnectedText').textContent =
      t('Slot {0} is not connected. The chat will stay in its assigned slot.', [String(slot)]);
    byId<HTMLButtonElement>('openSlotsSettings').textContent = t('Open Slots settings');
    byId<HTMLElement>('slotDisconnectedBrowserStatus').textContent = valid ? t('Browser status unavailable') : '';
    if (valid) void refreshBrowserStatus(slot as ChatSlot);
  }

  function paintConnectionBadges(connections: SlotsSnapshot['connections'], externalConnections?: SlotsSnapshot['externalConnections']): void {
    for (const summary of setupDetails?.querySelectorAll<HTMLElement>('[data-slot-connection-summary]') ?? []) {
      const slot = Number(summary.dataset.slotConnectionSummary);
      if (!safeSlot(slot)) continue;
      summary.textContent = connections[slot].state === 'connected' ? connectedLabel(slot) :
        connections[slot].seenAt === null ? t('Connection not verified') : t('Disconnected');
    }
    for (const badge of setupDetails?.querySelectorAll<HTMLElement>('[data-slot-card] .slot-connection-state') ?? []) {
      if (badge.dataset.externalConnection) {
        const external = externalConnections?.[Number(badge.dataset.externalConnection) as 2 | 3];
        const label = t(external?.state === 'connected' ? 'External browser connected' : 'External browser disconnected');
        badge.dataset.connection = external?.state ?? 'disconnected';
        badge.textContent = label;
        continue;
      }
      const slot = Number(badge.closest<HTMLElement>('[data-slot-card]')?.dataset.slotCard);
      if (!safeSlot(slot)) continue;
      const connection = connections[slot];
      const label = connection.state === 'connected' ? connectedLabel(slot) :
        connection.seenAt === null ? t('Connection not verified') : t('Disconnected');
      if (badge.dataset.connection !== connection.state) badge.dataset.connection = connection.state;
      if (badge.textContent !== label) badge.textContent = label;
    }
  }

  function connectedLabel(slot: ChatSlot): string {
    return slot !== 1 && runtimeStates.get(slot)?.account.state === 'verified'
      ? t('Connected (account verified)') : t('Connected (account not verified)');
  }

  function reconcileControls(previous: SlotsSnapshot, next: SlotsSnapshot): void {
    const slot = selectedSetupSlot;
    const before = previous.slots[slot];
    const after = next.slots[slot];
    if (slot !== 1) {
      const tunnelEditingBlocked = after.enabled === true;
      const tunnelInputs = [...(setupDetails?.querySelectorAll<HTMLInputElement>('[data-slot-tunnel-field]') ?? [])];
      const tunnelWarning = setupDetails?.querySelector<HTMLElement>('[data-slot-tunnel-edit-warning]');
      const focusedTunnel = tunnelInputs.find(input => input === document.activeElement);
      const warningHadFocus = tunnelWarning === document.activeElement;
      if (tunnelWarning) {
        tunnelWarning.hidden = !tunnelEditingBlocked;
        tunnelWarning.textContent = tunnelEditingBlocked
          ? t('Saving changed tunnel IDs will reconnect this slot with the updated Setup profile.') : '';
      }
      for (const input of tunnelInputs) input.disabled = tunnelEditingBlocked;
      if (tunnelEditingBlocked && focusedTunnel) tunnelWarning?.focus();
      else if (!tunnelEditingBlocked && warningHadFocus) tunnelInputs[0]?.focus();
      const profile = next.setup?.profiles.find(row => row.id === after.setupProfileId);
      const presence = profile?.hasApiKey ?? null;
      const keyStatus = setupDetails?.querySelector<HTMLElement>('[data-slot-setup-key-status]');
      if (keyStatus) keyStatus.textContent = t('API key in secure vault') + ' · ' +
        t(presence === true ? 'Saved' : presence === false ? 'Not connected' : 'Unavailable');
      for (const control of setupDetails?.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
        '[data-slot-setup-key-input], [data-slot-setup-key-save], [data-slot-setup-key-remove]') ?? [])
        control.disabled = presence === null ||
          (control.tagName === 'BUTTON' &&
            control.closest<HTMLElement>('.slot-setup-key')?.dataset.slotVaultBusy === 'true');
      for (const row of setupDetails?.querySelectorAll<HTMLElement>('[data-slot-plugin-secret-row]') ?? []) {
        const plugin = next.setup?.plugins.find(item => item.id === row.dataset.slotPluginSecretPlugin);
        row.hidden = plugin?.remote === true ||
          !(after.allowedPlugins?.includes(row.dataset.slotPluginSecretPlugin ?? '') ?? false);
        const field = plugin?.secretFields?.find(item => item.key === row.dataset.slotPluginSecretField);
        const status = field?.savedBySlot[slot];
        const label = field?.label ?? row.dataset.slotPluginSecretField ?? '';
        const indicator = row.querySelector<HTMLElement>('[data-slot-plugin-secret-status]');
        if (indicator) indicator.textContent = label + ' · ' +
          t(status === true ? 'Saved' : status === false ? 'Not connected' : 'Unavailable');
        for (const control of row.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
          '[data-slot-plugin-secret-input], [data-slot-plugin-secret-save], [data-slot-plugin-secret-remove]'))
          control.disabled = status == null ||
            (control.tagName === 'BUTTON' && row.dataset.slotVaultBusy === 'true');
      }
    }
    const values: Record<string, string | boolean> = {
      label: after.label, browser: after.browser, profileId: after.profileId ?? '',
      externalBrowserEnabled: after.externalBrowserEnabled === true,
      enabled: after.enabled === true, tabsToKeepOpen: after.tabsToKeepOpen === null ? '' : String(after.tabsToKeepOpen),
      closeIdleTabsMinutes: after.closeIdleTabsMinutes === null ? '' : String(after.closeIdleTabsMinutes),
      historyReadBudgetPerMinute: after.historyReadBudgetPerMinute === null ? '' : String(after.historyReadBudgetPerMinute)
    };
    const old: Record<string, string | boolean> = {
      label: before.label, browser: before.browser, profileId: before.profileId ?? '',
      externalBrowserEnabled: before.externalBrowserEnabled === true,
      enabled: before.enabled === true, tabsToKeepOpen: before.tabsToKeepOpen === null ? '' : String(before.tabsToKeepOpen),
      closeIdleTabsMinutes: before.closeIdleTabsMinutes === null ? '' : String(before.closeIdleTabsMinutes),
      historyReadBudgetPerMinute: before.historyReadBudgetPerMinute === null ? '' : String(before.historyReadBudgetPerMinute)
    };
    for (const input of setupDetails?.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-slot-card] [data-slot-field]') ?? []) {
      const key = input.dataset.slotField!;
      const nextValue = values[key];
      if (nextValue === undefined) continue;
      const baseline = controlBaselines.get(input) ?? old[key];
      const actual = input.tagName === 'INPUT' && input.type === 'checkbox' ? input.checked : input.value;
      if (actual !== baseline && actual !== nextValue) continue;
      if (input.tagName === 'INPUT' && input.type === 'checkbox') input.checked = Boolean(nextValue);
      else input.value = String(nextValue);
      controlBaselines.set(input, nextValue);
    }
    const profile = next.setup?.profiles.find(row => row.id === after.setupProfileId);
    const oldProfile = previous.setup?.profiles.find(row => row.id === before.setupProfileId);
    if (profile && oldProfile) {
      for (const input of setupDetails?.querySelectorAll<HTMLInputElement>('[data-slot-profile-name-edit], [data-slot-tunnel-field]') ?? []) {
        const key = input.dataset.slotProfileNameEdit !== undefined ? 'name' : input.dataset.slotTunnelField!;
        const value = String(profile[key as keyof typeof profile] ?? '');
        const baseline = controlBaselines.get(input) ?? String(oldProfile[key as keyof typeof oldProfile] ?? '');
        if (input.value !== baseline && input.value !== value) continue;
        input.value = value;
        controlBaselines.set(input, value);
      }
    }
    for (const input of setupDetails?.querySelectorAll<HTMLInputElement>('[data-slot-plugin-id]') ?? []) {
      const plugin = next.setup?.plugins.find(item => item.id === input.dataset.slotPluginId);
      if (slot !== 1 && plugin?.remote === true) {
        input.checked = false; input.disabled = true; controlBaselines.set(input, false);
        continue;
      }
      const value = after.allowedPlugins?.includes(input.dataset.slotPluginId!) ?? slot === 1;
      const baseline = controlBaselines.get(input) ?? (before.allowedPlugins?.includes(input.dataset.slotPluginId!) ?? slot === 1);
      if (input.checked !== baseline && input.checked !== value) continue;
      input.checked = value;
      controlBaselines.set(input, value);
    }
    const wizard = runtimeWizard(slot);
    if (wizard) {
      wizard.dataset.slotEnabled = String(after.enabled === true);
      for (const button of wizard.querySelectorAll<HTMLButtonElement>('[data-slot-browser-open]'))
        button.hidden = after.browser !== 'cos';
      paintRuntime(slot);
    }
  }

  async function refresh(force = false, paint = true): Promise<void> {
    void force;
    const current = ++generation;
    const response = await api.slotsGet();
    if (current !== generation) return;
    if (!response.ok) { options.toast(response.error); return; }
    const previous = snapshot;
    const next = structuredClone(response.data);
    snapshot = next;
    if (!paint) return; // An older result for another Setup tab must not repaint this one.
    if (!previous) { render(); return; }
    syncConfigured(next.slots);
    syncNotice();
    paintConnectionBadges(next.connections, next.externalConnections);
    const selected = selectedSetupSlot;
    const structural = previous.slots[selected].setupProfileId !== next.slots[selected].setupProfileId ||
      Boolean(previous.setup) !== Boolean(next.setup) ||
      (previous.setup?.profiles.length ?? 0) !== (next.setup?.profiles.length ?? 0);
    if (structural) { renderSetup(); return; }
    reconcileControls(previous, next);
  }

  document.addEventListener('slots:update-result', event => {
    const detail = (event as CustomEvent<{ ok: boolean; error: string | null }>).detail;
    if (!detail?.ok) options.toast(detail?.error || t('Slot settings were not saved.'));
    else { options.toast(t('Slot settings saved.')); void refresh(); }
  });
  document.addEventListener('slots:setup-result', event => {
    const detail = (event as CustomEvent<{ ok: boolean; error: string | null; slot?: ChatSlot }>).detail;
    if (!detail?.ok) options.toast(detail?.error || t('Slot settings were not saved.'));
    else {
      options.toast(t('Slot settings saved.')); void refresh();
    }
  });
  document.addEventListener('slots:profile-result', event => {
    const detail = (event as CustomEvent<{ ok: boolean; error: string | null;
      profileId?: string; action?: string; slot?: ChatSlot }>).detail;
    if (!detail || typeof detail.slot !== 'number' || !safeSlot(detail.slot)) return;
    // An older request can finish after the CEO switched tabs. Refresh the
    // snapshot but do not repaint or destroy unsaved edits in the other slot.
    if (detail.slot !== selectedSetupSlot) { if (detail.ok) void refresh(false, false); return; }
    if (!detail.ok) options.toast(detail.error || t('Slot settings could not be saved.'));
    else {
      options.toast(detail.action === 'create' ? t('Setup profile created and assigned to this slot.') :
        detail.action === 'adopt' ? t('Existing Setup profile assigned to this slot.') : t('Setup profile settings saved.'));
      void refresh(true);
    }
  });
  document.addEventListener('slots:setup-key-result', event => {
    const result = (event as CustomEvent<{slot:ChatSlot;profileId:string;ok:boolean;saved:boolean|null;error:string|null}>).detail;
    if (!result || !safeSlot(result.slot)) return;
    if (snapshot?.slots[result.slot]?.setupProfileId !== result.profileId) return;
    if (!result.ok) { if (selectedSetupSlot === result.slot) options.toast(t(result.error ?? 'Slot Setup unavailable')); return; }
    if (result.slot !== selectedSetupSlot) { pendingVaultRefresh.add(result.slot); return; }
    options.toast(t(result.saved ? 'API key stored' : 'API key removed'));
    void refresh();
  });
  document.addEventListener('slots:plugin-secret-result', event => {
    const result=(event as CustomEvent<{slot:ChatSlot;profileId:string;pluginId:string;field:string;
      ok:boolean;saved:boolean|null;error:string|null}>).detail;
    if(!result||!safeSlot(result.slot) ||
      snapshot?.slots[result.slot]?.setupProfileId !== result.profileId)return;
    if(!result.ok){if(selectedSetupSlot===result.slot)options.toast(t(result.error??'Slot Setup unavailable'));return;}
    if(result.slot!==selectedSetupSlot){pendingVaultRefresh.add(result.slot);return;}
    options.toast(t(result.saved?'Plugin secret stored':'Plugin secret removed'));
    void refresh();
  });
  document.addEventListener('slots:new-chat-result', event => {
    const detail = (event as CustomEvent<{ ok: boolean; slot: number; error?: string | null }>).detail;
    if (!detail?.ok) options.toast(detail?.error || t('Slot selection cancelled.'));
    picker.value = detail?.ok && safeSlot(detail.slot) ? String(detail.slot) : '1';
    updatePickerHelp();
  });
  document.addEventListener('slots:new-chat-consumed', event => {
    const detail = (event as CustomEvent<{ slot?: number }>).detail;
    if (!detail || typeof detail.slot !== 'number' || !safeSlot(detail.slot) || picker.value !== String(detail.slot)) return;
    picker.value = '1';
    updatePickerHelp();
  });
  document.addEventListener('slots:move-result', event => {
    const detail = (event as CustomEvent<{ ok: boolean; error: string | null; migration?: boolean }>).detail;
    if (!detail?.ok) options.toast(detail?.error || t('Chat stayed in its original slot.'));
    else { options.toast(t(detail.migration
      ? 'Chat migration started; the original stays until the destination resume is confirmed.'
      : 'Chat slot updated.')); void refresh(); }
  });
  window.addEventListener('jarvis:selection', () => { syncNotice(); void refresh(); });
  onLanguageChange(() => {
    if (!setupDetails?.contains(document.activeElement)) render();
    else syncConfigured(snapshot?.slots);
  });
  return { refresh, syncConfigured };
}
