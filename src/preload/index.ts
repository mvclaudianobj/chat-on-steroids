import type { MarksModuleAction, MarksModuleState } from '../shared/modules.js';
import { isMarksAgentLoginEvent, type MarksAgentAction, type MarksAgentLoginEvent, type MarksAgentStatus } from '../shared/marks-agent.js';
import type { ChatGroup, ChatGroupsState } from '../shared/chat-groups.js';
import type { DesktopAskPending } from '../shared/desktop-ask.js';
import type { WorkspaceTerminalEvent, WorkspaceTerminalInfo } from '../shared/workspace-terminal.js';
import type { ApprovalCardView } from '../shared/approval-wait.js';
import type { ApprovalRereadResult } from '../main/approval-reread.js';
import type { ApprovalBlanketGrant } from '../main/approval-blanket.js';
import type { NetworkVncStatus, NetworkVncSettingsPatch, NetworkVncConnectRequest, NetworkVncDisconnectRequest, NetworkVncStartRequest, NetworkVncCell, NetworkVncBulkStartRequest, NetworkVncTakeoverRequest } from '../shared/network-vnc.js';
import type { DictationEvent } from '../shared/dictation.js';
import type { ChatModelCatalog } from '../shared/chat-models.js';
import type { GoalModel } from '../shared/goal-reasoning.js';
import type { TaskProgress } from '../shared/task-progress.js';
import type { BrowserPreferences } from '../shared/browser-preferences.js';
import type { SessionControlsView } from '../main/bridge.js';
import type { UnfinishedResumeRow } from '../shared/unfinished-resume.js';
import type { InputAttachment } from '../shared/input.js';
import type { UsageOverview } from '../shared/usage.js';
import type { ProviderUsage } from '../shared/provider-usage.js';
import type { InputArgs, InputEntry } from '../main/session/input.js';
import type { ChatgptProjectChoice, LocalProject, ProjectColor, RelatedFolderView } from '../shared/projects.js';
import type { ProjectDirectoryListing, ProjectFileMutationResult, ProjectFilePreview, ProjectFileSaveResult, ProjectFilesChanged } from '../shared/project-files.js';
import type { CheckpointRestoreResult, ProjectGitChanged, ProjectGitDiff, ProjectGitSnapshot, TurnCheckpointRestoreResult } from '../shared/project-git.js';
import type { PetLibraryState, PetOverlayControlState, PetRuntimeAsset } from '../shared/pets.js';
import type { SkillSummary, ManagedSkill, GitHubSkillUpdateCheck, SkillLibrary, SkillsDraftScope } from '../shared/skills.js';
import type { MarksAgencyCatalog } from '../shared/marks-agency-agents.js';
import type { RunningToolActivity, SessionChange, SessionSearchReply, SessionSearchLocation, SessionBookmark, ChatEdits, ToolEditReview } from '../shared/session.js';
import type { TurnTrace } from '../shared/turn-trace.js';
import type { AgentOutputEvent, RunningExecProcess } from '../shared/background-exec.js';
import type { PluginSnapshot, PluginInstallRequest, PluginConfigPatch, OpenDesignStatus, OpenDesignCli,
  OpenDesignCliPlan, OpenDesignCliResult, OpenDesignCliUndoResult } from '../shared/plugins.js';
import type { LocalPluginsSnapshot } from '../shared/local-plugins.js';
/**
 * The entire renderer-facing API.
 *
 * Each function maps to exactly one named IPC channel. No channel name is ever taken
 * from the caller, so the renderer cannot reach a handler that is not listed here, and
 * ipcRenderer itself is never exposed.
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { TurnFileChange } from '../main/session/turn-changes.js';
import type { AppState, Capabilities, CommitFlow, CompanionDiagnostics, Config, Diagnosis, LogEntry, SettingsBackupChoice } from '../shared/types.js';
import type { ClusterCapacityView, ClusterIdentityView } from '../shared/cluster.js';
import type { SoundCue } from '../shared/sound-cues.js';
import type { CommitState } from '../shared/project-git.js';
import type { ScheduledRun } from '../main/scheduled-runs.js';
import type { ScheduledRunListItem, ScheduleRepeat } from '../shared/schedule.js';
import { BRAIN_IMPORT_ACTIONS } from '../shared/brain-import-actions.js';
import { SESSION_IMPORT_ACTIONS } from '../shared/session-import-actions.js';
import type { BrainImportProgress } from '../shared/brain-import.js';
import type {
  Handoff,
  ImageStorageClearMode,
  ImageStorageClearResult,
  ImageStorageInfo,
  SessionEvent,
  SessionSummary,
  ClearAgentResult,
  WorkerWorktreeCleanupOffer,
  WorkerWorktreeCleanupResult,
  SwarmState,
  TokenPressure
} from '../shared/session.js';

type Reply<T> = { ok: true; data: T } | { ok: false; error: string };

const call = <T>(channel: string, payload?: unknown): Promise<Reply<T>> =>
  ipcRenderer.invoke(channel, payload) as Promise<Reply<T>>;

// Runtime commands are invoked only by the isolated preload after an actual
// click. No generic Slot transport mutation is exposed in AppApi.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('#setupSlotDetails button[data-slot-runtime-action]');
  if (!button || !button.isConnected || button.disabled || button.hidden || button.closest('[hidden]')) return;
  const action = button.dataset.slotRuntimeAction;
  if (action !== 'connect' && action !== 'disconnect' && action !== 'test') return;
  const slot = Number(button.closest<HTMLElement>('[data-slot-card]')?.dataset.slotCard ??
    button.dataset.slotRuntimeSlot);
  if (slot !== 1 && slot !== 2 && slot !== 3) return;
  button.disabled = true;
  void (async () => {
    let detail: { slot: number; action: string; ok: boolean; error: string | null; state: unknown } =
      { slot, action, ok: false, error: 'Slot operation unavailable', state: null };
    try {
      const reply = await ipcRenderer.invoke(`slots:${action}`, { slot }) as Reply<unknown>;
      if (reply?.ok) detail = { ...detail, ok: true, error: null, state: reply.data };
      else if (reply && !reply.ok && typeof reply.error === 'string') detail = { ...detail, error: reply.error };
    } catch { /* No transport internals cross into the renderer. */ }
    finally {
      if (button.isConnected) button.disabled = false;
      document.dispatchEvent(new window.CustomEvent('slots:runtime-result', { detail }));
    }
  })();
}, true);
if (typeof document !== 'undefined') ipcRenderer.on('slots:runtime-changed', (_event, detail: unknown) => {
  document.dispatchEvent(new window.CustomEvent('slots:runtime-changed', { detail }));
});
if (typeof document !== 'undefined') ipcRenderer.on('slots:browser-changed', (_event, detail: unknown) => {
  document.dispatchEvent(new window.CustomEvent('slots:browser-changed', { detail }));
});

// F3: only an actual click in this isolated preload can reach the private
// main-process Setup/key mutation channels. AppApi deliberately exposes neither.
// Never put API key contents in a CustomEvent, diagnostic or renderer callback.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('button');
  if (!button || !button.isConnected || button.disabled || button.hidden || button.closest('[hidden]')) return;
  let payload: { action: string; id?: string; name?: string } | null = null;
  if (button.matches('#setupProfileMenu button[data-profile-id]')) {
    payload = { action: 'select', id: button.dataset.profileId };
  } else if (button.matches('#setupProfileMenu button[data-remove-profile-id]')) {
    payload = { action: 'remove', id: button.dataset.removeProfileId };
  } else if (button.matches('#setupProfileForm button[type="submit"]')) {
    const form = button.closest('#setupProfileForm');
    const input = form?.querySelector<HTMLInputElement>('#setupProfileName');
    payload = { action: 'add', name: input?.value.trim() };
  }
  if (!payload || (payload.action !== 'add' && !payload.id) ||
      (payload.action === 'add' && !payload.name)) return;
  event.preventDefault(); event.stopImmediatePropagation();
  button.disabled = true;
  const action = payload.action;
  void ipcRenderer.invoke('setup:profile:trusted-click', payload)
    .then((reply: Reply<AppState>) => document.dispatchEvent(new CustomEvent('setup:profile:trusted-result', {
      detail: { action, ok: reply.ok, state: reply.ok ? reply.data : null,
        error: reply.ok ? null : reply.error }
    })))
    .catch(() => document.dispatchEvent(new CustomEvent('setup:profile:trusted-result', {
      detail: { action, ok: false, state: null, error: 'Setup profile change refused' }
    })))
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

let legacySetupKeyBusy = false;
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('#saveApiKey, #removeApiKey');
  if (!button || !button.isConnected || button.disabled || button.hidden || button.closest('[hidden]') ||
      legacySetupKeyBusy) return;
  const owner = document.getElementById('setupProfile')?.dataset.setupOwner;
  const input = document.querySelector<HTMLInputElement>('#apiKey');
  if (!owner || !input || (button.id === 'saveApiKey' && !input.value)) return;
  event.preventDefault(); event.stopImmediatePropagation();
  const value = button.id === 'saveApiKey' ? input.value : '';
  legacySetupKeyBusy = true;
  button.disabled = true;
  void ipcRenderer.invoke('secret:setup:trusted-click', { profileId: owner, value })
    .then((reply: Reply<AppState>) => {
      const draftUnchanged = input.isConnected && input.value === value;
      if (reply.ok && draftUnchanged) input.value = '';
      document.dispatchEvent(new CustomEvent('secret:setup:trusted-result', {
        detail: { ok: reply.ok, state: null,
          error: reply.ok ? null : reply.error, removed: !value,
          profileId: owner, draftUnchanged }
      }));
    })
    .catch(() => document.dispatchEvent(new CustomEvent('secret:setup:trusted-result', {
      detail: { ok: false, state: null, error: 'Setup key change refused',
        removed: !value, profileId: owner }
    })))
    .finally(() => {
      legacySetupKeyBusy = false;
      if (button.isConnected) button.disabled = false;
    });
}, true);

// A genuine Connect click can save a still-typed Slot 1 key before opening
// its tunnel. The renderer only supplies a promise for *non-secret* Setup
// settings persistence; it never receives the key or a way to call this IPC.
// The verified main/CEO dialog remains mandatory, including on first Connect.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('#wizConnect, #connectionPopoverToggle');
  if (!button || !button.isConnected || button.hidden || button.disabled || button.closest('[hidden]') ||
      button.dataset.connectionRunning === 'true' ||
      button.dataset.setupConnectKeyBusy === 'true' || legacySetupKeyBusy) return;
  const input = document.querySelector<HTMLInputElement>('#apiKey');
  const profileId = document.getElementById('setupProfile')?.dataset.setupOwner;
  if (!input?.value || input.disabled || !profileId) return;
  const value = input.value;
  const gate: { ready: Promise<boolean> | null } = { ready: null };
  document.dispatchEvent(new CustomEvent('setup:connect:prepare', { detail: gate }));
  if (!gate.ready) return; // Never authorize a key write without an owning Setup UI.
  event.preventDefault(); event.stopImmediatePropagation();
  legacySetupKeyBusy = true;
  button.dataset.setupConnectKeyBusy = 'true';
  button.disabled = true;
  void gate.ready.then(async ready => {
    if (!ready || !input.isConnected || input.disabled ||
        document.getElementById('setupProfile')?.dataset.setupOwner !== profileId ||
        input.value !== value) return;
    const reply = await ipcRenderer.invoke('secret:setup:trusted-click', { profileId, value }) as Reply<AppState>;
    const draftUnchanged = input.isConnected && input.value === value;
    if (reply.ok && draftUnchanged) input.value = '';
    document.dispatchEvent(new CustomEvent('secret:setup:trusted-result', {
      detail: { ok: reply.ok, state: null,
        error: reply.ok ? null : reply.error, removed: false, profileId,
        draftUnchanged }
    }));
    // The continuation of the real user gesture is private to this preload.
    // The public CustomEvent only repaints the renderer; it never grants
    // authority or asks the renderer to call api.connect().
    if (!reply.ok || document.getElementById('setupProfile')?.dataset.setupOwner !== profileId) return;
    if (!draftUnchanged) {
      document.dispatchEvent(new CustomEvent('setup:connect:verified-result', {
        detail: { ok: false, error: 'API key draft changed during save; confirm the new value before connecting.' }
      }));
      return;
    }
    const connected = await ipcRenderer.invoke('connection:connect') as Reply<AppState>;
    document.dispatchEvent(new CustomEvent('setup:connect:verified-result', {
      detail: { ok: connected.ok, error: connected.ok ? null : connected.error }
    }));
  }).catch(() => document.dispatchEvent(new CustomEvent('secret:setup:trusted-result', {
    detail: { ok: false, state: null, error: 'Setup key change refused', removed: false, profileId }
  }))).finally(() => {
    legacySetupKeyBusy = false;
    delete button.dataset.setupConnectKeyBusy;
    if (button.isConnected) button.disabled = false;
  });
}, true);

// Separate CEO-only witness for the Slot 2/3 wizard. No generic AppApi mutation
// or Slot 1 fallback; the value is transient and never mirrored to renderer.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('[data-slot-setup-key-save], [data-slot-setup-key-remove]');
  if (!button || !button.isConnected || button.disabled || button.hidden || button.closest('[hidden]')) return;
  const wizard = button.closest<HTMLElement>('[data-slot-wizard]');
  const keyArea = button.closest<HTMLElement>('.slot-setup-key');
  if (!keyArea || keyArea.dataset.slotVaultBusy === 'true') return;
  const slot = Number(wizard?.dataset.slotWizard);
  const profileId = wizard?.dataset.setupProfileId;
  const input = wizard?.querySelector<HTMLInputElement>('[data-slot-setup-key-input]');
  if ((slot !== 2 && slot !== 3) || !profileId || !input || input.disabled) return;
  const originalDraft = input.value;
  const value = button.dataset.slotSetupKeyRemove !== undefined ? '' : originalDraft;
  if (!value && button.dataset.slotSetupKeySave !== undefined) return;
  event.preventDefault(); event.stopImmediatePropagation();
  keyArea.dataset.slotVaultBusy = 'true';
  button.disabled = true;
  void ipcRenderer.invoke('slots:setupKey:trusted-click', { slot, profileId, value })
    .then((reply: Reply<{slot:number;profileId:string;saved:boolean}>) => {
      if (reply.ok && input.isConnected && input.value === originalDraft) input.value = '';
      document.dispatchEvent(new window.CustomEvent('slots:setup-key-result', {
        detail: { slot, profileId, ok: reply.ok, saved: reply.ok ? reply.data.saved : null,
          error: reply.ok ? null : reply.error }
      }));
    })
    .catch(() => document.dispatchEvent(new window.CustomEvent('slots:setup-key-result', {
      detail: { slot, profileId, ok: false, saved: null, error: 'Slot Setup unavailable' }
    })))
    .finally(() => {
      delete keyArea.dataset.slotVaultBusy;
      if (button.isConnected) button.disabled = false;
    });
}, true);

// Three independent CEO gesture witnesses. None exposes a mutation through AppApi;
// a synthetic renderer click does not satisfy isTrusted.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('[data-slot-plugin-secret-save], [data-slot-plugin-secret-remove]');
  if (!button || !button.isConnected || button.hidden || button.disabled || button.closest('[hidden]')) return;
  const wizard=button.closest<HTMLElement>('[data-slot-wizard]');
  const slot=Number(wizard?.dataset.slotWizard), profileId=wizard?.dataset.setupProfileId;
  const fieldRow=button.closest<HTMLElement>('[data-slot-plugin-secret-row]');
  if (!fieldRow || fieldRow.dataset.slotVaultBusy === 'true') return;
  const pluginId=fieldRow?.dataset.slotPluginSecretPlugin, field=fieldRow?.dataset.slotPluginSecretField;
  const input=fieldRow?.querySelector<HTMLInputElement>('[data-slot-plugin-secret-input]');
  if ((slot!==2&&slot!==3)||!profileId||!pluginId||!field||!input||input.disabled) return;
  const remove=button.dataset.slotPluginSecretRemove!==undefined;
  const originalDraft=input.value;
  const value=remove?'':input.value;
  if(!remove&&!value)return;
  event.preventDefault();event.stopImmediatePropagation();
  fieldRow.dataset.slotVaultBusy = 'true';
  button.disabled=true;
  void ipcRenderer.invoke('slots:pluginSecret:trusted-click',{slot,profileId,pluginId,field,value})
    .then((reply:Reply<{slot:number;profileId:string;pluginId:string;field:string;saved:boolean}>)=>{
      if(reply.ok&&input.isConnected&&input.value===originalDraft)input.value='';
      document.dispatchEvent(new window.CustomEvent('slots:plugin-secret-result',{
        detail:{slot,profileId,pluginId,field,ok:reply.ok,saved:reply.ok?reply.data.saved:null,
          error:reply.ok?null:reply.error}
      }));
    }).catch(()=>document.dispatchEvent(new window.CustomEvent('slots:plugin-secret-result',{
      detail:{slot,profileId,pluginId,field,ok:false,saved:null,error:'Slot Setup unavailable'}
    }))).finally(()=>{
      delete fieldRow.dataset.slotVaultBusy;
      if(button.isConnected)button.disabled=false;
    });
},true);

// Three independent CEO gesture witnesses. None exposes a mutation through AppApi;
// a synthetic renderer click does not satisfy isTrusted.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#setupSlotDetails button[data-slot-save]') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled || button.closest('[hidden]')) return;
  const card = button.closest<HTMLElement>('[data-slot-card]');
  if (!card) return;
  const value = (key: string) => card.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-slot-field="${key}"]`);
  const slot = Number(card.dataset.slotCard);
  if (![1, 2, 3].includes(slot)) return;
  const optionalNumber = (key: string) => {
    const text = value(key)?.value.trim() ?? '';
    return text === '' ? null : Number(text);
  };
  const profileId = value('profileId')?.value.trim() ?? '';
  const payload = {
    slot, label: value('label')?.value.trim() ?? '',
    browser: value('browser')?.value ?? 'cos',
    externalBrowserEnabled: (value('externalBrowserEnabled') as HTMLInputElement | null)?.checked === true,
    ...(profileId ? { profileId } : {}),
    tabsToKeepOpen: optionalNumber('tabsToKeepOpen'),
    closeIdleTabsMinutes: optionalNumber('closeIdleTabsMinutes'),
    historyReadBudgetPerMinute: Number(value('historyReadBudgetPerMinute')?.value ?? '0'),
    enabled: slot === 1 || (value('enabled') as HTMLInputElement | null)?.checked === true
  };
  button.disabled = true;
  void ipcRenderer.invoke('slots:update', payload)
    .then((reply: Reply<unknown>) => document.dispatchEvent(new window.CustomEvent('slots:update-result', {
      detail: { slot, ok: reply.ok, error: reply.ok ? null : reply.error }
    })))
    .catch(() => document.dispatchEvent(new window.CustomEvent('slots:update-result', {
      detail: { slot, ok: false, error: 'Slot settings unavailable' }
    })))
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// Opening an isolated secondary browser is a native, CEO-confirmed side effect.
// Only a genuine click on the visible slot-specific control may reach its IPC.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>(
    '#setupSlotDetails button[data-slot-browser-open], #slotDisconnectedNotice button[data-slot-browser-open]');
  if (!button || !button.isConnected || button.disabled || button.hidden || button.closest('[hidden]')) return;
  const slot = Number(button.dataset.slotBrowserOpen);
  if (slot !== 2 && slot !== 3) return;
  event.preventDefault(); event.stopImmediatePropagation();
  button.disabled = true;
  void ipcRenderer.invoke('slots:browserOpen', { slot })
    .then((reply: Reply<unknown>) => document.dispatchEvent(new window.CustomEvent('slots:browser-open-result', {
      detail: { slot, ok: reply.ok, error: reply.ok ? null : reply.error }
    })))
    .catch(() => document.dispatchEvent(new window.CustomEvent('slots:browser-open-result', {
      detail: { slot, ok: false, error: 'Slot browser could not be opened.' }
    })))
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#setupSlotDetails button[data-slot-setup-save]') : null;
  if (!button || !button.isConnected || button.disabled || button.hidden || button.closest('[hidden]')) return;
  const slot = Number(button.dataset.slotSetupSave);
  const panel = button.closest<HTMLElement>('#setupSlotDetails');
  if (!panel || ![1, 2, 3].includes(slot)) return;
  const profile = panel.querySelector<HTMLSelectElement>('[data-slot-setup-profile]');
  if (!profile || profile.disabled && slot !== 1) return;
  const setupProfileId = profile.value;
  const allowedPlugins = [...panel.querySelectorAll<HTMLInputElement>('[data-slot-plugin-id]:checked')]
    .map(input => input.dataset.slotPluginId!).filter(Boolean);
  button.disabled = true;
  void ipcRenderer.invoke('slots:setupUpdate', { slot, setupProfileId, allowedPlugins })
    .then((reply: Reply<unknown>) => document.dispatchEvent(new window.CustomEvent('slots:setup-result', {
      detail: { slot, ok: reply.ok, error: reply.ok ? null : reply.error }
    })))
    .catch(() => document.dispatchEvent(new window.CustomEvent('slots:setup-result', {
      detail: { slot, ok: false, error: 'Slot Setup unavailable' }
    })))
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// The Connect step can enable its own disabled slot through the exact same
// trusted settings IPC used by the ordinary Save button, then continue with
// the normal native-confirmed connection action. No renderer mutation API.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#setupSlotDetails button[data-slot-wizard-enable]') : null;
  if (!button || !button.isConnected || button.disabled || button.hidden || button.closest('[hidden]')) return;
  const slot = Number(button.dataset.slotWizardEnable);
  const wizard = button.closest<HTMLElement>('[data-slot-wizard]');
  const card = wizard?.querySelector<HTMLElement>(`[data-slot-card="${slot}"]`);
  if ((slot !== 2 && slot !== 3) || !wizard || Number(wizard.dataset.slotWizard) !== slot || !card) return;
  const value = (key: string) => card.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-slot-field="${key}"]`);
  const optionalNumber = (key: string) => {
    const text = value(key)?.value.trim() ?? '';
    return text === '' ? null : Number(text);
  };
  // profileId owns the browser partition; setupProfileId owns the MCP tunnels.
  // They are deliberately independent identities and must never be compared.
  // Read the current editable partition field, not the snapshot copied when
  // the wizard mounted. Setup identity remains independent of both values.
  const profileId = value('profileId')?.value.trim() || undefined;
  button.disabled = true;
  const payload = {
    slot, label: value('label')?.value.trim() ?? '', browser: value('browser')?.value ?? 'cos',
    ...(profileId ? { profileId } : {}), tabsToKeepOpen: optionalNumber('tabsToKeepOpen'),
    closeIdleTabsMinutes: optionalNumber('closeIdleTabsMinutes'),
    historyReadBudgetPerMinute: Number(value('historyReadBudgetPerMinute')?.value ?? '0'),
    enabled: true
  };
  void ipcRenderer.invoke('slots:update', payload).then(async (enabled: Reply<unknown>) => {
    document.dispatchEvent(new window.CustomEvent('slots:update-result', {
      detail: { slot, ok: enabled.ok, error: enabled.ok ? null : enabled.error }
    }));
    if (!enabled.ok) {
      document.dispatchEvent(new window.CustomEvent('slots:activate-connect-result', {
        detail: { slot, ok: false, error: enabled.error ?? 'Slot settings refused' }
      }));
      return;
    }
    try {
      const connected = await ipcRenderer.invoke('slots:connect', { slot }) as Reply<unknown>;
      document.dispatchEvent(new window.CustomEvent('slots:runtime-result', {
        detail: { slot, action: 'connect', ok: connected.ok,
          ...(connected.ok && connected.data ? { state: connected.data } : {}),
          ...(!connected.ok ? { error: connected.error ?? 'Slot operation unavailable' } : {}) }
      }));
    } catch {
      // The settings write already succeeded. Report the second-stage failure
      // as Connect, so the renderer refreshes the real runtime and offers retry
      // instead of claiming that the settings save itself was lost.
      document.dispatchEvent(new window.CustomEvent('slots:runtime-result', {
        detail: { slot, action: 'connect', ok: false, error: 'Slot operation unavailable' }
      }));
    }
  }).catch(() => {
    document.dispatchEvent(new window.CustomEvent('slots:activate-connect-result', {
      detail: { slot, ok: false, error: 'Slot settings could not be saved.' }
    }));
  }).finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// Secondary Setup creation and tunnel editing are CEO-only real clicks. Do not
// expose a generic renderer mutation or allow a script to supply these actions.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#setupSlotDetails button[data-slot-wizard-check]') : null;
  if (!button || !button.isConnected || button.disabled || button.hidden || button.closest('[hidden]')) return;
  const slot = Number(button.dataset.slotWizardCheck);
  const scoped = button.closest<HTMLElement>('[data-slot-wizard]');
  if ((slot !== 2 && slot !== 3) || !scoped || Number(scoped.dataset.slotWizard) !== slot) return;
  const profileId = button.closest<HTMLElement>('#setupSlotDetails')
    ?.querySelector<HTMLSelectElement>('[data-slot-setup-profile]')?.value;
  if (!profileId) return;
  button.disabled = true;
  void ipcRenderer.invoke('slots:diagnostics', { slot, profileId })
    .then((reply: Reply<unknown>) => document.dispatchEvent(new window.CustomEvent('slots:diagnostics-result', {
      detail: { slot, profileId, ...reply }
    })))
    .catch(() => document.dispatchEvent(new window.CustomEvent('slots:diagnostics-result', {
      detail: { slot, profileId, ok: false, error: 'Slot Setup unavailable' }
    })))
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// Secondary Setup creation and tunnel editing are CEO-only real clicks. Do not
// expose a generic renderer mutation or allow a script to supply these actions.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#setupSlotDetails button[data-slot-setup-create], #setupSlotDetails button[data-slot-setup-adopt], #setupSlotDetails button[data-slot-setup-tunnels-save]') : null;
  if (!button || !button.isConnected || button.disabled || button.hidden || button.closest('[hidden]')) return;
  const panel = button.closest<HTMLElement>('#setupSlotDetails');
  const create = button.hasAttribute('data-slot-setup-create');
  const adopt = button.hasAttribute('data-slot-setup-adopt');
  const slot = Number(create ? button.dataset.slotSetupCreate :
    adopt ? button.dataset.slotSetupAdopt : button.dataset.slotSetupTunnelsSave);
  if (!panel || (slot !== 2 && slot !== 3)) return;
  const selected = panel.querySelector<HTMLSelectElement>('[data-slot-setup-profile]');
  const name = panel.querySelector<HTMLInputElement>('[data-slot-setup-name]');
  const editName = panel.querySelector<HTMLInputElement>('[data-slot-profile-name-edit]');
  const orphan = panel.querySelector<HTMLSelectElement>('[data-slot-setup-orphan]');
  const get = (field: string) => panel.querySelector<HTMLInputElement>(`[data-slot-tunnel-field="${field}"]`)?.value.trim() ?? '';
  if (create && !name?.value.trim()) { name?.reportValidity(); return; }
  if (adopt && !orphan?.value) return;
  if (!create && !adopt && (!selected?.value || selected.disabled)) return;
  const payload = create ? { action: 'create', slot, name: name!.value.trim() }
    : adopt ? { action: 'adopt', slot, profileId: orphan!.value }
    : { action: 'edit', slot, profileId: selected!.value,
        ...(editName ? { name: editName.value.trim() } : {}),
        tunnelId: get('tunnelId'), desktopTunnelId: get('desktopTunnelId'), pluginsTunnelId: get('pluginsTunnelId') };
  button.disabled = true;
  // Always send one terminal result, even when the protected IPC refuses,
  // rejects or returns an incomplete reply. A status repaint may replace the
  // clicked button, so the result belongs to document, not to that element.
  void (async () => {
    let result: { slot: number; action: string; ok: boolean; profileId: string | null; error: string | null } =
      { slot, action: payload.action, ok: false, profileId: null, error: 'Slot settings could not be saved.' };
    try {
      const reply = await ipcRenderer.invoke('slots:setupProfileEdit', payload) as Reply<{ profileId: string }>;
      if (reply?.ok && typeof reply.data?.profileId === 'string' && reply.data.profileId) {
        result = { ...result, ok: true, profileId: reply.data.profileId, error: null };
      } else if (reply && !reply.ok && typeof reply.error === 'string' && reply.error) {
        result = { ...result, error: reply.error };
      }
    } catch { /* Use the generic failure without exposing IPC details. */ }
    finally {
      if (button.isConnected) button.disabled = false;
      document.dispatchEvent(new window.CustomEvent('slots:profile-result', { detail: result }));
    }
  })();
}, true);

if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('.row-menu-item[data-slot-move-session]') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled || button.closest('[hidden]')) return;
  const sessionId = button.dataset.slotMoveSession;
  const slot = Number(button.dataset.slotTarget);
  if (!sessionId || ![1, 2, 3].includes(slot)) return;
  void ipcRenderer.invoke('slots:moveSession', { sessionId, slot })
    .then((reply: Reply<unknown>) => document.dispatchEvent(new window.CustomEvent('slots:move-result', {
      detail: { sessionId, slot, ok: reply.ok, error: reply.ok ? null : reply.error }
    })))
    .catch(() => document.dispatchEvent(new window.CustomEvent('slots:move-result', {
      detail: { sessionId, slot, ok: false, error: 'Session move unavailable' }
    })));
}, true);

if (typeof document !== 'undefined') document.addEventListener('change', event => {
  if (!event.isTrusted) return;
  const select = event.target instanceof Element
    ? event.target.closest<HTMLSelectElement>('#newChatSlot') : null;
  if (!select || !select.isConnected || select.hidden || select.disabled || select.closest('[hidden]')) return;
  const slot = Number(select.value);
  if (![1, 2, 3].includes(slot)) return;
  select.disabled = true;
  void ipcRenderer.invoke('slots:chooseNewChat', { slot })
    .then((reply: Reply<{ slot: number }>) => document.dispatchEvent(new window.CustomEvent('slots:new-chat-result', {
      detail: { ok: reply.ok, slot: reply.ok ? reply.data.slot : 1, error: reply.ok ? null : reply.error }
    })))
    .catch(() => document.dispatchEvent(new window.CustomEvent('slots:new-chat-result', {
      detail: { ok: false, slot: 1, error: 'New chat slot unavailable' }
    })))
    .finally(() => { if (select.isConnected) select.disabled = false; });
}, true);

// Private preload path: only a real user click on the exact, visible app button
// can request native confirmation. No AppApi method exposes this operation.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#apiChatSuspiciousConfirm') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled ||
      button.closest('[hidden]') || !button.matches('button')) return;
  const sessionId = button.dataset.sessionId, approvalId = button.dataset.approvalId;
  if (!sessionId || !approvalId) return;
  button.disabled = true;
  void ipcRenderer.invoke('marksApiChat:confirmSuspiciousClick', { sessionId, approvalId })
    .catch(() => undefined)
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// Only the isolated preload's real-click witness can invoke this protected
// main channel. It is intentionally absent from AppApi and company mutation
// schemas: synthetic events, agents, plugins and MCP cannot transfer a seat.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#companyRescueSeatTransfers button[data-rescue-seat-action]') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled ||
      button.closest('[hidden]') || !button.matches('button')) return;
  const token = button.dataset.rescueToken;
  const inputId = button.dataset.rescueInput;
  const action = button.dataset.rescueSeatAction;
  if (!token || !inputId || !['transfer', 'undo', 'restore'].includes(action ?? '')) return;
  button.disabled = true;
  void ipcRenderer.invoke('marksCompany:rescueSeatTrustedClick', { token, inputId, action })
    .catch(() => undefined)
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// Human click is captured in the isolated preload, not a renderer-provided boolean.
// Independent CEO-only stale-rescue fence: no synthetic event or AppApi method
// can invoke this channel. Never reuse the seat transfer's listener.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#companyStaleRescues button[data-stale-rescue-token]') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled ||
      button.closest('[hidden]') || !button.matches('button')) return;
  const token = button.dataset.staleRescueToken;
  const inputId = button.dataset.staleRescueInput;
  if (!token || !inputId) return;
  button.disabled = true;
  void ipcRenderer.invoke('marksCompany:staleRescueTrustedClick', { token, inputId })
    .then((reply: { ok?: boolean; data?: { closed?: boolean } }) => {
      button.dispatchEvent(new CustomEvent('stale-rescue-result', {
        detail: { token, closed: reply?.ok === true && reply.data?.closed === true }
      }));
    })
    .catch(() => button.dispatchEvent(new CustomEvent('stale-rescue-result', {
      detail: { token, closed: false }
    })))
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// A separate CEO-only gesture for the chat-level answered-rescue fence.
// No AppApi method exists for this protected channel.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#resumeNewChatRescueDiscard[data-rescue-source-session]') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled ||
      button.closest('[hidden]') || !button.matches('button')) return;
  const sourceSessionId = button.dataset.rescueSourceSession;
  if (!sourceSessionId) return;
  button.disabled = true;
  void ipcRenderer.invoke('marksCompany:answeredRescueDiscardTrustedClick', { sourceSessionId })
    .then((reply: { ok?: boolean; data?: { discarded?: boolean } }) => {
      button.dispatchEvent(new CustomEvent('answered-rescue-discard-result', {
        detail: { sourceSessionId, discarded: reply?.ok === true && reply.data?.discarded === true }
      }));
    })
    .catch(() => button.dispatchEvent(new CustomEvent('answered-rescue-discard-result', {
      detail: { sourceSessionId, discarded: false }
    })))
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// Human click is captured in the isolated preload, not a renderer-provided boolean.
// A distinct real CEO gesture for one checked batch. Selection is read from
// the rendered native DOM, never from untrusted app chat text or an AppApi
// mutation. The main process separately rechecks every identity and presents
// one native warning/consent dialog.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#companyMigratedArchives button[data-archive-migrated]') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled ||
      button.closest('[hidden]') || !button.matches('button')) return;
  const section = button.closest('#companyMigratedArchives');
  if (!section) return;
  const items = Array.from(section.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-migrated-source]:checked'))
    .map(input => {
      const sourceSessionId = input.dataset.migratedSource ?? '';
      const row = input.closest('[data-migrated-row]');
      const outbox = row ? Array.from(row.querySelectorAll<HTMLSelectElement>('select[data-migrated-input]')).map(select => ({
        id: select.dataset.migratedInput ?? '',
        action: select.value
      })) : [];
      return { sourceSessionId, outbox };
    });
  if (!items.length || items.length > 16 || items.some(row => !row.sourceSessionId ||
      row.outbox.some(input => !input.id || !['discard', 'move'].includes(input.action)))) {
    button.dispatchEvent(new CustomEvent('migrated-archive-result', {
      detail: { ok: false, error: 'archive_selection_incomplete' }
    }));
    return;
  }
  button.disabled = true;
  void ipcRenderer.invoke('marksCompany:archiveMigratedTrustedClick', { items })
    .then((reply: { ok?: boolean; error?: string; data?: unknown }) => {
      button.dispatchEvent(new CustomEvent('migrated-archive-result', {
        detail: { ok: reply?.ok === true, error: reply?.error ?? null, results: reply?.data }
      }));
    })
    .catch(() => button.dispatchEvent(new CustomEvent('migrated-archive-result', {
      detail: { ok: false, error: 'Falha na confirmação nativa do arquivo' }
    })))
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// All approval choices are captured in the isolated preload. No renderer-facing API
// can turn a synthetic click into CEO consent; main revalidates the exact card and epoch.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button=event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('.approval-card button[data-approval-choice], .approval-inbox-card button[data-approval-choice]'):null;
  if(!button||!button.isConnected||button.disabled||button.hidden||button.closest('[hidden]'))return;
  const sessionId=button.dataset.sessionId,conversationId=button.dataset.conversationId;
  const cardId=button.dataset.cardId,choice=button.dataset.approvalChoice;
  if(!['allow-once','chat','project','four-hours','until-restart','global-until-restart','deny'].includes(choice??''))return;
  if(!cardId||!((sessionId&&!conversationId)||(!sessionId&&conversationId)))return;
  event.preventDefault(); event.stopImmediatePropagation();
  button.disabled=true;
  button.dispatchEvent(new CustomEvent('ceo-held-pending',{detail:{cardId,choice},bubbles:true}));
  void ipcRenderer.invoke('sessions:confirmHeldCard',sessionId?{id:sessionId,cardId,choice}:{conversationId,cardId,choice})
    .then((reply:{ok?:boolean;error?:string;data?:{filed?:boolean;grantSaved?:boolean;
      grantScope?:'chat'|'project'|'four-hours'|'until-restart'|'global-until-restart'|null}})=>{
      button.dispatchEvent(new CustomEvent('ceo-held-result',{bubbles:true,detail:{
        cardId,choice,ok:reply?.ok===true&&reply?.data?.filed===true,
        changed:reply?.error==='Card changed or expired',
        expired:reply?.error==='Approval confirmation expired',
        error:reply?.error??null,remembered:reply?.data?.grantSaved===true,
        grantScope:reply?.data?.grantScope??null
      }}));
    })
    .catch(()=>button.dispatchEvent(new CustomEvent('ceo-held-result',{bubbles:true,detail:{cardId,choice,ok:false,error:'Approval unavailable'}})))
    .finally(()=>{if(button.isConnected)button.disabled=false;});
},true);

// Fourth independent trusted-click witness. Never reuse an approval or seat
// transfer listener; AppApi deliberately cannot invoke this irreversible action.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#resolveUncertainResume') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled ||
      button.closest('[hidden]') || !button.matches('button')) return;
  const sessionId = button.dataset.sessionId, token = button.dataset.token;
  if (!sessionId || !token) return;
  button.disabled = true;
  void ipcRenderer.invoke('sessions:resolveUncertainTrustedClick', { id: sessionId, token })
    .then((reply: { ok?: boolean; data?: { resolved?: boolean } }) => {
      button.dispatchEvent(new CustomEvent('uncertain-resume-resolution', {
        detail: { ok: reply?.ok === true && reply.data?.resolved === true }
      }));
    })
    .catch(() => button.dispatchEvent(new CustomEvent('uncertain-resume-resolution', {
      detail: { ok: false }
    })))
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// These choices only exist on the exact source session's terminal ambiguous-resume card.
// Renderer code can paint the card but cannot invoke a decision without a trusted click.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('.uncertain-resume-card button[data-uncertain-choice]') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled || button.closest('[hidden]')) return;
  const sessionId = button.dataset.sessionId, token = button.dataset.token;
  const choice = button.dataset.uncertainChoice;
  if (!sessionId || !token || !['open-destination', 'resume-here', 'discard'].includes(choice ?? '')) return;
  event.preventDefault(); event.stopImmediatePropagation(); button.disabled = true;
  void ipcRenderer.invoke('sessions:resolveUncertainDestinationClick', { id: sessionId, token, choice })
    .then((reply: { ok?: boolean; error?: string; data?: { opened?: boolean; resolved?: boolean; choice?: string } }) => {
      button.dispatchEvent(new CustomEvent('uncertain-resume-choice-result', { bubbles: true,
        detail: { ok: reply?.ok === true, opened: reply?.data?.opened === true,
          resolved: reply?.data?.resolved === true, choice, error: reply?.error ?? null } }));
    })
    .catch(() => button.dispatchEvent(new CustomEvent('uncertain-resume-choice-result', { bubbles: true,
      detail: { ok: false, opened: false, resolved: false, choice, error: 'Resolution unavailable' } })))
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

export interface SettingsPatch {
  capabilities: Capabilities;
  readOnly: boolean;
  commandAllowlist: Config['commandAllowlist'];
  tunnel: Config['tunnel'];
  ui: Config['ui'];
  sessions: Config['sessions'];
  compaction: Config['compaction'];
  multiAgent: Config['multiAgent'];
  goal: Config['goal'];
  mcp: Config['mcp'];
  /** Optional so callers that save other sections never have to carry it. */
  controlApi?: Config['controlApi'];
  /** Optional for the same reason. */
  projects?: Config['projects'];
  /** This computer's connector name suffix; omitted by callers that do not edit it. */
  connectorSuffix?: string;
}

/** One page of the model catalogue, as the model picker asks for it. */
export interface GoalModelPage {
  models: GoalModel[];
  total: number;
  selectedModel?: GoalModel;
}

export interface SessionList {
  sessions: SessionSummary[];
  activeId: string | null;
  /** ChatGPT conversation ids the user has blocked from using local tools. */
  blocked: string[];
  /** ChatGPT conversation ids whose page shows ChatGPT's tool approval card, waiting for the user. */
  approval: string[];
  /** Exact CEO/held cards to display in one compact notice; all approvals still get a sidebar badge. */
  approvalNotice?: import('../shared/approval-wait.js').ApprovalNoticeChat[];
  /**
   * ChatGPT conversation ids whose recovery stopped after its last pickup reload while the input,
   * Continue or Goal/Loop step it was collecting is still owed: the user has to act. The same chats
   * whose `SessionControlsView.recovery` holds a `pickup-stopped` countdown.
   */
  recoveryStopped: string[];
  /** ChatGPT conversation ids explicitly trusted for strict allowlisting. */
  trusted?: string[];
  pressure: Array<TokenPressure & { id: string }>;
  /** Total retained sessions, not merely the current IPC page. */
  total: number;
  nextCursor: SessionListCursor | null;
  /** Number of Goal/Loop/Schedule chats currently active or paused. */
  automationCount?: number;
}

export interface SessionListCursor {
  updatedAt: number;
  id: string;
}

export interface SessionDetail {
  summary: SessionSummary | null;
  events: SessionEvent[];
  total: number;
  /** First sequence not represented by this response; pass back as `from` for live deltas. */
  nextFrom: number;
}

const api = {
  slotsGet: () => call<import('../shared/slots.js').SlotsSnapshot>('slots:get'),
  slotsBrowserStatus: (slot: 2 | 3) => call<import('../shared/slots.js').SlotBrowserStatus>('slots:browserStatus', { slot }),
  /** Read-only, non-secret per-slot runtime projection. Never expose tunnel
   * handles, bearer routes, API keys or mutation IPC through AppApi. */
  slotsRuntimeState: (slot: import('../shared/slots.js').ChatSlot) =>
    (slot === 1 || slot === 2 || slot === 3)
      ? call<import('../main/slot-runtime.js').SlotRuntimeState>('slots:runtimeState', { slot })
      : Promise.resolve({ ok: false as const, error: 'Invalid browser slot' }),
  slotsRevokeExternal: (slot: import('../shared/slots.js').ChatSlot) =>
    call<{ ok: true } | { ok: false; error: string }>('slots:externalRevoke', { slot }),
  companyObserve: () => call<import('../main/company-observability.js').CompanyObservabilityView>('marksCompany:request', {action:'observe'}),
  company: (request: import('../main/company-ipc.js').CompanyIpcRequest) => call<import('../shared/company.js').CompanySnapshot>('marksCompany:request', request),
  companyResumeSeatOffers: () => call<import('../main/resume-newchat-fallback.js').ResumeSeatTransferOffer[]>('marksCompany:request', { action: 'resumeSeatOffers' }),
  companyStaleRescueOffers: () => call<import('../main/resume-newchat-fallback.js').StaleUnprovenRescueOffer[]>('marksCompany:request', { action: 'staleRescueOffers' }),
  companyMigratedArchiveOffers: () => call<import('../main/migrated-archive.js').MigratedArchiveOffer[]>('marksCompany:request', { action: 'migratedArchiveOffers' }),
  companyResumeSeatContext: (sessionId: string) => call<Awaited<ReturnType<typeof import('../main/resume-newchat-fallback.js').untransferredResumeSeatContext>>>('marksCompany:request', { action: 'resumeSeatContext', sessionId }),
  companyChatLinkView: (sessionId: string) => call<import('../main/company-chat-link-menu.js').CompanyChatLinkView>('marksCompany:chatLinkMenu', { action: 'view', sessionId }),
  companyChatLinkSet: (sessionId: string, principal: string, mode: 'link' | 'unlink') =>
    call<import('../main/company-chat-link-menu.js').CompanyChatLinkView>('marksCompany:chatLinkMenu', { action: mode, sessionId, principal }),
  companyBlanketStatus: () => call<{
    targets: import('../main/approval-blanket.js').CompanyBlanketTarget[];
    grants: import('../main/approval-blanket.js').ApprovalBlanketGrant[];
    waitingWithGrant: number;
    reasons: Partial<Record<import('../main/approval-blanket.js').ApprovalBlanketReason, number>>
  }>('marksCompany:request', { action: 'approvalBlanketCompanyList' }),
  companyApprovalCardsCopy: () => call<string>('marksCompany:request', { action: 'approvalCardsCopy' }),
  companyApprovalNoticeStatus: () => call<{ quietUntil: number; distinctDuringCooldown: number }>(
    'marksCompany:request', { action: 'approvalNoticeStatus' }),
  companyApprovalDecisionSummary: () => call<import('../main/approval-card-diagnostics.js').ApprovalDecisionSummary>(
    'marksCompany:request', { action: 'approvalDecisionSummary' }),
  companyApprovalNoticeUnsilence: () => call<{ quietUntil: number; distinctDuringCooldown: number }>(
    'marksCompany:request', { action: 'approvalNoticeUnsilence' }),
  companyBlanketGrant: () => call<{ grants: import('../main/approval-blanket.js').ApprovalBlanketGrant[]; confirmedSeats: number }>(
    'marksCompany:request', { action: 'approvalBlanketCompanyGrant' }),
  companyProjectBlanketGrant: () => call<{ grant: import('../main/approval-blanket.js').ApprovalBlanketGrant; projectName: string; currentChats: number }>(
    'marksCompany:request', { action: 'approvalBlanketProjectGrant' }),
  companyBlanketRevoke: (id: string) => call<boolean>('marksCompany:request',
    { action: 'approvalBlanketCompanyRevoke', payload: { id } }),
  onCompanyChanged: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('marksCompany:changed', wrapped);
    return () => ipcRenderer.removeListener('marksCompany:changed', wrapped);
  },
  companyLocalGrants: (subject?: import('../main/company-local-grants.js').CompanyLocalSubject) =>
    call<import('../main/company-local-grants.js').CompanyLocalGrantsView>('marksCompany:request',
      { action: 'localGrants', ...(subject ? { payload: { subject } } : {}) }),
  revokeCompanyLocalGrant: (id: string) => call<boolean>('marksCompany:request', { action: 'localGrantRevoke', payload: { id } }),
  requestCompanyLocalGrant: (payload: Extract<import('../main/company-ipc.js').CompanyIpcRequest, { action: 'localGrantRequest' }>['payload']) =>
    call<{ authorized: boolean; epoch: number; id: string | null }>('marksCompany:request', { action: 'localGrantRequest', payload }),
  notificationWhatsAppStart: () => ipcRenderer.invoke('marksNotify:request', { action: 'wa-start' }) as Promise<
    { ok: true; data: import('../main/notification-whatsapp-web.js').WhatsAppWebStatus } |
    { ok: false; error: string; setupCode?: import('../shared/notification-center.js').WhatsAppSetupIssue; setupStage?: import('../main/notification-whatsapp-web.js').WhatsAppWebStatus['stage'] | 'unknown' }
  >,
  notificationWhatsAppStatus: () => ipcRenderer.invoke('marksNotify:request', { action: 'wa-status' }) as Promise<
    { ok: true; data: import('../main/notification-whatsapp-web.js').WhatsAppWebStatus } |
    { ok: false; error: string; setupCode?: import('../shared/notification-center.js').WhatsAppSetupIssue; setupStage?: import('../main/notification-whatsapp-web.js').WhatsAppWebStatus['stage'] | 'unknown' }
  >,
  notificationWhatsAppDisconnect: () => call<import('../main/notification-whatsapp-web.js').WhatsAppWebStatus>('marksNotify:request', { action: 'wa-disconnect' }),
  notificationTelegramPairStart: () => call<{url:string;expires:number;qr:string}>('marksNotify:request', { action: 'tg-start' }),
  notificationTelegramPairCheck: () => call<{state:'pending'|'paired'|'expired';chatId?:string}>('marksNotify:request', { action: 'tg-check' }),
  notificationTelegramPairCancel: () => call<boolean>('marksNotify:request', { action: 'tg-cancel' }),
  notificationCenterGet: () => call<import('../shared/notification-center.js').NotificationCenterView>('marksNotify:request', { action: 'get' }),
  notificationCenterSave: (settings: import('../shared/notification-center.js').NotificationCenterSettings) => call<import('../shared/notification-center.js').NotificationCenterView>('marksNotify:request', { action: 'save', settings }),
  notificationCenterSetCredential: (channel: import('../shared/notification-center.js').NotificationChannel, credential: string, masterPassword: string) => call<import('../shared/notification-center.js').NotificationCenterView>('marksNotify:request', { action: 'credential', channel, credential, masterPassword }),
  notificationCenterTest: (channel: import('../shared/notification-center.js').NotificationChannel) =>
    ipcRenderer.invoke('marksNotify:request', { action: 'test', channel }) as Promise<{ ok: true; data: { delivered: number } } | { ok: false; error: string; failure?: import('../shared/notification-center.js').NotificationFailure }>,
  notificationCenterExport: () => call<boolean>('marksNotify:request', { action: 'export' }),
  notificationCenterImport: () => call<{ imported: boolean }>('marksNotify:request', { action: 'import' }),
  /** System.Speech is available only through Windows PowerShell. */
  dictationSupported: process.platform === 'win32',
  jarvisMicrophoneConsent: (enabled?: boolean) => call<boolean>('jarvis:audio', enabled === undefined
    ? { action: 'microphone-consent' } : { action: 'microphone-consent', enabled }),
  jarvisAudioStatus: () => call<{ models: string[]; local: boolean; windows: boolean; error: string | null }>('jarvis:audio', { action: 'status' }),
  jarvisLocalStatus: () => call<import('../main/jarvis-local.js').JarvisLocalStatus>('jarvis:audio', { action: 'local-status' }),
  jarvisLocalVoices: () => call<import('../shared/jarvis-piper-voices.js').PiperVoiceView>('jarvis:audio', { action: 'local-voices' }),
  jarvisLocalVoiceSave: (settings: import('../shared/jarvis-piper-voices.js').PiperVoiceSettings) =>
    call<import('../shared/jarvis-piper-voices.js').PiperVoiceSettings>('jarvis:audio', { action: 'local-voice-save', settings }),
  jarvisLocalVoiceInstall: (voice: import('../shared/jarvis-piper-voices.js').PiperVoiceId) =>
    call<import('../shared/jarvis-piper-voices.js').PiperVoiceView>('jarvis:audio', { action: 'local-voice-install', voice }),
  jarvisLocalVoicePreview: (settings: import('../shared/jarvis-piper-voices.js').PiperVoiceSettings) =>
    call<{ mime: string; bytes: Uint8Array }>('jarvis:audio', { action: 'local-voice-preview', settings }),
  jarvisLocalInstall: (model: 'base' | 'small') => call<import('../main/jarvis-local.js').JarvisLocalStatus>('jarvis:audio', { action: 'local-install', model }),
  jarvisTranscribe: (engine: 'cliproxy' | 'local' | 'provider' | 'voice-studio', model: string, language: string, mime: 'audio/webm' | 'audio/ogg' | 'audio/mp4', bytes: Uint8Array, voice?: import('../shared/jarvis-voice.js').JarvisVoiceConfig) =>
    call<string>('jarvis:audio', { action: 'transcribe', engine, model, language, mime, bytes, ...(voice ? { voice } : {}) }),
  jarvisCancel: () => call<null>('jarvis:audio', { action: 'cancel' }),
  jarvisStudioVoices: () => call<import('../main/voice-studio.js').StudioVoice[]>('jarvis:audio', { action: 'studio-voices' }),
  jarvisStudioSpeak: (text: string, voice: string) => call<{ mime: string; bytes: Uint8Array }>('jarvis:audio', { action: 'studio-speak', text, voice }),
  jarvisNativeSpeak: (sessionId: string, conversationId: string, messageId: string, turnId?: string) =>
    call<{ outcome: 'played' | 'absent' | 'unavailable' | 'refused' }>('jarvis:audio', { action: 'native-play', sessionId, conversationId, messageId, turnId }),
  jarvisNativeStop: (sessionId: string, conversationId: string, messageId: string) =>
    call<{ outcome: 'stopped' | 'refused' }>('jarvis:audio', { action: 'native-stop', sessionId, conversationId, messageId }),
  jarvisNativePlaybackStatus: (sessionId: string, conversationId: string, messageId: string) =>
    call<{ outcome: 'playing' | 'finished' | 'unknown' | 'unavailable' | 'refused' }>('jarvis:audio', { action: 'native-status', sessionId, conversationId, messageId }),
  /** Jarvis J3: the voice provider's catalog and whether its Vault K keys exist (never their values). */
  jarvisVoiceStatus: (voice: import('../shared/jarvis-voice.js').JarvisVoiceConfig) => call<import('../main/jarvis-voice.js').JarvisVoiceStatus>('jarvis:audio', { action: 'voice-status', voice }),
  jarvisVoiceSetKey: (slot: import('../shared/jarvis-voice.js').JarvisVoiceKeySlot, baseUrl: string, value: string, password: string) => call<boolean>('jarvis:audio', { action: 'voice-key', slot, baseUrl, value, password }),
  jarvisVoiceRouteStatus: (routing: import('../shared/jarvis-voice.js').JarvisVoiceRouting) => call<{ g4f1: boolean; g4f2: boolean; error: string | null }>('jarvis:audio', { action: 'voice-route-status', routing }),
  jarvisLocalSpeak: (text: string) => call<{ mime: string; bytes: Uint8Array }>('jarvis:audio', { action: 'local-speak', text }),
  jarvisSpeak: (voice: import('../shared/jarvis-voice.js').JarvisVoiceConfig, text: string, routing?: import('../shared/jarvis-voice.js').JarvisVoiceRouting, groupId?: string) => call<{ mime: string; bytes: Uint8Array }>('jarvis:audio', { action: 'speak', voice, text, routing, groupId }),
  jarvisSpeakStream: (voice: import('../shared/jarvis-voice.js').JarvisVoiceConfig, text: string, requestId: string, routing?: import('../shared/jarvis-voice.js').JarvisVoiceRouting, groupId?: string) =>
    call<{ firstByteMs: number; totalMs: number; bytes: number }>('jarvis:audio', { action: 'speak-stream', voice, text, requestId, routing, groupId }),
  onJarvisSpeechStream: (listener: (event: import('../main/jarvis-voice.js').JarvisAudioStreamEvent | { requestId: string; type: 'error'; error: string }) => void): (() => void) => {
    const wrapped = (_event: unknown, chunk: import('../main/jarvis-voice.js').JarvisAudioStreamEvent | { requestId: string; type: 'error'; error: string }): void => listener(chunk);
    ipcRenderer.on('jarvis:speech-stream', wrapped);
    return () => ipcRenderer.removeListener('jarvis:speech-stream', wrapped);
  },
  jarvisSpeakCancel: () => call<null>('jarvis:audio', { action: 'speak-cancel' }),
  /** No text or secrets may cross this diagnostics boundary. */
  jarvisTrace: (entry: import('../shared/jarvis-trace.js').JarvisTrace) => call<null>('jarvis:audio', { action: 'trace', ...entry }),
  /** Start microphone access only on explicit user action; audio stays in Windows recognizer. */
  startDictation: (language = '') => call<{ status: 'starting' }>('dictation:start', { language }),
  stopDictation: () => call<void>('dictation:stop'),
  onDictationEvent: (listener: (event: DictationEvent) => void): (() => void) => {
    const wrapped = (_event: unknown, value: DictationEvent): void => listener(value);
    ipcRenderer.on('dictation:event', wrapped);
    return () => ipcRenderer.removeListener('dictation:event', wrapped);
  },
  terminalCreate: (id: string, projectId: string | null, cols: number, rows: number) => call<WorkspaceTerminalInfo>('workspaceTerminal:request', { action: 'create', id, projectId, cols, rows }),
  terminalWrite: (id: string, data: string) => call<void>('workspaceTerminal:request', { action: 'write', id, data }),
  terminalResize: (id: string, cols: number, rows: number) => call<void>('workspaceTerminal:request', { action: 'resize', id, cols, rows }),
  terminalAck: (id: string, count: number) => call<void>('workspaceTerminal:request', { action: 'ack', id, count }),
  terminalClose: (id: string) => call<void>('workspaceTerminal:request', { action: 'close', id }),
  cliStatus: () => call<import('../main/cli-modules.js').CliModuleStatus[]>('marksCli:request', { action: 'status' }),
  cliChatOpen: (backend: 'markscode' | 'codex' | 'claude', projectId: string | null) => call<import('../main/cli-chat.js').CliChatThread>('cliChat:request', { action: 'open', backend, projectId }),
  cliChatSend: (backend: 'markscode' | 'codex' | 'claude', projectId: string | null, prompt: string) => call<import('../main/cli-chat.js').CliChatThread>('cliChat:request', { action: 'send', backend, projectId, prompt }),
  cliChatCancel: (backend: 'markscode' | 'codex' | 'claude', projectId: string | null) => call<import('../main/cli-chat.js').CliChatThread>('cliChat:request', { action: 'cancel', backend, projectId }),
  onCliChatEvent: (listener: (event: import('../main/cli-chat.js').CliChatThread) => void): (() => void) => {
    const wrapped = (_event: unknown, event: import('../main/cli-chat.js').CliChatThread): void => listener(event);
    ipcRenderer.on('cliChat:event', wrapped);
    return () => ipcRenderer.removeListener('cliChat:event', wrapped);
  },
  marksPanelLogout: () => call<boolean>('markspanel:logout'),
  apiChatStatus: () => call<import('../shared/api-chat.js').ApiChatStatus>('marksApiChat:request', { action: 'status' }),
  apiChatMarksAiConnect: () => call<import('../shared/api-chat.js').ApiChatStatus>('marksApiChat:request', { action: 'marksAiConnect' }),
  apiChatMarksAiRevoke: () => call<{ status: import('../shared/api-chat.js').ApiChatStatus; queued: boolean }>('marksApiChat:request', { action: 'marksAiRevoke' }),
  /** Stores (or, empty, removes) the API chat key; the reply never contains it. */
  apiChatSetKey: (key: string) => call<import('../shared/api-chat.js').ApiChatStatus>('marksApiChat:request', { action: 'setKey', key }),
  apiChatSetSettings: (settings: Partial<import('../shared/api-chat.js').ApiChatSettings>) => call<import('../shared/api-chat.js').ApiChatStatus>('marksApiChat:request', { action: 'setSettings', settings }),
  /** A page of an engine's models (CLIProxy's catalog when `engine` is omitted). */
  apiChatModels: (query = '', offset = 0, limit = 50, refresh = false, engine?: import('../shared/agent-engine.js').AgentEngineId, route?: import('../shared/agent-engine.js').AgentEngineRoute) => call<{ models: import('../shared/api-chat.js').ApiChatModel[]; total: number }>('marksApiChat:request', { action: 'models', query, offset, limit, refresh, ...(engine ? { engine } : {}), ...(route ? { route } : {}) }),
  /** Every chat engine with whether a new chat can use it now. */
  apiChatEngines: () => call<import('../shared/agent-engine.js').AgentEngineInfo[]>('marksApiChat:request', { action: 'engines' }),
  apiChatToggleFavorite: (model: string) => call<import('../shared/api-chat.js').ApiChatStatus>('marksApiChat:request', { action: 'toggleFavorite', model }),
  /** A minimal real request with the model (the default one when omitted); records its availability. */
  apiChatTest: (model?: string, engine?: 'cliproxy' | 'marksai') => call<{ model: string }>('marksApiChat:request', { action: 'test', ...(model ? { model } : {}), ...(engine ? { engine } : {}) }),
  /** A new API chat: a local session in the `cosapi-` namespace, optionally in a project, on an engine (CLIProxy by default). */
  apiChatCreate: (options: { projectId?: string | null; model?: string; engine?: import('../shared/agent-engine.js').AgentEngineId; route?: import('../shared/agent-engine.js').AgentEngineRoute } = {}) => call<import('../shared/api-chat.js').ApiChatView>('marksApiChat:request', { action: 'createChat', ...options }),
  /** Records the question and starts the answer; it streams into the session's history. */
  apiChatSend: (sessionId: string, text: string, options: { takeBackTerminal?: true } = {}) =>
    call<{ turnId: string }>('marksApiChat:request', { action: 'send', sessionId, text, ...(options.takeBackTerminal ? { takeBackTerminal: true } : {}) }),
  /** A slash command of the composer (`/compact`, `/model x`, ...); `openSessionId` is a chat to show next. */
  apiChatSlash: (sessionId: string, text: string) => call<{ command: string; turnId: string; openSessionId?: string }>('marksApiChat:request', { action: 'slash', sessionId, text }),
  /** Goal / Loop / Schedule of an API/CLI chat: its state for the header, or pause, resume, stop. */
  apiChatAutomation: (sessionId: string, op: 'get' | 'pause' | 'resume' | 'stop' = 'get') => call<import('../shared/cli-automation.js').AutomationView | null>('marksApiChat:request', { action: 'automation', sessionId, op }),
  apiChatStop: (sessionId: string) => call<{ stopped: boolean }>('marksApiChat:request', { action: 'stop', sessionId }),
  apiChatTerminal: (sessionId: string) => call<{ cliSessionId: string }>('marksApiChat:request', { action: 'terminal', sessionId }),
  apiChatChatSettings: (sessionId: string) => call<import('../shared/api-chat.js').ApiChatView>('marksApiChat:request', { action: 'chatSettings', sessionId }),
  apiChatMixedGet: (sessionId: string) => call<import('../shared/mixed-mode.js').MixedModeChat | null>('marksApiChat:request', { action: 'mixedGet', sessionId }),
  apiChatMixedRuntime: (sessionId: string) => call<import('../shared/mixed-runtime.js').MixedRuntimeView | null>('marksApiChat:request', { action: 'mixedRuntime', sessionId }),
  apiChatMixedAuthorize: (sessionId: string) => call<import('../shared/mixed-runtime.js').MixedRuntimeView | null>('marksApiChat:request', { action: 'mixedAuthorize', sessionId }),
  apiChatMixedRevoke: (sessionId: string) => call<import('../shared/mixed-runtime.js').MixedRuntimeView | null>('marksApiChat:request', { action: 'mixedRevoke', sessionId }),
  apiChatMixedSwitch: (sessionId: string, targetIndex?: number, trigger?: 'manual' | 'return') => call<{ result: import('../shared/mixed-runtime.js').MixedSwitchResult; view: import('../shared/mixed-runtime.js').MixedRuntimeView | null }>('marksApiChat:request', { action: 'mixedSwitch', sessionId, ...(targetIndex !== undefined ? { targetIndex } : {}), ...(trigger ? { trigger } : {}) }),
  apiChatMixedResolve: (sessionId: string, resolution: 'delivered' | 'abandon') => call<import('../shared/mixed-runtime.js').MixedRuntimeView | null>('marksApiChat:request', { action: 'mixedResolve', sessionId, resolution }),
  apiChatMixedSet: (sessionId: string, value: import('../shared/mixed-mode.js').MixedModeChat | null) => call<import('../shared/mixed-mode.js').MixedModeChat | null>('marksApiChat:request', { action: 'mixedSet', sessionId, value }),
  apiChatSetChatSettings: (sessionId: string, settings: { model?: string; effort?: import('../shared/api-chat.js').ApiChatEffort | null; approval?: import('../shared/api-chat.js').ApiChatApprovalMode; codexPermissions?: import('../shared/api-chat.js').CodexPermissionMode; route?: import('../shared/agent-engine.js').AgentEngineRoute; codexRevokePrefixes?: true; claudeNativeLoop?: boolean }) => call<import('../shared/api-chat.js').ApiChatView>('marksApiChat:request', { action: 'setChatSettings', sessionId, ...settings }),
  apiChatApprove: (sessionId: string, approvalId: string, decision: import('../shared/api-chat.js').ApiChatApprovalDecision) => call<import('../shared/api-chat.js').ApiChatView>('marksApiChat:request', { action: 'approve', sessionId, approvalId, decision }),
  cliAction: (module: import('../main/cli-modules.js').CliId, action: 'enable' | 'disable' | 'install' | 'update' | 'update-external' | 'stop', version?: string) => call<unknown>('marksCli:request', { action, module, ...(version ? { version } : {}) }),
  cliSessions: () => call<import('../main/cli-modules.js').CliSession[]>('marksCli:request', { action: 'sessions' }),
  /** `quickstart`: ZeroClaw's `zeroclaw quickstart` instead of its `zerocode` terminal. */
  cliCreateSession: (module: import('../main/cli-modules.js').CliId, projectId: string | null, kind?: 'quickstart' | 'claude-login' | 'claude-logout' | 'codex-login' | 'codex-logout') => call<import('../main/cli-modules.js').CliSession>('marksCli:request', { action: 'create', module, projectId, ...(kind ? { kind } : {}) }),
  cliDirectAccount: (module: 'claude' | 'codex') => call<import('../main/cli-modules.js').DirectAccountState>('marksCli:request', { action: 'account', module }),
  cliOpen: (sessionId: string, attachmentId: string, cols: number, rows: number) => call<{ id: string; cwd: string; session: string }>('marksCli:request', { action: 'open', sessionId, attachmentId, cols, rows }),
  cliWrite: (attachmentId: string, data: string) => call<void>('marksCli:request', { action: 'write', attachmentId, data }),
  cliResize: (attachmentId: string, cols: number, rows: number) => call<void>('marksCli:request', { action: 'resize', attachmentId, cols, rows }),
  cliAck: (attachmentId: string, count: number) => call<void>('marksCli:request', { action: 'ack', attachmentId, count }),
  cliDetach: (attachmentId: string) => call<void>('marksCli:request', { action: 'detach', attachmentId }),
  cliRenameSession: (sessionId: string, title: string) => call<void>('marksCli:request', { action: 'rename', sessionId, title }),
  cliDeleteSession: (sessionId: string) => call<void>('marksCli:request', { action: 'delete', sessionId }),
  onCliEvent: (listener: (event: { id: string; data?: string; exitCode?: number }) => void): (() => void) => {
    const wrapped = (_event: unknown, event: { id: string; data?: string; exitCode?: number }): void => listener(event);
    ipcRenderer.on('marksCli:event', wrapped);
    return () => ipcRenderer.removeListener('marksCli:event', wrapped);
  },
  agentOutputOpen: (id: string, sessionId: string, processId: number, incarnation: number) =>
    ipcRenderer.invoke('agentOutput:request', { action: 'open', id, sessionId, processId, incarnation }) as Promise<{ ok: true; data: true } | { ok: false; error: string }>,
  agentOutputClose: (id: string) => ipcRenderer.invoke('agentOutput:request', { action: 'close', id }) as Promise<{ ok: true; data: true } | { ok: false; error: string }>,
  onAgentOutput: (listener: (event: AgentOutputEvent) => void): (() => void) => {
    const wrapped = (_event: unknown, value: AgentOutputEvent): void => listener(value);
    ipcRenderer.on('agentOutput:event', wrapped);
    return () => ipcRenderer.removeListener('agentOutput:event', wrapped);
  },
  onTerminalEvent: (listener: (event: WorkspaceTerminalEvent) => void): (() => void) => {
    const wrapped = (_event: unknown, value: WorkspaceTerminalEvent): void => listener(value);
    ipcRenderer.on('workspaceTerminal:event', wrapped);
    return () => ipcRenderer.removeListener('workspaceTerminal:event', wrapped);
  },
  openLegalNotices: () => call<void>('plugins:legalNotices'),
  pluginsSnapshot: () => call<PluginSnapshot>('plugins:snapshot'),
  pluginsLocalSnapshot: () => call<LocalPluginsSnapshot>('plugins:localSnapshot'),
  pluginsLocalChooseDirectory: () => call<LocalPluginsSnapshot>('plugins:localChooseDirectory'),
  pluginsLocalClearDirectory: () => call<LocalPluginsSnapshot>('plugins:localClearDirectory'),
  pluginsLocalImportSkill: (key: string) => call<ManagedSkill[]>('plugins:localImportSkill', { key }),
  openDesignStatus: () => call<OpenDesignStatus>('plugins:openDesignStatus'),
  openDesignCliPlan: () => call<OpenDesignCliPlan>('plugins:openDesignCliPlan'),
  openDesignCliApply: (selected: OpenDesignCli[]) => call<OpenDesignCliResult>('plugins:openDesignCliApply', { selected }),
  openDesignCliUndo: () => call<OpenDesignCliUndoResult>('plugins:openDesignCliUndo'),
  pluginsInstall: (request: PluginInstallRequest) => call<PluginSnapshot>('plugins:install', request),
  pluginsConfigure: (id: string, patch: PluginConfigPatch) => call<PluginSnapshot>('plugins:configure', { id, patch }),
  pluginsRestart: (id: string) => call<PluginSnapshot>('plugins:restart', { id }),
  pluginsAuthenticate: (id: string) => call<PluginSnapshot>('plugins:authenticate', { id }),
  pluginsCancelAuthentication: (id: string) => call<PluginSnapshot>('plugins:cancelAuthentication', { id }),
  pluginsUpdate: (id: string) => call<PluginSnapshot>('plugins:update', { id }),
  pluginsUninstall: (id: string) => call<PluginSnapshot>('plugins:uninstall', { id }),
  pluginsSetEnabled: (id: string, enabled: boolean) => call<PluginSnapshot>('plugins:enabled', { id, enabled }),
  pluginsSetToolEnabled: (id: string, name: string, enabled: boolean) => call<PluginSnapshot>('plugins:tool', { id, name, enabled }),
  pluginsImportBundle: () => call<string | null>('plugins:importBundle'),
  onPluginsChanged: (listener: (snapshot: PluginSnapshot) => void): (() => void) => {
    const wrapped = (_event: unknown, snapshot: PluginSnapshot): void => listener(snapshot);
    ipcRenderer.on('plugins:changed', wrapped);
    return () => ipcRenderer.removeListener('plugins:changed', wrapped);
  },
  retainDraftAttachments: (ids: string[]) => call<void>('sessions:retainDraftAttachments', { ids }),
  chooseFiles: () => call<InputAttachment[]>('sessions:files'),
  chatGroups: () => call<ChatGroupsState>('chatGroups:get'),
  createChatGroup: (projectId: string, name: string) => call<{ group: ChatGroup; state: ChatGroupsState }>('chatGroups:create', { projectId, name }),
  renameChatGroup: (id: string, name: string) => call<ChatGroupsState>('chatGroups:rename', { id, name }),
  deleteChatGroup: (id: string) => call<ChatGroupsState>('chatGroups:delete', { id }),
  assignChatGroup: (sessionId: string, groupId: string | null) => call<ChatGroupsState>('chatGroups:assign', { sessionId, groupId }),
  moveChatProject: (sessionId: string, projectId: string | null, groupId?: string | null) =>
    call<{ from: string | null; fromGroup: string | null; groups: ChatGroupsState; summaries: SessionSummary[] }>('sessions:moveProject', { sessionId, projectId, ...(groupId !== undefined ? { groupId } : {}) }),
  petsList: () => call<PetLibraryState>('pets:list'),
  petsOverlayState: () => call<PetOverlayControlState>('pets:overlayState'),
  petsSetOverlayVisible: (visible: boolean) => call<PetOverlayControlState>('pets:overlayVisible', { visible }),
  /** The selected language's texts for the stopped-chat desktop notices (#855). */
  setStopNoticeTexts: (texts: Record<string, string>) => call<void>('ui:stopNoticeTexts', texts),
  setMainTexts: (texts: Record<string, string>) => call<void>('ui:mainTexts', texts),
  /** The interface language, kept by the app for the browser extension. */
  setUiLanguage: (language: string) => call<void>('ui:language', language),
  /** Settings backup. Saved keys go in only with a passphrase, and never come back to the page. */
  exportSettings: (includeKeys: boolean, passphrase?: string) =>
    call<{ file: string; keyCount: number } | null>('settings:export', { includeKeys, ...(passphrase !== undefined ? { passphrase } : {}) }),
  pickSettingsBackup: () => call<SettingsBackupChoice | null>('settings:importPick', undefined),
  importSettingsBackup: (token: string, includeKeys: boolean, passphrase?: string) =>
    // `warnings`: what went wrong after the settings were written, each a sentence of its own.
    call<{ state: AppState; changedCount: number; keyCount: number; warnings?: string[] }>('settings:importApply', { token, includeKeys, ...(passphrase !== undefined ? { passphrase } : {}) }),
  /** Local data backup (Settings > Backup and restore). Restoring is confirmed by a native dialog in the main process. */
  dataBackupState: () => call<import('../main/data-backup-ipc.js').DataBackupState>('dataBackup:state'),
  dataBackupSave: (settings: { enabled: boolean; time: string; directory: string; retention: number }) => call<import('../main/data-backup-ipc.js').DataBackupState>('dataBackup:save', settings),
  dataBackupChooseFolder: () => call<import('../main/data-backup-ipc.js').DataBackupState>('dataBackup:chooseFolder'),
  dataBackupNow: () => call<import('../main/data-backup-ipc.js').DataBackupState>('dataBackup:now'),
  dataBackupVerify: (name: string) => call<{ ok: boolean; state: import('../main/data-backup-ipc.js').DataBackupState }>('dataBackup:verify', { name }),
  dataBackupRestore: (name: string) => call<{ restored: boolean }>('dataBackup:restore', { name }),
  testPhonePush: () => call<void>('phonePush:test', undefined),
  connectTelegram: (token: string) => call<AppState>('telegram:connect', { token }),
  disconnectTelegram: () => call<AppState>('telegram:disconnect', undefined),
  testTelegram: () => call<void>('telegram:test', undefined),
  setPhonePushToken: (token: string) => call<AppState>('phonePush:token', { token }),
  markWhatsNewSeen: () => call<void>('ui:whatsNewSeen'),
  /** #1833: the first-run tour was taken, skipped or declined. */
  markTourDone: () => call<void>('ui:tourDone'),
  /** #1864: the desktop question waiting now, its answer from the app's window, and when it changes. */
  desktopAskPending: () => call<DesktopAskPending | null>('desktopAsk:pending'),
  computerControlGet: (sessionId: string, conversationId: string) =>
    call<import('../main/computer/control-session.js').ComputerControlState | null>('computerControl:get', { sessionId, conversationId }),
  computerControlAuthorizeCommand: (sessionId: string, conversationId: string) =>
    call<string | null>('computerControl:authorizeCommand', { sessionId, conversationId }),
  computerControlSet: (sessionId: string, conversationId: string, mode: 'safe' | 'complete', monitorIds: string[], commandTicket: string) =>
    call<{ state: import('../main/computer/control-session.js').ComputerControlState; desktopConnectorInUse: boolean } | null>('computerControl:set', { sessionId, conversationId, mode, monitorIds, commandTicket }),
  computerControlStop: (sessionId: string, conversationId: string) =>
    call<boolean>('computerControl:stop', { sessionId, conversationId }),
  onComputerControlChanged: (listener: (state: import('../main/computer/control-session.js').ComputerControlState | null) => void): (() => void) => {
    const wrapped = (_event: unknown, state: import('../main/computer/control-session.js').ComputerControlState | null): void => listener(state);
    ipcRenderer.on('computerControl:changed', wrapped);
    return () => ipcRenderer.removeListener('computerControl:changed', wrapped);
  },
  linuxMonitorsGet: () => call<import('../shared/linux-monitors.js').LinuxMonitorState>('desktop:linuxMonitors'),
  networkVncStatus: () => call<NetworkVncStatus>('networkVnc:status'),
  networkVncSettings: (patch: NetworkVncSettingsPatch) => call<import('../shared/network-vnc.js').NetworkVncSettings>('networkVnc:settings', patch),
  networkVpnConnect: (request: NetworkVncConnectRequest) => call<NetworkVncStatus>('networkVnc:connect', request),
  networkVpnDisconnect: (request: NetworkVncDisconnectRequest) => call<NetworkVncStatus>('networkVnc:disconnect', request),
  networkVncStart: (request: NetworkVncStartRequest) => call<NetworkVncCell>('networkVnc:start', request),
  networkVncStartBulk: (request: NetworkVncBulkStartRequest) => call<NetworkVncCell[]>('networkVnc:startBulk', request),
  networkVncTakeover: (request: NetworkVncTakeoverRequest) => call<NetworkVncCell>('networkVnc:takeover', request),
  networkVncLog: (port: number) => call<string>('networkVnc:log', { port }),
  networkVncStop: (port?: number) => call<NetworkVncStatus>('networkVnc:stop', port === undefined ? {} : { port }),
  linuxMonitorsSet: (monitorIds: string[]) =>
    call<import('../shared/linux-monitors.js').LinuxMonitorState>('desktop:linuxMonitorsSet', { monitorIds }),
  /** Explicit one-time GNOME screenshot consent check, never returns the screenshot itself. */
  linuxScreenshotConsent: () => call<{ pngBytes: number }>('desktop:linuxScreenshotConsent'),
  answerDesktopAsk: (id: string, choice: 'go' | 'not-now') => call<boolean>('desktopAsk:answer', { id, choice }),
  onDesktopAskPending: (listener: (pending: DesktopAskPending | null) => void): (() => void) => {
    const wrapped = (_event: unknown, pending: DesktopAskPending | null): void => listener(pending);
    ipcRenderer.on('desktopAsk:pending', wrapped);
    return () => ipcRenderer.removeListener('desktopAsk:pending', wrapped);
  },
  /** The one-time automatic plugin refresh offer: true turns it on; either answer is kept. */
  answerPluginRefreshOffer: (turnOn: boolean) => call<AppState>('pluginRefresh:offer', { turnOn }),
  petsImport: () => call<PetLibraryState | null>('pets:import'),
  petsSetEnabled: (id: string, enabled: boolean) => call<PetLibraryState>('pets:enabled', { id, enabled }),
  petsSetFavorite: (id: string, favorite: boolean) => call<PetLibraryState>('pets:favorite', { id, favorite }),
  petsDelete: (id: string) => call<PetLibraryState>('pets:delete', { id }),
  petsAsset: (id: string, preview = false) => call<PetRuntimeAsset>('pets:asset', { id, preview }),
  onPetOverlayStateChanged: (listener: (state: PetOverlayControlState) => void): (() => void) => {
    const wrapped = (_event: unknown, state: PetOverlayControlState): void => listener(state);
    ipcRenderer.on('pet-overlay:stateChanged', wrapped);
    return () => ipcRenderer.removeListener('pet-overlay:stateChanged', wrapped);
  },
  /** True right before a Keychain read that may wait on the macOS password prompt; false once it settled. */
  onKeychainWaiting: (listener: (waiting: boolean) => void): (() => void) => {
    const wrapped = (_event: unknown, waiting: boolean): void => listener(waiting === true);
    ipcRenderer.on('keychain:waiting', wrapped);
    return () => ipcRenderer.removeListener('keychain:waiting', wrapped);
  },
  keychainNoticeReady: () => call<void>('keychain:noticeReady'),
  onPetOverlayOpenOwner: (listener: (screen: 'chat' | 'pets') => void): (() => void) => {
    const wrapped = (_event: unknown, screen: 'chat' | 'pets'): void => listener(screen);
    ipcRenderer.on('pet-overlay:openOwner', wrapped);
    return () => ipcRenderer.removeListener('pet-overlay:openOwner', wrapped);
  },
  listSkills: () => call<SkillSummary[]>('skills:list'),
  listManagedSkills: () => call<ManagedSkill[]>('skills:managed'),
  skillsSetEnabled: (id: string, enabled: boolean) => call<ManagedSkill[]>('skills:setEnabled', { id, enabled }),
  skillsOpenFolder: (id: string) => call<boolean>('skills:openFolder', { id }),
  listRecommendedSkills: () => call<Array<{ id: string; name: string; description: string; installed: boolean }>>('skills:recommended'),
  listAgencyAgents: () => call<MarksAgencyCatalog>('skills:agencyCatalog'),
  importAgencyAgent: (path: string, commit: string) => call<ManagedSkill[]>('skills:agencyImport', { path, commit }),
  updateAgencyAgent: (path: string, commit: string, sha: string) => call<{ status: 'current' | 'updated'; skills: ManagedSkill[]; warning?: string }>('skills:agencyUpdate', { path, commit, sha }),
  installRecommendedSkill: (id: string) => call<ManagedSkill[]>('skills:installRecommended', { id }),
  skillsImport: (kind: 'folder' | 'file') => call<ManagedSkill[] | null>('skills:import', { kind }),
  skillsImportGithub: (url: string) => call<ManagedSkill[]>('skills:githubImport', { url }),
  skillsLinkGithub: (id: string, url: string) => call<ManagedSkill[]>('skills:githubLink', { id, url }),
  skillsCheckGithub: (id: string) => call<GitHubSkillUpdateCheck[]>('skills:githubCheck', { id }),
  skillsUpdateGithub: (id: string) => call<{ status: 'current' | 'updated'; skills: ManagedSkill[]; warning?: string }>('skills:githubUpdate', { id }),
  skillsRemove: (id: string) => call<ManagedSkill[]>('skills:remove', { id }),
  skillLibrary: (scope: SkillsDraftScope) => call<SkillLibrary>('skills:library', scope),
  dropFiles: async (files: File[]): Promise<Reply<InputAttachment[]>> => {
    if (!files.length || files.length > 20) return { ok: false, error: 'Attach up to 20 files per message' };
    try {
      const staged: Array<InputAttachment | undefined> = new Array(files.length);
      const paths: Array<{ index: number; path: string }> = [];
      const memory: Array<{ index: number; file: File }> = [];
      for (const [index, file] of files.entries()) {
        const path = webUtils.getPathForFile(file);
        if (!path && file.size > 12 * 1024 * 1024) return { ok: false, error: 'Pasted images must be 12 MB or smaller' };
        if (path) paths.push({ index, path });
        else memory.push({ index, file });
      }
      // Native disk drops carry only paths. Pathless clipboard/paste files have to materialize
      // bytes in the sandboxed preload; send those one at a time so their ArrayBuffers and IPC
      // copies do not all coexist in memory while preserving the original file order.
      if (paths.length) {
        const reply = await call<InputAttachment[]>('sessions:dropFiles', { files: paths.map(entry => entry.path) });
        if (!reply.ok) return reply;
        if (reply.data.length !== paths.length) return { ok: false, error: 'Could not stage the attachments' };
        for (const [offset, entry] of paths.entries()) staged[entry.index] = reply.data[offset];
      }
      for (const entry of memory) {
        const bytes = new Uint8Array(await entry.file.arrayBuffer());
        const reply = await call<InputAttachment[]>('sessions:dropFiles', { files: [{ name: entry.file.name, bytes }] });
        if (!reply.ok) return reply;
        if (reply.data.length !== 1) return { ok: false, error: 'Could not stage the attachment' };
        staged[entry.index] = reply.data[0];
      }
      if (staged.some(attachment => !attachment)) return { ok: false, error: 'Could not stage the attachments' };
      return { ok: true, data: staged as InputAttachment[] };
    } catch { return { ok: false, error: 'Could not read the attachment' }; }
  },
  attachText: (text: string) => call<InputAttachment>('sessions:attachText', { text }),
  getUsage: () => call<UsageOverview>('usage:get'),
  /** Codex's and Claude Code's usage from their logs here; `fresh` skips the 30-second cache. */
  getProviderUsage: (fresh = false) => call<ProviderUsage>('usage:providers', { fresh }),
  vault: (action: string, payload?: unknown) => {
    const allowed = ['status', 'list', 'create', 'recover', 'put', 'remove', 'reveal', 'changePassword', 'export', 'import', 'importGpg', 'pending', 'decide'];
    if (!allowed.includes(action)) return Promise.resolve({ ok: false as const, error: 'Unknown vault action' });
    return call<unknown>(`vault:${action}`, payload);
  },
  brain: (action: string, payload?: unknown) => {
    // Chat Marks: model memory administration is a fixed local-only IPC action list.
    const allowed: string[] = ['status','doctor','sources','settings.get','settings.set','recall','memories.list','memories.autoList','memories.autoDelete','memories.autoUndo','memories.search','memories.get','memories.save','chat.tools','chat.save','chat.saveLatestAnswer','memories.update','memories.delete','memories.export','pending.list','pending.decide','providers.test','providers.setKey','providers.importMarksCode', 'claudeMem.status', 'claudeMem.runtime', 'claudeMem.search', 'claudeMem.observer.status', 'claudeMem.observer.configure', 'claudeMem.observer.setKey', 'claudeMem.hooks.status', 'claudeMem.hooks.plan', 'claudeMem.hooks.apply', 'claudeMem.hooks.undo', 'claudeMem.batch', 'claudeMem.cancel', ...BRAIN_IMPORT_ACTIONS];
    if (!allowed.includes(action)) return Promise.resolve({ ok: false as const, error: 'Unknown Brain action' });
    return call<unknown>('marksBrain:request', { action, payload });
  },
  /** Dedicated session import with fixed actions; renderer never names an arbitrary file path. */
  sessionImport: (action: string, payload: Record<string, unknown> = {}) => {
    if (!(SESSION_IMPORT_ACTIONS as readonly string[]).includes(action)) return Promise.resolve({ ok: false as const, error: 'Unknown session import action' });
    return call<unknown>('marksSessionImport:request', { action, ...payload });
  },
  /** Chat Marks H2: copy, index and import progress of old history. */
  onBrainProgress: (listener: (event: BrainImportProgress) => void): (() => void) => {
    const handler = (_event: unknown, value: BrainImportProgress): void => listener(value);
    ipcRenderer.on('marksBrain:progress', handler);
    return () => ipcRenderer.removeListener('marksBrain:progress', handler);
  },
  onBrainApprovalsChanged: (listener: () => void): (() => void) => {
    const handler = (): void => listener();
    ipcRenderer.on('marksBrain:approvalsChanged', handler);
    return () => ipcRenderer.removeListener('marksBrain:approvalsChanged', handler);
  },
  onBrainAutoSaved: (listener: () => void): (() => void) => {
    const handler = (): void => listener();
    ipcRenderer.on('marksBrain:autoSaved', handler);
    return () => ipcRenderer.removeListener('marksBrain:autoSaved', handler);
  },
  /** The vault's pending chat requests changed; read them again with `vault('pending')`. */
  onVaultPendingChanged: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('vault:pending-changed', wrapped);
    return () => ipcRenderer.removeListener('vault:pending-changed', wrapped);
  },
  cluster: (action: 'view' | 'update' | 'capacity', payload?: { nickname?: string; enabled?: boolean; shareDefaultAccount?: boolean }) =>
    call<ClusterIdentityView | ClusterCapacityView>('cluster:request', { action, ...(payload ? { payload } : {}) }),
  remoteHosts: (action: string, payload?: unknown) => {
    if (!['list', 'save', 'delete', 'impact', 'trash', 'restore', 'test', 'install', 'cancel', 'unlock', 'prepareKey', 'credentialAnswer', 'masterKeyAnswer', 'fingerprint', 'trust', 'project', 'preview', 'import', 'pending', 'decide', 'mode', 'modeView'].includes(action)) return Promise.resolve({ ok: false as const, error: 'Unknown remote action' });
    return call<unknown>(`remoteHosts:${action}`, payload);
  },
  onRemoteApprovalsChanged: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('remoteHosts:pending-changed', wrapped);
    return () => ipcRenderer.removeListener('remoteHosts:pending-changed', wrapped);
  },
  onRemoteHostOperation: (listener: (event: { profileId: string; state: string; address: 'external' | 'internal'; deadlineAt?: number }) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: { profileId: string; state: string; address: 'external' | 'internal'; deadlineAt?: number }): void => listener(data);
    ipcRenderer.on('remoteHosts:operation', handler);
    return () => ipcRenderer.removeListener('remoteHosts:operation', handler);
  },
  onRemoteCredentialNeeded: (listener: (request: { id: string; profileId: string; profileName: string }) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, request: { id: string; profileId: string; profileName: string }) => listener(request);
    ipcRenderer.on('remoteHosts:credential-needed', handler);
    return () => ipcRenderer.removeListener('remoteHosts:credential-needed', handler);
  },
  onRemoteMasterKeyNeeded: (listener: (request: { id: string; profileName: string }) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, request: { id: string; profileName: string }) => listener(request);
    ipcRenderer.on('remoteHosts:master-key-needed', handler);
    return () => ipcRenderer.removeListener('remoteHosts:master-key-needed', handler);
  },
  /** Saves the Usage page as CSV through a save dialog; `divisor` is the page's token divisor. */
  exportUsage: (divisor: number) => call<{ saved: false } | { saved: true; name: string }>('usage:export', { divisor }),
  getState: () => call<AppState>('state:get'),
  marksPromptPreview: () => call<string>('marks:promptPreview'),
  resetPluginRefresh: () => call<AppState>('plugin-refresh:reset'),
  /** Sets an unreadable credentials file aside (kept as a backup) so keys can be saved again. */
  startFreshCredentials: () => call<{ state: AppState; setAside: boolean }>('credentials:start-fresh'),
  retryStoredCredentials: () => call<AppState>('credentials:retry'),
  recoverPreservedCredentials: (name: string) => call<AppState>('credentials:recover-preserved', { name }),
  saveSettings: (patch: SettingsPatch, base: SettingsPatch) => call<AppState>('settings:save', { patch, base }),
  addRoot: () => call<AppState>('roots:add'),
  /** A folder dropped on the window; only the preload can learn a dropped File's path. */
  addRootPath: (file: File) => call<AppState>('roots:addPath', { path: webUtils.getPathForFile(file) }),
  removeRoot: (name: string) => call<AppState>('roots:remove', { name }),
  renameRoot: (name: string, newName: string) => call<AppState>('roots:rename', { name, newName }),
  setApiKey: (value: string, profileId?: string) => call<AppState>('secret:set', { value, ...(profileId ? { profileId } : {}) }),
  addSetupProfile: (name: string) => call<AppState>('setup:profile', { action: 'add', name }),
  selectSetupProfile: (id: string) => call<AppState>('setup:profile', { action: 'select', id }),
  removeSetupProfile: (id: string) => call<AppState>('setup:profile', { action: 'remove', id }),
  // The goal loop's own credential. Same channel, named slot; the value only ever goes in.
  setGoalKey: (value: string) => call<AppState>('secret:set', { value, key: 'openRouterApiKey' }),
  // The same, for a custom provider endpoint. Optional: keyless local servers need nothing stored.
  setCustomProviderKey: (value: string) => call<AppState>('secret:set', { value, key: 'customProviderApiKey' }),
  listGoalModels: (offset: number, query = '') => call<GoalModelPage>('goal:models', { offset, query }),
  pickBinary: () => call<AppState>('binary:pick'),
  connect: () => call<AppState>('connection:connect'),
  disconnect: () => call<AppState>('connection:disconnect'),
  runDiagnostics: () => call<Diagnosis>('diagnostics:run'),
  // Commit & PR from Review (project-commit.ts).
  commitState: (projectId: string) => call<CommitState>('projectCommit:state', { projectId }),
  commitProject: (request: { projectId: string; message: string; paths: string[]; newBranch?: string; expectedToken: string }) =>
    call<{ commit: string; branch: string }>('projectCommit:commit', request),
  pushProject: (projectId: string) => call<{ branch: string; remote: string; tracking: boolean }>('projectCommit:push', { projectId }),
  createPullRequest: (projectId: string, title: string, body: string) =>
    call<{ url: string; via: 'gh' | 'existing' | 'browser' }>('projectCommit:pullRequest', { projectId, title, body }),
  setCommitFlow: (flow: CommitFlow) => call<boolean>('projectCommit:flow', { flow }),
  saveDiagnosticsReport: () => call<{ saved: false } | { saved: true; name: string }>('diagnostics:saveReport'),
  openFeedbackIssue: (report: { kind: 'bug'; what: string; steps?: string; frequency?: 'Every time' | 'Sometimes' | 'It happened once' }) =>
    call<{ trimmed: boolean }>('feedback:openIssue', report),
  requestDesktopAccessibility: () => call<AppState>('desktop:requestAccessibility'),
  repairDesktopAccess: () => call<AppState>('desktop:repairPermissions'),
  getLog: () => call<LogEntry[]>('log:get'),
  getLogText: () => call<string>('log:text'),
  getLogJson: () => call<string>('log:json'),
  writeClipboard: (text: string) => call<boolean>('clipboard:write', { text }),
  readClipboard: (primary = false) => call<string>('clipboard:read', { primary }),
  hasClipboardImage: () => call<boolean>('clipboard:hasImage'),
  readClipboardImage: () => call<{ name: string; mime: string; bytes: Uint8Array } | null>('clipboard:readImage'),
  composerCaptureSupport: () => call<{ enabled: boolean; reason: 'unsupported' | 'wayland' | 'x11-unavailable' | null }>('composer:captureSupport'),
  captureComposerScreen: () => call<{ name: string; mime: 'image/png'; bytes: Uint8Array }>('composer:captureScreen'),
  // A code block's Save: main asks where, in a native dialog, and `name` is only its suggestion.
  saveCode: (request: { text: string; name: string }) => call<{ done: 'saved'; name: string } | { done: 'cancelled' }>('code:save', request),
  exportMarkdown: (request: { id: string; scope: 'answer' | 'latest' | 'session'; turnId?: string; messageId?: string; target: 'clipboard' | 'file' }) =>
    call<{ done: 'copied' } | { done: 'saved'; name: string } | { done: 'cancelled' }>('sessions:exportMarkdown', request),
  sharePage: (request: { id: string; target: 'preview'; hide: boolean; lang: string } | { id: string; target: 'file'; preview: string }) =>
    call<{ done: 'preview'; preview: string; html: string; hidden: number } | { done: 'saved'; name: string } | { done: 'cancelled' }>('sessions:sharePage', request),
  // `external`: the system's own browser even for a page the CoS browser would open.
  openLink: (url: string, options: { external?: boolean } = {}) => call<boolean>('link:open', { url, ...(options.external ? { external: true } : {}) }),
  showCosBrowser: () => call<boolean>('cosBrowser:show'),
  perfSnapshot: () => call<import('../shared/perf.js').PerfSnapshot>('perf:snapshot'),
  perfCloseHeaviestIdle: () => call<import('../shared/perf.js').PerfCloseResult>('perf:closeHeaviestIdle'),
  openChatGpt: () => call<boolean>('chatgpt:open'),
  signOutChatGpt: () => call<boolean>('chatgpt:signOut'),
  openSetupBrowser: (browser: 'chrome' | 'edge' | 'brave' | 'firefox', page: 'extensions' | 'chatgpt') => call<boolean>('browser:setupOpen', { browser, page }),
  // Applies the update this app has already downloaded and verified: the app quits, the
  // installer runs, and the app comes back as the new version. It takes no argument because
  // there is nothing here to choose - the main process knows what is staged.
  modulesStatus: () => call<MarksModuleState[]>('modules:status'),
  marksAgentStatus: () => call<MarksAgentStatus>('marksAgent:status'),
  marksAgentAction: (action: MarksAgentAction) => call<MarksAgentStatus>('marksAgent:action', { action }),
  marksAgentLogin: () => call<boolean>('marksAgent:login'),
  marksAgentCancelLogin: () => call<boolean>('marksAgent:cancelLogin'),
  marksAgentOpenDeviceApproval: () => call<boolean>('marksAgent:openDeviceApproval'),
  onMarksAgentLoginEvent: (listener: (event: MarksAgentLoginEvent) => void): (() => void) => {
    const wrapped = (_event: unknown, value: unknown): void => { if (isMarksAgentLoginEvent(value)) listener(value); };
    ipcRenderer.on('marksAgent:login-event', wrapped);
    return () => ipcRenderer.removeListener('marksAgent:login-event', wrapped);
  },
  localLlmPreflight: () => call<import('../shared/local-llm.js').LocalLlmStatus>('localLlm:preflight'),
  marksLlmStatus: () => call<import('../main/marksllm-runtime.js').MarksLlmState>('marksLlm:status'),
  marksLlmRequestDownload: (model?:string) => call<import('../main/marksllm-runtime.js').MarksLlmState>('marksLlm:requestDownload',model?{model}:undefined),
  marksLlmAction: (action: import('../main/marksllm-runtime.js').MarksLlmAction, payload?: import('../main/marksllm-runtime.js').MarksLlmPayload) => call<import('../main/marksllm-runtime.js').MarksLlmState>('marksLlm:action', {action,payload}),
  moduleAction: (id: MarksModuleState['id'], action: MarksModuleAction, managementUrl?: string) => call<MarksModuleState[]>('modules:action', { id, action, managementUrl }),
  // Chat Marks: CLIProxyAPI management. The password only travels in; API keys come back masked.
  cliProxyStatus: (refresh = false) => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'status', refresh }),
  cliProxySetManagementKey: (key: string) => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'setManagementKey', key }),
  cliProxyCreateKey: () => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'createKey' }),
  cliProxyRevokeKey: (id: string) => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'revokeKey', id }),
  /** Lets an existing service save its config (systemd drop-in + ownership), after confirmation. */
  cliProxyRepairConfig: () => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'repairConfig' }),
  /** Installs or updates to `version`, the release the user confirmed. */
  cliProxyInstall: (mode: 'install' | 'update', version: string) => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'install', mode, version }),
  onCliProxyProgress: (listener: (progress: import('../shared/cliproxy.js').CliProxyInstallProgress) => void): (() => void) => {
    const wrapped = (_event: unknown, progress: import('../shared/cliproxy.js').CliProxyInstallProgress): void => listener(progress);
    ipcRenderer.on('marksCliProxy:progress', wrapped);
    return () => ipcRenderer.removeListener('marksCliProxy:progress', wrapped);
  },
  // Chat Marks: upstream OpenCode and ZeroClaw modules (official releases into the module folder).
  upstreamStatus: (module: import('../shared/upstream-module.js').UpstreamModuleId, refresh = false) => call<import('../shared/upstream-module.js').UpstreamModuleStatus>('marksUpstream:request', { action: 'status', module, refresh }),
  /** Installs or updates to `version`, the release the user confirmed. */
  upstreamInstall: (module: import('../shared/upstream-module.js').UpstreamModuleId, mode: 'install' | 'update', version: string) => call<import('../shared/upstream-module.js').UpstreamModuleStatus>('marksUpstream:request', { action: 'install', module, mode, version }),
  /** OpenCode's background service: Start / Stop / Restart (with the binary this app uses). */
  upstreamService: (op: import('../shared/upstream-module.js').OpenCodeServiceAction) => call<import('../shared/upstream-module.js').UpstreamModuleStatus>('marksUpstream:request', { action: 'service', module: 'opencode', op }),
  /** ZeroClaw's read-only key facts for its Settings page (no secrets). */
  upstreamZeroClawFacts: () => call<import('../shared/upstream-module.js').ZeroClawFacts>('marksUpstream:request', { action: 'facts', module: 'zeroclaw' }),
  upstreamMarksClawPreview: () => call<import('../shared/upstream-module.js').MarksClawMigrationPreview>('marksUpstream:request', { action: 'marksclaw-preview', module: 'zeroclaw' }),
  upstreamMarksClawImport: (ticket: string) => call<import('../shared/upstream-module.js').MarksClawMigrationResult>('marksUpstream:request', { action: 'marksclaw-import', module: 'zeroclaw', ticket }),
  onUpstreamProgress: (listener: (progress: import('../shared/upstream-module.js').UpstreamInstallProgress) => void): (() => void) => {
    const wrapped = (_event: unknown, progress: import('../shared/upstream-module.js').UpstreamInstallProgress): void => listener(progress);
    ipcRenderer.on('marksUpstream:progress', wrapped);
    return () => ipcRenderer.removeListener('marksUpstream:progress', wrapped);
  },
  // Chat Marks: Claude Code Router module (npm release into the module folder, its daemon, its web UI).
  ccrStatus: (refresh = false) => call<import('../shared/ccr-module.js').CcrStatus>('marksCcr:request', { action: 'status', refresh }),
  vmsView: () => call<import('../shared/vms.js').VmView>('marksVms:request', { action: 'view' }),
  vmsInit: (name: string, box: string, memory: number, cpus: number) => call<import('../shared/vms.js').VmView>('marksVms:request', { action: 'init', name, box, memory, cpus }),
  vmsRun: (name: string, op: import('../shared/vms.js').VmAction, confirmation?: string, dryRun = false) => call<import('../shared/vms.js').VmJob>('marksVms:request', { action: 'run', name, op, confirmation, dryRun }),
  vmsCancel: (name: string) => call<boolean>('marksVms:request', { action: 'cancel', name }),
  onVmsEvent: (listener: (job: import('../shared/vms.js').VmJob) => void): (() => void) => {
    const wrapped = (_event: unknown, job: import('../shared/vms.js').VmJob): void => listener(job);
    ipcRenderer.on('marksVms:event', wrapped);
    return () => ipcRenderer.removeListener('marksVms:event', wrapped);
  },
  /** Installs or updates to `version`, the release the user confirmed; `update-external` updates the user's own copy in place. */
  ccrInstall: (mode: import('../shared/ccr-module.js').CcrInstallMode, version: string) => call<import('../shared/ccr-module.js').CcrStatus>('marksCcr:request', { action: 'install', mode, version }),
  ccrService: (op: import('../shared/ccr-module.js').CcrServiceAction) => call<import('../shared/ccr-module.js').CcrStatus>('marksCcr:request', { action: 'service', op }),
  ccrAutoStart: (enabled: boolean) => call<import('../shared/ccr-module.js').CcrStatus>('marksCcr:request', { action: 'autoStart', enabled }),
  /** Opens CCR's web UI in the browser (main reads its address; it never reaches the renderer). */
  ccrOpenUi: () => call<import('../shared/ccr-module.js').CcrStatus>('marksCcr:request', { action: 'openUi' }),
  onCcrProgress: (listener: (progress: import('../shared/ccr-module.js').CcrInstallProgress) => void): (() => void) => {
    const wrapped = (_event: unknown, progress: import('../shared/ccr-module.js').CcrInstallProgress): void => listener(progress);
    ipcRenderer.on('marksCcr:progress', wrapped);
    return () => ipcRenderer.removeListener('marksCcr:progress', wrapped);
  },
  installUpdate: () => call<boolean>('update:install'),
  /** Check/stage/apply supported updates and request one connector refresh round. May restart. */
  updateAll: (restartVersion?: string) => call<import('../shared/types.js').UpdateAllResult>('update:all', restartVersion),
  downloadUpdate: () => call<boolean>('update:download'),
  /** Settings opened: re-check for an update if the last answer is older than ten minutes. */
  refreshUpdate: () => call<boolean>('update:refresh'),

  // Sessions, compaction and the browser bridge. Everything here is read-only or a
  // named action; there is still no channel that takes a path or a command.
  listSessions: (options?: { cursor?: SessionListCursor; limit?: number; projectId?: string; archived?: boolean; search?: string }) =>
    call<SessionList>('sessions:list', options ?? {}),
  unfinishedSessions: () => call<{ rows: UnfinishedResumeRow[]; slots: number }>('sessions:unfinished'),
  resumeUnfinishedOne: (id: string, mode: 'resume' | 'retry' | 'recreate') =>
    call<boolean>('sessions:resumeUnfinishedOne', { id, mode }),
  resumeAllUnfinished: () =>
    call<{attempted:number;succeeded:number;failures:number;deferred:number;openedIds:string[];queuedIds:string[]}>('sessions:resumeAllUnfinished'),
  listProjects: () => call<LocalProject[]>('projects:list'),
  projectTaskPoolLoopStatus: (projectId: string) => call<{ enabled: boolean; intervalMinutes: 5 | 10; lastCheckAt: number | null; nextCheckAt: number | null; inFlight?: boolean; waitReason: 'active-turn' | 'queued-input' | null; waitSince: number | null; waitDetail: string | null }>('projectTaskPoolLoop:request', { action: 'status', projectId }),
  projectTaskPoolLoopSet: (projectId: string, enabled: boolean, intervalMinutes: 5 | 10) => call<{ enabled: boolean; intervalMinutes: 5 | 10; lastCheckAt: number | null; nextCheckAt: number | null; inFlight?: boolean; waitReason: 'active-turn' | 'queued-input' | null; waitSince: number | null; waitDetail: string | null }>('projectTaskPoolLoop:request', { action: 'set', projectId, enabled, intervalMinutes }),
  renameProject: (id: string, name: string) => call<LocalProject>('projects:rename', { id, name }),
  // `chatgpt: 'later'`: the person picks a new or an existing ChatGPT Project next (#1756).
  addProject: (options?: { chatgpt?: 'later' }) => call<LocalProject | null>('projects:add', options ?? {}),
  addRemoteProject: (address: string, folder: string, options?: { chatgpt?: 'later' }) => call<LocalProject>('projects:addRemote', { address, folder, ...(options ?? {}) }),
  addRemoteProfileProject: (profileId: string, folder: string) => call<LocalProject | null>('projects:addRemoteProfile', { profileId, folder }),
  syncRemoteProfileProject: (projectId: string, direction: 'pull' | 'push') => call<{ files: number; bytes: number; skipped: number } | null>('projects:syncRemoteProfile', { projectId, direction }),
  retryChatgptProject: (id: string, sessionId?: string) => call<LocalProject | null>('projects:chatgpt-retry', { id, ...(sessionId ? { sessionId } : {}) }),
  chatgptProjectChoices: (sessionId?: string) => call<ChatgptProjectChoice[]>('projects:chatgpt-choices', sessionId ? { sessionId } : {}),
  linkChatgptProject: (id: string, chatgptId: string, sessionId?: string) => call<LocalProject>('projects:chatgpt-link', { id, chatgptId, ...(sessionId ? { sessionId } : {}) }),
  createChatgptProject: (id: string, options: { replace?: boolean } = {}, sessionId?: string) => call<LocalProject>('projects:chatgpt-create', { id, ...(options.replace ? { replace: true } : {}), ...(sessionId ? { sessionId } : {}) }),
  unlinkChatgptProject: (id: string, sessionId?: string) => call<LocalProject>('projects:chatgpt-unlink', { id, ...(sessionId ? { sessionId } : {}) }),
  removeProject: (id: string) => call<LocalProject>('projects:remove', { id }),
  setProjectColor: (id: string, color: ProjectColor | null) => call<LocalProject>('projects:color', { id, color }),
  setProjectSecretsShieldOff: (id: string, off: boolean) => call<LocalProject>('projects:secrets-shield', { id, off }),
  /** #1689: a project's related folders, each available or not. */
  relatedFolders: (id: string) => call<RelatedFolderView[]>('projects:related', { id }),
  setRelatedFolders: (id: string, folders: string[]) => call<RelatedFolderView[]>('projects:related-set', { id, folders }),
  /** #1826: a chat's schedule (one per chat), or null. */
  getSchedule: (sessionId: string) => call<ScheduledRun | null>('schedules:get', { sessionId }),
  listSchedules: () => call<ScheduledRunListItem[]>('schedules:list'),
  runScheduleNow: (sessionId: string) => call<boolean>('schedules:runNow', { sessionId }),
  saveSchedule: (request: { sessionId: string; text: string; repeat: ScheduleRepeat; until: number | null; catchUp?: boolean }) => call<ScheduledRun>('schedules:save', request),
  pauseSchedule: (sessionId: string, paused: boolean) => call<ScheduledRun | null>('schedules:pause', { sessionId, paused }),
  deleteSchedule: (sessionId: string) => call<boolean>('schedules:delete', { sessionId }),
  listProjectFiles: (projectId: string, directory = '') => call<ProjectDirectoryListing>('projectFiles:list', { projectId, directory }),
  watchProjectFiles: (projectId: string | null, directories: string[]) => call<boolean>('projectFiles:watch', { projectId, directories }),
  onProjectFilesChanged: (listener: (event: ProjectFilesChanged) => void): (() => void) => {
    const wrapped = (_event: unknown, change: ProjectFilesChanged): void => listener(change);
    ipcRenderer.on('projectFiles:changed', wrapped);
    return () => ipcRenderer.removeListener('projectFiles:changed', wrapped);
  },
  previewProjectFile: (projectId: string, path: string) => call<ProjectFilePreview>('projectFiles:preview', { projectId, path }),
  createProjectFileEntry: (projectId: string, directory: string, name: string, kind: 'file' | 'directory') =>
    call<ProjectFileMutationResult>('projectFiles:create', { projectId, directory, name, kind }),
  renameProjectFileEntry: (projectId: string, path: string, name: string) => call<ProjectFileMutationResult>('projectFiles:rename', { projectId, path, name }),
  saveProjectFile: (projectId: string, path: string, text: string, expectedModifiedAt: string, expectedBytes: number, expectedRevision: string) =>
    call<ProjectFileSaveResult>('projectFiles:save', { projectId, path, text, expectedModifiedAt, expectedBytes, expectedRevision }),
  deleteProjectFileEntry: (projectId: string, path: string) => call<boolean>('projectFiles:delete', { projectId, path }),
  revealProjectFileEntry: (projectId: string, path = '') => call<boolean>('projectFiles:reveal', { projectId, path }),
  attachProjectFile: (projectId: string, path: string) => call<InputAttachment>('projectFiles:attach', { projectId, path }),
  getProjectGitSnapshot: (projectId: string, baseRef?: string) => call<ProjectGitSnapshot>('projectGit:snapshot', { projectId, ...(baseRef ? { baseRef } : {}) }),
  getProjectGitDiff: (projectId: string, path: string, baseRef?: string, expectedRevision?: string) => call<ProjectGitDiff>('projectGit:diff', {
    projectId, path, ...(baseRef ? { baseRef } : {}), ...(expectedRevision ? { expectedRevision } : {})
  }),
  restoreCheckpoint: (projectId: string, checkpointId: string, paths: string[] | null, expectedRevision: string) =>
    call<CheckpointRestoreResult>('checkpoints:restore', { projectId, checkpointId, paths, expectedRevision }),
  restoreTurnCheckpoint: (sessionId: string, turnId: string, from: number) =>
    call<TurnCheckpointRestoreResult>('checkpoints:restoreTurn', { sessionId, turnId, from }),
  getChatEdits: (id: string, projectId: string) => call<ChatEdits | null>('sessions:chatEdits', { id, projectId }),
  getToolEditReview: (sessionId: string, callId: string, changeIndex: number, projectId?: string) =>
    call<ToolEditReview | null>('sessions:toolEditReview', { sessionId, callId, changeIndex, ...(projectId ? { projectId } : {}) }),
  /** #1827: what one answer changed, per file, read from the turn's first event (`from`, a sequence number) on. */
  turnChanges: (sessionId: string, turnId: string, from: number) =>
    call<{ changes: TurnFileChange[]; total: number; checkpointRef?: string }>('sessions:turnChanges', { sessionId, turnId, from }),
  turnFileDiff: (sessionId: string, turnId: string, from: number, path: string) => call<{ before: string; after: string } | null>('sessions:turnFileDiff', { sessionId, turnId, from, path }),
  onProjectGitChanged: (listener: (event: ProjectGitChanged) => void): (() => void) => {
    const wrapped = (_event: unknown, change: ProjectGitChanged): void => listener(change);
    ipcRenderer.on('projectGit:changed', wrapped);
    return () => ipcRenderer.removeListener('projectGit:changed', wrapped);
  },
  getSessionImage: (id: string, assetId: string) => call<string | null>('sessions:image', { id, assetId }),
  getImageStorage: (id?: string) => call<ImageStorageInfo>('sessions:imageStorage', id ? { id } : undefined),
  clearImageStorage: (mode: ImageStorageClearMode, id?: string) =>
    call<ImageStorageClearResult>('sessions:clearImageStorage', id ? { mode, id } : { mode }),
    getSession: (id: string, options?: { from?: number; before?: number; after?: number; limit?: number; actions?: boolean }) =>
    call<SessionDetail>('sessions:events', { id, ...options }),
  stopSessionTurn: (id: string, expectedTurnId: string, expectedConversationId?: string | null) =>
    call<SessionControlsView>('sessions:stopTurn', { id, expectedTurnId, ...(expectedConversationId ? { expectedConversationId } : {}) }),
  releaseSessionFinish: (id: string, expectedTurnId: string) => call<SessionControlsView>('sessions:releaseFinish', { id, expectedTurnId }),
  generateFinishGoal: (id: string, expectedTurnId: string) => call<string>('sessions:generateFinishGoal', { id, expectedTurnId }),
  getChatModels: () => call<ChatModelCatalog>('chatModels:get'),
  browserPreferences: (patch: Partial<BrowserPreferences> = {}) => call<BrowserPreferences>('browser:preferences', patch),
  companionDiagnostics: () => call<CompanionDiagnostics | null>('bridge:diagnostics'),
  requestChatModels: () => call<ChatModelCatalog>('chatModels:request'),
  onToolApprovalNotice: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('setup:toolApprovalNotice', wrapped);
    return () => ipcRenderer.removeListener('setup:toolApprovalNotice', wrapped);
  },
  onChatModelsChanged: (listener: (catalog: ChatModelCatalog) => void): (() => void) => {
    const wrapped = (_event: unknown, catalog: ChatModelCatalog): void => listener(catalog);
    ipcRenderer.on('chatModels:changed', wrapped);
    return () => ipcRenderer.removeListener('chatModels:changed', wrapped);
  },
  getSessionControls: (id: string) => call<SessionControlsView>('sessions:controls', { id }),
  resumeAutomaticSends: () => call<boolean>('automation:resumeNow'),
  answerUserRequest: (id: string, requestId: string, answer: 'done' | 'skipped') =>
    call<NonNullable<SessionControlsView['userRequests']>>('sessions:answerUserRequest', { id, requestId, answer }),
  cancelRecovery: (id: string) => call<boolean>('sessions:cancelRecovery', { id }),
  pickupNow: (id: string, shown: { next: 'queue' | 'goal' | 'loop' | 'continue'; stoppedAt: number }) =>
    call<{ ok: true; did: 'queued' | 'retrying' } | { ok: false; code: 'no-chat' | 'history-limit' | 'nothing-waiting' | 'changed' | 'not-sent' | 'not-started' }>('sessions:pickupNow', { id, ...shown }),
  setSessionAutomation: (id: string, automation: SessionControlsView['automation'], afterTurn?: boolean) => call<SessionControlsView>('sessions:automation', { id, automation, afterTurn }),
  setSessionObjective: (id: string, text: string, mode: 'goal' | 'loop') => call<SessionControlsView>('sessions:objective', { id, text, mode }),
  compactSession: (id: string, focus?: string) => call<SessionControlsView>('sessions:compact', focus ? { id, focus } : { id }),
  resumeFromHandoff: (id: string, handoffId: string, ticket?: { token: string; openedAt: number; from: string }) => call<SessionControlsView>('sessions:resumeFromHandoff', { id, handoffId, ...(ticket ? { ticket } : {}) }),
  /** Continue a chat that belongs to another ChatGPT account in a new chat of the current one. */
  continueWaitingChat: (id: string) => call<SessionControlsView>('sessions:continueWaiting', { id }),
  migrateSessionAccount: (id: string) => call<SessionControlsView>('sessions:migrateAccount', { id }),

  cancelSessionCompaction: (id: string) => call<SessionControlsView>('sessions:cancelCompaction', { id }),
  retrySessionResume: (id: string) => call<SessionControlsView>('sessions:retryResume', { id }),
  draftTaskPlan: (text: string, backend: 'api' | 'chatgpt', requestId?: string) => call<string[]>('sessions:plan', { text, backend, requestId }),
  sendInput: (input: InputArgs) => call<InputEntry>('sessions:send', input),
  retryInputBrowser: (id: string) => call<InputEntry | null>('sessions:retryBrowser', { id }),
  listInputs: () => call<InputEntry[]>('sessions:outbox'),
  listPausedHelpers: () => call<Array<{ id: string; sourceSessionId: string }>>('sessions:pausedHelpers'),
  runningTools: (conversationIds: string[]) => call<RunningToolActivity[]>('sessions:runningTools', { conversationIds }),
  turnTraces: (id: string, turnIds: string[]) => call<Record<string, TurnTrace>>('sessions:traces', { id, turnIds }),
  runningProcesses: (sessionId: string) => call<RunningExecProcess[]>('sessions:runningProcesses', { sessionId }),
  stopProcess: (sessionId: string, processId: number, incarnation: number) =>
    call<boolean>('sessions:stopProcess', { sessionId, processId, incarnation }),
  onBackgroundProcessesChanged: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('sessions:backgroundExecChanged', wrapped);
    return () => ipcRenderer.removeListener('sessions:backgroundExecChanged', wrapped);
  },
  retryHelper: (id: string, sourceSessionId: string) => call<boolean>('sessions:retryHelper', { id, sourceSessionId }),
  editQueuedInput: (id: string, text: string, afterTurn?: boolean) => call<boolean>('sessions:editInput', { id, text, afterTurn }),
  sendQueuedInputNow: (id: string) => call<boolean>('sessions:sendQueuedNow', { id }),
  retryQueuedPickup: (id: string) => call<boolean>('sessions:retryPickup', { id }),
  reorderQueuedInputs: (sessionId: string, ids: string[]) => call<boolean>('sessions:reorderInputs', { sessionId, ids }),
  cancelInput: (id: string) => call<boolean>('sessions:cancelInput', { id }),
  setInputAutomation: (id: string, mode: 'off' | 'goal' | 'loop', loopAfterTurn?: boolean) => call<boolean>('sessions:inputAutomation', { id, mode, loopAfterTurn }),
  setZoom: (factor: number) => call<number>('window:zoom', { factor }),
  getZoom: () => call<number>('window:getZoom'),
  openSessionChat: (id: string) => call<boolean>('sessions:openChat', { id }),
  openConversationChat: (conversationId: string) => call<boolean>('sessions:openConversationChat', { conversationId }),
  /** Opens only the exact approval conversation in the browser proven to own its session/slot. */
  openApprovalInBrowser: (target: { sessionId: string; cardId: string }) =>
    call<boolean>('sessions:openApprovalInBrowser', target),
  /** ChatGPT's tool approval card in this chat's page, as the app may show it (2.1.38). */
  approvalCard: (id: string) => call<ApprovalCardView | null>('sessions:approvalCard', { id }),
  approvalCards: (id: string) => call<ApprovalCardView[]>('sessions:approvalCards', { id }),
  approvalInbox: () => call<Array<{conversationId:string;sessionId:string|null;card:ApprovalCardView}>>('sessions:approvalInbox'),
  /** Force a fresh observation in this conversation's existing ChatGPT tab; never consent. */
  rereadApprovalCard: (id: string, cardId: string) =>
    call<ApprovalRereadResult>('sessions:rereadApprovalCard', { id, cardId }),
  projectApprovalGrants: () => call<import('../main/approval-project-grants.js').ProjectApprovalView[]>(
    'sessions:projectApprovalGrants',undefined),
  revokeProjectApproval: (id: string) => call<boolean>('sessions:revokeProjectApproval',{id}),
  globalUntilRestartApproval: () => call<import('../main/approval-project-grants.js').GlobalUntilRestartApproval|null>(
    'sessions:globalUntilRestartApproval',undefined),
  revokeGlobalUntilRestartApproval: (id: string) => call<boolean>('sessions:revokeGlobalUntilRestartApproval',{id}),
  unattributedApprovalCards: () => call<Array<{ conversationId: string; cards: ApprovalCardView[] }>>('sessions:unattributedApprovalCards'),
  rereadUnattributedApprovalCard: (conversationId: string, cardId: string) =>
    call<ApprovalRereadResult>('sessions:rereadUnattributedApprovalCard', { conversationId, cardId }),
  approvalExactRules: () => call<import('../main/approval-exact-rules.js').ApprovalExactRule[]>('sessions:approvalExactRules'),
  createExactApprovalRule: (id:string,cardId:string) => call<import('../main/approval-exact-rules.js').ApprovalExactRule>('sessions:createExactRule',{id,cardId}),
  revokeExactApprovalRule: (id:string) => call<boolean>('sessions:revokeExactRule',{id}),
  approvalBatchCount: (originSessionId?:string) => call<number>('sessions:approvalBatchCount',originSessionId?{originSessionId}:{}),
  approveSafeBatch: (originSessionId?:string) => call<{approved:number;excluded:number}>('sessions:approveSafeBatch',originSessionId?{originSessionId}:{}),
  approvalAllCount: (originSessionId?:string) => call<number>('sessions:approvalAllCount',originSessionId?{originSessionId}:{}),
  approveAllCeo: (originSessionId?:string) => call<{approved:number;excluded:number}>('sessions:approveAllCeo',originSessionId?{originSessionId}:{}),
  approvalBlanketDiagnosis: (id: string, cardId: string) => call<import('../main/approval-blanket.js').ApprovalBlanketDiagnosis | null>(
    'sessions:approvalBlanketDiagnosis', { id, cardId }),
  approvalBlankets: (id: string) => call<ApprovalBlanketGrant[]>('sessions:approvalBlankets', { id }),
  revokeApprovalBlanket: (id: string, grantId: string) => call<boolean>('sessions:revokeApprovalBlanket', { id, grantId }),
  followSessionTab: (id: string | null) => call<boolean>('sessions:followTab', { id }),
  // Stops a chat this app cannot stop in the page: every tool call it has already been proved
  // to own is refused until it is released. Returns the whole blocked set, so one press
  // repaints without a second read.
  setSessionBlocked: (id: string, blocked: boolean) => call<string[]>('sessions:block', { id, blocked }),
  setSessionTrusted: (id: string, expectedConversationId: string, trusted: boolean) =>
    call<string[]>('sessions:trust', { id, expectedConversationId, trusted }),
  deleteSession: (id: string) => call<boolean>('sessions:delete', { id }),
  archiveSession: (id: string, archived: boolean) => call<SessionSummary>('sessions:archive', { id, archived }),
  setSessionPins: (ids: string[]) => call<boolean>('sessions:setPins', { ids }),
  /** Chats matching every word of `query`, by title first, then by what was said in them. */
  searchSessions: (query: string, primeOnly?: boolean) => call<SessionSearchReply>('sessions:search', primeOnly ? { query, primeOnly } : { query }),
  locateSearchMatch: (id: string, query: string) => call<SessionSearchLocation | null>('sessions:locate-match', { id, query }),
  locateMessage: (id: string, messageId: string) => call<SessionSearchLocation | null>('sessions:locate-message', { id, messageId }),
  listBookmarks: (id: string) => call<SessionBookmark[]>('sessions:bookmarks', { id }),
  setBookmark: (id: string, messageId: string, excerpt: string, messageTime: number, on: boolean) =>
    call<SessionBookmark[]>('sessions:bookmark', { id, messageId, excerpt, messageTime, on }),
  findInChat: (id: string, query: string) => call<SessionSearchLocation[]>('sessions:find', { id, query }),
  /** The chat's own name in the app; null clears it and ChatGPT's title shows again. */
  checkWebChatTitle: (id: string) => call<'match' | 'different' | 'unavailable'>('sessions:checkWebTitle', { id }),
  prepareWebRename: (id: string, editId: string) => call<boolean>('sessions:prepareWebRename', { id, editId }),
  renameSession: (id: string, title: string | null, editId?: string) => call<boolean>('sessions:rename', { id, title, editId }),
  getHandoff: (id: string, handoffId?: string) => call<Handoff | null>('handoff:get', { id, handoffId }),

  unpairExtension: () => call<AppState>('bridge:unpair'),
  downloadExtension: () => call<boolean>('bridge:downloadExtension'),
  // The renderer can ask where the extension is and ask for it to be opened, but the
  // path it gets back is only ever displayed: the open happens in the main process
  // against a folder the renderer never chose.
  extensionPath: () => call<string | null>('bridge:extensionPath'),
  openExtensionFolder: () => call<string>('bridge:openExtensionFolder'),

  getSwarm: () => call<SwarmState>('swarm:get'),
  archiveAllWorkers: (sessionId: string) => call<import('../main/worker-cleanup.js').WorkerCleanupReport>('swarm:archiveAll', { sessionId }),
  archiveFinishedWorkers: () => call<import('../main/worker-auto-archive.js').FinishedWorkerArchiveReport>('swarm:archiveFinished'),
  resetSwarm: () => call<SwarmState>('swarm:reset'),
  // Clearing the prime ends the run; clearing a worker frees that slot. Which of the two
  // happened comes back in the result — the renderer does not decide it.
  clearAgent: (id: string, runId?: string) => call<ClearAgentResult>('swarm:clearAgent', { id, runId }),
  /** Review only. Scans retained broker-owned checkouts on demand, never at app startup. */
  listWorktreeCleanupOffers: () => call<WorkerWorktreeCleanupOffer[]>('swarm:worktreeCleanupList'),
  /** Main process asks the user for explicit approval before discarding checkout files. */
  removeWorktreeCleanupOffer: (runId: string, agentId: string) =>
    call<WorkerWorktreeCleanupResult>('swarm:worktreeCleanupRemove', { runId, agentId }),

  onStateChanged: (listener: (state: AppState) => void): (() => void) => {
    const wrapped = (_event: unknown, state: AppState): void => listener(state);
    ipcRenderer.on('state:changed', wrapped);
    return () => ipcRenderer.removeListener('state:changed', wrapped);
  },
  onLogEntry: (listener: (entry: LogEntry) => void): (() => void) => {
    const wrapped = (_event: unknown, entry: LogEntry): void => listener(entry);
    ipcRenderer.on('log:entry', wrapped);
    return () => ipcRenderer.removeListener('log:entry', wrapped);
  },
  /** `change` names changed transcript owners; without it only catalog/controls changed. */
  onSessionChanged: (listener: (change?: SessionChange) => void): (() => void) => {
    const wrapped = (_event: unknown, change?: SessionChange): void => listener(change);
    ipcRenderer.on('session:changed', wrapped);
    return () => ipcRenderer.removeListener('session:changed', wrapped);
  },
  /** #1802: the main process decided a sound plays now. */
  onSoundCue: (listener: (kind: SoundCue) => void): (() => void) => {
    const wrapped = (_event: unknown, kind: SoundCue): void => listener(kind);
    ipcRenderer.on('sound:cue', wrapped);
    // From now on a cue reaches this page; until then main does not count one as played.
    ipcRenderer.send('sound:ready');
    return () => ipcRenderer.removeListener('sound:cue', wrapped);
  },
  onWriteSession: (listener: (id: string) => void): (() => void) => {
    const wrapped = (_event: unknown, id: string): void => listener(id);
    ipcRenderer.on('session:write', wrapped);
    return () => ipcRenderer.removeListener('session:write', wrapped);
  },
  onTaskProgress: (listener: (progress: TaskProgress) => void): (() => void) => {
    const wrapped = (_event: unknown, progress: TaskProgress): void => listener(progress);
    ipcRenderer.on('task:progress', wrapped);
    return () => ipcRenderer.removeListener('task:progress', wrapped);
  },
  cancelTaskRequest: (requestId: string) => call<boolean>('tasks:cancel', { requestId }),
  draftGoalOpening: (text: string, mode: 'goal' | 'loop', requestId: string) =>
    call<{ reply: string; model: string }>('sessions:goalOpening', { text, mode, requestId }),
  onSwarmChanged: (listener: (state: SwarmState) => void): (() => void) => {
    const wrapped = (_event: unknown, state: SwarmState): void => listener(state);
    ipcRenderer.on('swarm:changed', wrapped);
    return () => ipcRenderer.removeListener('swarm:changed', wrapped);
  }
};

export type AppApi = typeof api;

contextBridge.exposeInMainWorld('api', api);
