import type { AppApi } from '../preload/index.js';
import { currentLanguage, t } from './i18n.js';

/**
 * Settings > General > Backup and restore. The page only shows the state and sends requests; the
 * main process makes backups, checks them and asks the person (native dialog) before any restore.
 */
type Api = Pick<AppApi, 'dataBackupState' | 'dataBackupSave' | 'dataBackupChooseFolder' | 'dataBackupNow' | 'dataBackupVerify' | 'dataBackupRestore'>;
type State = Extract<Awaited<ReturnType<Api['dataBackupState']>>, { ok: true }>['data'];

export function initDataBackupUi(api: Api, hooks: { toast(message: string): void }): void {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const enabled = $<HTMLInputElement>('dataBackupEnabled');
  const time = $<HTMLInputElement>('dataBackupTime');
  const retention = $<HTMLInputElement>('dataBackupRetention');
  const folder = $('dataBackupFolder');
  const list = $('dataBackupList');
  const status = $('dataBackupStatus');
  const choose = $<HTMLButtonElement>('dataBackupChoose');
  const now = $<HTMLButtonElement>('dataBackupNow');
  if (!enabled || !time || !retention || !folder || !list || !status || !choose || !now) return;
  let busy = false;
  let current: State | null = null;

  const say = (message: string | null, bad = false) => { status.hidden = !message; status.textContent = message ?? ''; status.classList.toggle('data-backup-bad', bad); };
  const format = (iso: string) => { try { return new Intl.DateTimeFormat(currentLanguage(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)); } catch { return iso; } };
  const size = (bytes: number) => { try { return new Intl.NumberFormat(currentLanguage(), { maximumFractionDigits: 1 }).format(bytes / (1024 * 1024)) + ' MB'; } catch { return `${bytes} B`; } };
  const kind = (value: string) => value === 'auto' ? t('Automatic') : value === 'prerestore' ? t('Before a restore') : t('Manual');
  const check = (value: boolean | null) => value === true ? t('Verified') : value === false ? t('Damaged or changed') : t('Not checked yet');

  const render = (state: State) => {
    current = state;
    enabled.checked = state.settings.enabled;
    time.value = state.settings.time;
    retention.value = String(state.settings.retention);
    folder.textContent = state.settings.directory ? state.folder : t('Default: {0}', [state.folder]);
    list.replaceChildren(...(state.backups.length ? state.backups.map(item => {
      const row = document.createElement('div');
      row.className = 'data-backup-row';
      const title = document.createElement('span');
      title.textContent = `${format(item.createdAt)} · ${kind(item.kind)}`;
      const detail = document.createElement('small');
      detail.textContent = [size(item.size), item.appVersion ? t('Version {0}', [item.appVersion]) : t('Version unknown'), check(item.verified),
        ...(item.volatileFiles?.length ? [t('Some files changed during capture; complete snapshots were included: {0}', [String(item.volatileFiles.length)])] : [])].join(' · ');
      if (item.verified === false) detail.classList.add('data-backup-bad');
      const actions = document.createElement('span');
      actions.className = 'data-backup-actions';
      const verify = document.createElement('button');
      verify.className = 'btn'; verify.type = 'button'; verify.textContent = t('Verify');
      verify.addEventListener('click', () => run(async () => {
        const reply = await api.dataBackupVerify(item.name);
        if (!reply.ok) return fail(reply.error);
        render(reply.data.state);
        say(reply.data.ok ? t('The backup is intact.') : t('The backup is damaged or was changed.'), !reply.data.ok);
      }));
      const restore = document.createElement('button');
      restore.className = 'btn'; restore.type = 'button'; restore.textContent = t('Restore…');
      restore.addEventListener('click', () => run(async () => {
        say(t('Restoring…'));
        const reply = await api.dataBackupRestore(item.name);
        if (!reply.ok) return fail(reply.error);
        say(null);
      }));
      actions.append(verify, restore);
      row.append(title, detail, actions);
      return row;
    }) : [Object.assign(document.createElement('p'), { className: 'muted', textContent: t('No backups yet.') })]));
  };
  const fail = (error: string) => {
    const capture = /^Backup capture could not stabilize after (\d+) attempts; changing file: (.+)\.$/.exec(error);
    const metadata = /^(?:Invalid or unstable session metadata|Invalid session metadata (?:JSON|size)): (sessions\/[^\s]+\/meta(?:\.backup)?\.json)$/.exec(error);
    const invalidJson = /^Invalid JSON file (?:during backup|size): (.+)$/.exec(error);
    const message = metadata
      ? t('The session metadata in {0} could not be captured safely. Check the file and try again.', [metadata[1]!])
      : invalidJson
        ? t('The JSON file {0} is invalid or could not be read safely. Check the file and try again.', [invalidJson[1]!])
      : capture
        ? t('Backup capture could not stabilize after {0} attempts; changing file: {1}. Try again when activity is lower.', [capture[1]!, capture[2]!])
        : t(error);
    say(t('Backup failed: {0}', [message]), true);
  };
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    for (const button of [choose, now]) button.disabled = true;
    try { await work(); } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
    finally { busy = false; for (const button of [choose, now]) button.disabled = false; }
  };
  const refresh = () => run(async () => { const reply = await api.dataBackupState(); if (reply.ok) render(reply.data); else fail(reply.error); });
  const save = () => run(async () => {
    if (!current) return;
    const days = Math.min(365, Math.max(1, Math.floor(Number(retention.value) || 14)));
    const reply = await api.dataBackupSave({ enabled: enabled.checked, time: /^\d\d:\d\d$/.test(time.value) ? time.value : current.settings.time, directory: current.settings.directory, retention: days });
    if (reply.ok) { render(reply.data); say(null); } else { fail(reply.error); render(current); }
  });
  for (const input of [enabled, time, retention]) input.addEventListener('change', () => void save());
  choose.addEventListener('click', () => run(async () => { const reply = await api.dataBackupChooseFolder(); if (reply.ok) render(reply.data); else fail(reply.error); }));
  now.addEventListener('click', () => run(async () => {
    say(t('Backing up…'));
    const reply = await api.dataBackupNow();
    if (!reply.ok) return fail(reply.error);
    render(reply.data);
    if (reply.data.backups[0]?.volatileFiles?.length) {
      const paths = reply.data.backups[0].volatileFiles;
      say(t('Backup saved with {0} volatile files. Each listed file is a complete verified snapshot.', [String(paths.length)]));
      hooks.toast(t('Backup saved with volatile-file warnings.'));
    } else {
      say(null);
      hooks.toast(t('Backup saved.'));
    }
  }));
  document.querySelector('[data-tab="general"]')?.addEventListener('click', () => void refresh());
  void refresh();
}
