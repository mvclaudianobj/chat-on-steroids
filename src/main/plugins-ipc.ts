import { app, dialog, shell, type BrowserWindow } from 'electron';
import path from 'node:path';
import { z } from 'zod';
import { pluginManager } from './plugins/manager.js';
import { hasSecret, secureStorageStatus, storedSecretsUnreadable } from './secrets.js';
import { refreshPluginPublication } from './connection.js';
import { rearmPluginRefresh } from './plugin-refresh.js';
import { dialogLabel, mainText } from './main-texts.js';
import { MAX_PLUGIN_LONGEST_CALL_SECONDS } from '../shared/plugins.js';
import { openDesignStatus } from './plugins/open-design.js';
import { applyOpenDesignCli, planOpenDesignCli, undoOpenDesignCli } from './plugins/open-design-cli.js';
import { detectOpenDesignExecutable } from './plugins/open-design.js';
import os from 'node:os';
import type { PluginSnapshot } from '../shared/plugins.js';
import { importSkillPackage, listManagedSkills } from './skills.js';
import { localPluginsSnapshot, resolveLocalPluginSkill, setLocalPluginsDirectory } from './local-plugins.js';

async function credentialSnapshot(): Promise<PluginSnapshot> {
  const state = pluginManager.snapshot();
  if (!(await secureStorageStatus()).available || storedSecretsUnreadable()) return state;
  await Promise.all(state.plugins.map(async plugin => {
    const keys = new Set([...plugin.credentialKeys, ...(plugin.fields ?? []).filter(field => field.secret).map(field => field.key)]);
    const entries = await Promise.all([...keys].map(async key => [key, await hasSecret(`plugin:${plugin.id}:${key}`)] as const));
    plugin.credentialPresence = Object.fromEntries(entries);
  }));
  // A keychain read can fail after the initial available check. Treat a partially
  // probed snapshot as unavailable, never as evidence that a saved key was removed.
  if (storedSecretsUnreadable() || !(await secureStorageStatus()).available)
    for (const plugin of state.plugins) delete plugin.credentialPresence;
  return state;
}

const values = z.record(z.string().min(1).max(128), z.string().max(16_384)).refine(value => Object.keys(value).length <= 64, 'At most 64 configuration fields');
const source = z.object({
  kind: z.enum(['npm', 'python', 'command', 'remote', 'mcpb', 'github']),
  package: z.string().max(256).optional(), version: z.string().max(128).optional(),
  dependencies: z.array(z.object({ package: z.string().min(1).max(256), version: z.string().min(1).max(128) }).strict()).max(16).optional(),
  command: z.string().max(4096).optional(), args: z.array(z.string().max(4096)).max(128).optional(),
  url: z.string().max(4096).optional(), path: z.string().max(4096).optional(), auth: z.literal('oauth').optional()
}).strict();
const patch = z.object({ source: source.optional(), name: z.string().min(1).max(100).optional(), config: values.optional(), credentials: values.optional(), longestCallSeconds: z.number().int().min(1).max(MAX_PLUGIN_LONGEST_CALL_SECONDS).optional() }).strict();
const install = patch.extend({ catalogId: z.string().max(80).optional() });
const identity = z.object({ id: z.string().min(1).max(80) });
type Register = <T>(channel: string, fn: (payload: unknown) => Promise<T>) => void;

/** Named, validated operations; credentials cross IPC only toward encrypted storage. */
export function registerPluginIpc(
  handle: Register,
  getWindow: () => BrowserWindow | null,
  publishStateChange: () => void
): void {
  handle('plugins:legalNotices', async () => {
    const error = await shell.openPath(path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'THIRD-PARTY-NOTICES.txt'));
    if (error) throw new Error('Could not open the bundled Third-party Notices file.');
  });
  handle('plugins:snapshot', credentialSnapshot);
  handle('plugins:localSnapshot', async () => localPluginsSnapshot());
  handle('plugins:localChooseDirectory', async () => {
    const options: Electron.OpenDialogOptions = { ...dialogLabel('Choose local plugin folder'), properties: ['openDirectory'] };
    const owner = getWindow();
    const selected = owner && !owner.isDestroyed()
      ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    if (selected.canceled || !selected.filePaths[0]) return localPluginsSnapshot();
    await setLocalPluginsDirectory(selected.filePaths[0]);
    return localPluginsSnapshot();
  });
  handle('plugins:localClearDirectory', async () => {
    await setLocalPluginsDirectory(null);
    return localPluginsSnapshot();
  });
  handle('plugins:localImportSkill', async payload => {
    const { key } = z.object({ key: z.string().min(1).max(512) }).strict().parse(payload);
    const source = await resolveLocalPluginSkill(key);
    await importSkillPackage(source.directory, undefined, { excludeSensitive: true, sourceRoot: source.root });
    return listManagedSkills();
  });
  handle('plugins:openDesignStatus', async () => openDesignStatus());
  const openDesignState = () => path.join(app.getPath('userData'), 'state', 'open-design-cli-integration.json');
  handle('plugins:openDesignCliPlan', async () => planOpenDesignCli(os.homedir(), openDesignState()));
  handle('plugins:openDesignCliApply', async payload => {
    const input = z.object({ selected: z.array(z.enum(['claude', 'codex'])).min(1).max(2) }).strict().parse(payload);
    const executable = await detectOpenDesignExecutable();
    if (!executable) throw new Error('OpenDesign was not found. Install its local CLI before configuring Claude or Codex.');
    const plan = await planOpenDesignCli(os.homedir(), openDesignState());
    const selected = plan.targets.filter(target => input.selected.includes(target.cli));
    if (selected.some(target => target.state === 'unsafe')) throw new Error('A selected CLI configuration is unsafe; no files were changed.');
    if (selected.some(target => target.state === 'configured' || target.state === 'managed' || target.state === 'changed'))
      throw new Error('A selected CLI already has an OpenDesign entry or a managed change. Existing configuration was left untouched.');
    const detail = selected.map(target => `${target.path}\n  ${mainText(target.state === 'missing' ? 'Create a new configuration.' : 'Add the OpenDesign MCP server while preserving existing settings.')}`).join('\n\n');
    const options = { type: 'warning' as const, title: mainText('Configure OpenDesign in CLI'),
      message: mainText('Add OpenDesign to the selected CLI configuration?'), detail,
      buttons: [mainText('Cancel'), mainText('Apply')], defaultId: 0, cancelId: 0, noLink: true };
    const owner = getWindow();
    const confirmation = owner && !owner.isDestroyed()
      ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options);
    if (confirmation.response !== 1) return { applied: [], skipped: [], cancelled: true };
    return applyOpenDesignCli({ home: os.homedir(), stateFile: openDesignState(), selected: input.selected,
      executable, confirmed: true });
  });
  handle('plugins:openDesignCliUndo', async () => {
    const executable = await detectOpenDesignExecutable();
    if (!executable) throw new Error('OpenDesign was not found. Install its local CLI before undoing Claude or Codex configuration.');
    const options = { type: 'warning' as const, title: mainText('Undo OpenDesign CLI setup'),
      message: mainText('Remove OpenDesign from the selected CLIs?'),
      detail: mainText('Only the OpenDesign MCP entry will be removed; other CLI settings will be preserved.'),
      buttons: [mainText('Cancel'), mainText('Undo')], defaultId: 0, cancelId: 0, noLink: true };
    const owner = getWindow();
    const confirmation = owner && !owner.isDestroyed()
      ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options);
    return confirmation.response === 1
      ? undoOpenDesignCli(os.homedir(), openDesignState(), executable) : { restored: [], skipped: [], cancelled: true };
  });
  handle('plugins:install', async payload => { await pluginManager.install(install.parse(payload)); return credentialSnapshot(); });
  handle('plugins:configure', async payload => {
    const input = identity.extend({ patch }).strict().parse(payload);
    await pluginManager.configure(input.id, input.patch); return credentialSnapshot();
  });
  for (const action of ['restart', 'update', 'uninstall', 'authenticate', 'cancelAuthentication'] as const) handle(`plugins:${action}`, async payload => {
    await pluginManager[action](identity.strict().parse(payload).id);
    if (action === 'restart') await rearmPluginRefresh('plugins');
    return credentialSnapshot();
  });
  handle('plugins:enabled', async payload => {
    const input = identity.extend({ enabled: z.boolean() }).strict().parse(payload);
    await pluginManager.setEnabled(input.id, input.enabled); return credentialSnapshot();
  });
  handle('plugins:tool', async payload => {
    const input = identity.extend({ name: z.string().min(1).max(256), enabled: z.boolean() }).strict().parse(payload);
    await pluginManager.setToolEnabled(input.id, input.name, input.enabled); return credentialSnapshot();
  });
  handle('plugins:importBundle', async () => {
    const result = await dialog.showOpenDialog({ ...dialogLabel('Import MCP bundle'), properties: ['openFile'], filters: [{ name: mainText('MCP bundles'), extensions: ['mcpb'] }] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  pluginManager.onChanged(() => {
    refreshPluginPublication('plugins');
    const window = getWindow();
    if (window && !window.isDestroyed()) void credentialSnapshot().then(state => {
      if (!window.isDestroyed()) window.webContents.send('plugins:changed', state);
    }).catch(() => undefined);
    // The plugin snapshot repaints the Plugins panel, while AppState carries the exact
    // connector schema fingerprint used by the global ChatGPT-refresh reminder.
    publishStateChange();
  });
}
