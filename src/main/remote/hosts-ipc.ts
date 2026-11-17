import { registerMarkspanelProtectedIpc } from '../markspanel-ipc-guard.js';
import { requireMarkspanelAccess } from '../markspanel-ipc-guard.js';
import { BrowserWindow, dialog } from 'electron';
import { requireMarksFeature } from '../platform.js';
import { z } from 'zod';
import { listRemoteHosts, listRemovedHosts, restoreRemoteHost, saveRemoteHostWithPassword, installMasterKeyFromVault, deleteRemoteHost, previewRemoteTargets, remoteHostByName, executeRemoteHost, hostKeyCandidate, trustHostKeys, installMasterKeyWithPassword, unlockMasterKeyFromVault, cancelRemoteHostOperation, onRemoteHostOperation, endpointHost, hostAttemptOrder, assertPeerHostKey, type HostProfile } from './hosts.js';
import { remoteApprovals, decideRemoteApproval, onRemoteApprovalsChanged } from './approval.js';
import { addRemoteProject, listProjects } from '../projects.js';
import { listVault, vaultStatus } from '../marks-vault.js';
import { importRemoteHosts } from './hosts.js';
import { dialogLabel, mainText } from '../main-texts.js';
import { remoteModeView, setChatRemoteMode } from './mode.js';
import { prepareMasterKeyPair } from './master-key.js';
import { RESERVED_HOST_NAME_MESSAGE } from '../../shared/remote-host-names.js';
import { onRemoteCredentialNeeded, answerRemoteCredential, onRemoteMasterKeyNeeded, answerRemoteMasterKey } from './credential-prompt.js';
import { logWarn } from '../logger.js';

let preview: HostProfile[] | null = null;
const fingerprints = new Map<string, { fingerprint: string; keys: string }>();
export function registerRemoteHostsIpc(getWindow: () => BrowserWindow | null): void {
  onRemoteHostOperation(event => {
    const window = getWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.send('remoteHosts:operation', event);
  });
  onRemoteCredentialNeeded(request => {
    const window = getWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.send('remoteHosts:credential-needed', request);
  });
  onRemoteMasterKeyNeeded(request => {
    const window = getWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('remoteHosts:master-key-needed', request);
  });
  onRemoteApprovalsChanged(() => {
    const window = getWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('remoteHosts:pending-changed');
  });
  const register = (action: string, fn: (raw: unknown) => Promise<unknown>) => registerMarkspanelProtectedIpc(`remoteHosts:${action}`, async (event, raw: unknown) => {
    const window = getWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return { ok: false, error: 'Unauthorized window' };
    try {
      if (!['list', 'modeView', 'pending', 'trash', 'impact'].includes(action)) requireMarksFeature('remote');
      return { ok: true, data: await fn(raw) };
    }
    catch (error) {
      const reason = error instanceof Error ? error.message : '';
      // Only fixed, non-secret classifications may cross IPC or enter logs.
      const category = /SSH host key changed|Alternate SSH host key differs/i.test(reason) ? 'SSH host key mismatch' :
        /Both host addresses require SSH fingerprint trust|This server is not trusted/i.test(reason) ? 'SSH host address not trusted' :
          /timed out|did not answer in time/i.test(reason) ? 'Remote operation timed out' :
            /cancelled|revoked/i.test(reason) ? 'Remote operation cancelled' :
              /Permission denied|did not accept your SSH key|refused the server password/i.test(reason) ? 'SSH authentication rejected' :
                'Remote operation failed. Check the host, SSH trust and key.';
      logWarn(`remote-host ${action} failed: ${category}`);
      return { ok: false, error: [RESERVED_HOST_NAME_MESSAGE, 'Host name already exists', 'Remote host not found',
        'Host name or identity already exists', 'Removed host is no longer available for recovery',
        'Restored host identity must match its original address',
        'Restore the removed host identity before creating this endpoint',
        'Restore the removed host identity before importing this endpoint', 'Ambiguous remote host name'].includes(reason)
        ? reason : category };
    }
  });
  const name = z.object({ name: z.string().min(1).max(80) }).strict();
  register('list', () => listRemoteHosts());
  register('trash', () => listRemovedHosts());
  register('impact', async raw => {
    const { id } = z.object({ id: z.string().uuid() }).strict().parse(raw);
    const profile = (await listRemoteHosts()).find(row => row.id === id);
    if (!profile) throw new Error('Remote host not found');
    const projects = (await listProjects()).filter(project => project.remoteProfile?.profileId === id).length;
    const status = await vaultStatus();
    const passwordSaved = status.ready
      ? (await listVault()).some(item => item.name === `ssh/${id}/password`) : null;
    return { profile, projects, passwordSaved };
  });
  register('mode', async raw => {
    const args = z.object({ sessionId: z.string().min(8).max(64), profileId: z.string().uuid().nullable() }).strict().parse(raw);
    return setChatRemoteMode(args.sessionId, args.profileId);
  });
  register('modeView', async raw => {
    const args = z.object({ sessionId: z.string().min(8).max(64).nullable(), projectId: z.string().uuid().nullable().optional() }).strict().parse(raw);
    return remoteModeView(args.sessionId, args.projectId);
  });
  register('credentialAnswer', async raw => {
    const response = z.object({ id: z.string().uuid(), password: z.string().max(4096).optional(), remember: z.boolean().optional(), cancel: z.boolean().optional() }).strict().parse(raw);
    return answerRemoteCredential(response.id, response);
  });
  register('masterKeyAnswer', async raw => {
    const answer = z.object({ id: z.string().uuid(), confirmed: z.boolean(), passphrase: z.string().max(1024).optional() }).strict().parse(raw);
    return answerRemoteMasterKey(answer.id, answer);
  });
  register('save', async raw => {
    const parsed = z.object({ name: z.string(), type: z.string(), host: z.string(), port: z.number(), user: z.string(),
      internalHost: z.string().optional(), preferredAddress: z.enum(['external', 'internal']).optional(),
      id: z.string().optional(), password: z.string().optional() }).strict().parse(raw);
    const { password, ...profile } = parsed;
    return saveRemoteHostWithPassword(profile, password);
  });
  register('delete', async raw => { await deleteRemoteHost(z.object({ id: z.string().uuid() }).strict().parse(raw).id); });
  register('restore', async raw => restoreRemoteHost(z.object({ id: z.string().uuid() }).strict().parse(raw).id));
  register('test', async raw => {
    const host = await remoteHostByName(name.parse(raw).name);
    requireMarkspanelAccess();
    return executeRemoteHost(host, 'true');
  });
  register('install', async raw => {
    const data = name.extend({ password: z.string().min(1).max(4096).optional(), remember: z.boolean().optional(), operationId: z.string().uuid() }).strict().parse(raw);
    const host = await remoteHostByName(data.name);
    requireMarkspanelAccess();
    if (data.password) {
      if (data.remember) await saveRemoteHostWithPassword(host, data.password);
      requireMarkspanelAccess();
      await installMasterKeyWithPassword(host, data.password, {}, data.operationId);
    } else await installMasterKeyFromVault(host, data.operationId);
    return true;
  });
  register('cancel', async raw => {
    const args = z.object({ operationId: z.string().uuid() }).strict().parse(raw);
    requireMarkspanelAccess();
    return cancelRemoteHostOperation(args.operationId);
  });
  register('unlock', async () => { await unlockMasterKeyFromVault(); return true; });
  register('prepareKey', async raw => {
    const args = z.object({ confirmed: z.literal(true), passphrase: z.string().max(1024).optional() }).strict().parse(raw);
    return prepareMasterKeyPair({ ...args, assertAuthorized: requireMarkspanelAccess });
  });
  const addressRequest = name.extend({ address: z.enum(['external','internal']).optional() });
  register('fingerprint', async raw => {
    const request = addressRequest.strict().parse(raw);
    const host = await remoteHostByName(request.name);
    const address = request.address ?? hostAttemptOrder(host)[0]!;
    const candidate = await hostKeyCandidate(endpointHost(host, address));
    requireMarkspanelAccess();
    fingerprints.delete(`${host.id}:${address}`);
    if (!candidate.known) fingerprints.set(`${host.id}:${address}`, { fingerprint: candidate.fingerprint, keys: candidate.keys });
    return { known: candidate.known, fingerprint: candidate.fingerprint, address };
  });
  register('trust', async raw => {
    const data = addressRequest.extend({ fingerprint: z.string().min(1).max(4096) }).strict().parse(raw);
    const host = await remoteHostByName(data.name);
    const address = data.address ?? hostAttemptOrder(host)[0]!;
    const offered = fingerprints.get(`${host.id}:${address}`); fingerprints.delete(`${host.id}:${address}`);
    if (!offered || offered.fingerprint !== data.fingerprint) throw new Error('Fingerprint preview required');
    const current = await hostKeyCandidate(endpointHost(host, address));
    if (current.known || current.fingerprint !== offered.fingerprint || current.keys !== offered.keys) throw new Error('Host key changed');
    await assertPeerHostKey(host, address, current.keys);
    requireMarkspanelAccess();
    await trustHostKeys(current.keys);
    return true;
  });
  register('project', async raw => {
    const args = name.extend({ folder: z.string().min(1).max(4096) }).strict().parse(raw);
    const host = await remoteHostByName(args.name);
    requireMarkspanelAccess();
    if (host.type !== 'ssh') throw new Error('Only SSH profiles can become projects');
    return addRemoteProject(`${host.user}@${host.host}:${host.port}`, args.folder, {}, {}, host.id);
  });
  register('preview', async () => {
    preview = null;
    const window = getWindow(); if (!window) return [];
    const selection = await dialog.showOpenDialog(window, { ...dialogLabel('Select a copy of remote-targets.json'), properties: ['openFile'], filters: [{ name: mainText('JSON files'), extensions: ['json'] }] });
    if (selection.canceled || !selection.filePaths[0]) return [];
    requireMarkspanelAccess();
    preview = await previewRemoteTargets(selection.filePaths[0]); return preview;
  });
  register('import', async () => {
    if (!preview) throw new Error('Preview required');
    const selected = preview; preview = null;
    return importRemoteHosts(selected);
  });
  register('pending', async () => remoteApprovals());
  register('decide', async raw => {
    const data = z.object({ id: z.string().uuid(), choice: z.enum(['once', 'session', 'deny']) }).strict().parse(raw);
    return decideRemoteApproval(data.id, data.choice);
  });
}
