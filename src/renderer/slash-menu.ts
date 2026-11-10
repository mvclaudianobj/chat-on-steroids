/**
 * The slash command menu of the native chat composer: typing `/` at the start lists the commands of
 * THAT chat's engine (shared/slash-commands.ts). Keyboard (arrows, Tab/Enter, Escape) and mouse.
 * An unavailable or running-blocked command stays in the list, disabled, with its reason.
 */
import { slashMenu, type SlashMenuEntry } from '../shared/slash-commands.js';
import type { AgentEngineId } from '../shared/agent-engine.js';
import { toast } from './dom.js';
import { t, ui } from './i18n.js';

export interface SlashMenuOptions {
  composer: HTMLElement;
  input: HTMLTextAreaElement;
  /** The chat's engine, or null when the composer does not belong to an engine chat (the menu stays closed). */
  engine(): AgentEngineId | null;
  running(): boolean;
}

export interface SlashMenu {
  /** Whether the list is showing. */
  open(): boolean;
  close(): void;
  repaint(): void;
}

export const reasonText = (entry: SlashMenuEntry): string => entry.reason ? t(entry.reason.key, entry.reason.args) : '';

/** Text the composer takes when an entry is chosen: commands that take an argument end with a space. */
export const completion = (entry: SlashMenuEntry): string => `/${entry.name}${/[[<]/.test(entry.usage) ? ' ' : ''}`;

export function createSlashMenu(options: SlashMenuOptions): SlashMenu {
  const { composer, input } = options;
  const list = document.createElement('div');
  list.id = 'apiSlashMenu';
  list.className = 'skill-autocomplete';
  list.setAttribute('role', 'listbox');
  list.hidden = true;
  ui(list, 'aria-label', () => t('Slash commands'));
  composer.prepend(list);
  let entries: SlashMenuEntry[] = [];
  let selected = 0;

  function close(): void { list.hidden = true; entries = []; input.removeAttribute('aria-activedescendant'); }

  function choose(entry: SlashMenuEntry): void {
    if (!entry.enabled) { toast(reasonText(entry)); return; }
    input.value = completion(entry);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  }

  function paint(): void {
    list.replaceChildren();
    entries.forEach((entry, index) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.id = `apiSlashOption-${entry.name}`;
      option.className = 'slash-menu-option';
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(index === selected));
      option.setAttribute('aria-disabled', String(!entry.enabled));
      option.dataset.command = entry.name;
      if (!entry.enabled) { option.style.opacity = '0.6'; option.title = reasonText(entry); }
      const copy = document.createElement('span');
      copy.className = 'slash-menu-copy';
      const name = document.createElement('strong');
      name.textContent = entry.usage;
      name.setAttribute('translate', 'no');
      const help = document.createElement('small');
      help.textContent = entry.enabled ? t(entry.help) : reasonText(entry);
      copy.append(name, help);
      option.append(copy);
      // mousedown keeps the textarea focused; the choice happens on click.
      option.addEventListener('mousedown', event => event.preventDefault());
      option.addEventListener('click', () => choose(entry));
      list.append(option);
    });
    input.setAttribute('aria-activedescendant', entries[selected] ? `apiSlashOption-${entries[selected]!.name}` : '');
  }

  function repaint(): void {
    const engine = options.engine();
    entries = engine ? slashMenu(input.value, engine, options.running()) : [];
    if (!entries.length) { close(); return; }
    selected = Math.min(selected, entries.length - 1);
    list.hidden = false;
    paint();
  }

  input.addEventListener('input', () => { selected = 0; repaint(); });
  // Capture and before the chat's own Enter handler: Tab/Enter completes a half-typed name, Enter on a
  // finished one falls through to the form (the command runs).
  document.addEventListener('keydown', event => {
    if (event.target !== input || list.hidden || event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      selected = (selected + (event.key === 'ArrowDown' ? 1 : entries.length - 1)) % entries.length;
      paint();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
      const entry = entries[selected];
      if (!entry) return;
      const typed = input.value.trim();
      if (event.key === 'Enter' && typed === `/${entry.name}` && entry.enabled) return;
      event.preventDefault();
      event.stopPropagation();
      choose(entry);
    }
  }, { capture: true });

  return { open: () => !list.hidden, close, repaint };
}
