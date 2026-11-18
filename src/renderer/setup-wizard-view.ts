/** Shared view primitives for the one Setup wizard used by Slots 1, 2 and 3. */
export const SETUP_WIZARD_STEPS = [
  'browser', 'folder', 'access', 'tunnel', 'key', 'connect', 'chatgpt', 'ready'
] as const;

export type SetupWizardStep = typeof SETUP_WIZARD_STEPS[number];

export function presentSetupWizardStep(
  wizard: HTMLElement,
  rail: HTMLElement | null,
  steps: readonly string[],
  active: string,
  options: { hideInactive?: boolean; completed?: ReadonlySet<string>; current?: string | null } = {}
): void {
  for (const name of steps) {
    const node = wizard.querySelector<HTMLElement>(`.step[data-step="${name}"]`);
    if (!node) continue;
    const selected = name === active;
    node.classList.toggle('is-open', selected);
    if (options.hideInactive) node.hidden = !selected;
    if (options.completed) node.classList.toggle('is-done', options.completed.has(name));
    if (options.current !== undefined) node.classList.toggle('is-current', name === options.current);
  }
  for (const button of rail?.querySelectorAll<HTMLButtonElement>('[data-rail-step]') ?? []) {
    const name = button.dataset.railStep ?? '';
    if (name === active) button.setAttribute('aria-current', 'step');
    else button.removeAttribute('aria-current');
    const item = button.closest('li');
    if (options.completed) item?.classList.toggle('is-done', options.completed.has(name));
    if (options.current !== undefined) item?.classList.toggle('is-current', name === options.current);
  }
}

export type SetupReadyCheck = {
  label: string;
  done: boolean;
  limited?: boolean;
  pendingLabel?: string;
  onPending?: () => void;
};

/** The same Ready checklist component is rendered for the primary and other slots. */
export function presentSetupReadyChecks(list: HTMLElement, checks: readonly SetupReadyCheck[]): void {
  list.replaceChildren(...checks.map(check => {
    const row = document.createElement('li');
    row.className = `ready-check${check.done ? ' is-passed' : ''}${check.limited ? ' is-limited' : ''}`;
    if (check.done) {
      const icon = document.createElement('i');
      icon.className = `ico ph ${check.limited ? 'ph-warning' : 'ph-check-circle'}`;
      icon.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span'); label.textContent = check.label;
      row.append(icon, label);
    } else if (check.onPending) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'ready-go';
      if (check.pendingLabel) {
        const number = document.createElement('span');
        number.className = 'ready-pending'; number.textContent = check.pendingLabel;
        button.append(number);
      }
      const label = document.createElement('span'); label.textContent = check.label;
      const arrow = document.createElement('i'); arrow.className = 'ico ph ph-arrow-right';
      arrow.setAttribute('aria-hidden', 'true');
      button.append(label, arrow);
      button.addEventListener('click', check.onPending);
      row.append(button);
    } else {
      const label = document.createElement('span'); label.textContent = check.label;
      row.append(label);
    }
    return row;
  }));
}
