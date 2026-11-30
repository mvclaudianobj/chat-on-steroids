import { t, ui } from './i18n.js';

const STORAGE_KEY = 'chatmarks.settings.nav-groups.v1';
const IDS = ['overview', 'modules', 'agents', 'insight'] as const;
type GroupId = typeof IDS[number];

/** Persist only presentation preferences; no user data or session identity. */
export function initSettingsNavGroups(nav: HTMLElement): (tab: string) => void {
  let remembered: Partial<Record<GroupId, boolean>> = {};
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const id of IDS) {
        const value = (stored as Record<string, unknown>)[id];
        if (typeof value === 'boolean') remembered[id] = value;
      }
    }
  } catch { /* Storage can be inaccessible in fixture/private contexts. */ }

  const groups = new Map<GroupId, { toggle: HTMLButtonElement; items: HTMLElement }>();
  function setExpanded(id: GroupId, expanded: boolean, save: boolean): void {
    const group = groups.get(id);
    if (!group) return;
    group.toggle.setAttribute('aria-expanded', String(expanded));
    group.items.hidden = !expanded;
    if (!save) return;
    remembered[id] = expanded;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(remembered)); } catch { /* Optional preference. */ }
  }
  for (const id of IDS) {
    const root = nav.querySelector<HTMLElement>(`.tabs-group[data-settings-group="${id}"]`);
    const toggle = root?.querySelector<HTMLButtonElement>(':scope > .tabs-group-toggle');
    const items = root?.querySelector<HTMLElement>(':scope > .tabs-group-items');
    if (!root || !toggle || !items) continue;
    groups.set(id, { toggle, items });
    const name = root.dataset.groupLabel || id;
    const label = toggle.querySelector<HTMLElement>('.tabs-group-label');
    if (label) ui(label, 'textContent', () => t(name));
    toggle.addEventListener('click', () => setExpanded(id, toggle.getAttribute('aria-expanded') !== 'true', true));
    setExpanded(id, remembered[id] ?? true, false);
  }

  function visibleControls(): HTMLButtonElement[] {
    return [...nav.querySelectorAll<HTMLButtonElement>('button')].filter(button =>
      !button.hidden && !button.closest<HTMLElement>('[hidden]'));
  }
  nav.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const current = target.closest<HTMLButtonElement>('button');
    if (!current || !nav.contains(current)) return;
    const controls = visibleControls();
    const index = controls.indexOf(current);
    const parent = current.closest<HTMLElement>('[data-settings-group]');
    const id = parent?.dataset.settingsGroup as GroupId | undefined;
    if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && id && groups.has(id)) {
      const expanded = event.key === 'ArrowRight';
      setExpanded(id, expanded, true);
      groups.get(id)!.toggle.focus();
      event.preventDefault();
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && index !== -1) {
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + controls.length) % controls.length;
      controls[next]?.focus();
      event.preventDefault();
    }
  });

  // Deep links and search may activate a page in a remembered-closed group.
  return (tab: string): void => {
    const button = [...nav.querySelectorAll<HTMLElement>('[data-tab], [data-module-page]')]
      .find(candidate => candidate.dataset.tab === tab || candidate.dataset.modulePage === tab);
    const id = button?.closest<HTMLElement>('[data-settings-group]')?.dataset.settingsGroup as GroupId | undefined;
    if (id && groups.has(id)) setExpanded(id, true, false);
  };
}
