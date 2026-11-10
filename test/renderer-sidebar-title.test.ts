import { expect, it, vi } from 'vitest';
import { fs, mountChat, rowMenuItem, waitFor } from './renderer-state.harness.js';

vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), newTab: vi.fn(() => null),
  tabs: vi.fn(() => []), selectTab: vi.fn(), closeTab: vi.fn()
}) }));
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));

const session = (id: string, title: string, conversationId: string | null) => ({
  id, title, conversationId, chatIds: conversationId ? [conversationId] : [],
  startedAt: 1, updatedAt: 2, endedAt: null, events: 0, userMessages: 0, toolCalls: 0,
  lastToolCallAt: null, processExitNonzero: 0, toolRejected: 0, toolInternalErrors: 0, errors: 0,
  estimatedTokens: 0, contextTokens: 0, lastHandoffId: null, lastHandoffAt: null,
  lastTurnOutcome: null, activeTurnId: null, agents: [], origin: null
});

it('lists a tagged title only up to its ]; other titles stay whole; the tooltip and menu carry the ids', async () => {
  const rows = [
    session('s-tag', '[marks2] Corrigir o modal de retomada', 'conv-tag-0001'),
    session('s-leader', '[*coo] Coordenação', 'conv-leader-0001'),
    session('s-alias', '[Ana]', null),
    session('s-plain', 'Planejamento CEO [rascunho]', 'conv-plain-0001')
  ];
  const writeClipboard = vi.fn(async () => ({ ok: true, data: true }));
  const mounted = await mountChat({}, [], {
    listProjects: async () => ({ ok: true, data: [] }),
    listSessions: async () => ({ ok: true, data: { sessions: rows, activeId: null, pressure: [], blocked: [], trusted: [] } }),
    writeClipboard
  });
  const doc = mounted.window.document;
  const row = (id: string) => doc.querySelector<HTMLElement>(`[data-id="${id}"]`)!;
  await waitFor(() => expect(row('s-tag')).not.toBeNull());
  const shown = (id: string) => row(id).querySelector('.sess-top > b')!.textContent;
  expect(shown('s-tag')).toBe('[marks2]');
  expect(shown('s-leader')).toBe('[*coo]');
  expect(shown('s-alias')).toBe('[Ana]');
  expect(shown('s-plain')).toBe('Planejamento CEO [rascunho]');
  // The tooltip has the whole title and both ids; a chat with no ChatGPT conversation has one id.
  expect(row('s-tag').title).toContain('[marks2] Corrigir o modal de retomada');
  expect(row('s-tag').title).toContain('Chat ID: s-tag');
  expect(row('s-tag').title).toContain('ChatGPT chat ID: conv-tag-0001');
  expect(row('s-alias').title).toContain('Chat ID: s-alias');
  expect(row('s-alias').title).not.toContain('ChatGPT chat ID');
  // Copy: simple menu items.
  rowMenuItem(row('s-tag'), 'copy-id')!.click();
  await waitFor(() => expect(writeClipboard).toHaveBeenCalledWith('s-tag'));
  rowMenuItem(row('s-tag'), 'copy-chatgpt-id')!.click();
  await waitFor(() => expect(writeClipboard).toHaveBeenCalledWith('conv-tag-0001'));
  expect(rowMenuItem(row('s-alias'), 'copy-chatgpt-id')).toBeNull();
});

it('translates the new texts in all 12 languages and styles the tooltip with theme tokens', async () => {
  const keys = ['Chat ID: {0}', 'ChatGPT chat ID: {0}', 'Copy chat ID', 'Copy ChatGPT chat ID', 'Chat ID copied'];
  const langs = ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'];
  for (const lang of langs) {
    const table = JSON.parse(await fs.readFile(`src/renderer/locales/${lang}.json`, 'utf8')) as Record<string, string>;
    for (const key of keys) {
      expect(table[key], `${lang}: ${key}`).toBeTruthy();
      expect(table[key]!.includes('{0}')).toBe(key.includes('{0}'));
    }
  }
  const css = await fs.readFile('src/renderer/styles.css', 'utf8');
  const tip = /\.session-tooltip \{[^}]*\}/.exec(css)![0];
  expect(tip).toContain('white-space: pre-line');
  // Colours come from tokens that both themes define.
  expect(tip).toContain('var(--card)'); expect(tip).toContain('var(--ink)');
  expect(css).toMatch(/:root\[data-theme='dark'\]\s*\{[^}]*--card:/);
  expect(css).toMatch(/:root\s*\{[^}]*--card:/);
});
