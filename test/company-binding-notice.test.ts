/** The main Company screen tells the CEO which seats the COO cannot approve for, and leads to the exact pairs. */
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';
import { companySnapshotSchema, emptyCompany, type CompanySnapshot } from '../src/shared/company.js';

let dom: JSDOM | null = null;
afterEach(() => { dom?.window.close(); dom = null; vi.unstubAllGlobals(); vi.resetModules(); });

const CHAT_A = '11111111-1111-4111-8111-111111111111';
const CHAT_B = '22222222-2222-4222-8222-222222222222';
const CHAT_C = '33333333-3333-4333-8333-333333333333';
function snapshot(): CompanySnapshot {
  const data = companySnapshotSchema.parse(emptyCompany());
  data.confirmedChatBindings = { marks1: { sessionId: 'session-a', conversationId: CHAT_A, confirmedBy: 'ceo', confirmedAt: 1 } };
  data.suggestedChatBindings = {
    marks1: { sessionId: 'session-a', conversationId: CHAT_A, title: 'marks1 — fila', updatedAt: 1 },
    marks2: { sessionId: 'session-b', conversationId: CHAT_B, title: 'marks2 — revisão', updatedAt: 2 }
  };
  data.chatCandidates = { marks2: [
    { sessionId: 'session-b', conversationId: CHAT_B, title: 'marks2 — revisão', updatedAt: 2 },
    { sessionId: 'session-c', conversationId: CHAT_C, title: 'marks2 — [OLD] fila anterior', updatedAt: 1 }
  ] };
  return data;
}

async function mount(data: CompanySnapshot, offers: unknown[] = [], archivedOffers: unknown[] = []) {
  dom = new JSDOM(readFileSync('src/renderer/index.html', 'utf8'), { url: 'https://company.test/' });
  const w = dom.window;
  for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'HTMLButtonElement', 'HTMLDialogElement', 'MutationObserver', 'localStorage'] as const)
    vi.stubGlobal(name, name === 'window' ? w : name === 'localStorage' ? w.localStorage : w[name]);
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const company = vi.fn(async (_request: { action: string }) => ({ ok: true as const, data }));
  const api = { company, companyResumeSeatOffers: async () => ({ ok: true as const, data: offers }),
    companyMigratedArchiveOffers: async () => ({ ok: true as const, data: archivedOffers }),
    companyObserve: async () => ({ ok: false as const, error: 'none' }), onCompanyChanged: () => () => undefined,
    onSwarmChanged: () => () => undefined, onSessionChanged: () => () => undefined, archiveFinishedWorkers: vi.fn() };
  const { initCompanyUi } = await import('../src/renderer/company-ui.js');
  await initCompanyUi(api as never).refresh();
  return { w, company };
}

it('shows how many seats lack a confirmed link and opens the exact pairs to confirm', async () => {
  const { w, company } = await mount(snapshot());
  const notice = w.document.getElementById('companyBindingNotice')!;
  expect(notice.hidden).toBe(false);
  expect(notice.textContent).toContain('1 seat without a confirmed chat link — the COO does not approve its requests');
  notice.querySelector<HTMLButtonElement>('button')!.click();
  const dialog = w.document.getElementById('companyDialog') as HTMLDialogElement;
  expect(dialog.open).toBe(true);
  const pending = dialog.querySelector<HTMLElement>('[data-seat="marks2"]')!;
  expect(pending.dataset.binding).toBe('pending');
  expect(pending.textContent).toContain('marks2 — revisão');
  expect(pending.textContent).toContain('session session-');
  expect(pending.textContent).toContain(`conversation ${CHAT_B.slice(0, 8)}`);
  expect(dialog.querySelector<HTMLElement>('[data-seat="marks1"]')!.dataset.binding).toBe('confirmed');
  const other = pending.querySelector<HTMLElement>('[data-session-id="session-c"]')!;
  expect(other.textContent).toContain('marks2 — [OLD] fila anterior');
  expect(pending.querySelector('[data-session-id="session-b"]')).toBeNull();
  other.querySelector<HTMLButtonElement>('button')!.click();
  await vi.waitFor(() => expect(company).toHaveBeenCalledWith({ action: 'confirmChatBindings',
    payload: { entries: [{ seat: 'marks2', sessionId: 'session-c', conversationId: CHAT_C }] } }));
  await vi.waitFor(() => expect(dialog.open).toBe(false));
  notice.querySelector<HTMLButtonElement>('button')!.click();
  const confirmAll = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === 'Confirm chat links')!;
  confirmAll.click();
  await vi.waitFor(() => expect(company).toHaveBeenCalledWith({ action: 'confirmChatBindings',
    payload: { entries: [{ seat: 'marks2', sessionId: 'session-b', conversationId: CHAT_B }] } }));
});

it('renders a separate checkbox per eligible migrated source, outbox decision and disabled busy family', async () => {
  const base = {
    sourceSessionId: CHAT_A, sourceConversationId: 'chat-a', sourceTitle: 'Edith A',
    contextTokens: 1_200_000, autoTokens: 300_000, sourceUpdatedAt: 12,
    destinationSessionId: CHAT_B, destinationConversationId: 'chat-b', destinationTitle: 'Edith B',
    firstAnswerMessageId: 'proved-first-B', token: 'rescue-token', stage: 'answered', projectId: null,
    workers: [{ id: 'worker-1', state: 'finished', runId: 'r', conversationId: 'w', pending: 0,
      awaitingAck: 0, completedReportId: 'ack', completedReportAckedAt: 10 }],
    outbox: [{ id: CHAT_C, state: 'queued', preview: 'Tarefa de loop ainda pendente',
      canDiscard: true, canMove: true }],
    principals: ['marks2'], blockers: [], family: true
  };
  const { w, company } = await mount(snapshot(), [], [
    base, { ...base, sourceSessionId: '44444444-4444-4444-8444-444444444444',
      sourceTitle: 'CTO still busy', blockers: [{ kind: 'worker', workerId: 'worker-2' }] }
  ]);
  const section = w.document.getElementById('companyMigratedArchives')!;
  expect(section).not.toBeNull();
  const checks = section.querySelectorAll<HTMLInputElement>('input[data-migrated-source]');
  expect(checks).toHaveLength(2);
  expect(checks[0]!.disabled).toBe(false);
  expect(checks[1]!.disabled).toBe(true);
  expect(section.textContent).toContain('First answer proven');
  expect(section.textContent).toContain('Tarefa de loop ainda pendente');
  const chooser = section.querySelector<HTMLSelectElement>('select[data-migrated-input]')!;
  expect([...chooser.options].map(option => option.value)).toEqual(['keep', 'discard', 'move']);
  expect(chooser.value).toBe('keep');
  const original = company.mock.calls.length;
  section.querySelector<HTMLButtonElement>('button[data-archive-migrated]')!.click();
  expect(company).toHaveBeenCalledTimes(original); // UI has no archive click handler.
  const preload = readFileSync('src/preload/index.ts', 'utf8');
  expect(preload).toContain('#companyMigratedArchives button[data-archive-migrated]');
  expect(preload).toContain('if (!event.isTrusted) return;');
});

it('marks every seat card with its link status and hides the notice once all are confirmed', async () => {
  const data = snapshot();
  const { w } = await mount(data);
  w.document.getElementById('companyOfficeTab')!.click();
  const status = (seat: string) => w.document.querySelector<HTMLElement>(`#companyOffice [data-seat="${seat}"]`)?.dataset.binding;
  expect(status('marks1')).toBe('confirmed');
  expect(status('marks2')).toBe('pending');
  expect(status('marks3')).toBe('none');
  dom?.window.close(); vi.unstubAllGlobals(); vi.resetModules();
  data.confirmedChatBindings.marks2 = { sessionId: 'session-b', conversationId: CHAT_B, confirmedBy: 'ceo', confirmedAt: 2 };
  const again = await mount(data);
  expect(again.w.document.getElementById('companyBindingNotice')!.hidden).toBe(true);
});

it('keeps each seat\'s link status when a reply carries only the stored Company', async () => {
  // Only `get` projects the chat catalog; a status that dropped to "No chat" after every other
  // reply made seats look as if they flipped.
  const data = snapshot();
  const { w, company } = await mount(data);
  const { suggestedChatBindings: _s, chatCandidates: _c, ...stored } = data;
  company.mockImplementation(async (request: { action: string }) => ({ ok: true as const, data: request.action === 'get' ? data : stored as CompanySnapshot }));
  w.document.getElementById('companyOfficeTab')!.click();
  w.document.getElementById('companyBindingNotice')!.querySelector<HTMLButtonElement>('button')!.click();
  const dialog = w.document.getElementById('companyDialog') as HTMLDialogElement;
  [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === 'Confirm chat links')!.click();
  await vi.waitFor(() => expect(dialog.open).toBe(false));
  const status = (seat: string) => w.document.querySelector<HTMLElement>(`#companyOffice [data-seat="${seat}"]`)?.dataset.binding;
  expect(status('marks1')).toBe('confirmed');
  expect(status('marks2')).toBe('pending');
});

it('shows a human-only rescue transfer button but synthetic clicks perform no Company mutation', async () => {
  const destination = '22222222-2222-4222-8222-222222222222';
  const { w, company } = await mount(snapshot(), [{
    token: 'failed-rescue-token', inputId: destination, principal: 'marks1',
    sourceSessionId: 'source-session', sourceConversationId: CHAT_A,
    destinationSessionId: destination, destinationConversationId: CHAT_B,
    title: 'Edith resgatada', answerMessageId: 'first-answer-B',
    stage: 'answered', action: 'transfer'
  }]);
  const section = w.document.getElementById('companyRescueSeatTransfers')!;
  const control = section.querySelector<HTMLButtonElement>('button[data-rescue-seat-action]')!;
  expect(control.textContent).toContain('Transferir cadeira');
  expect(control.dataset.rescueToken).toBe('failed-rescue-token');
  expect(control.dataset.rescueInput).toBe(destination);
  expect(control.dataset.rescueSeatAction).toBe('transfer');
  expect(section.textContent).toContain('first-answer-B');
  const calls = company.mock.calls.length;
  control.click(); // Synthetic event has isTrusted=false and renderer registers no mutation handler.
  expect(company).toHaveBeenCalledTimes(calls);
  const preload = readFileSync('src/preload/index.ts', 'utf8');
  expect(preload).toContain('if (!event.isTrusted) return;');
  expect(preload).toContain("'marksCompany:rescueSeatTrustedClick'");
});
