import type { AppApi } from '../preload/index.js';
import { t, onLanguageChange, ui } from './i18n.js';
import { createWorkspaceTerminal } from './workspace-terminal.js';
import type { LocalProject } from '../shared/projects.js';
import { isReservedCompanyHostName, RESERVED_HOST_NAME_MESSAGE, LEGACY_HOST_NAME_MESSAGE } from '../shared/remote-host-names.js';
import { askConfirm, askFields } from './ask-dialog.js';
import { createDecisionModal, presentDecisionModal } from './decision-modal.js';

interface Host { id: string; name: string; type: string; host: string; port: number; user: string;
  internalHost?: string; preferredAddress?: 'internal' | 'external' }
interface RemovedHost { profile: Host; removedAt: number }
interface HostImpact { profile: Host; projects: number; passwordSaved: boolean | null }
interface Reply { ok: boolean; data?: unknown; error?: string }
export function initRemoteHostsUi(api: AppApi): void {
  const root = document.getElementById('remoteHosts'); if (!root) return;
  const walker = document.createTreeWalker(root, 4);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text, original = node.textContent ?? '', source = original.trim();
    if (source) ui(node, 'textContent', () => original.replace(source, t(source)));
  }
  const input = (id: string) => root.querySelector<HTMLInputElement>(`#${id}`)!;
  const call = (action: string, payload?: unknown) => api.remoteHosts(action, payload) as Promise<Reply>;
  const offCredentials = api.onRemoteCredentialNeeded(request => void (async () => {
    const answer = await askFields(t('SSH password'), [
      { label: t('Server password'), type: 'password' },
      { label: t('Save password in Cofre K'), type: 'checkbox', optional: true }
    ]);
    // Always settle the exact request, including on Cancel; never retain values in state.
    await call('credentialAnswer', answer
      ? { id: request.id, password: answer[0], remember: answer[1] === 'true' }
      : { id: request.id, cancel: true });
  })());
  const offMasterKey = api.onRemoteMasterKeyNeeded(request => void (async () => {
    if (!await askConfirm(t('Create master key'), t('Prepare or synchronize the master key for this user and root?'))) {
      await call('masterKeyAnswer', { id: request.id, confirmed: false }); return;
    }
    const answer = await askFields(t('Create master key'), [
      { label: t('Optional master key passphrase'), type: 'password', optional: true }
    ]);
    await call('masterKeyAnswer', answer ? { id: request.id, confirmed: true, ...(answer[0] ? { passphrase: answer[0] } : {}) }
      : { id: request.id, confirmed: false });
  })());
  const message = root.querySelector<HTMLElement>('#remoteMessage')!;
  const rows = root.querySelector<HTMLElement>('#remoteRows')!;
  const trashRows = root.querySelector<HTMLElement>('#remoteTrashRows')!;
  const previewRows = root.querySelector<HTMLElement>('#remotePreviewRows')!;
  const pending = root.querySelector<HTMLElement>('#remotePending')!;
  const terminalMount = root.querySelector<HTMLElement>('#remoteTerminalMount')!;
  let editingHostId: string | null = null;
  let editingHost: Host | null = null;
  let busy = false;
  let shownTab = false;
  let installingHost: Host | null = null;
  let installCancelled = false;
  let installOperationId: string | null = null;
  let deadlineTimer: ReturnType<typeof setInterval> | null = null;
  let operationDeadlineAt: number | null = null;
  const operationState = root.querySelector<HTMLElement>('#remoteOperationState');
  const operationDeadline = root.querySelector<HTMLElement>('#remoteOperationDeadline');
  const cancelOperation = root.querySelector<HTMLButtonElement>('#remoteOperationCancel');
  function status(value: string): void {
    if (operationState) operationState.textContent = t(value);
    if (cancelOperation) cancelOperation.hidden = !installingHost;
  }
  function clearDeadline(): void {
    if (deadlineTimer) clearInterval(deadlineTimer);
    deadlineTimer = null; operationDeadlineAt = null;
    if (operationDeadline) operationDeadline.textContent = '';
  }
  function showDeadline(deadlineAt?: number): void {
    clearDeadline();
    if (!deadlineAt || !Number.isFinite(deadlineAt)) return;
    operationDeadlineAt = deadlineAt;
    const paint = (): void => {
      if (!operationDeadlineAt || !operationDeadline) return;
      const remaining = Math.max(0, Math.ceil((operationDeadlineAt - Date.now()) / 1000));
      operationDeadline.textContent = remaining ? t('Deadline in {0}s', [remaining]) : t('Deadline reached');
      if (!remaining && deadlineTimer) { clearInterval(deadlineTimer); deadlineTimer = null; }
    };
    paint(); deadlineTimer = setInterval(paint, 250);
  }
  const formTitle = root.querySelector<HTMLElement>('#remoteFormTitle')!;
  const newHost = root.querySelector<HTMLButtonElement>('#remoteNew')!;
  function paintFormMode(): void {
    formTitle.textContent = editingHost ? t('Editing {0}', [editingHost.name]) : t('New host');
    newHost.hidden = !editingHost;
    newHost.textContent = t('Cancel editing / New host');
  }
  function resetForm(): void {
    editingHostId = null; editingHost = null;
    for (const field of ['remoteName', 'remoteAddress', 'remoteUser', 'remotePassword']) input(field).value = '';
    input('remoteType').value = 'ssh'; input('remotePort').value = '22';
    const internal = root!.querySelector<HTMLInputElement>('#remoteInternalAddress'); if (internal) internal.value = '';
    const preferred = root!.querySelector<HTMLSelectElement>('#remotePreferredAddress'); if (preferred) preferred.value = 'external';
    paintFormMode();
  }
  newHost.addEventListener('click', () => { resetForm(); input('remoteName').focus(); });
  let terminal: ReturnType<typeof createWorkspaceTerminal> | null = null;
  const floating = createDecisionModal('remoteApprovalBanner', t('Remote command approvals'));
  const action = async (fn: () => Promise<Reply>): Promise<void> => {
    try { const result = await fn(); message.textContent = result.ok ? t('Remote operation completed.') : t(result.error ?? 'Remote operation failed. Check SSH trust and key.'); await refresh(); }
    catch { message.textContent = t('Remote operation failed. Check SSH trust and key.'); }
  };
  const button = (label: string, callback: () => void): HTMLButtonElement => {
    const node = document.createElement('button'); node.type = 'button'; node.className = 'btn'; node.textContent = t(label); node.addEventListener('click', callback); return node;
  };
  const installFlow = async (host: Host): Promise<boolean> => {
    if (!await askConfirm(t('Confirm'), t('Install the master public key on this SSH host?'))) return false;
    if (installingHost) return false;
    installCancelled = false;
    installingHost = host;
    installOperationId = crypto.randomUUID();
    status('Remote operation running');
    const install = (extra?: object): Promise<Reply> => installCancelled
      ? Promise.resolve({ ok: false, error: 'Remote operation cancelled' })
      : call('install', { name: host.name, operationId: installOperationId, ...extra });
    let succeeded = false;
    try {
    let result = await install();
    if (installCancelled) return false;
    if (result.ok) { succeeded = true; return true; }
    // Polkit always obtains its own independent OS approval; this confirmation is
    // not permission to bypass the root authenticator.
    if (await askConfirm(t('Create master key'), t('Prepare or synchronize the master key for this user and root?'))) {
      if (installCancelled) return false;
      const answer = await askFields(t('Create master key'), [
        { label: t('Optional master key passphrase'), type: 'password', optional: true }
      ]);
      if (answer && !installCancelled) {
        status('Remote operation running');
        const prepared = await call('prepareKey', { confirmed: true, ...(answer[0] ? { passphrase: answer[0] } : {}) });
        if (installCancelled) return false;
        if (prepared.ok) result = await install();
      }
    }
    if (installCancelled) return false;
    if (result.ok) { succeeded = true; return true; }
    status('Remote operation awaiting password');
    const answer = await askFields(t('SSH password'), [
      { label: t('Server password'), type: 'password' },
      { label: t('Save password in Cofre K'), type: 'checkbox', optional: true }
    ]);
    if (!answer || installCancelled) return false;
    status('Remote operation running');
    result = await install({ password: answer[0], remember: answer[1] === 'true' });
    succeeded = result.ok && !installCancelled;
    return succeeded;
    } finally {
      installingHost = null;
      installOperationId = null;
      clearDeadline();
      status(succeeded ? 'Remote operation completed' : installCancelled ? 'Remote operation cancelled' : 'Remote operation failed');
    }
  };
  cancelOperation?.addEventListener('click', () => {
    if (!installingHost) return;
    installCancelled = true;
    const operationId = installOperationId;
    if (!operationId) return;
    status('Cancelling remote operation');
    void call('cancel', { operationId });
  });
  const offOperation = api.onRemoteHostOperation?.(event => {
    if (installingHost && event.profileId !== installingHost.id) return;
    status(`Remote operation ${event.state}`);
    showDeadline(event.deadlineAt);
    if (operationState) operationState.textContent = `${t(`Remote operation ${event.state}`)} · ${t(event.address === 'internal' ? 'Internal / VPN' : 'External')}`;
  });
  async function refresh(): Promise<void> {
    const list = await call('list'); rows.replaceChildren();
    const hosts = list.ok && Array.isArray(list.data) ? list.data as Host[] : [];
    const counts = new Map<string,number>();
    for (const host of hosts) counts.set(host.name.toLocaleLowerCase(),(counts.get(host.name.toLocaleLowerCase())??0)+1);
    if ([...counts.values()].some(count=>count>1)) message.textContent = t('Duplicate host names detected. Rename profiles before using name-based actions.');
    for (const host of hosts) {
      const row = document.createElement('div'); row.className = 'setting';
      const label = document.createElement('span'); label.className = 'setting-text';
      label.textContent = `${host.name} · ${host.type.toUpperCase()} · ${host.user}@${host.host}:${host.port}${host.internalHost ? ` · ${t('Internal / VPN')} ${host.internalHost}` : ''}`;
      if (isReservedCompanyHostName(host.name)) {
        const notice = document.createElement('small');
        notice.setAttribute('role', 'status');
        notice.textContent = t(LEGACY_HOST_NAME_MESSAGE);
        label.append(document.createElement('span'), notice);
      }
      row.append(label);
      row.append(button('Edit host', () => {
          editingHostId = host.id; editingHost = {...host}; paintFormMode();
          input('remoteName').value = host.name;
          input('remoteType').value = host.type;
          input('remoteAddress').value = host.host;
          const internal = root!.querySelector<HTMLInputElement>('#remoteInternalAddress'); if (internal) internal.value = host.internalHost ?? '';
          const preferred = root!.querySelector<HTMLSelectElement>('#remotePreferredAddress'); if (preferred) preferred.value = host.preferredAddress ?? 'external';
          input('remotePort').value = String(host.port);
          input('remoteUser').value = host.user;
          input('remotePassword').value = '';
          input('remoteName').focus();
      }));
      if (host.type === 'ssh') {
        row.append(button('Test connection', () => void (async () => {
          const result = await call('test', { name: host.name });
          // A network or host-key failure is never permission to install keys.
          // The separate Install button provides that explicit user choice.
          message.textContent = result.ok ? t('Remote operation completed.') : t(result.error ?? 'Remote operation failed. Check SSH trust and key.');
          await refresh();
        })()));
        const trustAddress = (address: 'external' | 'internal'): void => void (async () => {
          const result = await call('fingerprint', { name: host.name, address });
          if (!result.ok) { message.textContent = t(result.error ?? 'Could not read the server fingerprint.'); return; }
          const candidate = result.data as { known: boolean; fingerprint: string; address?: 'internal' | 'external' };
          if (candidate.known) { message.textContent = t('This host is already trusted.'); return; }
          const chosen = address === 'internal' ? host.internalHost : host.host;
          if (!await askConfirm(t('Confirm'), t('Confirm the host fingerprint for {0}?\n{1}', [`${chosen}:${host.port}`, candidate.fingerprint]))) return;
          await action(() => call('trust', { name: host.name, address: candidate.address, fingerprint: candidate.fingerprint }));
        })();
        row.append(button('Trust host fingerprint', () => trustAddress('external')));
        if (host.internalHost) row.append(button('Trust internal / VPN fingerprint', () => trustAddress('internal')));
        row.append(button('Install master key on this host', () => void (async () => {
          const ok = await installFlow(host);
          message.textContent = ok ? t('Remote operation completed.') : t('Remote operation failed. Check SSH trust and key.');
          await refresh();
        })()));
        row.append(button('Open as project', () => void action(() => call('project', { name: host.name, folder: input('remoteFolder').value }))));
        row.append(button('Open terminal on this host', () => void (async () => {
          const result = await call('project', { name: host.name, folder: input('remoteFolder').value || '~' });
          if (!result.ok || !result.data) { message.textContent = t('Remote operation failed. Check SSH trust and key.'); return; }
          if (!terminal) terminal = createWorkspaceTerminal(() => undefined, terminalMount, { id: 'remoteHostsTerminal' });
          terminalMount.hidden = false;
          terminal.update(result.data as LocalProject);
          terminal.show(terminalMount, false);
          if (!terminal.newTab()) message.textContent = t('Close a terminal before opening another (maximum 8)');
        })()));
      }
      const remove = button('Remove host', () => void (async () => {
        if (busy) return;
        busy = true;
        try {
          const impact = await call('impact',{id:host.id});
          if (!impact.ok || !impact.data) { message.textContent = t(impact.error ?? 'Could not inspect host dependencies. Nothing was removed.'); return; }
          const details = impact.data as HostImpact;
          const password = details.passwordSaved===true?t('A password is saved in the vault.')
            :details.passwordSaved===false?t('No saved password was found in the vault.')
              :t('Vault is locked; password presence cannot be checked.');
          const question = t('Remove host {0} ({1}@{2}:{3})?\n{4} linked project(s) will lose access until you restore it.\n{5}\nThe vault password, mirror files and project references will be kept. Undo is available for 7 days.',
            [details.profile.name,details.profile.user,details.profile.host,details.profile.port,details.projects,password]);
          if (!await askConfirm(t('Remove host'),question,t('Remove host'),{danger:true,initialFocus:'cancel'})) return;
          const result = await call('delete',{id:host.id});
          message.textContent = result.ok ? t('Host removed. You can undo for 7 days.') : t(result.error??'Remote operation failed. Check SSH trust and key.');
          if (result.ok && editingHostId===host.id) resetForm();
          await refresh();
        } catch { message.textContent = t('Remote operation failed. Check SSH trust and key.'); }
        finally { busy = false; }
      })());
      remove.classList.add('file-dialog-danger');
      row.append(remove); rows.append(row);
    }
    trashRows.replaceChildren();
    const deleted = await call('trash');
    if (deleted.ok && Array.isArray(deleted.data)) for (const entry of deleted.data as RemovedHost[]) {
      const row = document.createElement('div');row.className = 'setting';
      row.append(document.createTextNode(`${entry.profile.name} · ${entry.profile.user}@${entry.profile.host}:${entry.profile.port}`));
      row.append(button('Undo removal',()=>void action(()=>call('restore',{id:entry.profile.id}))));
      trashRows.append(row);
    }
    if (!trashRows.childNodes.length) trashRows.textContent = t('No recently removed hosts.');
    await refreshPending();
  }
  async function refreshPending(): Promise<void> {
    const approvals = await call('pending');
    if (!approvals.ok || !Array.isArray(approvals.data)) return;
    const signature = JSON.stringify(approvals.data);
    // Pending approvals remain visible but never steal the cursor or open a
    // modal on a passive status push. The person chooses when to review them.
    if (pending.dataset.signature === signature) {
      if (!approvals.data.length && floating.open) floating.close();
      return;
    }
    pending.dataset.signature = signature;
    pending.replaceChildren(); floating.replaceChildren();
    if (approvals.ok && Array.isArray(approvals.data)) for (const request of approvals.data as Array<{ id: string; chat: string; host: string; command: string }>) {
      const row = document.createElement('div'); row.className = 'settings-surface pane';
      const label = document.createElement('span'); label.className = 'setting-text';
      label.textContent = `${t('Chat')} ${request.chat} · ${request.host}`;
      const command = document.createElement('pre'); command.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere'; command.textContent = request.command;
      row.append(label, command);
      for (const [choice, caption] of [['once','Allow once'], ['session','Allow in this chat until app exits'], ['deny','Deny']] as const)
        row.append(button(caption, () => void action(() => call('decide', { id: request.id, choice }))));
      floating.append(row);
    }
    pending.textContent = approvals.data.length ? t('Remote command approvals') : '';
    if (approvals.data.length) pending.append(button('Review pending remote approvals', () => {
      presentDecisionModal(floating, true);
    }));
    else if (floating.open) floating.close();
  }
  root.querySelector('#remoteSave')!.addEventListener('click', () => void (async () => {
    if (busy) return;
    busy = true;
    try {
    const name=input('remoteName').value.trim(), type=input('remoteType').value;
    if (isReservedCompanyHostName(name)) { message.textContent=t(RESERVED_HOST_NAME_MESSAGE); return; }
    const address=input('remoteAddress').value, port=Number(input('remotePort').value), user=input('remoteUser').value;
    const internalHost=root!.querySelector<HTMLInputElement>('#remoteInternalAddress')?.value.trim() || undefined;
    const preferredAddress=(root!.querySelector<HTMLSelectElement>('#remotePreferredAddress')?.value || 'external') as 'external' | 'internal';
    const list=await call('list');
    if (!list.ok || !Array.isArray(list.data)) { message.textContent=t('Could not check host names. Nothing was saved.'); return; }
    if ((list.data as Host[]).some(row=>row.name.toLocaleLowerCase()===name.toLocaleLowerCase() && row.id!==editingHostId)) {
      message.textContent=t('Host name already exists'); return;
    }
    if (editingHost && (editingHost.host!==address || editingHost.port!==port || editingHost.user!==user || editingHost.type!==type ||
        editingHost.internalHost !== internalHost || (editingHost.preferredAddress ?? 'external') !== preferredAddress)) {
      const question=t('You are changing the address of {0} from {1}@{2}:{3} to {4}@{5}:{6}. Existing projects and saved credentials will use the new destination. Continue?',
        [editingHost.name,editingHost.user,editingHost.host,editingHost.port,user,address,port]);
      if(!await askConfirm(t('Confirm address change'),question,t('Save host'),{danger:true,initialFocus:'cancel'}))return;
    }
    let restoreId: string | null = null;
    if (!editingHostId) {
      const deleted = await call('trash');
      if (!deleted.ok || !Array.isArray(deleted.data)) {message.textContent=t('Could not check removed hosts. Nothing was saved.');return;}
      const found=(deleted.data as RemovedHost[]).find(row=>row.profile.type===type &&
        row.profile.host.toLocaleLowerCase()===address.toLocaleLowerCase() && row.profile.user===user && row.profile.port===port);
      if (found) {
        const question=t('A removed host {0} used this same address. Reuse its original identity to restore linked projects, mirror and vault password?',
          [found.profile.name]);
        if(!await askConfirm(t('Restore host identity'),question,t('Reuse original ID'),{initialFocus:'cancel'})) return;
        restoreId=found.profile.id;
      }
    }
    const password = input('remotePassword').value;
    input('remotePassword').value = '';
    const result=await call('save', {
      name, type, host: address, port, user, ...(internalHost ? { internalHost } : {}), preferredAddress,
      ...(editingHostId || restoreId ? { id: editingHostId ?? restoreId } : {}),
      ...(password ? { password } : {})
    });
    message.textContent=result.ok?t('Remote operation completed.'):t(result.error??'Remote operation failed. Check SSH trust and key.');
    if(result.ok)resetForm();
    await refresh();
    } catch { message.textContent=t('Remote operation failed. Check SSH trust and key.'); }
    finally { busy = false; }
  })());
  root.querySelector('#remoteUnlock')!.addEventListener('click', () => void action(() => call('unlock')));
  root.querySelector('#remotePreview')!.addEventListener('click', () => void (async () => {
    const response = await call('preview'); previewRows.replaceChildren();
    const preview = response.ok && Array.isArray(response.data) ? response.data as Host[] : [];
    const reserved = preview.some(host => isReservedCompanyHostName(host.name));
    input('remoteImport').disabled = !response.ok || preview.length === 0 || reserved;
    if (!response.ok) { message.textContent = t('Cannot read the original catalog. Copy remote-targets.json to a readable location and select the copy.'); return; }
    if (reserved) message.textContent = t(RESERVED_HOST_NAME_MESSAGE);
    for (const host of response.data as Host[]) {
      const row = document.createElement('p'); row.textContent = `${host.name} · ${host.type} · ${host.user}@${host.host}:${host.port}`; previewRows.append(row);
    }
  })());
  root.querySelector('#remoteImport')!.addEventListener('click', () => void action(async () => {
    const response = await call('import'); previewRows.replaceChildren(); input('remoteImport').disabled = true; return response;
  }));
  root.querySelector('#remoteTerminalClose')!.addEventListener('click', () => {
    terminal?.hide(); terminalMount.hidden = true;
  });
  onLanguageChange(() => { paintFormMode(); delete pending.dataset.signature; void refresh(); });
  document.addEventListener('chatmarks:tab-shown',(event)=>{
    const tab=(event as CustomEvent<string>).detail;
    if(tab!=='remote-hosts') { shownTab = false; if (floating.open) floating.close(); }
    else if (!shownTab) { shownTab = true; void refresh(); }
  });
  const unsubscribe = api.onRemoteApprovalsChanged(() => { void refreshPending(); });
  window.addEventListener('beforeunload', () => { unsubscribe(); offCredentials(); offMasterKey(); offOperation?.(); }, { once: true });
  paintFormMode();void refresh();
}
