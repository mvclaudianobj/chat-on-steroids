import { expect, it, vi } from 'vitest';
import { closeRowMenus, mountChat, projectSidebarFixture, rowMenuItem, settle, waitFor } from './renderer-state.harness.js';

vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), newTab: vi.fn(() => null),
  tabs: vi.fn(() => []), selectTab: vi.fn(), closeTab: vi.fn()
}) }));
// Native animation/media APIs are covered by pet DOM and real Electron tests.
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));


it('offers Compact & Resume, saved handoff and exact latest-reply fork from a chat row menu', async () => {
  const conversationId = '11111111-1111-4111-8111-111111111111';
  const messageId = '22222222-2222-4222-8222-222222222222';
  const session = {
    id: '33333333-3333-4333-8333-333333333333', title: 'Long chat', conversationId, chatIds: [conversationId],
    startedAt: 1, updatedAt: 2, endedAt: null, events: 1, userMessages: 0, toolCalls: 0,
    lastToolCallAt: null, processExitNonzero: 0, toolRejected: 0, toolInternalErrors: 0, errors: 0,
    estimatedTokens: 0, contextTokens: 0, lastTurnOutcome: 'completed', activeTurnId: null, agents: [], origin: null
  };
  const compactSession = vi.fn(async () => ({ ok: true, data: {} }));
  const resumeFromHandoff = vi.fn(async () => ({ ok: true, data: {} }));
  const mounted = await mountChat({}, [], {
    listSessions: async () => ({ ok: true, data: { sessions: [session], activeId: null, pressure: [], blocked: [], trusted: [] } }),
    getSessionControls: async () => ({ ok: true, data: { lastSummary: null } }),
    getHandoff: async () => ({ ok: true, data: { id: 'handoff-00000001', sessionId: session.id, createdAt: 1, text: 'Saved summary', sourceEvents: 1, sourceTokens: 1, notes: [] } }),
    getSession: async () => ({ ok: true, data: { summary: session, events: [{ seq: 1, time: 1, conversationId, source: 'extension', kind: 'assistant_message', messageId, message: { text: 'Latest answer', truncated: false, chars: 13 } }], total: 1, nextFrom: 2 } }),
    compactSession, resumeFromHandoff
  });
  const doc = mounted.window.document;
  const row = () => doc.querySelector<HTMLElement>(`[data-id="${session.id}"]`)!;
  await waitFor(() => expect(row()).not.toBeNull());
  rowMenuItem(row(), 'compact-resume')!.click();
  await waitFor(() => expect(compactSession).toHaveBeenCalledWith(session.id));
  rowMenuItem(row(), 'handoff-new-chat')!.click();
  await waitFor(() => expect(resumeFromHandoff).toHaveBeenCalledWith(session.id, 'handoff-00000001'));
  rowMenuItem(row(), 'fork-new-chat')!.click();
  await waitFor(() => expect(doc.getElementById('branchDraft')!.hidden).toBe(false));
  expect(doc.getElementById('branchDraft')!.textContent).toContain('Long chat');
  expect(doc.getElementById('branchDraft')!.dataset.branchFor).toBe(`${session.id}:${messageId}`);
  closeRowMenus(doc);
});

it('keeps the move-to-slot submenu compact and exposes the full label as tooltip and aria-label', async () => {
  const session = { ...projectSidebarFixture().session, id: '77777777-7777-4777-8777-777777777777',
    title: 'Account-owned chat', slot: 2 };
  const mounted = await mountChat({}, [], {
    listSessions: async () => ({ ok: true, data: { sessions: [session], activeId: null, pressure: [], blocked: [], trusted: [] } })
  });
  const longLabel = 'Very long slot name that must never affect the row submenu width';
  mounted.state.config.ui.slots = {
    1: { slot: 1, label: 'Main', enabled: true },
    2: { slot: 2, label: longLabel, enabled: true },
    3: { slot: 3, label: 'Third', enabled: false }
  };
  mounted.push(structuredClone(mounted.state));
  const doc = mounted.window.document;
  const row = () => doc.querySelector<HTMLElement>(`[data-id="${session.id}"]`)!;
  await waitFor(() => expect(row()).not.toBeNull());
  const move = rowMenuItem(row(), 'move-slot');
  expect(move).not.toBeNull();
  move!.click();
  const target = doc.querySelector<HTMLButtonElement>('[data-row-action="slot-2"]')!;
  expect(target).not.toBeNull();
  expect(target.querySelector('.row-menu-label')!.textContent).toBe('Slot 2');
  expect(target.title).toBe(`Slot 2: ${longLabel}`);
  expect(target.getAttribute('aria-label')).toBe(`Slot 2: ${longLabel}`);
  expect(target.getAttribute('role')).toBe('menuitemradio');
  expect(target.getAttribute('aria-checked')).toBe('true');
  closeRowMenus(doc);
});

it('branches a resumed chat only from replies whose recorded provider chat is current', async () => {
  const prior = '11111111-1111-4111-8111-111111111111';
  const current = '44444444-4444-4444-8444-444444444444';
  const priorReply = '22222222-2222-4222-8222-222222222222';
  const currentReply = '55555555-5555-4555-8555-555555555555';
  const session = {
    ...projectSidebarFixture().session,
    id: '33333333-3333-4333-8333-333333333333', title: 'Resumed chat', conversationId: current,
    chatIds: [prior, current], retiredChatAt: { [prior]: 2_000 }, lastCommittedResumeHandoffId: 'handoff-00000001'
  };
  // The provider revised A's old message AFTER the A→B rebind. Time cannot prove ownership.
  const earlier = { seq: 3, time: 4_000, conversationId: prior, source: 'extension', kind: 'assistant_message', messageId: priorReply,
    message: { text: 'Answer from A', truncated: false, chars: 13 }, final: true, state: 'final' };
  // A provider-authored B reply may retain an earlier timestamp than the local rebind.
  const newer = { seq: 4, time: 1_000, conversationId: current, source: 'extension', kind: 'assistant_message', messageId: currentReply,
    message: { text: 'Answer from B', truncated: false, chars: 13 }, final: true, state: 'final' };
  let events: Array<Omit<typeof earlier, 'conversationId'> & { conversationId?: string }> = [earlier];
  const getSession = vi.fn(async () => ({ ok: true, data: { summary: session, events, total: events.length, nextFrom: 5 } }));
  const mounted = await mountChat({}, [], {
    listSessions: async () => ({ ok: true, data: { sessions: [session], activeId: null, pressure: [], blocked: [], trusted: [] } }),
    getSession
  });
  const doc = mounted.window.document;
  const row = () => doc.querySelector<HTMLElement>(`[data-id="${session.id}"]`)!;
  await waitFor(() => expect(row()).not.toBeNull());
  rowMenuItem(row(), 'fork-new-chat')!.click();
  await waitFor(() => expect(getSession).toHaveBeenCalledTimes(1));
  await settle();
  expect(doc.getElementById('branchDraft')!.hidden, 'A message cannot be offered as a B branch').toBe(true);

  // An untagged legacy event must not gain the selected chat's identity by assumption.
  events = [{ ...earlier, conversationId: undefined }];
  rowMenuItem(row(), 'fork-new-chat')!.click();
  await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
  await settle();
  expect(doc.getElementById('branchDraft')!.hidden).toBe(true);

  // An old source message may appear after the new reply when its recording is revised.
  // The current B reply must win even when A is the last row in the session-wide event page.
  events = [newer, earlier];
  rowMenuItem(row(), 'fork-new-chat')!.click();
  await waitFor(() => expect(doc.getElementById('branchDraft')!.hidden).toBe(false));
  expect(doc.getElementById('branchDraft')!.dataset.branchFor).toBe(`${session.id}:${currentReply}`);
  closeRowMenus(doc);
});
