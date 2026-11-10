import type { AppState } from '../shared/types.js';
import { aboutSupportText, cleanCommit, cleanVersion, type AboutInfo } from '../shared/about-info.js';
import { t, ui } from './i18n.js';

/** The app's version, fixed in the sidebar's footer, and Settings > About. Presentation only. */
export function paintAbout(next: AppState, root: Document = document): string {
  const get = (id: string) => root.getElementById(id) as HTMLElement | null;
  const info = next.appInfo;
  const line = get('sidebarVersion');
  const version = cleanVersion(info?.version);
  if (line) {
    line.textContent = version ? `v${version}` : '';
    line.hidden = !version;
    ui(line, 'title', () => t('Chat Marks version'));
  }
  const about: AboutInfo = {
    appVersion: info?.version ?? '', extensionVersion: next.bridge?.extensionVersion ?? null, tunnelVersion: next.bundledTunnelVersion,
    commit: info?.commit ?? null, platform: next.platform?.name ?? '', arch: info?.arch ?? ''
  };
  const app = get('aboutApp'); if (app) app.textContent = version ?? '';
  const extension = get('aboutExtension'); if (extension) ui(extension, 'textContent', () => cleanVersion(about.extensionVersion) ?? t('Not connected'));
  const tunnel = get('aboutTunnel'); if (tunnel) ui(tunnel, 'textContent', () => cleanVersion(about.tunnelVersion) ?? t('Unknown'));
  const commit = cleanCommit(about.commit);
  const row = get('aboutBuildRow'); if (row) row.hidden = !commit;
  const build = get('aboutBuild'); if (build) build.textContent = commit ?? '';
  return aboutSupportText(about);
}

/** Wires the Copy button to the text the last `paintAbout` returned. */
export function initAboutCopy(copy: (text: string) => Promise<boolean>, current: () => string, done: () => void, root: Document = document): void {
  root.getElementById('aboutCopy')?.addEventListener('click', async () => { if (await copy(current())) done(); });
}
