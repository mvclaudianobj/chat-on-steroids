import type { MarksCompatibility, MarksFeature } from '../shared/marks-platform-compat.js';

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

/** Disables only features the host cannot provide; no compatibility badges or prompts. */
export function paintMarksCompatibility(compat: MarksCompatibility | undefined, root: Document = document): void {
  if (!compat) return;
  for (const target of TARGETS) {
    const anchor = root.querySelector<HTMLElement>(target.selector);
    if (!anchor) continue;
    const area = target.section ? anchor : anchor.closest<HTMLElement>('.setting') ?? anchor.parentElement ?? anchor;
    const entry = compat[target.feature];
    for (const control of area.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement>('input, button, select, textarea')) {
      if (entry.status === 'unavailable') {
        if (!control.dataset.marksPlatformDisabled) control.dataset.marksPlatformDisabled = control.disabled ? 'original' : 'new';
        control.disabled = true;
      } else if (control.dataset.marksPlatformDisabled) {
        if (control.dataset.marksPlatformDisabled === 'new') control.disabled = false;
        delete control.dataset.marksPlatformDisabled;
      }
    }
  }
}
