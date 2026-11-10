import type { MarksCompatibility, MarksFeature, MarksSupport } from '../shared/marks-platform-compat.js';
import { MARKS_FEATURES } from '../shared/marks-platform-compat.js';
import { t } from './i18n.js';

/** Actual Settings controls, not the global navigation controls. */
const TARGETS: ReadonlyArray<{ feature: MarksFeature; selector: string; section?: boolean }> = [
  { feature: 'vault', selector: '#marksVault', section: true },
  { feature: 'jarvis-stt', selector: '#jarvisSettings', section: true },
  { feature: 'jarvis-tts', selector: '#jarvisTts' },
  { feature: 'jarvis-recognizer', selector: '#jarvisContinuous' },
  { feature: 'brain', selector: '#brainSettings', section: true },
  { feature: 'remote', selector: '#remoteHosts', section: true },
  { feature: 'notifications', selector: '#notificationCenterSettings', section: true },
  { feature: 'cliproxy', selector: '#moduleCliActive' },
  { feature: 'cliproxy', selector: '#moduleCliPageTitle' },
  { feature: 'workers', selector: '#maWorkers' },
  { feature: 'workers', selector: '#globalMaWorkers' },
  { feature: 'workers', selector: '#waitForSubAgents' },
  { feature: 'company', selector: '#companyTitle' }
];

export function compatibilityLabel(status: MarksSupport): string {
  return status === 'verified' ? t('Verified on Linux (Ubuntu/Debian)')
    : status === 'experimental' ? t('Experimental on this system')
      : t('Unavailable on this system');
}

const acceptedExperiments = new Set<MarksFeature>();
let eventsInstalled = false;

/** Binds one Settings control to one central host decision; no OS detection in the renderer. */
export function paintMarksCompatibility(compat: MarksCompatibility | undefined, root: Document = document): void {
  if (!compat) return;
  const list = root.getElementById('marksCompatibilityList');
  if (list) {
    list.replaceChildren();
    for (const feature of Object.keys(MARKS_FEATURES) as MarksFeature[]) {
      const entry = compat[feature];
      const row = root.createElement('div');
      row.className = 'marks-platform-row';
      const name = root.createElement('strong');
      name.textContent = t(entry.name);
      const badge = root.createElement('span');
      badge.className = `marks-platform-badge is-${entry.status}`;
      badge.textContent = compatibilityLabel(entry.status);
      badge.title = entry.reason ? t(entry.reason) : entry.verifiedOn;
      row.append(name, badge);
      list.append(row);
    }
  }
  for (const target of TARGETS) {
    const anchor = root.querySelector<HTMLElement>(target.selector);
    if (!anchor) continue;
    const area = target.section ? anchor : anchor.closest<HTMLElement>('.setting') ?? anchor.parentElement ?? anchor;
    const entry = compat[target.feature];
    // The feature's owner may rerender controls. Paint again after each app state.
    area.dataset.marksFeature = target.feature;
    let badge = area.querySelector<HTMLElement>(':scope > .marks-platform-badge');
    if (!badge) {
      badge = root.createElement('span');
      area.append(badge);
    }
    badge.className = `marks-platform-badge is-${entry.status}`;
    badge.textContent = compatibilityLabel(entry.status);
    badge.title = entry.reason ? t(entry.reason) : entry.verifiedOn;
    for (const control of area.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement>('input, button, select, textarea')) {
      if (entry.status === 'unavailable') {
        if (!control.dataset.marksPlatformDisabled) control.dataset.marksPlatformDisabled = control.disabled ? 'original' : 'new';
        control.disabled = true;
        control.title = t(entry.reason);
        control.setAttribute('aria-description', t(entry.reason));
      } else if (control.dataset.marksPlatformDisabled) {
        if (control.dataset.marksPlatformDisabled === 'new') control.disabled = false;
        delete control.dataset.marksPlatformDisabled;
        control.removeAttribute('aria-description');
      }
    }
  }
  if (!eventsInstalled && root === document) {
    eventsInstalled = true;
    root.addEventListener('click', event => {
      const control = (event.target as Element).closest('button, input[type="checkbox"], select');
      if (!control || !(control instanceof HTMLElement)) return;
      const owner = control.closest<HTMLElement>('[data-marks-feature]');
      const id = owner?.dataset.marksFeature as MarksFeature | undefined;
      if (!id || !compatibilityState?.[id] || compatibilityState[id].status !== 'experimental' || acceptedExperiments.has(id)) return;
      if (!window.confirm(`${MARKS_FEATURES[id].name}: ${t('This feature has not been verified on this system. Continue?')}`)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      } else {
        acceptedExperiments.add(id);
      }
    }, true);
  }
  compatibilityState = compat;
}

let compatibilityState: MarksCompatibility | null = null;
