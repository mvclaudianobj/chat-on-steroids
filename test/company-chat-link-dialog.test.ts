import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CompanyChatLinkView } from '../src/main/company-chat-link-menu.js';

vi.mock('../src/renderer/i18n.js', () => ({
  t: (key: string) => key,
  ui: (_node: unknown, _name: string, callback: () => string) => callback()
}));
vi.mock('../src/renderer/dom.js', () => ({
  el: (tag: string, className = '', text: string | (() => string) = '') => {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = typeof text === 'function' ? text() : text;
    return element;
  },
  toast: vi.fn()
}));

import { openCompanyChatLinkDialog } from '../src/renderer/company-chat-link-dialog.js';
import { toast } from '../src/renderer/dom.js';

const sessionId = 'session-current';
const initial = (): CompanyChatLinkView => ({
  sessionId,
  selectedTitle: 'Current work chat',
  eligible: true,
  principals: [
    { id: 'marks1', label: 'Engineering seat', kind: 'seat', occupantSessionId: null, occupantTitle: null },
    { id: 'marks2', label: 'Operations seat', kind: 'seat', occupantSessionId: 'session-previous', occupantTitle: 'Prior work chat' },
    { id: 'marks-coo', label: 'COO', kind: 'role', occupantSessionId: null, occupantTitle: null }
  ],
  currentPrincipals: []
});

let dom: JSDOM;
let anchor: HTMLButtonElement;
let view: CompanyChatLinkView;
let read: ReturnType<typeof vi.fn>;
let set: ReturnType<typeof vi.fn>;

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const dialog = () => document.querySelector<HTMLDialogElement>('.company-chat-link-dialog')!;
const select = () => dialog().querySelector<HTMLSelectElement>('select')!;
const buttons = () => [...dialog().querySelectorAll<HTMLButtonElement>('button')];
const cancel = () => buttons()[0]!;
const unlink = () => buttons()[1]!;
const link = () => buttons()[2]!;
const choose = (id: string) => {
  select().value = id;
  select().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
};
const submit = async () => {
  dialog().querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
  await flush();
};

beforeEach(() => {
  vi.clearAllMocks();
  dom = new JSDOM('<!doctype html><html><body><button id="origin">Menu</button></body></html>', { url: 'https://local.test' });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('Event', dom.window.Event);
  anchor = document.querySelector('#origin')!;
  anchor.focus();
  view = initial();
  read = vi.fn(async () => ({ ok: true as const, data: view }));
  set = vi.fn(async (_id: string, principal: string, mode: 'link' | 'unlink') => {
    view = {
      ...view,
      currentPrincipals: mode === 'link'
        ? [...new Set([...view.currentPrincipals, principal])]
        : view.currentPrincipals.filter(id => id !== principal),
      principals: view.principals.map(item => item.id === principal
        ? { ...item, occupantSessionId: mode === 'link' ? sessionId : null, occupantTitle: mode === 'link' ? 'Current work' : null }
        : item)
    };
    return { ok: true as const, data: view };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  dom.window.close();
});

async function open() {
  await openCompanyChatLinkDialog({ companyChatLinkView: read, companyChatLinkSet: set } as never, sessionId, () => anchor);
  return dialog();
}

it('shows a localized ended-chat warning before opening the modal or requesting consent', async () => {
  view = { ...view, eligible: false, unavailableReason: 'ended-without-conversation' };
  await openCompanyChatLinkDialog({ companyChatLinkView: read, companyChatLinkSet: set } as never, sessionId, () => anchor);
  expect(toast).toHaveBeenCalledWith('This chat has ended without a linked conversation. Send a message to reopen it before linking.');
  expect(document.querySelector('.company-chat-link-dialog')).toBeNull();
  expect(set).not.toHaveBeenCalled();
});

it('lists CEO-configured seats and management roles with their exact ids and current occupants', async () => {
  const box = await open();
  expect(read).toHaveBeenCalledWith(sessionId);
  expect(box.getAttribute('aria-labelledby')).toBe('companyChatLinkDialogTitle');
  expect([...select().options].map(option => [option.value, option.textContent])).toEqual([
    ['marks1', 'Engineering seat (marks1)'],
    ['marks2', 'Operations seat (marks2)'],
    ['marks-coo', 'COO (marks-coo)']
  ]);
  expect(document.activeElement).toBe(select());
  choose('marks2');
  expect(box.textContent).toContain('Prior work chat (session-previous)');
  expect(box.textContent).toContain('Replacing the link will not delete the previous chat.');
});

it('shows the selected front nickname beside the chat title and exact session id', async () => {
  view.principals[0]!.label = 'Jarvis';
  view.principals[1]!.label = 'Edith';
  const box = await open();
  expect(box.textContent).toContain('Chat to link: Current work chat (session-current) · Jarvis (marks1)');
  choose('marks2');
  expect(box.textContent).toContain('Chat to link: Current work chat (session-current) · Edith (marks2)');
  expect(box.textContent).toContain('Currently linked chat: Edith · Prior work chat (session-previous)');
  expect(select().value).toBe('marks2');
});

it('links a free seat or role through the API and updates the displayed binding', async () => {
  await open();
  choose('marks-coo');
  expect(unlink().disabled).toBe(true);
  await submit();
  expect(set).toHaveBeenCalledExactlyOnceWith(sessionId, 'marks-coo', 'link');
  expect(dialog().textContent).toContain('Current links for this chat: marks-coo');
  expect(link().disabled).toBe(true);
  expect(unlink().disabled).toBe(false);
  expect(toast).toHaveBeenCalledWith('Company chat link saved');
});

it('requires a second explicit click before replacing another chat, and resets consent on selection change', async () => {
  await open();
  choose('marks2');
  await submit();
  expect(set).not.toHaveBeenCalled();
  expect(link().textContent).toBe('Confirm replacement');
  expect(document.activeElement).toBe(link());
  choose('marks1');
  choose('marks2');
  expect(link().textContent).toBe('Link chat');
  await submit();
  expect(set).not.toHaveBeenCalled();
  await submit();
  expect(set).toHaveBeenCalledExactlyOnceWith(sessionId, 'marks2', 'link');
  expect(toast).toHaveBeenCalledWith('Company chat link saved');
});

it('unlinks only a principal already owned by this chat', async () => {
  view.currentPrincipals = ['marks1'];
  view.principals[0]!.occupantSessionId = sessionId;
  await open();
  expect(unlink().disabled).toBe(false);
  unlink().click();
  await flush();
  expect(set).toHaveBeenCalledExactlyOnceWith(sessionId, 'marks1', 'unlink');
  expect(dialog().textContent).toContain('Current links for this chat: None');
  expect(unlink().disabled).toBe(true);
  expect(toast).toHaveBeenCalledWith('Company chat link removed');
});

it('Escape and Cancel restore focus to the menu trigger and remove the modal', async () => {
  const box = await open();
  const event = new dom.window.Event('cancel', { cancelable: true });
  box.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(document.querySelector('.company-chat-link-dialog')).toBeNull();
  expect(document.activeElement).toBe(anchor);
  await open();
  cancel().click();
  expect(document.querySelector('.company-chat-link-dialog')).toBeNull();
  expect(document.activeElement).toBe(anchor);
  expect(set).not.toHaveBeenCalled();
});

it('shows read errors and ineligible chats without opening a modal', async () => {
  read.mockResolvedValueOnce({ ok: false, error: 'Cannot read Company' });
  await openCompanyChatLinkDialog({ companyChatLinkView: read, companyChatLinkSet: set } as never, sessionId, () => anchor);
  expect(toast).toHaveBeenCalledWith('Cannot read Company');
  expect(document.querySelector('.company-chat-link-dialog')).toBeNull();
  read.mockResolvedValueOnce({ ok: true, data: { ...view, eligible: false } });
  await openCompanyChatLinkDialog({ companyChatLinkView: read, companyChatLinkSet: set } as never, sessionId, () => anchor);
  expect(toast).toHaveBeenCalledWith('This chat cannot be linked to a Company seat or role.');
  expect(set).not.toHaveBeenCalled();
});

it('keeps the modal open and displays a rejected mutation inline; allows another attempt', async () => {
  set.mockResolvedValueOnce({ ok: false, error: 'Company binding was changed' });
  await open();
  await submit();
  expect(dialog().querySelector('[role="alert"]')?.textContent).toBe('Company binding was changed');
  expect(document.activeElement).toBe(select());
  expect(link().disabled).toBe(false);
  await submit();
  expect(set).toHaveBeenCalledTimes(2);
  expect(dialog().querySelector('[role="alert"]')?.textContent).toBe('');
});

it('blocks repeated submissions while a mutation is in flight', async () => {
  let finish!: (reply: unknown) => void;
  set.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await open();
  const form = dialog().querySelector('form')!;
  form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  expect(link().disabled).toBe(true);
  expect(select().disabled).toBe(true);
  form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  expect(set).toHaveBeenCalledTimes(1);
  finish({ ok: false, error: 'Concurrent change' });
  await flush();
  expect(link().disabled).toBe(false);
});
