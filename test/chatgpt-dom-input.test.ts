import { readFileSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import { appDraftFingerprints, lineFoldDraftText, noteHandoutTyped, normalizeDraftText, rememberHandout, resetAppDraftFingerprintsForTests } from '../src/main/app-draft-fingerprints.js';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
interface DomApi {
  insertPrompt(text: string, mode?: boolean | 'append', failure?: (reason: string) => void): boolean;
  enterProject(entry: { id: string; sourceConversationId: string; sessionId?: string }, current?: () => boolean,
    failure?: (reason: string) => void): Promise<boolean>;
  composer(): HTMLElement | null;
  composerText(box?: Element | null): string;
  composerSubmitReady(): boolean;
  composerNotReadyReason(): string;
  rememberTypedBrief(text: string, sessionId?: string): Promise<void>;
  rememberAppDraft(scope: string, text: string): Promise<boolean>;
  acceptAppDraftFingerprints(rows: unknown): boolean;
  clearOwnInsertion(lease: unknown, current?: () => boolean): Promise<boolean>;
  leaseOwnInsertion(text: string): unknown;
  prepareAppComposer(scope: string): Promise<{ ok: boolean; cleared?: number; reason?: string }>;
  clearResumeResidue(sessionId?: string): Promise<boolean>;
  projectDraftEvidence(scope: string, candidate?: string | null): Promise<{
    contextDeclaredChars: number; contextChars: number; briefChars: number;
    totalChars: number; frameChars: number; contextVerified: boolean;
    marker: string; classification: string; ownerScope: string;
    matchingOwners: number; appDraftHashes: number; resumeHashes: number; totalHashes: number;
  }>;
  clearResumeResidue(sessionId?: string): Promise<boolean>;
  composerActions(): { host: HTMLElement; before: HTMLElement | null } | null;
  generating(): boolean;
  sendButton(): HTMLButtonElement | null;
  temporaryChatReady(): boolean;
  temporaryChatSurface(): boolean;
  confirmTemporaryChatIntroduction(): void;
  errors(): Array<{ text: string; recoverable: boolean; blocking?: boolean }>;
  captureComposerDraft(text: string, current?: () => boolean): { current(): boolean; clear(): Promise<boolean>; withdraw(): boolean; dispose(): void; attachments(nodes: Element[]): void };
  visibleModelSelection(): { model: string; reasoningEffort?: string } | null;
  hasComposerAttachments(): boolean;
  stopGeneration(current: () => boolean): boolean;
  inspectModelSettings(current?: () => boolean, failure?: (reason: string) => void): Promise<Array<{id: string; label: string; efforts: string[]}> | null>;
  send(options?: { acceptanceTimeoutMs?: number; stillCurrent?: () => boolean; beforeSend?: () => Promise<boolean>;
    mention?: { path: string; name: string } | null; explain?: (why: string) => void }): Promise<boolean>;
  selectModelSettings(model: string | null, effort: string | null, current?: () => boolean): Promise<boolean>;
  uploadImages(images: Array<{ name: string; dataUrl: string }>, current?: () => boolean, draft?: ReturnType<DomApi['captureComposerDraft']>, files?: File[]): Promise<boolean>;
  messages(): Array<{ id: string; role: 'user' | 'assistant'; text: string; turnId: string | null }>;
  turns(): Array<{ id: string | null; role: string; node: HTMLElement; nodes: HTMLElement[] }>;
  toolBlocks(turn: ReturnType<DomApi['turns']>[number]): HTMLElement[];
  hideActivity(turn: ReturnType<DomApi['turns']>[number], covered: HTMLElement[]): void;
  sidebarListsProject(id: string): boolean | null;
}
let dom: JSDOM;
let document: Document;
let api: DomApi;
let box: HTMLElement;
let button: HTMLButtonElement;
beforeEach(() => {
  vi.useFakeTimers();
  dom = new JSDOM('<form><div id="prompt-textarea" contenteditable="true">Exact app prompt</div><div data-testid="composer-trailing-actions"><button type="button" aria-haspopup="menu">Medium</button><button type="button" data-testid="send-button">Send</button></div></form>', { url: 'https://chatgpt.com/', runScripts: 'outside-only', pretendToBeVisual: true });
  document = dom.window.document;
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', { value() { return this.hidden ? [] : [{ width: 10, height: 10 }]; } });
  dom.window.eval(source);
  api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
  box = document.getElementById('prompt-textarea')!;
  button = document.querySelector('[data-testid="send-button"]')!;
});
afterEach(() => { dom.window.close(); vi.useRealTimers(); });

describe('safe pre-Send reclaim of app-owned composer residue', () => {
  const scope = 'session:marks3-test-session-0001';
  const other = 'session:marks3-other-session-0002';
  beforeEach(() => {
    Object.defineProperty(dom.window.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    document.execCommand = (command, _ui, value) => {
      const range = document.getSelection()?.getRangeAt(0);
      if (!range) return false;
      if (command === 'delete') { range.deleteContents(); return true; }
      if (command === 'insertHTML') {
        range.deleteContents();
        const template = document.createElement('template');
        template.innerHTML = value || '';
        range.insertNode(template.content);
        return true;
      }
      return false;
    };
  });
  const projectOpening = (brief: string, contextSize = 95919) => {
    const head = [
      'Você é Marks, assistente geral do Chat Marks. Responda em português do Brasil, de forma cordial, direta e transparente.',
      'Trate a pessoa por "Senhor Marcos".',
      'Leia o contexto e as instruções da conversa antes de agir. Em trabalhos com várias etapas, apresente diagnóstico e plano curtos. Execute o que foi autorizado, confira o resultado e relate falhas reais. Peça confirmação antes de ações arriscadas ou irreversíveis.',
      'Ações neste computador são locais por padrão; acesso a outro computador exige um perfil remoto explícito e aprovação. Não solicite nem exponha senhas ou valores de segredos.',
      '# Local tools',
      'Selected project directory: /marks/ecosystem/systems/chat-on-steroids',
      '# AGENTS.md instructions for /marks/ecosystem/systems/chat-on-steroids'
    ].join('\n');
    const context = head + '\n' + 'A'.repeat(contextSize - head.length - 1);
    return `[[COS_CONTEXT:${contextSize}]]\n${context}\n[[/COS_CONTEXT]]\n\n${brief}`;
  };
  it('cleans another app session\'s saved 166-character opening, never the edited draft', async () => {
    const old = projectOpening('B'.repeat(166), 95825);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.closest('form')!.setAttribute('data-composer-placement', 'home');
    box.textContent = old;
    expect(await api.rememberAppDraft(scope, old)).toBe(true);
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = old + ' User changed it';
    expect(await api.clearResumeResidue('different-session-0001')).toBe(false);
    expect(box.textContent).toContain('User changed it');
    box.firstElementChild!.textContent = old;
    expect(await api.clearResumeResidue('different-session-0001')).toBe(true);
    expect(box.textContent).toBe('');
    expect(await api.prepareAppComposer(other)).toEqual({ ok: true, cleared: 0 });
  });
  it('preserves a 166-character Project opening with no registered app fingerprint', async () => {
    const unknown = projectOpening('B'.repeat(166), 95825);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.textContent = unknown;
    expect(await api.clearResumeResidue('different-session-0001')).toBe(false);
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toBe(unknown);
  });
  it('cleans a plain app-authored Project opening by its registered exact fingerprint only', async () => {
    const old = 'A plain opening written by the app with no COS_CONTEXT marker';
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.textContent = old;
    expect(await api.rememberAppDraft(scope, old)).toBe(true);
    expect(await api.clearResumeResidue('different-session-0001')).toBe(true);
    expect(box.textContent).toBe('');
  });
  it('refuses an unjournaled 95919-character Project first message despite a convincing frame', async () => {
    const original = projectOpening('B'.repeat(66));
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.closest('form')!.setAttribute('data-composer-placement', 'home');
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = original;
    const info = vi.spyOn(dom.window.console, 'info');
    expect(await api.projectDraftEvidence(other)).toMatchObject({
      contextDeclaredChars: 95919, contextVerified: true, briefChars: 66,
      classification: 'marker-unproved', matchingOwners: 0
    });
    expect(await api.clearResumeResidue('new-resume-session-001')).toBe(false);
    expect(box.textContent).toBe(original);
    expect(info).not.toHaveBeenCalled();
    expect(api.insertPrompt('Next authorized resume', false)).toBe(false);
    expect(box.textContent).toBe(original);
    info.mockRestore();
  });
  it('keeps a draft whose only difference is a removed space between words', async () => {
    const typed = 'App-written opening with foo bar inside ' + 'Q'.repeat(300);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.textContent = typed;
    expect(await api.rememberAppDraft(scope, typed)).toBe(true);
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed.replace('foo bar', 'foobar');
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toContain('foobar');
  });
  it('reclaims an app draft that ChatGPT restored with collapsed paragraph breaks, never an edited one', async () => {
    const typed = '[[COS_CONTEXT:60]]\nLinha um do contexto\n\nLinha dois do contexto aqui\n[[/COS_CONTEXT]]\n\nTeste do CEO sem nenhum rascunho';
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.textContent = typed;
    expect(await api.rememberAppDraft(scope, typed)).toBe(true);
    const restored = typed.replace(/\n+/g, '');
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = restored;
    expect(await api.projectDraftEvidence(other)).toMatchObject({ classification: 'app-owned-prior-scope', ownerScope: scope });
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: true });
    expect(box.textContent).toBe('');
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = restored + ' e uma nota da pessoa';
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toContain('uma nota da pessoa');
  });
  const mainRow = (scopeId: string, text: string, project?: string, conversation?: string) => {
    const exact = normalizeDraftText(text), folded = lineFoldDraftText(exact);
    const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');
    return { scope: scopeId, hash: sha(exact), length: exact.length, lhash: sha(folded), llen: folded.length,
      at: Date.now(), ...(project ? { project } : {}), ...(conversation ? { conversation } : {}) };
  };
  it('reclaims a failed app send after reload and a changed ticket in the same chat, never in another route', async () => {
    const chat = '6af8a098-4a74-83e9-8886-26e60054df2f';
    const another = '7af8a098-4a74-83e9-8886-26e60054df2f';
    const old = 'App request that remained after a 409 refusal ' + 'Q'.repeat(240);
    dom.reconfigure({ url: `https://chatgpt.com/c/${chat}` });
    box.textContent = old;
    expect(api.acceptAppDraftFingerprints([mainRow(scope, old, undefined, chat)])).toBe(true);
    // A new input (or a resumed session) owns a different scope; only the
    // app-recorded conversation and the untouched editor authorize reclaim.
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: true, reason: 'prior-app-chat-fingerprint' });
    expect(box.textContent).toBe('');
    box.textContent = old;
    dom.reconfigure({ url: `https://chatgpt.com/c/${another}` });
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false });
    expect(box.textContent).toBe(old);
    dom.reconfigure({ url: `https://chatgpt.com/c/${chat}` });
    box.textContent = old + ' CEO changed this';
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false });
    expect(box.textContent).toContain('CEO changed this');
  });
  it('preserves identical CEO text in chat B after Compact & Resume when the old chat A fingerprint has no conversation', async () => {
    const sourceA = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const resumedB = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const typed = 'The exact text left in chat A before Compact & Resume ' + 'H'.repeat(240);
    // Simulate the old durable journal: it contains a scope and full hash,
    // but no route. The scope remains the same after the migration to B.
    dom.reconfigure({ url: `https://chatgpt.com/c/${sourceA}` });
    expect(api.acceptAppDraftFingerprints([mainRow(scope, typed)])).toBe(true);
    dom.reconfigure({ url: `https://chatgpt.com/c/${resumedB}` });
    box.textContent = typed; // CEO independently typed the identical words in B.
    expect(await api.prepareAppComposer(scope)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toBe(typed);
    // The same scope is not enough even to clear in A after reopening it.
    dom.reconfigure({ url: `https://chatgpt.com/c/${sourceA}` });
    expect(await api.prepareAppComposer(scope)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toBe(typed);
  });
  it('holds legacy route-less drafts and other Project drafts without independent origin proof', async () => {
    const old = '[[COS_CONTEXT:40]]\\nPrevious app message ' + 'X'.repeat(240);
    const project = 'g-p-11111111222233334444555555555555';
    dom.reconfigure({ url: `https://chatgpt.com/g/${project}/project` });
    box.textContent = old;
    api.acceptAppDraftFingerprints([mainRow(scope, old)]);
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toBe(old);
    api.acceptAppDraftFingerprints([mainRow(scope, old, 'g-p-99999999888877776666555555555555')]);
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false });
    expect(box.textContent).toBe(old);
  });
  it('reclaims a draft another browser typed using the app fingerprint sent with the command', async () => {
    const typed = 'Opening the app typed in Chrome for this Project\nsecond line ' + 'K'.repeat(300);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    // This browser never typed it: its page storage has no row for this text.
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed.replace(/\n/g, '');
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(api.acceptAppDraftFingerprints([mainRow(scope, typed, 'g-p-11111111222233334444555555555555')])).toBe(true);
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: true });
    expect(box.textContent).toBe('');
  });
  it('keeps a person-edited draft even with the app fingerprint from the command', async () => {
    const typed = 'Opening the app typed in Chrome for this Project ' + 'K'.repeat(300);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    api.acceptAppDraftFingerprints([mainRow(scope, typed)]);
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed + ' e mais uma frase da pessoa';
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toContain('frase da pessoa');
  });
  it('never applies an app fingerprint tagged with another Project', async () => {
    const typed = 'Opening the app typed for a different Project ' + 'K'.repeat(300);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    api.acceptAppDraftFingerprints([mainRow(scope, typed, 'g-p-99999999888877776666555555555555')]);
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed;
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(await api.clearResumeResidue('new-resume-session-001')).toBe(false);
    expect(box.textContent).toBe(typed);
  });
  it('matches a worker opening restored with the app\'s own mention as plain text, never other trailing words', async () => {
    resetAppDraftFingerprintsForTests();
    const typed = '[[COS_CONTEXT:20]]\nshared worker context\n[[/COS_CONTEXT]]\n\nShared context for every worker ' + 'W'.repeat(200);
    rememberHandout('worker-command-0001', 'ticket:worker-command-0001', typed);
    // The page proved it typed it on this Project and inserted this exact mention.
    expect(noteHandoutTyped('worker-command-0001', 'g-p-11111111222233334444555555555555', 'Chat Marks Core (marcos-avell)', ['Chat Marks Core (marcos-avell)'])).toBe(true);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    expect(api.acceptAppDraftFingerprints(appDraftFingerprints())).toBe(true);
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed.replace(/\n/g, '') + ' Chat Marks Core (marcos-avell)';
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: true });
    expect(box.textContent).toBe('');
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed.replace(/\n/g, '') + ' Chat Marks Core (outra-maquina)';
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    box.firstElementChild!.textContent = typed.replace(/\n/g, '') + ' Chat Marks Core (marcos-avell) e mais isto';
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    resetAppDraftFingerprintsForTests();
  });
  it('a failed opening removes exactly the text it typed, never a changed draft', async () => {
    const typed = 'Worker opening typed by this page ' + 'Q'.repeat(200);
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed;
    expect(await api.clearOwnInsertion(api.leaseOwnInsertion(typed))).toBe(true);
    expect(box.textContent).toBe('');
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed + ' com uma nota da pessoa';
    expect(await api.clearOwnInsertion(api.leaseOwnInsertion(typed))).toBe(false);
    expect(box.textContent).toContain('nota da pessoa');
  });
  it('a failed opening erases nothing after its editor was replaced or the page navigated', async () => {
    const typed = 'Worker opening typed by this page ' + 'Q'.repeat(200);
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed;
    const lease = api.leaseOwnInsertion(typed);
    const replacement = box.cloneNode(true) as HTMLElement;
    box.replaceWith(replacement);
    expect(await api.clearOwnInsertion(lease)).toBe(false);
    expect(replacement.textContent).toBe(typed);
    replacement.replaceWith(box);
    const second = api.leaseOwnInsertion(typed);
    dom.reconfigure({ url: 'https://chatgpt.com/c/11111111-2222-3333-4444-555555555555' });
    expect(await api.clearOwnInsertion(second)).toBe(false);
    expect(box.textContent).toBe(typed);
    expect(await api.clearOwnInsertion(null)).toBe(false);
  });
  it('never lets an app fingerprint without a Project clear a Project home', async () => {
    const typed = 'Opening typed outside any Project ' + 'K'.repeat(300);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-22222222333344445555666666666666/project' });
    api.acceptAppDraftFingerprints([mainRow(scope, typed)]);
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed;
    expect(await api.prepareAppComposer(scope)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toBe(typed);
  });
  it('keeps a draft where a person typed a connector name the app never inserted', async () => {
    resetAppDraftFingerprintsForTests();
    const typed = 'Opening typed by the app on this Project ' + 'K'.repeat(300);
    rememberHandout('worker-command-0002', 'ticket:worker-command-0002', typed);
    expect(noteHandoutTyped('worker-command-0002', 'g-p-11111111222233334444555555555555', null, ['Chat Marks Core (x)'])).toBe(true);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    api.acceptAppDraftFingerprints(appDraftFingerprints());
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed + ' Chat Marks Core (x)';
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toBe(typed + ' Chat Marks Core (x)');
    resetAppDraftFingerprintsForTests();
  });
  it('never lets page-stored fingerprints from another Project clear this Project home', async () => {
    const typed = '[[COS_CONTEXT:20]]\nidentical opening\n[[/COS_CONTEXT]]\n\nSame text in two Projects ' + 'D'.repeat(300);
    const projectA = 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project';
    const projectB = 'https://chatgpt.com/g/g-p-22222222333344445555666666666666/project';
    // Both page journals hold the identical text, recorded on Project A.
    dom.reconfigure({ url: projectA });
    expect(await api.rememberAppDraft(scope, typed)).toBe(true);
    await api.rememberTypedBrief(typed, 'session-two-projects-0001');
    expect(dom.window.localStorage.getItem('clf-app-draft-hashes-v1')).toContain('g-p-11111111222233334444555555555555');
    // A reload keeps only page storage.
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
    dom.reconfigure({ url: projectB });
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed;
    expect(await api.prepareAppComposer(scope)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(await api.clearResumeResidue('session-two-projects-0001')).toBe(false);
    expect(await api.projectDraftEvidence(other, typed)).toMatchObject({ classification: 'marker-unproved', matchingOwners: 0 });
    expect(box.textContent).toBe(typed);
    // On Project A the same rows still prove the app's own text.
    dom.reconfigure({ url: projectA });
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: true });
    expect(box.textContent).toBe('');
  });
  it('never lets old page-stored fingerprints without a Project clear a Project home', async () => {
    const typed = '[[COS_CONTEXT:20]]\nlegacy opening row\n[[/COS_CONTEXT]]\n\nRecorded before Project tags ' + 'L'.repeat(300);
    // Rows written by an older build: no project field.
    expect(await api.rememberAppDraft(scope, typed)).toBe(true);
    await api.rememberTypedBrief(typed, 'session-legacy-rows-0001');
    expect(dom.window.localStorage.getItem('clf-app-draft-hashes-v1')).not.toContain('g-p-');
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = typed;
    expect(await api.prepareAppComposer(scope)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(await api.clearResumeResidue('session-legacy-rows-0001')).toBe(false);
    expect(box.textContent).toBe(typed);
    // Rows with a malformed Project tag are not read at all.
    dom.window.localStorage.setItem('clf-app-draft-hashes-v1', JSON.stringify([{ scope, hash: 'a'.repeat(64), length: 5, at: Date.now(), project: 'g-p-bad' }]));
    expect(await api.projectDraftEvidence(scope, 'hello')).toMatchObject({ appDraftHashes: 0 });
  });
  it.each(['prepareAppComposer', 'clearResumeResidue'] as const)(
    '%s deletes nothing when the route moves to another Project home after the proof, before delete', async path => {
      const typed = '[[COS_CONTEXT:20]]\nroute change opening\n[[/COS_CONTEXT]]\n\nSame editor same text ' + 'R'.repeat(300);
      const projectA = 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project';
      const projectB = 'https://chatgpt.com/g/g-p-22222222333344445555666666666666/project';
      dom.reconfigure({ url: projectA });
      expect(await api.rememberAppDraft(scope, typed)).toBe(true);
      await api.rememberTypedBrief(typed, 'session-route-change-0001');
      box.replaceChildren(document.createElement('span'));
      box.firstElementChild!.textContent = typed;
      // The proof is found on A; the editor focus right before delete happens after the move to B.
      let moved = false;
      box.focus = function (this: HTMLElement) {
        if (!moved) { moved = true; dom.reconfigure({ url: projectB }); }
        dom.window.HTMLElement.prototype.focus.call(this);
      };
      const result = path === 'prepareAppComposer'
        ? await api.prepareAppComposer(scope)
        : await api.clearResumeResidue('session-route-change-0001');
      expect(moved).toBe(true);
      expect(path === 'prepareAppComposer' ? (result as { ok: boolean }).ok : result).toBe(false);
      expect(box.textContent).toBe(typed);
      // Control: with no move the same proof on A clears it.
      moved = true;
      dom.reconfigure({ url: projectA });
      const again = path === 'prepareAppComposer'
        ? await api.prepareAppComposer(scope)
        : await api.clearResumeResidue('session-route-change-0001');
      expect(path === 'prepareAppComposer' ? (again as { ok: boolean }).ok : again).toBe(true);
      expect(box.textContent).toBe('');
    });
  it('rejects malformed command fingerprints', () => {
    expect(api.acceptAppDraftFingerprints('nope')).toBe(false);
    expect(api.acceptAppDraftFingerprints([{ scope: 'bad', hash: 'x' }])).toBe(true);
  });
  it('reclaims an app draft that ChatGPT restored with the connector mention appended', async () => {
    const typed = 'App-written opening for this Project with a long body ' + 'Z'.repeat(400);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.textContent = typed;
    expect(await api.rememberAppDraft(scope, typed)).toBe(true);
    const chip = document.createElement('span');
    chip.setAttribute('data-prompt-link-href', 'app://asdk_app_TESTCORE123');
    chip.setAttribute('contenteditable', 'false');
    chip.textContent = 'Chat Marks Core';
    box.replaceChildren(document.createTextNode(typed + ' '), chip);
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: true });
    expect(box.textContent).toBe('');
    box.replaceChildren(document.createTextNode(typed + ' nota da pessoa '), chip);
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
  });
  it('never discounts a connector name typed as plain text instead of a native mention', async () => {
    const typed = 'App-written opening for this Project with a long body ' + 'Z'.repeat(400);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.textContent = typed;
    expect(await api.rememberAppDraft(scope, typed)).toBe(true);
    box.textContent = typed + ' Chat Marks Core';
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toBe(typed + ' Chat Marks Core');
  });
  it('also refuses an unjournaled framed first message at insertion time', async () => {
    const original = projectOpening('B'.repeat(40));
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = original;
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toBe(original);
  });
  it.each([false, true])('preserves a valid framed opening plus a short human suffix (app journal: %s)', async journal => {
    const owned = projectOpening('B'.repeat(40));
    const humanEdited = owned + ' texto humano'; // Still within the old 80-character structural allowance.
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.textContent = owned;
    if (journal) expect(await api.rememberAppDraft(scope, owned)).toBe(true);
    box.textContent = humanEdited;
    expect(await api.clearResumeResidue('new-resume-session-001')).toBe(false);
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toBe(humanEdited);
  });
  it.each(['prepareAppComposer', 'clearResumeResidue'] as const)(
    'refuses deleting when the native connector chip is replaced with identical markup after async evidence (%s)', async action => {
      const typed = 'Registered app-originated Project brief ' + 'K'.repeat(240);
      dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
      box.textContent = typed;
      expect(await api.rememberAppDraft(scope, typed)).toBe(true);
      const chip = document.createElement('span');
      chip.setAttribute('data-prompt-link-href', 'app://asdk_app_TESTCORE123');
      chip.setAttribute('contenteditable', 'false');
      chip.textContent = 'Chat Marks Core';
      box.replaceChildren(document.createTextNode(typed + ' '), chip);
      const originalText = box.textContent;
      const info = vi.spyOn(dom.window.console, 'info').mockImplementation(() => {
        chip.replaceWith(chip.cloneNode(true)); // Same text and attributes, different element identity.
      });
      if (action === 'prepareAppComposer') {
        expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
      } else {
        expect(await api.clearResumeResidue('new-resume-session-001')).toBe(false);
      }
      expect(info).toHaveBeenCalled();
      expect(box.textContent).toBe(originalText);
      info.mockRestore();
    }
  );
  it.each(['prepareAppComposer', 'clearResumeResidue'] as const)(
    'refuses deleting when a person types after the native connector chip during async evidence (%s)', async action => {
      const typed = 'Registered app-originated Project brief ' + 'L'.repeat(240);
      dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
      box.textContent = typed;
      expect(await api.rememberAppDraft(scope, typed)).toBe(true);
      const chip = document.createElement('span');
      chip.setAttribute('data-prompt-link-href', 'app://asdk_app_TESTCORE123');
      chip.setAttribute('contenteditable', 'false');
      chip.textContent = 'Chat Marks Core';
      box.replaceChildren(document.createTextNode(typed + ' '), chip);
      const info = vi.spyOn(dom.window.console, 'info').mockImplementation(() => {
        box.append(document.createTextNode(' texto humano'));
      });
      if (action === 'prepareAppComposer') {
        expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
      } else {
        expect(await api.clearResumeResidue('new-resume-session-001')).toBe(false);
      }
      expect(info).toHaveBeenCalled();
      expect(box.textContent).toBe(typed + ' Chat Marks Core texto humano');
      info.mockRestore();
    }
  );
  it.each(['prepareAppComposer', 'clearResumeResidue'] as const)(
    'revalidates the original chip even when selection itself redraws it immediately before delete (%s)', async action => {
      const typed = 'Registered app-originated Project brief ' + 'S'.repeat(240);
      dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
      box.textContent = typed;
      expect(await api.rememberAppDraft(scope, typed)).toBe(true);
      const chip = document.createElement('span');
      chip.setAttribute('data-prompt-link-href', 'app://asdk_app_TESTCORE123');
      chip.setAttribute('contenteditable', 'false');
      chip.textContent = 'Chat Marks Core';
      box.replaceChildren(document.createTextNode(typed + ' '), chip);
      const selection = document.getSelection()!;
      const select = selection.selectAllChildren.bind(selection);
      const selectSpy = vi.spyOn(selection, 'selectAllChildren').mockImplementation(node => {
        select(node);
        chip.replaceWith(chip.cloneNode(true));
      });
      const deleteSpy = vi.spyOn(document, 'execCommand');
      if (action === 'prepareAppComposer') {
        expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
      } else {
        expect(await api.clearResumeResidue('new-resume-session-001')).toBe(false);
      }
      expect(selectSpy).toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalledWith('delete', false);
      expect(box.textContent).toBe(typed + ' Chat Marks Core');
      selectSpy.mockRestore();
      deleteSpy.mockRestore();
    }
  );
  it.each([
    ['personal draft', 'O texto escrito pelo usuário'],
    ['lookalike opening', '[[COS_CONTEXT:95919]]\nVocê é Marks, assistente geral do Chat Marks.\n[[/COS_CONTEXT]]\n\nNota'],
    ['modified prefix', projectOpening('B'.repeat(40)).replace('Você é Marks,', 'Você é outra pessoa,')],
    ['wrong length', projectOpening('B'.repeat(40)).replace('COS_CONTEXT:95919', 'COS_CONTEXT:95918')],
    ['long brief', projectOpening('B'.repeat(81))],
    ['new user paragraph', projectOpening('B'.repeat(40)) + '\nPessoa: preservar este rascunho'],
    ['unexpected suffix', projectOpening('B'.repeat(40)) + ' [[COS_CONTEXT:12]]']
  ])('keeps %s on Project home without a matching fingerprint', async (_, text) => {
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = text;
    expect(await api.clearResumeResidue('new-resume-session-001')).toBe(false);
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false, reason: 'composer-has-foreign-text' });
    expect(box.textContent).toBe(text);
  });
  it('holds a 94k legacy residue after reload without a proven conversation', async () => {
    const old = 'App-originated previous task: ' + 'A'.repeat(94583 - 30);
    expect(old).toHaveLength(94583);
    expect(await api.rememberAppDraft(scope, old)).toBe(true);
    const stored = dom.window.localStorage.getItem('clf-app-draft-hashes-v1') || '';
    expect(stored).not.toContain('App-originated previous task');
    expect(stored).not.toContain('AAAAAAA');
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
    box.closest('form')!.setAttribute('data-composer-placement', 'home');
    const span = document.createElement('span');
    span.textContent = old;
    box.replaceChildren(span);
    expect(api.composerNotReadyReason()).toContain('nodes=span:placement=home');
    expect(await api.prepareAppComposer(scope)).toEqual({
      ok: false, reason: 'composer-has-foreign-text'
    });
    expect(box.textContent).toBe(old);
    expect(api.insertPrompt('Next app task', false)).toBe(false);
    expect(box.textContent).toBe(old);
  });
  it.each([1533, 95838])('distinguishes COS_CONTEXT %i bytes from saved brief size without exposing text', async n => {
    const context = 'X'.repeat(n);
    const brief = 'B'.repeat(96_000 - n - 80);
    const original = `[[COS_CONTEXT:${n}]]\n${context}\n[[/COS_CONTEXT]]\n\n${brief}`;
    const scope = 'session:marks3-old-project-1234';
    { const back = dom.window.location.href; dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' }); expect(await api.rememberAppDraft(scope, original)).toBe(true); dom.reconfigure({ url: back }); }
    const app = (await api.projectDraftEvidence(scope, original));
    expect(app).toMatchObject({
      contextDeclaredChars: n, contextChars: n, briefChars: brief.length,
      contextVerified: true, classification: 'app-owned-same-scope',
      ownerScope: scope, appDraftHashes: 1, resumeHashes: 0, totalHashes: 1
    });
    expect(app.totalChars).toBe(original.length);
    expect(JSON.stringify(app)).not.toContain('XXXXX');
    expect(JSON.stringify(app)).not.toContain('BBBB');
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    const prior = await api.projectDraftEvidence(other, original);
    expect(prior).toMatchObject({ classification: 'app-owned-prior-scope', ownerScope: scope });
    const edited = await api.projectDraftEvidence(other, original + ' Pessoa adicionou uma nota.');
    expect(edited).toMatchObject({ classification: 'marker-unproved', matchingOwners: 0 });
    expect(await api.prepareAppComposer(other)).toMatchObject({ ok: false });
  });
  it('classifies COS_CONTEXT declared size as unverified when the frame does not close correctly', async () => {
    const text = '[[COS_CONTEXT:95838]]\n' + 'x'.repeat(1533) + '\n[[/COS_CONTEXT]]\n\nTask';
    const result = await api.projectDraftEvidence(scope, text);
    expect(result).toMatchObject({
      contextDeclaredChars: 95838, contextChars: 0, contextVerified: false,
      totalChars: text.length, marker: 'cos-context', classification: 'marker-unproved'
    });
  });
  it.each([
    ['COS_CONTEXT', false],
    ['CLF-RESUME followed by COS_CONTEXT', true]
  ] as const)('reclaims a proven 95k %s draft left by another app session on Project home', async (_case, framed) => {
    const body = 'Você é Marks, assistente geral do Chat Marks. ' +
      'R'.repeat(95838 - 'Você é Marks, assistente geral do Chat Marks. '.length);
    const context = `[[COS_CONTEXT:95838]]\n${body}\n[[/COS_CONTEXT]]\n\nContinue the work.`;
    const prior = framed ? `[[CLF-RESUME:pTYR0VjLJ5Xtz2FHFqajqA]]\n\n${context}` : context;
    expect(prior.length).toBeGreaterThan(95000);
    { const back = dom.window.location.href; dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' }); await api.rememberAppDraft(scope, prior); dom.reconfigure({ url: back }); }
    const saved = dom.window.localStorage.getItem('clf-app-draft-hashes-v1') || '';
    expect(saved).toContain(scope);
    expect(saved).not.toContain('Você é Marks');
    expect(saved).not.toContain('RRRRRRR');
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.closest('form')!.setAttribute('data-composer-placement', 'home');
    const carrier = document.createElement('span');
    carrier.textContent = prior;
    box.replaceChildren(carrier);
    expect(api.composerNotReadyReason()).toContain('nodes=span:placement=home');
    expect(await api.prepareAppComposer(other)).toEqual({
      ok: true, cleared: prior.length, reason: 'prior-app-project-fingerprint'
    });
    expect(box.textContent).toBe('');
    expect(api.insertPrompt('Next app-owned input', false)).toBe(true);
    expect(box.textContent).toBe('Next app-owned input');
  });
  it('preserves an edited or unproven 95k COS_CONTEXT draft on Project home', async () => {
    const old = '[[COS_CONTEXT:95838]]\n' + 'R'.repeat(95838) + '\n[[/COS_CONTEXT]]';
    await api.rememberAppDraft(scope, old);
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.closest('form')!.setAttribute('data-composer-placement', 'home');
    const written = old + '\n\nPessoa: não envie isto';
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = written;
    expect(await api.prepareAppComposer(other)).toMatchObject({
      ok: false, reason: 'composer-has-foreign-text'
    });
    expect(box.textContent).toBe(written);
    box.firstElementChild!.textContent = '[[COS_CONTEXT:95838]]\n' + 'X'.repeat(95838) + '\n[[/COS_CONTEXT]]';
    expect(await api.prepareAppComposer(other)).toMatchObject({
      ok: false, reason: 'composer-has-foreign-text'
    });
  });
  it('accepts an older session proof from the original resume hash journal, without the new draft journal', async () => {
    const first = '[[COS_CONTEXT:95838]]\n' + 'C'.repeat(95838) + '\n[[/COS_CONTEXT]]';
    { const back = dom.window.location.href; dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' }); await api.rememberTypedBrief(first, 'session-older-resume-0003'); dom.reconfigure({ url: back }); }
    expect(dom.window.localStorage.getItem('clf-app-draft-hashes-v1')).toBeNull();
    const saved = dom.window.localStorage.getItem('clf-resume-brief-hashes-v1') || '';
    expect(saved).toContain('session-older-resume-0003');
    expect(saved).not.toContain('CCCCCCC');
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-11111111222233334444555555555555/project' });
    box.replaceChildren(document.createElement('span'));
    box.firstElementChild!.textContent = first;
    expect(await api.prepareAppComposer(other)).toEqual({
      ok: true, cleared: first.length, reason: 'prior-app-project-fingerprint'
    });
    expect(box.textContent).toBe('');
  });
  it.each([
    ['unrecorded user draft', 'A personal note', scope],
    ['app residue with human suffix', 'Recorded app message. Personal note', scope],
    ['app residue from another session', 'Recorded app message', other]
  ])('preserves %s and refuses the send', async (_, contents, requesting) => {
    await api.rememberAppDraft(scope, 'Recorded app message');
    box.textContent = contents;
    expect(await api.prepareAppComposer(requesting)).toMatchObject({
      ok: false, reason: 'composer-has-foreign-text'
    });
    expect(box.textContent).toBe(contents);
  });
});

it('detects a native temporary opening and retained temporary conversation by URL but refuses a normal chat', () => {
  expect(api.temporaryChatSurface()).toBe(false);
  dom.window.history.replaceState(null, '', '/?temporary-chat=true&cos-input=00000000-0000-4000-8000-000000000001');
  expect(api.temporaryChatSurface()).toBe(true);
  const id = '00000000-0000-4000-8000-000000000001';
  dom.window.history.replaceState(null, '', '/c/' + id + '?temporary-chat=true');
  expect(api.temporaryChatSurface()).toBe(true);
  dom.window.history.replaceState(null, '', '/c/' + id);
  expect(api.temporaryChatSurface()).toBe(false);
  dom.window.history.replaceState(null, '', '/g/g-p-00000000000000000000000000000001/project?temporary-chat=true');
  expect(api.temporaryChatSurface()).toBe(false);
});

it('does not interpret Marks controls injected inside the editor as an authored draft', () => {
  box.textContent = '';
  document.execCommand = (command, _ui, value) => {
    if (command !== 'insertHTML' || document.activeElement !== box) return false;
    const range = document.getSelection()!.getRangeAt(0);
    range.deleteContents();
    const template = document.createElement('template');
    template.innerHTML = value || '';
    range.insertNode(template.content);
    return true;
  };
  const overlay = document.createElement('span');
  overlay.className = 'clf-composer';
  overlay.textContent = 'Marks: Continue';
  box.append(overlay);
  expect(api.composerText()).toBe('');
  let reason = '';
  expect(api.insertPrompt('New message', false, why => { reason = why; })).toBe(true);
  expect(reason).toBe('');
  expect(api.composerText()).toBe('New message');
  box.textContent = 'User draft';
  box.append(overlay);
  expect(api.composerText()).toBe('User draft');
  expect(api.insertPrompt('New message', false, why => { reason = why; })).toBe(false);
  expect(reason).toBe('existing_draft');
  expect(api.composerText()).toBe('User draft');
});
function user(text: string) {
  const section = document.createElement('section');
  section.setAttribute('data-testid', 'conversation-turn-1');
  section.setAttribute('data-turn', 'user');
  section.setAttribute('data-turn-id', 'turn-one');
  const message = document.createElement('div');
  message.setAttribute('data-message-id', 'message-one');
  message.setAttribute('data-message-author-role', 'user');
  message.textContent = text;
  section.append(message); document.body.append(section);
}

it('reads the September search-unit renderer without legacy message attributes', () => {
  const turn = document.createElement('div');
  turn.setAttribute('data-turn-key', 'search-turn');
  const userUnit = document.createElement('div');
  userUnit.setAttribute('data-chatgpt-search-unit-key', 'search-turn:0:user');
  userUnit.setAttribute('data-chatgpt-search-message-ids', 'search-user');
  const userText = document.createElement('div');
  userText.className = 'whitespace-pre-wrap';
  userText.textContent = 'Search unit question';
  userUnit.append(userText);
  const assistantUnit = document.createElement('div');
  assistantUnit.setAttribute('data-chatgpt-search-unit-key', 'search-turn:2:assistant');
  assistantUnit.setAttribute('data-chatgpt-selection-message-id', 'search-assistant');
  const prose = document.createElement('div');
  prose.setAttribute('data-markdown-text-style', 'assistant-message');
  prose.textContent = 'Search unit answer';
  assistantUnit.append(prose);
  turn.append(userUnit, assistantUnit);
  document.body.append(turn);

  expect(api.messages()).toEqual([
    expect.objectContaining({ id: 'search-user', role: 'user', text: 'Search unit question', turnId: 'search-turn' }),
    expect.objectContaining({ id: 'search-assistant', role: 'assistant', text: 'Search unit answer', turnId: 'search-turn' })
  ]);
});

describe('one native HTML edit for prepared text', () => {
  beforeEach(() => {
    document.execCommand = (command, _ui, value) => {
      const selection = document.getSelection();
      if (command !== 'insertHTML' || document.activeElement !== box || !selection?.rangeCount) return false;
      const range = selection.getRangeAt(0);
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      range.insertNode(template.content);
      return true;
    };
  });
  it('hands a 96000-character multiline frame to the editor once without native per-line editing', () => {
    const value = ('Literal <abc> & "quoted" instructions.\n\n').repeat(2600).slice(0, 96000);
    const nativeEdit = vi.spyOn(document, 'execCommand');
    const events = vi.spyOn(document, 'dispatchEvent');
    const pasted = vi.fn(); box.addEventListener('paste', pasted);
    expect(api.insertPrompt(value, true)).toBe(true);
    expect(nativeEdit).toHaveBeenCalledOnce();
    expect(nativeEdit).toHaveBeenCalledWith('insertHTML', false, expect.any(String));
    expect(events).not.toHaveBeenCalled();
    expect(pasted).not.toHaveBeenCalled();
    expect(box.querySelectorAll('p')).toHaveLength(0);
    expect(box.querySelector('abc')).toBeNull();
    expect(box.innerHTML.replaceAll('<br>', '\n')).toContain('&lt;abc&gt;');
    expect(box.textContent!.replace(/\s/g, '')).toBe(value.replace(/\s/g, ''));
  });
  it('preserves an existing draft when native editing refuses it without falling back', () => {
    const nativeEdit = vi.fn(() => false); document.execCommand = nativeEdit;
    expect(api.insertPrompt('replacement', true)).toBe(false);
    expect(box.textContent).toBe('Exact app prompt');
    expect(nativeEdit).toHaveBeenCalledOnce();
  });
  it.each(['replace', 'append', 'empty'] as const)('uses the browser range for one %s edit even when a cold custom paste handler drops text', mode => {
    const original = mode === 'empty' ? '' : 'Original draft';
    box.textContent = original;
    const pasted = vi.fn((event: Event) => event.preventDefault());
    box.addEventListener('paste', pasted);
    const nativeEdit = vi.spyOn(document, 'execCommand');
    expect(api.insertPrompt('Replacement', mode === 'append' ? 'append' : true)).toBe(true);
    expect(nativeEdit).toHaveBeenCalledOnce();
    expect(pasted).not.toHaveBeenCalled();
    expect(box.textContent).toBe(mode === 'append' ? original + 'Replacement' : 'Replacement');
  });
  it('does not edit a host replaced while it takes focus', () => {
    const nativeEdit = vi.spyOn(document, 'execCommand');
    box.focus = () => box.replaceWith(box.cloneNode(true));
    expect(api.insertPrompt('Replacement', true)).toBe(false);
    expect(nativeEdit).not.toHaveBeenCalled();
    expect(document.getElementById('prompt-textarea')!.textContent).toBe('Exact app prompt');
  });
  it.each(['refused', 'modified', 'replaced', 'exception'])('reports only bounded predicate metadata for %s insertion', kind => {
    const secret = 'PRIVATE authored prompt';
    document.execCommand = () => {
      if (kind === 'refused') return false;
      if (kind === 'modified') box.textContent = 'Other text';
      if (kind === 'replaced') box.replaceWith(box.cloneNode(true));
      if (kind === 'exception') throw new Error(secret);
      return true;
    };
    const failure = vi.fn();
    expect(api.insertPrompt(secret, true, failure)).toBe(false);
    expect(failure).toHaveBeenCalledOnce();
    const reason = failure.mock.calls[0]![0];
    expect(reason).toBe({ refused: 'native_edit_rejected', modified: 'text_mismatch', replaced: 'editor_replaced', exception: 'insertion_exception' }[kind]);
    expect(reason).not.toContain(secret);
    expect(reason).not.toContain('Other text');
  });
  it('restores an originally empty draft through one native inline edit', () => {
    const nativeEdit = vi.spyOn(document, 'execCommand');
    expect(api.insertPrompt('', true)).toBe(true);
    expect(box.textContent).toBe('');
    expect(nativeEdit).toHaveBeenCalledOnce();
    expect(nativeEdit).toHaveBeenCalledWith('insertHTML', false, '<br>');
  });
  it('refuses another draft before native editing', () => {
    const nativeEdit = vi.spyOn(document, 'execCommand');
    expect(api.insertPrompt('replacement')).toBe(false);
    expect(nativeEdit).not.toHaveBeenCalled();
  });
  it('retains the exact editor lease through paragraph normalization but rejects changed content and remounts', () => {
    box.textContent = 'First line\nSecond line';
    const draft = api.captureComposerDraft(box.textContent);
    box.innerHTML = '<p>First line</p><p>Second line</p>';
    expect(draft.current()).toBe(true);
    box.lastElementChild!.textContent = 'Different line';
    expect(draft.current()).toBe(false);
    box.innerHTML = '<p>First line</p><p>Second line</p>';
    box.replaceWith(box.cloneNode(true));
    expect(draft.current()).toBe(false);
    draft.dispose();
  });
});

describe('a workspace page kept mounted behind the current one', () => {
  // Measured 2026-10-01: a tab opened on /c/<id> and moved into its Project keeps the first page
  // mounted under display:none, editor and header included. Two editors meant no composer at all,
  // so the tab could neither send nor enter its Project.
  function keptPage(shown = false) {
    const kept = document.createElement('div');
    kept.setAttribute('data-app-shell-page-surface', 'true');
    if (!shown) kept.style.display = 'none';
    kept.innerHTML = '<form><div id="prompt-textarea" contenteditable="true">Old page</div><button type="button" data-testid="send-button">Send</button></form>';
    document.body.prepend(kept);
    return kept;
  }
  it('takes the rendered editor and its own Send', async () => {
    keptPage();
    expect(api.composer()).toBe(box);
    let clicked = false;
    button.addEventListener('click', () => { clicked = true; user('Exact app prompt'); box.replaceChildren(); });
    expect(await api.send()).toBe(true);
    expect(clicked).toBe(true);
  });
  it.each([
    ['display', 'none'],
    ['visibility', 'hidden']
  ] as const)('ignores a model-transition editor hidden only by computed %s', (property, value) => {
    const stale = document.createElement('div');
    stale.style[property] = value;
    stale.innerHTML = '<form><div id="prompt-textarea" contenteditable="true">Old transition editor</div></form>';
    document.body.prepend(stale);
    expect(api.composer()).toBe(box);
  });
  it("reads only this page's turns, not those of an earlier page kept undisplayed", () => {
    // After a Project resume the tab keeps the source chat hidden; its turns are another chat's.
    const kept = keptPage();
    const old = document.createElement('section');
    old.setAttribute('data-testid', 'conversation-turn-1'); old.setAttribute('data-turn', 'user'); old.setAttribute('data-turn-id', 'old-turn');
    const oldMessage = document.createElement('div');
    oldMessage.setAttribute('data-message-id', 'old-message'); oldMessage.setAttribute('data-message-author-role', 'user');
    oldMessage.textContent = 'Source chat question'; old.append(oldMessage); kept.append(old);
    user('Resumed chat question');
    expect(api.messages().map(message => message.text)).toEqual(['Resumed chat question']);
  });
  it('still refuses two displayed editors', () => {
    keptPage(true);
    expect(api.composer()).toBeNull();
  });
});

describe('native Project entry readiness', () => {
  const entry = { id: 'g-p-11111111222233334444555555555555', sourceConversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
  const projectUrl = `https://chatgpt.com/g/${entry.id}-example/project`;
  function sourceLink(markup = `<a href="${projectUrl}"><span data-testid="project-folder-icon"></span>Project</a>`) {
    dom.reconfigure({ url: `https://chatgpt.com/c/${entry.sourceConversationId}` });
    const header = document.createElement('header');
    header.innerHTML = markup;
    document.body.prepend(header);
    return header.querySelector('a')!;
  }

  it('treats a composer containing only zero-width and formatting characters as empty', () => {
    box.textContent = '\u200b\u200c\u200d\u2060\ufeff\u00ad\u00a0';
    expect(api.composerSubmitReady()).toBe(true);
    expect(api.composerNotReadyReason()).toBe('');
    box.innerHTML = '<p><br class="ProseMirror-trailingBreak"></p>';
    expect(api.composerSubmitReady()).toBe(true);
    expect(api.composerNotReadyReason()).toBe('');
  });

  it('ignores a CLF status bar even when React places it inside the editor container', () => {
    box.textContent = '';
    const stage = document.createElement('div');
    stage.className = 'clf-stage';
    stage.textContent = 'Abrindo um novo chat — Compact & Resume';
    const ownedUserText = document.createElement('span');
    ownedUserText.setAttribute('data-clf-user-text', '');
    ownedUserText.textContent = 'Marks user-text projection';
    box.append(stage, ownedUserText);
    expect(api.composerText()).toBe('');
    expect(api.composerSubmitReady()).toBe(true);
    expect(api.composerNotReadyReason()).toBe('');
  });

  it('reports invisible code points and the text carrier without exposing draft content', () => {
    box.className = 'ProseMirror';
    box.closest('form')!.setAttribute('data-composer-placement', 'home');
    box.setAttribute('aria-label', 'Project home composer');
    box.textContent = 'Private draft\u200b';
    const reason = api.composerNotReadyReason();
    expect(reason).toContain('has-text:length=14:textcontent-length=14');
    expect(reason).toContain('invisible=u200b');
    expect(reason).toContain('nodes=div.pm');
    expect(reason).toContain('placement=home');
    expect(reason).toMatch(/^[a-z0-9:=.-]+$/);
    expect(('project-entry:transition-timeout:last=composer-not-ready:' + reason).length)
      .toBeLessThanOrEqual('project-entry:'.length + 146);
    expect(reason).not.toContain('Project home composer');
    expect(reason).not.toContain('Private draft');
  });

  it('clears an exact previous brief hash for the same session after a DOM reload', async () => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const brief = resumeBootstrapText('# TASK — the original goal\n\nShip the mail service.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    const sessionId = 'session-2152-resume-0001';
    Object.defineProperty(dom.window.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    await api.rememberTypedBrief(brief, sessionId);
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
    document.execCommand = command => {
      if (command !== 'delete') return false;
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range) return false;
      range.deleteContents();
      return true;
    };
    box.replaceChildren(...brief.split(/\n\n/).map(part => {
      const paragraph = document.createElement('p');
      paragraph.textContent = part;
      return paragraph;
    }));
    expect(await api.clearResumeResidue(sessionId)).toBe(true);
    expect(box.textContent).toBe('');
  });

  it.each([
    ['exact app brief after reload', '', true, true],
    ['person added a note to the large brief', '\n\nA personal unsent note.', true, false],
    ['large brief owned by another session', '', false, false]
  ] as const)('Project home with 94583-character span composer: %s', async (
    _case, suffix, sameSession, expectedClear
  ) => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const { prependUserPrompt } = await import('../src/shared/user-prompt.js');
    const token = 'pTYR0VjLJ5Xtz2FHFqajqA';
    const sessionId = 'session-large-project-brief-001';
    const messageFor = (summary: string) => prependUserPrompt(
      resumeBootstrapText(summary, token), 'Only app-owned synthetic context for testing');
    const frame = messageFor('');
    const brief = messageFor('B'.repeat(94583 - frame.length));
    expect(brief).toHaveLength(94583);
    expect(brief).toMatch(/^\[\[CLF-RESUME:/);
    expect(brief).toMatch(/^\[\[CLF-RESUME:[^\n]+\]\]\n\n\[\[COS_CONTEXT:/);
    Object.defineProperty(dom.window.crypto, 'subtle', {
      configurable: true, value: webcrypto.subtle
    });
    { const back = dom.window.location.href; dom.reconfigure({ url: projectUrl }); await api.rememberTypedBrief(brief, sessionId); dom.reconfigure({ url: back }); }
    const saved = dom.window.localStorage.getItem('clf-resume-brief-hashes-v1') || '';
    expect(saved).toContain(sessionId);
    expect(saved).toContain('94583');
    expect(saved).not.toContain('Only app-owned synthetic context');
    expect(saved).not.toContain('BBBBBBBB');
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
    box.closest('form')!.setAttribute('data-composer-placement', 'home');
    document.execCommand = command => {
      if (command !== 'delete') return false;
      document.getSelection()?.getRangeAt(0).deleteContents();
      return true;
    };
    const link = sourceLink();
    box.textContent = '';
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      const carrier = document.createElement('span');
      carrier.textContent = brief + suffix;
      box.replaceChildren(carrier);
    });
    const failed = vi.fn();
    const entered = api.enterProject({ ...entry, sessionId:
      sameSession ? sessionId : 'session-large-project-other-002' }, undefined, failed);
    await vi.advanceTimersByTimeAsync(1000);
    if (!expectedClear) {
      const diagnostic = api.composerNotReadyReason();
      expect(diagnostic).toContain('has-text:length=' + (94583 + suffix.length));
      expect(diagnostic).toContain('nodes=span:placement=home');
      expect(diagnostic).not.toContain('BBBBBBBB');
    }
    await vi.advanceTimersByTimeAsync(29_500);
    expect(await entered).toBe(expectedClear);
    if (expectedClear) {
      expect(box.textContent).toBe('');
      expect(failed).not.toHaveBeenCalled();
    } else {
      expect(box.textContent).toBe(brief + suffix);
      expect(failed).toHaveBeenCalledWith('composer-has-foreign-text');
    }
  });

  it('preserves a different draft even when the prior brief hash belongs to the same session', async () => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const brief = resumeBootstrapText('# TASK — the original goal\n\nShip the mail service.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    const sessionId = 'session-2152-resume-0002';
    Object.defineProperty(dom.window.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    await api.rememberTypedBrief(brief, sessionId);
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
    const changed = brief + '\n\nKeep the additional note.';
    box.replaceChildren(...changed.split(/\n\n/).map(part => {
      const paragraph = document.createElement('p');
      paragraph.textContent = part;
      return paragraph;
    }));
    expect(await api.clearResumeResidue(sessionId)).toBe(false);
    expect(box.textContent).toContain('Keep the additional note.');
  });

  it('does not reclaim an exact brief hash recorded for another session', async () => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const brief = resumeBootstrapText('# TASK — the original goal\n\nShip the mail service.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    Object.defineProperty(dom.window.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    await api.rememberTypedBrief(brief, 'session-2152-resume-0003');
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
    box.replaceChildren(...brief.split(/\n\n/).map(part => {
      const paragraph = document.createElement('p');
      paragraph.textContent = part;
      return paragraph;
    }));
    expect(await api.clearResumeResidue('session-2152-resume-0004')).toBe(false);
    expect(box.textContent).toContain('Ship the mail service.');
  });

  it('waits for the mounted source editor before spending its one native click', async () => {
    const link = sourceLink();
    box.textContent = '';
    box.remove();
    const clicks = vi.fn((event: Event) => event.preventDefault());
    link.addEventListener('click', clicks);
    const entered = api.enterProject(entry);
    // The native header can mount before its source chat. A premature click can be
    // swallowed while the provider is hydrating, leaving the one-click attempt spent.
    await Promise.resolve();
    expect(clicks).not.toHaveBeenCalled();
    link.addEventListener('click', () => {
      dom.reconfigure({ url: projectUrl });
      box.replaceWith(box.cloneNode(true));
    });
    document.querySelector('form')!.prepend(box);
    expect(await entered).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the October 2026 header link', `<a href="/g/${entry.id}/project" data-discover="true"><span><span><svg></svg></span><span>Homelab</span></span></a>`]
  ])('enters through %s, which no longer carries the folder icon test id', async (_shape, markup) => {
    // Measured 2026-10-01: every Compact & resume from a Project chat failed with "could not
    // open the source Project" because the header link lost data-testid="project-folder-icon".
    const link = sourceLink(markup);
    box.textContent = '';
    link.addEventListener('click', event => { event.preventDefault(); dom.reconfigure({ url: projectUrl }); box.replaceWith(box.cloneNode(true)); });
    expect(await api.enterProject(entry)).toBe(true);
  });

  it('enters through the current Project chrome link when it is no longer inside header or banner', async () => {
    // Measured 2026-10-04: the native Project-home link is still exact and same-origin, but
    // ChatGPT moved it out of both <header> and [role="banner"]. Restricting discovery to those
    // two old shells leaves zero candidates and Compact & resume fails before Send.
    dom.reconfigure({ url: `https://chatgpt.com/c/${entry.sourceConversationId}` });
    const chrome = document.createElement('div');
    chrome.innerHTML = `<a href="/g/${entry.id}/project" data-discover="true"><span>Homelab</span></a>`;
    document.body.prepend(chrome);
    const link = chrome.querySelector('a')!;
    box.textContent = '';
    const clicks = vi.fn((event: Event) => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      box.replaceWith(box.cloneNode(true));
    });
    link.addEventListener('click', clicks);
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await entered).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it('never uses an exact Project-home link rendered only inside a conversation turn', async () => {
    dom.reconfigure({ url: `https://chatgpt.com/c/${entry.sourceConversationId}` });
    user('Earlier turn');
    const turn = document.querySelector('section[data-testid^="conversation-turn"]')!;
    const transcriptLink = document.createElement('a');
    transcriptLink.href = `/g/${entry.id}/project`;
    transcriptLink.textContent = 'Project link quoted in chat';
    turn.querySelector('[data-message-author-role="user"]')!.append(transcriptLink);
    const transcriptClicks = vi.fn((event: Event) => event.preventDefault());
    transcriptLink.addEventListener('click', transcriptClicks);
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transcriptClicks).not.toHaveBeenCalled();
    expect(await entered).toBe(false);
  });

  it('accepts the Project home when ChatGPT keeps the same editor element', async () => {
    // Measured 2026-10-01: from a Project chat, the header link leads to the Project home in
    // the same editor element. Waiting for a new editor failed every Compact & resume there.
    const link = sourceLink(`<a href="/g/${entry.id}/project"><span>Homelab</span></a>`);
    box.textContent = '';
    user('Earlier turn');
    const turn = document.querySelector('section[data-testid^="conversation-turn"]')!;
    const kept = box;
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: `https://chatgpt.com/g/${entry.id}/project` });
      dom.window.setTimeout(() => turn.remove(), 300);
    });
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(200);
    // Still the source's turns on screen: not entered yet.
    let settled = false; void entered.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await entered).toBe(true);
    expect(document.getElementById('prompt-textarea')).toBe(kept);
  });

  it('enters while turns of an earlier page stay mounted but undisplayed', async () => {
    // Measured 2026-10-01: the app's tab keeps its redirect steps as hidden pages, turns included.
    const link = sourceLink(`<a href="/g/${entry.id}/project"><span>Homelab</span></a>`);
    box.textContent = '';
    user('Earlier turn');
    const turn = document.querySelector('section[data-testid^="conversation-turn"]')!;
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: `https://chatgpt.com/g/${entry.id}/project` });
      const kept = document.createElement('div');
      kept.setAttribute('data-app-shell-page-surface', 'true'); kept.style.display = 'none';
      turn.replaceWith(kept); kept.append(turn);
    });
    expect(await api.enterProject(entry)).toBe(true);
    expect(turn.isConnected).toBe(true);
  });

  it('ignores the header of an earlier page ChatGPT keeps undisplayed', async () => {
    // Measured 2026-10-01: a replacement tab's header held the Project link twice, one on a kept,
    // undisplayed page. Counting both refused the only real link and the resume failed.
    const link = sourceLink(`<div data-app-shell-page-surface="true" style="display:none"><a href="/g/${entry.id}/project"><span>Homelab</span></a></div><a href="/g/${entry.id}/project"><span>Homelab</span></a>`);
    const shown = document.querySelectorAll('header a')[1]!;
    box.textContent = '';
    const clicks = vi.fn((event: Event) => { event.preventDefault(); dom.reconfigure({ url: `https://chatgpt.com/g/${entry.id}/project` }); });
    shown.addEventListener('click', clicks);
    expect(await api.enterProject(entry)).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    void link;
  });

  it('refuses two header links to the same Project instead of guessing', async () => {
    const link = sourceLink(`<a href="/g/${entry.id}/project"><span>A</span></a><a href="/g/${entry.id}/project"><span>B</span></a>`);
    box.textContent = '';
    const clicks = vi.fn((event: Event) => event.preventDefault());
    document.querySelectorAll('header a').forEach(node => node.addEventListener('click', clicks));
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith('source-ready-timeout:last=candidate-count-2');
    expect(clicks).not.toHaveBeenCalled();
    void link;
  });

  it('gives the native transition its own deadline after source loading', async () => {
    const link = sourceLink();
    box.textContent = '';
    box.remove();
    let clicks = 0;
    link.addEventListener('click', event => {
      event.preventDefault(); clicks++;
      dom.window.setTimeout(() => {
        dom.reconfigure({ url: projectUrl });
        box.replaceWith(box.cloneNode(true));
      }, 2_000);
    });
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(clicks).toBe(0);
    document.querySelector('form')!.prepend(box);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await entered).toBe(true);
    expect(clicks).toBe(1);
  });

  it('lets a large source chat take longer than the transition deadline to load (#212)', async () => {
    // The published reproduction: a source ready at 13 s failed against the old shared 12 s.
    const link = sourceLink();
    box.textContent = '';
    box.remove();
    let clicks = 0;
    link.addEventListener('click', event => {
      event.preventDefault(); clicks++;
      dom.window.setTimeout(() => { dom.reconfigure({ url: projectUrl }); box.replaceWith(box.cloneNode(true)); }, 2_000);
    });
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(clicks).toBe(0);
    document.querySelector('form')!.prepend(box);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await entered).toBe(true);
    expect(clicks).toBe(1);
  });

  it('still gives up on a native transition that does not arrive within its own deadline', async () => {
    const link = sourceLink();
    let clicks = 0;
    link.addEventListener('click', event => { event.preventDefault(); clicks++; });
    box.textContent = '';
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(30_500);
    expect(clicks).toBe(1);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith('transition-timeout:last=source-route');
  });

  it('clicks again when ChatGPT rewrites the source route under the first click', async () => {
    // Measured 2026-10-10: a replacement tab opens /c/<id>; ChatGPT rewrites it to /g/<id>/c/<chat>
    // and then to /g/<id>-<name>/c/<chat>. A click between the two was taken by the router and
    // dropped by the second rewrite, so the entry timed out on the source chat (8 of 14 attempts).
    const link = sourceLink(`<a href="/g/${entry.id}/project"><span>Homelab</span></a>`);
    box.textContent = '';
    let clicks = 0;
    link.addEventListener('click', event => {
      event.preventDefault(); clicks++;
      if (clicks === 1) {
        // The router's own rewrite takes this click away.
        dom.window.setTimeout(() => dom.reconfigure({ url: `https://chatgpt.com/g/${entry.id}-homelab/c/${entry.sourceConversationId}` }), 200);
        return;
      }
      dom.reconfigure({ url: projectUrl });
    });
    const entered = api.enterProject(entry);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await entered).toBe(true);
    expect(clicks).toBe(2);
  });

  it('stops clicking after two rewrites and still gives up within the transition deadline', async () => {
    const link = sourceLink(`<a href="/g/${entry.id}/project"><span>Homelab</span></a>`);
    box.textContent = '';
    let clicks = 0;
    link.addEventListener('click', event => {
      event.preventDefault(); clicks++;
      dom.window.setTimeout(() => dom.reconfigure({ url: `https://chatgpt.com/g/${entry.id}-v${clicks}/c/${entry.sourceConversationId}` }), 100);
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(30_500);
    expect(await entered).toBe(false);
    expect(clicks).toBe(3);
    expect(failure).toHaveBeenCalledWith(expect.stringMatching(/^transition-timeout:last=source-route/));
  });

  it('reports a Project route whose editor never becomes ready after the one click', async () => {
    const link = sourceLink();
    box.textContent = '';
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      box.remove();
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(30_500);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith('transition-timeout:last=composer-not-ready:missing');
  });

  it('names a draft left in the Project home as the reason the editor is not ready', async () => {
    const link = sourceLink();
    box.textContent = '';
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      box.textContent = 'a draft that is not the app\'s own brief';
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(30_500);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith('composer-has-foreign-text');
  });

  it('reports long foreign drafts with bridge-safe codes, without leaking IDs, labels or the text', () => {
    box.id = 'prompt-textarea';
    box.setAttribute('aria-label', 'private#account');
    box.className = 'secret-project-name';
    box.textContent = 'Private#draft'.repeat(40) + '\u200b';
    const reason = api.composerNotReadyReason();
    const detail = 'project-entry:transition-timeout:last=composer-not-ready:' + reason;
    expect(detail).toMatch(/^project-entry:transition-timeout:last=composer-not-ready:has-text:length=[0-9]+:textcontent-length=[0-9]+:invisible=u200b:editor=div:nodes=div:placement=na$/);
    expect(detail.length).toBeLessThanOrEqual(146 + 'project-entry:'.length);
    expect(detail).toMatch(/^project-entry:[a-z0-9:=.-]+$/);
    expect(detail).not.toContain('Private');
    expect(detail).not.toContain('account');
    expect(detail).not.toContain('secret');
  });

  // A Project home can retain the previously sent brief; only the exact unchanged
  // app-owned brief may be cleared, never unrelated or edited user text.
  it.each([
    ['a brief this page typed', 'own', true],
    ['the same brief with a hard line break ChatGPT escaped', 'escaped', true],
    ['a legacy brief without the fixed workers preamble', 'legacy', true],
    ['a brief whose fixed workers preamble was altered', 'altered', false],
    ["that brief with a person's note added", 'edited', false],
    ['a brief this page never typed', 'foreign', false],
    ["a person's own words", 'person', false]
  ] as const)("on the Project home, clears %s only when it is the app's own", async (_name, kind, cleared) => {
    const { resumeBootstrapText } = await import('../src/main/session/handoff.js');
    const { COMPANY_WORKERS_PREAMBLE } = await import('../src/shared/company.js');
    const brief = resumeBootstrapText('# TASK — the original goal\n\nShip the mail service.', 'pTYR0VjLJ5Xtz2FHFqajqA');
    const typedBrief = kind === 'legacy' ? brief.replace(COMPANY_WORKERS_PREAMBLE, '') : brief;
    const link = sourceLink();
    box.textContent = '';
    document.execCommand = (command: string, _ui?: boolean, value?: string) => {
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range) return false;
      if (command === 'delete') { range.deleteContents(); return true; }
      if (command !== 'insertHTML') return false;
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      range.insertNode(template.content);
      return true;
    };
    if (kind !== 'foreign') { const back = dom.window.location.href; dom.reconfigure({ url: projectUrl }); expect(api.insertPrompt(typedBrief, true)).toBe(true); box.textContent = ''; dom.reconfigure({ url: back }); }
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      document.querySelectorAll('section[data-testid^="conversation-turn"], [data-turn-key]').forEach(turn => turn.remove());
      const left = kind === 'escaped' ? typedBrief.replace(']]\n\n', ']]\\\n')
        : kind === 'edited' ? `${typedBrief}\n\nAlso check the SMTP port.`
        : kind === 'altered' ? typedBrief.replace('REGRA FIXA DO CEO:', 'REGRA ALTERADA DO CEO:')
        : kind === 'person' ? 'Remember to ask about the SMTP port' : typedBrief;
      box.replaceChildren(...left.split(/\n\n/).map(part => {
        const paragraph = document.createElement('p'); paragraph.textContent = part; return paragraph;
      }));
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(30_500);
    expect(await entered).toBe(cleared);
    if (cleared) expect(box.textContent).toBe('');
    else expect(box.textContent?.length).toBeGreaterThan(0);
  });

  it.each([
    ['exact first message', '', true, true],
    ['first message and this installation connector', ' Chat Marks Core', true, true],
    ['connector words typed as plain text', ' Chat Marks Core', true, false],
    ['unknown connector label', ' Some Other Connector', true, false],
    ['person added words', '\n\nAlso check the SMTP port.', true, false],
    ['two valid connector labels', ' Chat Marks Core Chat Marks Desktop', true, false],
    ['same message but another session', ' Chat Marks Core', false, false]
  ] as const)('Project home restores %s: only a same-session fingerprint permits cleanup', async (
    _case, suffix, sameSession, shouldClear
  ) => {
    const first = '[[COS_CONTEXT:21006]]Private working instructions.\n\n[[/COS_CONTEXT]]Compaction test request.';
    const ownedSession = 'session-project-first-0001';
    Object.defineProperty(dom.window.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    { const back = dom.window.location.href; dom.reconfigure({ url: projectUrl }); await api.rememberTypedBrief(first, ownedSession); dom.reconfigure({ url: back }); }
    const hashes = dom.window.localStorage.getItem('clf-resume-brief-hashes-v1') || '';
    expect(hashes).toContain(ownedSession);
    expect(hashes).not.toContain('Private working instructions');
    expect(hashes).not.toContain('Compaction test request');
    // Re-evaluating the DOM module simulates a document reload.
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: DomApi }).CLF_DOM;
    document.execCommand = command => {
      if (command !== 'delete') return false;
      const selection = document.getSelection();
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range) return false;
      range.deleteContents();
      return true;
    };
    const link = sourceLink();
    box.textContent = '';
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
      const restored = _case === 'first message and this installation connector' ? first : first + suffix;
      box.replaceChildren(...restored.split(/\n\n/).map(part => {
        const paragraph = document.createElement('p');
        paragraph.textContent = part;
        return paragraph;
      }));
      if (_case === 'first message and this installation connector') {
        const chip = document.createElement('span');
        chip.setAttribute('data-prompt-link-href', 'app://asdk_app_TESTCORE123');
        chip.setAttribute('contenteditable', 'false');
        chip.textContent = 'Chat Marks Core';
        box.lastElementChild!.append(' ', chip);
      }
    });
    const failure = vi.fn();
    const entered = api.enterProject({ ...entry, sessionId: sameSession ? ownedSession : 'session-project-other-0002' },
      undefined, failure);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(29_500);
    expect(await entered).toBe(shouldClear);
    if (shouldClear) {
      expect(box.textContent).toBe('');
      expect(failure).not.toHaveBeenCalled();
    } else {
      expect(box.textContent?.length).toBeGreaterThan(0);
      expect(failure).toHaveBeenCalledWith('composer-has-foreign-text');
    }
  });

  it('clears up to three Project-home rehydrations of the app-owned first message', async () => {
    const first = '[[COS_CONTEXT:21006]]Private context.\n\n[[/COS_CONTEXT]]First project message.';
    const sessionId = 'session-project-three-0003';
    Object.defineProperty(dom.window.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    { const back = dom.window.location.href; dom.reconfigure({ url: projectUrl }); await api.rememberTypedBrief(first, sessionId); dom.reconfigure({ url: back }); }
    const link = sourceLink();
    let clears = 0;
    document.execCommand = command => {
      if (command !== 'delete') return false;
      clears++;
      const selection = document.getSelection();
      const range = selection?.getRangeAt(0);
      range?.deleteContents();
      if (clears < 3) dom.window.setTimeout(() => { box.textContent = first; }, 100);
      return true;
    };
    box.textContent = '';
    link.addEventListener('click', event => {
      event.preventDefault(); dom.reconfigure({ url: projectUrl }); box.textContent = first;
    });
    const entered = api.enterProject({ ...entry, sessionId });
    await vi.advanceTimersByTimeAsync(30_500);
    expect(await entered).toBe(true);
    expect(clears).toBe(3);
    expect(box.textContent).toBe('');
  });

  it('never clears a fourth rehydration after the three-try limit', async () => {
    const first = '[[COS_CONTEXT:21006]]Private context.\n\n[[/COS_CONTEXT]]First project message.';
    const sessionId = 'session-project-four-0004';
    Object.defineProperty(dom.window.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    { const back = dom.window.location.href; dom.reconfigure({ url: projectUrl }); await api.rememberTypedBrief(first, sessionId); dom.reconfigure({ url: back }); }
    const link = sourceLink();
    let clears = 0;
    document.execCommand = command => {
      if (command !== 'delete') return false;
      clears++;
      document.getSelection()?.getRangeAt(0).deleteContents();
      dom.window.setTimeout(() => { box.textContent = first; }, 100);
      return true;
    };
    box.textContent = '';
    link.addEventListener('click', event => {
      event.preventDefault(); dom.reconfigure({ url: projectUrl }); box.textContent = first;
    });
    const failure = vi.fn();
    const entered = api.enterProject({ ...entry, sessionId }, undefined, failure);
    await vi.advanceTimersByTimeAsync(30_500);
    expect(await entered).toBe(false);
    expect(clears).toBe(3);
    expect(box.textContent).toBe(first);
    expect(failure).toHaveBeenCalledWith('composer-has-foreign-text');
  });

  it('reports visible source turns as the last observation when the Project transition times out', async () => {
    const link = sourceLink();
    box.textContent = '';
    user('Earlier turn');
    link.addEventListener('click', event => {
      event.preventDefault();
      dom.reconfigure({ url: projectUrl });
    });
    const failure = vi.fn();
    const entered = api.enterProject(entry, undefined, failure);
    await vi.advanceTimersByTimeAsync(30_500);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith('transition-timeout:last=source-turns-remain');
  });

  it.each([
    ['missing', 'source-ready-timeout:last=source-not-ready'],
    ['draft', 'source-ready-timeout:last=source-not-ready'],
    ['cancelled', 'current-lost'],
    ['foreign-route', 'wrong-route-before-click']
  ])('never clicks an unready or retired source: %s', async (reason, expectedFailure) => {
    const link = sourceLink();
    box.textContent = reason === 'draft' ? 'Keep my draft' : '';
    box.remove();
    let current = true;
    const clicks = vi.fn((event: Event) => event.preventDefault());
    link.addEventListener('click', clicks);
    const failure = vi.fn();
    const entered = api.enterProject(entry, () => current, failure);
    if (reason === 'cancelled') current = false;
    if (reason === 'foreign-route') dom.reconfigure({ url: 'https://chatgpt.com/c/bbbbbbbb-1111-4222-8333-444444444444' });
    if (reason !== 'missing') document.querySelector('form')!.prepend(box);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await entered).toBe(false);
    expect(failure).toHaveBeenCalledWith(expectedFailure);
    expect(clicks).not.toHaveBeenCalled();
    if (reason === 'draft') expect(box.textContent).toBe('Keep my draft');
  });
});

describe('one native Send and bounded acceptance observation', () => {
  it.each([false, true])('retires only the unchanged accepted composer text (new draft: %s)', async edited => {
    document.execCommand = command => { if (command === 'delete') box.replaceChildren(); return true; };
    button.addEventListener('click', () => {
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      user('Exact app prompt');
      if (edited) box.textContent = 'My next unsent draft';
    });
    expect(await api.send()).toBe(true);
    expect(box.textContent).toBe(edited ? 'My next unsent draft' : '');
  });
  it('recognizes the live Stop answering composer-submit control without treating Start Voice as Stop', () => {
    button.dataset.testid = 'composer-submit-button'; button.setAttribute('aria-label', 'Stop answering');
    const clicked = vi.fn(); button.addEventListener('click', clicked);
    expect(api.stopGeneration(() => true)).toBe(true);
    expect(clicked).toHaveBeenCalledTimes(1);
    button.setAttribute('aria-label', 'Start Voice');
    expect(api.stopGeneration(() => true)).toBe(false);
  });
  it.each(['Remove file:', 'Remove file 1:'])('recognizes %s attachment-only drafts before helper cleanup', (label) => {
    box.textContent = '';
    expect(api.hasComposerAttachments()).toBe(false);
    const tile = document.createElement('button'); tile.setAttribute('aria-label', `${label} user.webp`);
    document.querySelector('form')!.append(tile);
    expect(api.hasComposerAttachments()).toBe(true);
    tile.remove();
    const upload = document.createElement('span'); upload.setAttribute('data-inline-file-uploading', '');
    document.querySelector('form')!.append(upload);
    expect(api.hasComposerAttachments()).toBe(true);
  });
  it('stops only a visible enabled native control while exact ownership remains current', () => {
    button.dataset.testid = 'stop-button';
    const clicks = vi.fn(); button.addEventListener('click', clicks);
    expect(api.stopGeneration(() => false)).toBe(false);
    button.disabled = true;
    expect(api.stopGeneration(() => true)).toBe(false);
    button.disabled = false; button.hidden = true;
    expect(api.stopGeneration(() => true)).toBe(false);
    button.hidden = false;
    let checks = 0;
    expect(api.stopGeneration(() => ++checks === 1)).toBe(false);
    expect(clicks).not.toHaveBeenCalled();
    expect(api.stopGeneration(() => true)).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
  });
  it('accepts a composer clear after the old 3-second deadline without sending twice', async () => {
    const clicks = vi.fn(() => dom.window.setTimeout(() => { box.textContent = ''; }, 3200));
    button.addEventListener('click', clicks);
    const result = api.send();
    let settled = false; void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(3100);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(101);
    expect(await result).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it('times out once after 30 seconds and never clicks a Send that stays disabled', async () => {
    const clicks = vi.fn(); button.addEventListener('click', clicks);
    const result = api.send({ acceptanceTimeoutMs: Infinity });
    await vi.advanceTimersByTimeAsync(30000);
    expect(await result).toBe(false);
    expect(clicks).toHaveBeenCalledTimes(1);
    button.disabled = true;
    const disabled = api.send();
    await vi.advanceTimersByTimeAsync(30000);
    expect(await disabled).toBe(false);
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it('allows fresh conversation assignment only with a new exact user message', async () => {
    button.addEventListener('click', () => {
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      user('Exact app prompt');
    });
    expect(await api.send()).toBe(true);
  });

  it('does not accept navigation to an unrelated conversation with an empty composer', async () => {
    button.addEventListener('click', () => {
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      box.textContent = ''; user('An unrelated user message');
    });
    const result = api.send({ acceptanceTimeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe(false);
  });

  it('fails closed when target ownership is revoked before late acceptance', async () => {
    let current = true;
    const clicks = vi.fn(); button.addEventListener('click', clicks);
    const result = api.send({ stillCurrent: () => current });
    current = false; box.textContent = '';
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe(false);
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it('does not retarget an existing conversation even when the new page contains matching text', async () => {
    dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
    button.addEventListener('click', () => {
      dom.reconfigure({ url: 'https://chatgpt.com/c/bbbbbbbb-cccc-dddd-eeee-ffffffffffff' });
      user('Exact app prompt');
    });
    expect(await api.send()).toBe(false);
  });

  it('does not confuse missing word boundaries with exact submitted text', async () => {
    box.textContent = 'a b';
    button.addEventListener('click', () => user('ab'));
    const result = api.send({ acceptanceTimeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe(false);
  });

  it('preserves adjacent rich-editor paragraphs when matching the submitted message', async () => {
    box.innerHTML = '<p>first line</p><p>second line</p>';
    button.addEventListener('click', () => user('first line\nsecond line'));
    expect(await api.send()).toBe(true);
  });

  it('does not mistake a remounted historical message for the newly submitted prompt', async () => {
    user('Exact app prompt');
    button.addEventListener('click', () => {
      document.querySelector('section')!.remove();
      user('Exact app prompt');
    });
    const result = api.send({ acceptanceTimeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe(false);
  });
});

describe('Core app mention on app-owned sends (#861)', () => {
  const mention = { path: 'app://asdk_app_TESTCORE123', name: 'Chat Marks Core' };
  beforeEach(() => {
    // The editor turns the pasted mention element into its own non-editable token.
    document.execCommand = (command, _ui, value) => {
      const selection = document.getSelection();
      if (command === 'delete') { box.replaceChildren(); return true; }
      if (command !== 'insertHTML' || document.activeElement !== box || !selection?.rangeCount) return false;
      const range = selection.getRangeAt(0);
      range.deleteContents();
      const template = document.createElement('template');
      template.innerHTML = value || '';
      template.content.querySelectorAll('[app-mention-path]').forEach(token => token.setAttribute('contenteditable', 'false'));
      range.insertNode(template.content);
      return true;
    };
  });
  // The mention waits at least one task for the editor before Send.
  async function sendMention(options: Parameters<DomApi['send']>[0] = {}) {
    const result = api.send({ mention, ...options });
    await vi.advanceTimersByTimeAsync(10);
    return result;
  }
  it('uses the exact Plugins app token and does not add a Core token for an opted-in send', async () => {
    const plugins = { path: 'app://asdk_app_plugins123', name: 'Chat On Steroids Plugins (Windows)' };
    let atClick = '';
    button.addEventListener('click', () => {
      atClick = box.innerHTML;
      user('Exact app prompt');
      box.replaceChildren();
    });
    expect(await sendMention({ mention: plugins })).toBe(true);
    const sent = document.createElement('div'); sent.innerHTML = atClick;
    const chips = sent.querySelectorAll('[app-mention-path]');
    expect(chips).toHaveLength(1);
    expect(chips[0]?.getAttribute('app-mention-path')).toBe(plugins.path);
    expect(chips[0]?.getAttribute('data-prompt-link-label')).toBe('$chat-on-steroids-plugins-windows');
  });
  // ChatGPT's editor drops the inserted element on a microtask and draws its own token one
  // task later; only that token is part of what Send submits.
  function redrawingEditor(draw = true) {
    const state = { drawn: null as Element | null };
    document.execCommand = (command, _ui, value) => {
      if (command === 'delete') { box.replaceChildren(); return true; }
      if (command !== 'insertHTML' || document.activeElement !== box) return false;
      const template = document.createElement('template'); template.innerHTML = value || '';
      const inserted = template.content.querySelector('[app-mention-path]')!;
      box.append(template.content);
      queueMicrotask(() => {
        const copy = inserted.cloneNode(true) as Element;
        inserted.remove();
        if (draw) setTimeout(() => { copy.setAttribute('contenteditable', 'false'); box.append(copy); state.drawn = copy; }, 0);
      });
      return true;
    };
    return state;
  }
  function mentionedUser(text: string) {
    user('');
    const row = document.querySelector('[data-message-author-role="user"]')!;
    const body = document.createElement('div'); body.className = 'whitespace-pre-wrap';
    const chip = document.createElement('span'); chip.setAttribute('data-prompt-link-href', mention.path);
    chip.setAttribute('data-prompt-link-label', '$chat-marks-core'); chip.textContent = mention.name;
    body.append(text + ' ', chip); row.append(body);
  }
  it('adds the token at the end right before Send and recognizes the rendered message without it', async () => {
    let atClick = '';
    button.addEventListener('click', () => {
      atClick = box.innerHTML;
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      mentionedUser('Exact app prompt');
      box.replaceChildren();
    });
    expect(await sendMention()).toBe(true);
    const clicked = document.createElement('div'); clicked.innerHTML = atClick;
    const token = clicked.querySelector('[app-mention-path]')!;
    expect(token.getAttribute('app-mention-path')).toBe(mention.path);
    expect(token.getAttribute('data-prompt-link-label')).toBe('$chat-marks-core');
    expect(clicked.textContent!.trim().startsWith('Exact app prompt')).toBe(true);
    expect(api.messages().find(message => message.role === 'user')?.text).toBe('Exact app prompt');
  });
  it('clicks Send once the editor drew the token while this page\'s timers are held back', async () => {
    // 2026-10-15, Firefox: in the minimized window that holds app-opened chats, a 0 ms timer
    // fired 25 s late. The editor had drawn the token at once; the wait for one task was the delay.
    (dom.window as unknown as { MessageChannel: typeof MessageChannel }).MessageChannel = MessageChannel;
    let clicked = false;
    button.addEventListener('click', () => {
      clicked = true;
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      mentionedUser('Exact app prompt'); box.replaceChildren();
    });
    const result = api.send({ mention });
    // Real tasks pass; no timer of this page fires.
    for (let task = 0; task < 5 && !clicked; task++) await new Promise(resolve => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { channel.port1.close(); resolve(null); };
      channel.port2.postMessage(null);
    });
    expect(clicked).toBe(true);
    expect(await result).toBe(true);
  });
  it('removes its own token again when Send is not accepted', async () => {
    const result = api.send({ mention, acceptanceTimeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await result).toBe(false);
    expect(box.querySelector('[app-mention-path]')).toBeNull();
    expect(box.textContent!.trim()).toBe('Exact app prompt');
  });
  it('sends unchanged when the editor does not turn the mention into a token', async () => {
    document.execCommand = (command, _ui, value) => {
      if (command === 'undo') { box.textContent = 'Exact app prompt'; return true; }
      if (command !== 'insertHTML') return false;
      // An editor without the mention node keeps only the element's text.
      const parsed = document.createElement('template'); parsed.innerHTML = String(value);
      box.append(document.createTextNode(parsed.content.textContent || ''));
      return true;
    };
    let atClick = '';
    button.addEventListener('click', () => { atClick = box.textContent || ''; user('Exact app prompt'); box.replaceChildren(); });
    expect(await sendMention()).toBe(true);
    expect(atClick.trim()).toBe('Exact app prompt');
  });
  it('adds the mention even when rendered text and raw text of the prompt differ', async () => {
    // A hidden editor node counts in textContent but not in innerText. Comparing the two
    // aborted an approved Send; the mention is now checked against the box itself.
    const hidden = document.createElement('span'); hidden.textContent = '\u200b'; hidden.hidden = true; box.append(hidden);
    Object.defineProperty(box, 'innerText', { configurable: true, get: () => 'Exact app prompt' });
    let tokenAtClick = false;
    button.addEventListener('click', () => {
      tokenAtClick = !!box.querySelector('[app-mention-path]');
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      mentionedUser('Exact app prompt'); box.replaceChildren();
    });
    expect(await sendMention()).toBe(true);
    expect(tokenAtClick).toBe(true);
  });
  it('sends unchanged when adding the mention throws', async () => {
    document.execCommand = () => { throw new Error('editor refused'); };
    button.addEventListener('click', () => { user('Exact app prompt'); box.replaceChildren(); });
    expect(await sendMention()).toBe(true);
  });
  it('clicks Send only after the editor has drawn its own token', async () => {
    const editor = redrawingEditor();
    let submittedWithMention = false;
    button.addEventListener('click', () => {
      submittedWithMention = !!editor.drawn?.isConnected;
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      mentionedUser('Exact app prompt'); box.replaceChildren();
    });
    expect(await sendMention()).toBe(true);
    expect(submittedWithMention).toBe(true);
  });
  it('sends unchanged when the editor drops the token without drawing its own', async () => {
    redrawingEditor(false);
    let atClick: string | null = null;
    button.addEventListener('click', () => { atClick = box.innerHTML; user('Exact app prompt'); box.replaceChildren(); });
    const result = api.send({ mention });
    await vi.advanceTimersByTimeAsync(1000);
    expect(atClick).toBeNull();
    await vi.advanceTimersByTimeAsync(600);
    expect(await result).toBe(true);
    expect(atClick!.trim()).toBe('Exact app prompt');
  });
  it("removes the editor's own token when Send is not accepted", async () => {
    const editor = redrawingEditor();
    const result = api.send({ mention, acceptanceTimeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await result).toBe(false);
    expect(editor.drawn).not.toBeNull();
    expect(box.querySelector('[app-mention-path]')).toBeNull();
    expect(box.textContent!.trim()).toBe('Exact app prompt');
  });
  it('does not send when the prompt changed while the editor drew the token', async () => {
    redrawingEditor();
    let clicked = false;
    button.addEventListener('click', () => { clicked = true; });
    const reasons: string[] = [];
    const result = api.send({ mention, explain: why => reasons.push(why) });
    box.prepend(document.createTextNode('typed by the user '));
    await vi.advanceTimersByTimeAsync(10);
    expect(await result).toBe(false);
    expect(clicked).toBe(false);
    // Its own reason, apart from an edit before the mention step (#1086).
    expect(reasons).toEqual(['mention-changed']);
  });
  it('adds the mention only after the caller authorized the unchanged prompt', async () => {
    // Measured 2026-10-01: added at readiness, the token made the app's draft lease refuse
    // authorization, and every app prompt stayed typed in the composer.
    const editor = redrawingEditor();
    let tokenWhenAuthorizing = true;
    let submittedWithMention = false;
    button.addEventListener('click', () => {
      submittedWithMention = !!editor.drawn?.isConnected;
      dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
      mentionedUser('Exact app prompt'); box.replaceChildren();
    });
    const beforeSend = async () => { tokenWhenAuthorizing = !!box.querySelector('[app-mention-path]'); return true; };
    expect(await sendMention({ beforeSend })).toBe(true);
    expect(tokenWhenAuthorizing).toBe(false);
    expect(submittedWithMention).toBe(true);
  });
  it('clicks the Send control the editor drew again after the mention', async () => {
    redrawingEditor();
    let clicked = false;
    const redraw = new dom.window.MutationObserver(() => {
      if (!box.querySelector('[app-mention-path][contenteditable="false"]') || button.isConnected === false) return;
      redraw.disconnect();
      const fresh = button.cloneNode(true) as HTMLButtonElement;
      fresh.addEventListener('click', () => {
        clicked = true;
        dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
        mentionedUser('Exact app prompt'); box.replaceChildren();
      });
      button.replaceWith(fresh);
    });
    redraw.observe(box, { childList: true });
    expect(await sendMention({ beforeSend: async () => true })).toBe(true);
    expect(clicked).toBe(true);
  });
  it('sends exactly as before without a mention', async () => {
    const insert = vi.spyOn(document, 'execCommand');
    button.addEventListener('click', () => { user('Exact app prompt'); box.replaceChildren(); });
    expect(await api.send()).toBe(true);
    expect(insert).not.toHaveBeenCalledWith('insertHTML', expect.anything(), expect.anything());
  });
});

describe('why a Send ended without acceptance (#820)', () => {
  it.each<[string, () => void]>([
    ['page-busy', () => { const stop = document.createElement('button'); stop.setAttribute('data-testid', 'stop-button'); stop.textContent = 'Stop'; button.closest('div')!.append(stop); }],
    ['editor-missing', () => { box.remove(); }],
    ['draft-empty', () => { box.textContent = ''; }],
    ['chat-changed', () => undefined]
  ])('names %s at once', async (why, arrange) => {
    arrange();
    const said: string[] = [];
    expect(await api.send({ explain: reason => said.push(reason), stillCurrent: () => why !== 'chat-changed' })).toBe(false);
    expect(said).toEqual([why]);
  });
  it('names a refused authorization and a Send that never became ready', async () => {
    const refused: string[] = [];
    expect(await api.send({ explain: reason => refused.push(reason), beforeSend: async () => false })).toBe(false);
    expect(refused).toEqual(['not-authorized']);
    button.disabled = true;
    const late: string[] = [];
    const result = api.send({ explain: reason => late.push(reason), acceptanceTimeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await result).toBe(false);
    expect(late).toEqual(['send-not-ready']);
  });
  it('says nothing for an accepted Send', async () => {
    const said: string[] = [];
    button.addEventListener('click', () => { user('Exact app prompt'); box.replaceChildren(); });
    expect(await api.send({ explain: reason => said.push(reason) })).toBe(true);
    expect(said).toEqual([]);
  });
});

describe('composer-owned controls and Send readiness', () => {
  it('uses Project home Enviar beside microphone and voice, not the speech buttons', async () => {
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project' });
    button.removeAttribute('data-testid');
    button.setAttribute('aria-label', 'Enviar');
    button.setAttribute('type', 'button');
    const controls = button.parentElement!;
    const microphone = document.createElement('button');
    microphone.setAttribute('aria-label', 'Ditar');
    microphone.setAttribute('type', 'button');
    microphone.dataset.testid = 'composer-speech-button';
    const voice = document.createElement('button');
    voice.setAttribute('aria-label', 'Voz');
    voice.setAttribute('type', 'button');
    controls.prepend(microphone, voice);
    const unsafe = vi.fn();
    microphone.addEventListener('click', unsafe);
    voice.addEventListener('click', unsafe);
    const clicked = vi.fn(() => { user('Exact app prompt'); box.replaceChildren(); });
    button.addEventListener('click', clicked);
    expect(api.sendButton()).toBe(button);
    expect(await api.send()).toBe(true);
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(unsafe).not.toHaveBeenCalled();
  });

  it.each([false, true])('captures the same privacy-bounded send evidence for Project=%s', async project => {
    if (project) dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project' });
    button.setAttribute('aria-label', 'Enviar');
    const voice = document.createElement('button');
    voice.setAttribute('aria-label', 'Voz');
    button.parentElement!.prepend(voice);
    const received: Record<string, unknown>[] = [];
    const form = box.closest('form')!;
    button.addEventListener('click', () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); user('Exact app prompt'); });
    expect(await api.send({ diagnostic: (value: Record<string, unknown>) => received.push(value) } as never)).toBe(true);
    const before = received.find(row => row.stage === 'click-before')!;
    const after = received.find(row => row.stage === 'click-after')!;
    expect(before).toMatchObject({ project, editorLength: 16, expectedLength: 16, editorFocused: false,
      formPresent: true, formSubmits: 0, sendEnabled: true });
    expect(after).toMatchObject({ project, formSubmits: 1, result: 'returned' });
    expect(after).toMatchObject({ clickAt: expect.any(Number), clickControl: {
      label: 'Enviar', type: 'button', inForm: true } });
    expect((before.candidates as Array<Record<string, unknown>>).some(row => row.label === 'Enviar' && row.enabled === true)).toBe(true);
    expect(JSON.stringify(received)).not.toContain('Exact app prompt');
  });

  it('records denied pre-click authorization and proves no native click ran', async () => {
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project' });
    button.setAttribute('aria-label', 'Enviar');
    const clicked = vi.fn(); button.addEventListener('click', clicked);
    const received: Record<string, unknown>[] = [];
    const accepted = await api.send({
      beforeSend: async (_current: unknown, report: (stage: string, result: string) => void) => {
        report('preclick-before', 'requested');
        report('preclick-after', '409-or-error');
        return false;
      },
      diagnostic: (value: Record<string, unknown>) => received.push(value)
    } as never);
    expect(accepted).toBe(false);
    expect(received.map(item => item.stage)).toEqual([
      'authorize-before', 'preclick-before', 'preclick-after', 'authorize-after', 'finish'
    ]);
    expect(received.find(item => item.stage === 'finish')).toMatchObject({
      result: 'not-authorized', clickAt: null, clickControl: null
    });
    expect(clicked).not.toHaveBeenCalled();
  });

  it('retries an ignored Project home Enviar through its own form once after 22 seconds', async () => {
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project' });
    button.removeAttribute('data-testid');
    button.setAttribute('aria-label', 'Enviar');
    const form = box.closest('form')!;
    const clicks = vi.fn();
    button.addEventListener('click', clicks);
    const submits = vi.fn(() => { user('Exact app prompt'); box.replaceChildren(); });
    form.requestSubmit = submits;
    const sent = api.send({ acceptanceTimeoutMs: 30000,
      acceptUserReceipt: (() => true) as never, sentRequest: (() => null) as never } as never);
    await vi.advanceTimersByTimeAsync(22001);
    expect(await sent).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(submits).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9000);
    expect(submits).toHaveBeenCalledTimes(1);
  });

  it('does not retry Project home when the first click has native request evidence', async () => {
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project' });
    button.removeAttribute('data-testid');
    button.setAttribute('aria-label', 'Enviar');
    const form = box.closest('form')!;
    const submits = vi.fn(); form.requestSubmit = submits;
    const sent = api.send({ acceptanceTimeoutMs: 30000,
      acceptUserReceipt: (() => false) as never,
      sentRequest: (() => ({ id: 'provider-request' })) as never } as never);
    await vi.advanceTimersByTimeAsync(30001);
    expect(submits).not.toHaveBeenCalled();
    // The request could have been accepted despite its user row not mounting.
    // No second attempt is authorized by a stale composer.
    void sent;
  });


  it.each([
    ['unidentified', 'project-send-missing'],
    ['ambiguous', 'project-send-ambiguous'],
    ['disabled', 'project-send-disabled']
  ] as const)('reports a %s Project home Send without clicking voice or guessing', async (kind, reason) => {
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project' });
    button.removeAttribute('data-testid');
    button.setAttribute('aria-label', kind === 'unidentified' ? 'Iniciar conversa' : 'Enviar');
    const voice = document.createElement('button');
    voice.setAttribute('aria-label', 'Voz');
    voice.dataset.testid = 'composer-speech-button';
    button.parentElement!.prepend(voice);
    if (kind === 'ambiguous') {
      const second = button.cloneNode(true);
      button.parentElement!.append(second);
    }
    if (kind === 'disabled') button.setAttribute('aria-disabled', 'true');
    const clicks = vi.fn();
    document.querySelector('form')!.addEventListener('click', clicks);
    const said: string[] = [];
    const sending = api.send({ acceptanceTimeoutMs: 1000, explain: code => said.push(code) });
    await vi.advanceTimersByTimeAsync(1200);
    expect(await sending).toBe(false);
    expect(said).toEqual([reason]);
    expect(clicks).not.toHaveBeenCalled();
    expect(box.textContent).toBe('Exact app prompt');
  });

  it('refuses a changed Project home draft after authorization with no Send click', async () => {
    dom.reconfigure({ url: 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project' });
    button.removeAttribute('data-testid');
    button.setAttribute('aria-label', 'Enviar');
    const click = vi.fn();
    button.addEventListener('click', click);
    const said: string[] = [];
    const sent = api.send({ explain: code => said.push(code), beforeSend: async () => {
      box.textContent += ' Personal note';
      return true;
    } });
    expect(await sent).toBe(false);
    expect(said).toEqual(['draft-changed']);
    expect(click).not.toHaveBeenCalled();
    expect(box.textContent).toContain('Personal note');
  });

  it.each(['allowed', 'revoked', 'replaced', 'deadline'])('authorizes only a ready Send and rechecks after authorization (%s)', async state => {
    button.disabled = true;
    let release!: (allowed: boolean) => void;
    const authorize = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
    const clicks = vi.fn(() => { box.textContent = ''; });
    button.addEventListener('click', clicks);
    const sending = api.send({ beforeSend: authorize, acceptanceTimeoutMs: 2000 });
    await vi.advanceTimersByTimeAsync(500);
    expect(authorize).not.toHaveBeenCalled();
    button.disabled = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(authorize).toHaveBeenCalledTimes(1);
    button.setAttribute('aria-label', 'Send prompt');
    if (state === 'replaced') button.replaceWith(button.cloneNode(true));
    if (state === 'deadline') await vi.advanceTimersByTimeAsync(2000);
    release(state !== 'revoked');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await sending).toBe(state === 'allowed');
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(clicks).toHaveBeenCalledTimes(state === 'allowed' ? 1 : 0);
  });

  it.each(['disabled', 'aria-disabled', 'unmounted'])('waits for the same draft and its %s Send control without synthetic Enter', async state => {
    const trailing = button.parentElement!;
    if (state === 'disabled') button.disabled = true;
    if (state === 'aria-disabled') button.setAttribute('aria-disabled', 'true');
    if (state === 'unmounted') button.remove();
    const clicks = vi.fn(() => { box.textContent = ''; });
    const keys = vi.fn();
    button.addEventListener('click', clicks); box.addEventListener('keydown', keys);
    const result = api.send({ acceptanceTimeoutMs: 2000 });
    let settled = false; void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(900);
    expect(settled).toBe(false);
    expect(clicks).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
    button.disabled = false; button.removeAttribute('aria-disabled'); trailing.append(button);
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(keys).not.toHaveBeenCalled();
  });

  it.each(['draft', 'editor', 'route', 'authority', 'other-generation'])('revokes a waiting Send when its %s changes', async reason => {
    button.remove();
    const keys = vi.fn(); box.addEventListener('keydown', keys);
    const clicks = vi.fn(); button.addEventListener('click', clicks);
    let current = true;
    const result = api.send({ acceptanceTimeoutMs: 2000, stillCurrent: () => current });
    await vi.advanceTimersByTimeAsync(50);
    if (reason === 'draft') box.textContent = 'A newer user draft';
    if (reason === 'editor') box.replaceWith(box.cloneNode(true));
    if (reason === 'route') dom.reconfigure({ url: 'https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
    if (reason === 'authority') current = false;
    if (reason === 'other-generation') {
      const stop = document.createElement('button'); stop.dataset.testid = 'stop-button';
      document.querySelector('form')!.append(stop);
    }
    document.querySelector('form')!.append(button);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toBe(false);
    expect(clicks).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
  });

  it.each(['hidden', 'inert', 'transcript', 'other-form'])('does not let a %s Stop control block this composer', async place => {
    const stale = document.createElement('button'); stale.dataset.testid = 'stop-button';
    const host = document.createElement(place === 'other-form' ? 'form' : 'section');
    if (place === 'hidden') host.hidden = true;
    if (place === 'inert') host.setAttribute('inert', '');
    if (place === 'transcript') host.dataset.testid = 'conversation-turn-100';
    host.append(stale);
    if (place === 'hidden' || place === 'inert') document.querySelector('form')!.prepend(host);
    else document.body.prepend(host);
    expect(api.generating()).toBe(false);
    button.addEventListener('click', () => { box.textContent = ''; });
    expect(await api.send()).toBe(true);
  });

  it('uses only the visible Send in the current form and never a quoted or hidden control', async () => {
    const stale = button.cloneNode(true) as HTMLButtonElement;
    stale.hidden = true; button.parentElement!.prepend(stale);
    const quote = document.createElement('section'); quote.dataset.testid = 'conversation-turn-100';
    const quotedSend = button.cloneNode(true); quote.append(quotedSend); document.body.prepend(quote);
    const wrong = vi.fn(); stale.addEventListener('click', wrong); quotedSend.addEventListener('click', wrong);
    const clicks = vi.fn(() => { box.textContent = ''; }); button.addEventListener('click', clicks);
    expect(api.sendButton()).toBe(button);
    expect(await api.send()).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(wrong).not.toHaveBeenCalled();
  });

  it('does not guess between two visible Send controls while the composer is remounting', async () => {
    const duplicate = button.cloneNode(true) as HTMLButtonElement;
    button.parentElement!.append(duplicate);
    const wrong = vi.fn(); duplicate.addEventListener('click', wrong);
    const clicks = vi.fn(() => { box.textContent = ''; }); button.addEventListener('click', clicks);
    expect(api.sendButton()).toBeNull();
    const result = api.send({ acceptanceTimeoutMs: 2000 });
    expect(clicks).not.toHaveBeenCalled();
    duplicate.remove(); await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(wrong).not.toHaveBeenCalled();
  });
});

function upload() {
  const input = document.createElement('input');
  input.id = 'upload-photos'; input.type = 'file'; input.accept = 'image/*';
  Object.defineProperty(input, 'files', { writable: true, value: [] });
  document.querySelector('form')!.append(input);
  class Transfer {
    files: File[] = [];
    items = { add: (file: File) => { this.files.push(file); } };
  }
  Object.defineProperty(dom.window, 'DataTransfer', { value: Transfer });
  return input;
}
describe('native image readiness', () => {
  it.each(['wrong filename', 'multiple actions', 'outside attachments'])('rejects a shell attachment lookalike: %s', variant => {
    const holder = document.createElement('div'); holder.setAttribute('data-composer-attachments', '');
    holder.innerHTML = '<div role="button" aria-label="app.webp"><img alt="app.webp"><button aria-label="Remover app.webp"></button></div>';
    if (variant === 'wrong filename') holder.querySelector('img')!.alt = 'other.webp';
    if (variant === 'multiple actions') holder.firstElementChild!.append(document.createElement('button'));
    if (variant === 'outside attachments') holder.removeAttribute('data-composer-attachments');
    document.querySelector('form')!.append(holder);
    expect(api.hasComposerAttachments()).toBe(false);
  });
  it('recognizes the shell image tile by filename and its unique localized remove action', async () => {
    const input = upload(); input.id = '_r_image_';
    const draft = api.captureComposerDraft('Exact app prompt');
    document.execCommand = command => { if (command === 'delete') box.replaceChildren(); return true; };
    input.addEventListener('change', () => {
      const holder = document.createElement('div'); holder.setAttribute('data-composer-attachments', '');
      holder.innerHTML = '<div role="button" aria-label="app.webp"><img alt="app.webp"><button aria-label="Remover app.webp"></button></div>';
      holder.querySelector('button')!.addEventListener('click', () => holder.remove());
      document.querySelector('form')!.append(holder);
    });
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }], () => true, draft)).toBe(true);
    expect(api.hasComposerAttachments()).toBe(true);
    expect(await draft.clear()).toBe(true);
    expect(api.hasComposerAttachments()).toBe(false); draft.dispose();
  });
  // #1942 (2026-10-30): in German the remove label is "<name> entfernen", the name first, so no file was
  // ever recognized and every message with an attachment hung until "upload not confirmed".
  it.each([['German', 'notes.zip entfernen'], ['no name in the label', 'Datei entfernen']])('accepts the two-button file tile whatever its remove label says (%s)', async (_case, removal) => {
    const input = upload(); input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    input.addEventListener('change', () => {
      const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
      host.innerHTML = `<span><span><span>notes.zip</span><button type="button" aria-label="notes.zip"></button></span><button type="button" aria-label="${removal}"></button></span>`;
      document.querySelector('form')!.append(host);
    });
    const file = new dom.window.File(['exact bytes'], 'notes.zip', { type: 'application/zip' });
    expect(await api.uploadImages([], () => true, draft, [file])).toBe(true);
    expect(api.hasComposerAttachments()).toBe(true);
    draft.dispose();
  });
  // #1986 (2026-11-01, Spanish ChatGPT on Windows): the open button's label is the file name twice, and
  // the remove label repeats it too; the tile was never recognized and the message waited 10 minutes.
  it('accepts a file tile whose open label repeats the name twice, by the name it shows', async () => {
    const input = upload(); input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    input.addEventListener('change', () => {
      const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
      host.innerHTML = '<span><span><span>notes.zip</span><button type="button" aria-label="notes.zipnotes.zip"></button></span><button type="button" aria-label="Quitar notes.zipnotes.zip"></button></span>';
      document.querySelector('form')!.append(host);
    });
    const file = new dom.window.File(['exact bytes'], 'notes.zip', { type: 'application/zip' });
    expect(await api.uploadImages([], () => true, draft, [file])).toBe(true);
    expect(api.hasComposerAttachments()).toBe(true);
    draft.dispose();
  });
  it.each([['a different name repeated', 'other.zipother.zip'], ['the name and more', 'notes.zip (copy)'], ['the name three times', 'notes.zipnotes.zipnotes.zip']])(
    'still refuses an open label that is not the shown name or exactly it twice (%s)', (_case, label) => {
      const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
      host.innerHTML = `<span><span><span>notes.zip</span><button type="button" aria-label="${label}"></button></span><button type="button" aria-label="Quitar ${label}"></button></span>`;
      document.querySelector('form')!.append(host);
      expect(api.hasComposerAttachments()).toBe(false);
    });
  // CodeRabbit on #1944: a blank label, or the file name with spaces around it, names no remove control.
  it.each(['notes.zip', ' notes.zip ', '   ', ''])('still refuses a tile whose second button is not a remove control (label "%s")', label => {
    const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
    host.innerHTML = `<span><span><span>notes.zip</span><button type="button" aria-label="notes.zip"></button></span><button type="button" aria-label="${label}"></button></span>`;
    document.querySelector('form')!.append(host);
    expect(api.hasComposerAttachments()).toBe(false);
  });
  it.each(['Quitar', 'Remove', '削除'])('accepts the current two-button file tile before authorizing Send (%s)', async removeLabel => {
    const input = upload(); input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    input.addEventListener('change', () => {
      const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
      host.innerHTML = `<span><span><span>notes.zip</span><button type="button" aria-label="notes.zip"></button></span><button type="button" aria-label="${removeLabel} notes.zip"></button></span>`;
      document.querySelector('form')!.append(host);
    });
    const file = new dom.window.File(['exact bytes'], 'notes.zip', { type: 'application/zip' });
    const uploaded = api.uploadImages([], () => true, draft, [file]);
    let ready = false; void uploaded.then(value => { ready = value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(true);
    expect(await uploaded).toBe(true);
    expect(api.hasComposerAttachments()).toBe(true);
    expect(draft.current()).toBe(true);
    const authorize = vi.fn(async () => true);
    button.addEventListener('click', () => user('Exact app prompt'));
    expect(await api.send({ beforeSend: authorize })).toBe(true);
    expect(authorize).toHaveBeenCalledTimes(1);
    draft.dispose();
  });
  it.each(['extra action', 'wrong filename', 'outside attachments'])('refuses an ambiguous current file tile (%s)', change => {
    const host = document.createElement('div'); host.setAttribute('data-composer-attachments', '');
    host.innerHTML = '<span><span><span>notes.zip</span><button type="button" aria-label="notes.zip"></button></span><button type="button" aria-label="Quitar notes.zip"></button></span>';
    if (change === 'extra action') host.firstElementChild!.append(document.createElement('button'));
    if (change === 'wrong filename') host.querySelector('span span span')!.textContent = 'other.zip';
    if (change === 'outside attachments') host.removeAttribute('data-composer-attachments');
    document.querySelector('form')!.append(host);
    expect(api.hasComposerAttachments()).toBe(false);
  });
  it.each([false, true])('uses the current composer upload kind with dynamic ids (files=%s)', async files => {
    const input = upload(); input.id = '_r_photo_';
    if (files) { input.id = '_r_file_'; input.accept = ''; }
    const media = document.createElement('input'); media.type = 'file'; media.accept = 'image/*,video/*';
    input.after(media);
    const foreign = input.cloneNode() as HTMLInputElement; foreign.id = 'upload-photos';
    document.body.prepend(foreign);
    const wrong = vi.fn(); foreign.addEventListener('change', wrong); media.addEventListener('change', wrong);
    input.addEventListener('change', () => {
      const tile = document.createElement('button'); tile.setAttribute('aria-label', 'Remove file: app.webp');
      document.querySelector('form')!.append(tile);
    });
    const image = { name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' };
    const originals = files ? [new dom.window.File(['bytes'], image.name, { type: 'image/webp' })] : [];
    expect(await api.uploadImages(files ? [] : [image], () => true, undefined, originals)).toBe(true);
    expect(wrong).not.toHaveBeenCalled();
  });
  it.each(['duplicate', 'disabled', 'foreign'])('does not dispatch an upload with %s native ownership', async reason => {
    const input = upload(); const changed = vi.fn(); input.addEventListener('change', changed);
    if (reason === 'duplicate') input.after(input.cloneNode());
    if (reason === 'disabled') input.disabled = true;
    if (reason === 'foreign') document.body.append(input);
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }])).toBe(false);
    expect(changed).not.toHaveBeenCalled();
  });
  it.each(['rename', 'replacement', 'extra file', 'cancel'])('retains exact image upload nodes across %s while processing', async change => {
    const input = upload();
    const tile = document.createElement('button');
    tile.setAttribute('aria-label', 'Remove file 1: app.webp');
    let current = true;
    input.addEventListener('change', () => {
      document.querySelector('form')!.append(tile);
      button.setAttribute('aria-disabled', 'true');
    });
    const uploaded = api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }], () => current);
    await vi.advanceTimersByTimeAsync(0);
    if (change === 'rename') tile.setAttribute('aria-label', 'Remove file 1: app(1).webp');
    if (change === 'replacement') tile.replaceWith(tile.cloneNode(true));
    if (change === 'extra file') tile.after(tile.cloneNode(true));
    if (change === 'cancel') current = false;
    button.setAttribute('aria-disabled', 'false');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(await uploaded).toBe(change === 'rename');
  });
  it('waits for ARIA-only Send readiness after an attachment tile appears', async () => {
    const input = upload();
    input.addEventListener('change', () => {
      const tile = document.createElement('button');
      tile.setAttribute('aria-label', 'Remove file 1: app.webp');
      document.querySelector('form')!.append(tile);
      button.setAttribute('aria-disabled', 'true');
    });
    const uploaded = api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }]);
    let ready = false; void uploaded.then(value => { ready = value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(button.disabled).toBe(false);
    expect(ready).toBe(false);
    button.setAttribute('aria-disabled', 'false');
    await vi.advanceTimersByTimeAsync(0);
    expect(await uploaded).toBe(true);
  });
  it('uploads original Markdown bytes and recognizes localized native file actions without duplicate tiles', async () => {
    const input = upload(); input.id = 'upload-files'; input.accept = '';
    const draft = api.captureComposerDraft('Exact app prompt');
    document.execCommand = command => { if (command === 'delete') box.replaceChildren(); return true; };
    input.addEventListener('change', () => {
      const tile = document.createElement('div'); tile.setAttribute('role', 'group'); tile.setAttribute('aria-label', 'Notes.md');
      tile.innerHTML = '<div data-default-action="true"><button aria-label="Notes.md"></button></div><button aria-label="删除文件 1: Notes.md"></button>';
      tile.lastElementChild!.addEventListener('click', () => tile.remove());
      document.querySelector('form')!.append(tile);
    });
    const file = new dom.window.File(['# exact markdown'], 'Notes.md', { type: 'text/markdown' });
    expect(await api.uploadImages([], () => true, draft, [file])).toBe(true);
    expect(input.files?.[0]).toBe(file);
    expect(api.hasComposerAttachments()).toBe(true);
    expect(await draft.clear()).toBe(true);
    expect(api.hasComposerAttachments()).toBe(false); draft.dispose();
  });
  it('withdraws only the exact prepared app text and ready attachment nodes before Send', async () => {
    const input = upload();
    document.execCommand = command => { if (command === 'delete') box.replaceChildren(); return true; };
    const draft = api.captureComposerDraft('Exact app prompt');
    const tile = document.createElement('button'); tile.type = 'button'; tile.setAttribute('aria-label', 'Remove file 1: app.webp');
    tile.addEventListener('click', () => tile.remove());
    input.addEventListener('change', () => document.querySelector('form')!.append(tile));
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }], () => true, draft)).toBe(true);
    expect(await draft.clear()).toBe(true);
    expect(tile.isConnected).toBe(false); expect(box.textContent).toBe(''); draft.dispose();
  });
  it.each(['edited text', 'extra attachment', 'replacement attachment', 'navigation'])('preserves the entire draft after %s breaks exact ownership', async reason => {
    const input = upload();
    document.execCommand = command => { if (command === 'delete') box.replaceChildren(); return true; };
    let current = true;
    const draft = api.captureComposerDraft('Exact app prompt', () => current);
    const tile = document.createElement('button'); tile.type = 'button'; tile.setAttribute('aria-label', 'Remove file 1: app.webp');
    const removed = vi.fn(); tile.addEventListener('click', removed);
    input.addEventListener('change', () => document.querySelector('form')!.append(tile));
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }], () => current, draft)).toBe(true);
    if (reason === 'edited text') box.textContent += ' user change';
    if (reason === 'extra attachment') tile.after(tile.cloneNode(true));
    if (reason === 'replacement attachment') tile.replaceWith(tile.cloneNode(true));
    if (reason === 'navigation') current = false;
    expect(await draft.clear()).toBe(false);
    expect(removed).not.toHaveBeenCalled(); expect(box.textContent).not.toBe(''); draft.dispose();
  });
  it('withdraws exact app text across one remount after send authority is revoked', () => {
    document.execCommand = command => { if (command === 'delete') api.composer()?.replaceChildren(); return true; };
    let current = true;
    const draft = api.captureComposerDraft('Exact app prompt', () => current);
    current = false;
    const replacement = box.cloneNode(true) as HTMLElement;
    box.replaceWith(replacement);
    box = replacement;
    expect(draft.current()).toBe(false);
    expect(draft.withdraw()).toBe(true);
    expect(box.textContent).toBe('');
    draft.dispose();
  });
  it('does not withdraw a changed remounted draft after send authority is revoked', () => {
    document.execCommand = command => { if (command === 'delete') api.composer()?.replaceChildren(); return true; };
    let current = true;
    const draft = api.captureComposerDraft('Exact app prompt', () => current);
    current = false;
    const replacement = box.cloneNode(true) as HTMLElement;
    replacement.textContent = 'User-authored replacement';
    box.replaceWith(replacement);
    box = replacement;
    expect(draft.withdraw()).toBe(false);
    expect(box.textContent).toBe('User-authored replacement');
    draft.dispose();
  });
  it.each(['Remove file:', 'Remove file 1:'])('waits for matching %s attachment and upload completion before Send', async (label) => {
    const input = upload();
    const tile = document.createElement('button'); tile.type = 'button';
    tile.setAttribute('aria-label', `${label} example.webp`); tile.setAttribute('aria-busy', 'true');
    input.addEventListener('change', () => document.querySelector('form')!.append(tile));
    const result = api.uploadImages([{ name: 'example.webp', dataUrl: 'data:image/webp;base64,YQ==' }]);
    let settled = false; void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    tile.removeAttribute('aria-busy');
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe(true);
  });

  it('rejects invalid attachments before changing the native file input', async () => {
    const input = upload(); const changed = vi.fn(); input.addEventListener('change', changed);
    expect(await api.uploadImages([{ name: 'bad.webp', dataUrl: 'data:image/png;base64,YQ==' }])).toBe(false);
    expect(changed).not.toHaveBeenCalled();
  });

  it('does not add app images to an existing attachment-only draft', async () => {
    const input = upload(); const changed = vi.fn(); input.addEventListener('change', changed);
    const tile = document.createElement('button'); tile.setAttribute('aria-label', 'Remove file: personal.webp');
    document.querySelector('form')!.append(tile);
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }])).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    expect(tile.isConnected).toBe(true);
  });

  it('refuses extra attachments added while the requested upload is completing', async () => {
    const input = upload();
    input.addEventListener('change', () => {
      for (const name of ['app.webp', 'personal.webp']) {
        const tile = document.createElement('button'); tile.setAttribute('aria-label', `Remove file: ${name}`);
        document.querySelector('form')!.append(tile);
      }
    });
    expect(await api.uploadImages([{ name: 'app.webp', dataUrl: 'data:image/webp;base64,YQ==' }])).toBe(false);
    expect(document.querySelectorAll('[aria-label^="Remove file:"]')).toHaveLength(2);
  });

  it('requires distinct new tiles with exact filenames rather than substring matches', async () => {
    const input = upload();
    const form = document.querySelector('form')!;
    const old = document.createElement('button'); old.setAttribute('aria-label', 'Other action'); form.append(old);
    const tile = document.createElement('button'); tile.setAttribute('aria-label', 'Remove file: data.webp');
    input.addEventListener('change', () => form.append(tile));
    const result = api.uploadImages(Array.from({ length: 2 }, () => ({ name: 'a.webp', dataUrl: 'data:image/webp;base64,YQ==' })));
    let settled = false; void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    tile.setAttribute('aria-label', 'Remove file: a.webp');
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    const second = document.createElement('button'); second.setAttribute('aria-label', 'Remove file: a.webp'); form.append(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe(true);
  });
});


describe('transport failures in German', () => {
  // Measured 2026-10-14 on a German account: a long answer whose stream broke showed
  // "Verbindung unterbrochen…" after every reload, and its end the delivery timeout alert with
  // "Erneut versuchen". Neither was a failure, so each recovery reload claimed a phantom turn.
  it('recognises the delivery timeout alert with its localized Retry', () => {
    const alert = document.createElement('div');
    alert.setAttribute('role', 'alert');
    alert.innerHTML = '<p>Zeitüberschreitung bei der Übermittlung der Nachricht. Bitte versuche es erneut.</p><button>Erneut versuchen</button>';
    document.body.append(alert);
    expect(api.errors()).toEqual([expect.objectContaining({ recoverable: true })]);
    alert.remove();
  });

  it('recognises the interrupted-connection notice', () => {
    const card = document.createElement('div');
    card.innerHTML = '<p>Verbindung unterbrochen. Warten auf die vollständige Antwort.</p><button>Erneut versuchen</button>';
    document.body.append(card);
    expect(api.errors()).toEqual([
      expect.objectContaining({ text: 'Verbindung unterbrochen. Warten auf die vollständige Antwort.', recoverable: true })
    ]);
    card.remove();
  });

  it('still ignores other German announcements', () => {
    for (const text of ['Einstellungen gespeichert', 'Die Verbindung wurde unterbrochen, als ich den Server neu startete.']) {
      const alert = document.createElement('div');
      alert.setAttribute('role', 'alert');
      alert.textContent = text;
      document.body.append(alert);
      expect(api.errors(), text).toEqual([]);
      alert.remove();
    }
  });
});

describe('transport failures in Portuguese', () => {
  // Measured 2026-10-12 on a pt-BR account: a send ChatGPT could not deliver showed this alert with
  // its Retry button, and the dropped answer "Conexão interrompida…". Read only in English, neither
  // was a failure, so the undelivered message counted as sent and nothing retried it.
  it('recognises the delivery timeout alert with its localized Retry', () => {
    const alert = document.createElement('div');
    alert.setAttribute('role', 'alert');
    alert.innerHTML = '<p>A entrega da mensagem atingiu o tempo limite. Tente novamente.</p><button>Tentar novamente</button>';
    document.body.append(alert);
    expect(api.errors()).toEqual([expect.objectContaining({ recoverable: true })]);
    alert.remove();
  });

  it('recognises the interrupted-connection card by its Retry control', () => {
    const card = document.createElement('div');
    card.innerHTML = '<p>Conexão interrompida. Aguardando a resposta completa </p><button>Tentar novamente</button>';
    document.body.append(card);
    expect(api.errors()).toEqual([
      expect.objectContaining({ text: 'Conexão interrompida. Aguardando a resposta completa', recoverable: true })
    ]);
    card.remove();
  });

  it('still ignores other Portuguese announcements', () => {
    const alert = document.createElement('div');
    alert.setAttribute('role', 'alert');
    alert.textContent = 'Configurações salvas';
    document.body.append(alert);
    expect(api.errors()).toEqual([]);
    alert.remove();
  });
});

describe('transport-card scan cost', () => {
  it('skips hundreds of sidebar buttons without reading innerText and still finds the real card', () => {
    const sidebar = document.createElement('nav');
    const readSidebarText = vi.fn(function (this: HTMLElement) { return this.textContent; });
    Object.defineProperty(sidebar, 'innerText', { get: readSidebarText });
    for (let index = 0; index < 300; index++) {
      const row = document.createElement('div');
      const control = document.createElement('button');
      control.textContent = `Chat ${index}`;
      Object.defineProperty(control, 'innerText', { get: readSidebarText });
      Object.defineProperty(row, 'innerText', { get: readSidebarText });
      row.append(control); sidebar.append(row);
    }
    document.body.append(sidebar);
    const card = document.createElement('div');
    card.innerHTML = '<p>Resume stream unavailable </p><button>Reintentar</button>';
    document.body.append(card);

    for (let tick = 0; tick < 3; tick++) {
      expect(api.errors()).toEqual([
        expect.objectContaining({ text: 'Resume stream unavailable', recoverable: true })
      ]);
    }
    expect(readSidebarText.mock.calls.length).toBe(0);
  });

  it.each(['nav', 'aside', 'header', 'form', '[role="navigation"]', '[role="menu"]'])(
    'does not read or classify a retry-like control inside %s', selector => {
      const host = document.createElement(selector.startsWith('[') ? 'div' : selector);
      if (selector.startsWith('[')) host.setAttribute('role', selector.includes('navigation') ? 'navigation' : 'menu');
      host.innerHTML = '<p>Resume stream unavailable </p><button>Reintentar</button>';
      const readText = vi.fn(function (this: HTMLElement) { return this.textContent; });
      Object.defineProperty(host, 'innerText', { get: readText });
      Object.defineProperty(host.querySelector('button')!, 'innerText', { get: readText });
      document.body.append(host);

      expect(api.errors()).toEqual([]);
      expect(readText.mock.calls.length).toBe(0);
    }
  );

  it('still finds an English Retry card rendered beside the composer', () => {
    const form = document.createElement('form');
    form.innerHTML = '<div><p>A network error occurred. </p><button>Retry</button></div><div contenteditable="true"></div>';
    document.body.append(form);

    expect(api.errors()).toEqual([
      expect.objectContaining({ text: 'A network error occurred. Retry', recoverable: true })
    ]);
  });

  it('classifies Stream cache expired with a localized Retry control as recoverable', () => {
    const card = document.createElement('div');
    card.innerHTML = '<p>Stream cache expired </p><button>Reintentar</button>';
    document.body.append(card);

    expect(api.errors()).toEqual([
      expect.objectContaining({ text: 'Stream cache expired', recoverable: true })
    ]);
  });

  it.each([500, 5000])('rejects a %i-character container before reading its rendered text', length => {
    const host = document.createElement('div');
    const control = document.createElement('button');
    control.textContent = 'Reintentar';
    host.append('x'.repeat(length - control.textContent.length), control);
    const readText = vi.fn(() => 'Resume stream unavailable Reintentar');
    Object.defineProperty(host, 'innerText', { get: readText });
    document.body.append(host);

    expect(host.textContent).toHaveLength(length);
    expect(api.errors()).toEqual([]);
    expect(readText.mock.calls.length).toBe(0);
  });
});

describe('provider limit notice', () => {
  it('records and acknowledges the exact Korean access notice once without accepting other dialogs', () => {
    const notice = document.createElement('div'); notice.setAttribute('role', 'dialog');
    notice.innerHTML = '<h2>요청이 너무 많습니다</h2><p>요청을 너무 빠르게 보내고 있습니다. 데이터를 보호하기 위해 대화에 대한 액세스가 일시적으로 제한되었습니다. 몇 분 후 다시 시도해 주세요.</p><button>알겠습니다</button>';
    document.body.append(notice);
    const click = vi.fn(); notice.querySelector('button')!.addEventListener('click', click);
    expect(api.errors()).toEqual([expect.objectContaining({ blocking: true, recoverable: false })]);
    expect(click).toHaveBeenCalledTimes(1);
    api.errors(); expect(click).toHaveBeenCalledTimes(1);
    const unrelated = notice.cloneNode(true) as HTMLElement;
    unrelated.querySelector('h2')!.textContent = 'Permission required';
    const accept = vi.fn(); unrelated.querySelector('button')!.addEventListener('click', accept);
    document.body.append(unrelated); api.errors(); expect(accept).not.toHaveBeenCalled();
    const hidden = notice.cloneNode(true) as HTMLElement; hidden.setAttribute('aria-hidden', 'true');
    hidden.querySelector('button')!.addEventListener('click', accept); document.body.append(hidden);
    api.errors(); expect(accept).not.toHaveBeenCalled();
  });
  it('recognizes only the visible provider access-limit dialog as a blocking nontransport error', () => {
    const notice = document.createElement('div');
    notice.innerHTML = '<h2>Too many requests</h2><p>We have temporarily limited access to conversations to protect your data. Please wait a few minutes.</p>';
    document.body.append(notice);
    expect(api.errors()).toEqual([]);
    notice.setAttribute('role', 'dialog');
    expect(api.errors()).toEqual([expect.objectContaining({ blocking: true, recoverable: false, text: expect.stringContaining('Too many requests') })]);
    notice.querySelector('p')!.setAttribute('role', 'alert');
    expect(api.errors()).toHaveLength(1);
    notice.setAttribute('aria-hidden', 'true'); expect(api.errors()).toEqual([]);
    notice.querySelector('p')!.removeAttribute('role');
    notice.removeAttribute('aria-hidden'); notice.querySelector('p')!.textContent = 'An article about rate limits';
    expect(api.errors()).toEqual([]);
  });
});

describe('rendered temporary-chat state independent of language', () => {
  function toggle(label: string, checked: boolean) {
    const control = document.createElement('button');
    control.setAttribute('aria-label', label);
    control.innerHTML = `<svg style="opacity:${checked ? 0 : 1}"><use href="/cdn/assets/sprites-shell-anyhash.svg#chat-temp"></use></svg><svg aria-hidden="true" style="opacity:${checked ? 1 : 0}"><use href="/cdn/assets/sprites-shell-anyhash.svg#chat-temp-checked"></use></svg>`;
    document.body.append(control);
    return control;
  }
  function currentToggle(label: string, active: boolean) {
    const control = document.createElement('button');
    control.setAttribute('aria-label', label);
    const paths = [
      'M16.8525 7.06128C17.1968 6.93341 17.5801 7.10859 17.708 7.45288Z',
      'M2.29199 7.45288C2.41986 7.10859 2.80317 6.93341 3.14746 7.06128Z',
      'M11.957 7.40698C12.1557 7.09821 12.5671 7.00824 12.8756 7.20697Z'
    ];
    if (active) paths.push('M9.99902 2.25171C11.8772 2.25171 13.6066 2.88171 14.9531 3.93042Z');
    control.innerHTML = `<svg viewBox="0 0 20 20">${paths.map(d => `<path d="${d}"></path>`).join('')}</svg>`;
    document.body.append(control);
    return control;
  }
  it.each(['Temporären Chat ausschalten', '一時チャットをオフにする', 'Turn off temporary chat', ''])('reads the checked glyph with arbitrary label %s', label => {
    toggle(label, true);
    expect(api.temporaryChatReady()).toBe(true);
  });
  it.each(['beliebig', '任意', ''])('reads the current four-path active temporary-chat icon with arbitrary label %s', label => {
    currentToggle(label, true);
    expect(api.temporaryChatReady()).toBe(true);
  });
  it.each([[true, true], [false, false]])('reads the checked glyph behind the codex-icon- sprite prefix (checked %s)', (checked, active) => {
    // The sprite ids gained a `codex-icon-` prefix on 2026-11-02 (see the microphone anchor).
    const control = toggle('beliebig', checked);
    for (const use of control.querySelectorAll('use')) use.setAttribute('href', use.getAttribute('href')!.replace('#chat-temp', '#codex-icon-chat-temp'));
    expect(api.temporaryChatReady()).toBe(active);
  });
  it('does not take a checked glyph whose own <use> is hidden', () => {
    const control = toggle('beliebig', false);
    // The visible svg holds the checked glyph, but the <use> element itself is hidden.
    const svg = control.querySelector('svg')!;
    svg.innerHTML = '<use href="/cdn/assets/icons-anyhash.svg#codex-icon-chat-temp-checked" style="display:none"></use>';
    expect(api.temporaryChatReady()).toBe(false);
  });
  it('does not mistake the current three-path inactive temporary-chat icon for active mode', () => {
    currentToggle('Temporary chat', false);
    expect(api.temporaryChatReady()).toBe(false);
  });
  it('accepts the current Temporary Chat introduction wording', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.innerHTML = '<h2>Temporary chat</h2><p>This chat won\'t appear in history.</p><button>Continue</button>';
    document.body.append(dialog);
    const clicked = vi.fn();
    dialog.querySelector('button')!.addEventListener('click', clicked);
    api.confirmTemporaryChatIntroduction();
    expect(clicked).toHaveBeenCalledOnce();
  });
  /**
   * The same answer from the page's own state, for a layout that no longer draws the glyph.
   *
   * Measured on 2026-09-25 across both kinds of chat: React holds `entry.isTemporaryChat`, true
   * on `/c/<id>?temporary-chat=true` and false on an ordinary chat. `fiber.js` stamps that onto
   * the turn with the pathname it was observed on, so a stamp left behind by another route
   * cannot answer for this one — the same rule the running hint beside it follows.
   */
  it('accepts the state a mounted turn published, and only for this route', () => {
    const shell = document.createElement('main');
    shell.setAttribute('data-app-shell-main-surface', '');
    shell.innerHTML = '<div data-thread-find-target="conversation"><div data-turn-key="t-1"></div></div>';
    document.body.append(shell);
    const turn = shell.querySelector('[data-turn-key]')!;
    expect(api.temporaryChatReady(), 'an unstamped turn claimed the mode').toBe(false);

    turn.setAttribute('data-clf-temporary-chat', '/c/somewhere-else');
    expect(api.temporaryChatReady(), 'a stamp from another route answered for this one').toBe(false);

    turn.setAttribute('data-clf-temporary-chat', dom.window.location.pathname);
    expect(api.temporaryChatReady()).toBe(true);
  });

  it('does not mistake a hidden checked glyph, English wording or URL intent for active mode', () => {
    dom.reconfigure({ url: 'https://chatgpt.com/?temporary-chat=true' });
    toggle('Turn off temporary chat', false);
    expect(api.temporaryChatReady()).toBe(false);
  });
  it('rejects a hidden toolbar or a glyph quoted in assistant content', () => {
    const control = toggle('arbitrary', true);
    control.hidden = true;
    expect(api.temporaryChatReady()).toBe(false);
    control.hidden = false;
    const authored = document.createElement('div'); authored.setAttribute('data-message-author-role', 'assistant');
    document.body.append(authored); authored.append(control);
    expect(api.temporaryChatReady()).toBe(false);
  });
});


describe('locale-independent provider composer evidence', () => {
  it.each([['ja', '送信', '回答を停止'], ['ar', 'إرسال', 'إيقاف الإجابة']])('uses provider Send and Stop identities in %s', (language, sendLabel, stopLabel) => {
    document.documentElement.lang = language;
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    button.setAttribute('aria-label', sendLabel);
    button.textContent = sendLabel;
    expect(api.sendButton()).toBe(button);
    expect(api.generating()).toBe(false);
    button.dataset.testid = 'stop-button';
    button.id = 'composer-submit-button';
    button.setAttribute('aria-label', stopLabel);
    expect(api.sendButton()).toBeNull();
    expect(api.generating()).toBe(true);
    expect(api.stopGeneration(() => true)).toBe(true);
  });

  it.each([['ja', '音声入力'], ['ar', 'إملاء']])('anchors to the provider microphone glyph in %s', (language, label) => {
    document.documentElement.lang = language;
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    button.removeAttribute('data-testid'); button.setAttribute('aria-label', label);
    button.id = 'composer-submit-button';
    button.innerHTML = '<svg><use href="#microphone-regular-24"></use></svg>';
    const trailing = button.parentElement!;
    // The observed grid area survives even when no test id names its action row.
    trailing.removeAttribute('data-testid'); trailing.className = '[grid-area:trailing]';
    expect(api.composerActions()).toEqual({ host: trailing, before: button });
    expect(api.sendButton()).toBeNull();
    expect(api.generating()).toBe(false);
    expect(api.stopGeneration(() => true)).toBe(false);
  });

  it('anchors to the provider microphone in an empty composer without action-row markers', () => {
    // ChatGPT 2026-10-17 (German UI): no test ids and no trailing grid area anywhere in the
    // composer, the microphone glyph is microphone-light-*, and an empty composer shows Voice,
    // not Send. The app's composer control never appeared on such a page.
    document.documentElement.lang = 'de-DE';
    document.querySelector('form')!.innerHTML = '<div id="prompt-textarea" contenteditable="true"></div>' +
      '<div class="flex justify-end"><div><div><span><button type="button" aria-label="ChatGPT-Modell auswählen">5.6</button></span></div></div>' +
      '<div id="row"><div id="mic-wrap"><div><span><button type="button" aria-label="Diktieren"><svg><use href="/cdn/sprites.svg#microphone-light-20"></use></svg></button></span></div></div>' +
      '<div><button type="button" aria-label="Sprachchat starten"><svg><use href="/cdn/sprites.svg#voice-regular-20"></use></svg></button></div></div></div>';
    expect(api.sendButton()).toBeNull();
    expect(api.composerActions()).toEqual({ host: document.getElementById('row'), before: document.getElementById('mic-wrap') });
  });

  it.each(['microphone-light-20', 'codex-icon-microphone-light-20'])('anchors to the microphone whatever prefix the sprite carries (%s)', glyph => {
    // ChatGPT 2026-11-02 (German UI, logged in): the sprite ids gained a `codex-icon-` prefix
    // (`#codex-icon-microphone-light-20`, `#codex-icon-voice-regular-20`), so an empty composer
    // had no anchor again and the app's composer control never appeared until something was typed.
    document.documentElement.lang = 'de-DE';
    document.querySelector('form')!.innerHTML = '<div id="prompt-textarea" contenteditable="true"></div>' +
      '<div class="flex justify-end"><div><div><span><button type="button" aria-label="ChatGPT-Modell auswählen">5.6</button></span></div></div>' +
      `<div id="row"><div id="mic-wrap" class="flex shrink-0 items-center empty:hidden"><button type="button" aria-label="Diktieren"><svg><use href="/cdn/assets/icons-anyhash.svg#${glyph.replace('20', '16')}"></use></svg><svg><use href="/cdn/assets/icons-anyhash.svg#${glyph}"></use></svg></button></div>` +
      '<div><button type="button" aria-label="Sprachchat starten"><svg><use href="/cdn/assets/icons-anyhash.svg#codex-icon-voice-regular-20"></use></svg></button></div></div></div>';
    expect(api.sendButton()).toBeNull();
    expect(api.composerActions()).toEqual({ host: document.getElementById('row'), before: document.getElementById('mic-wrap') });
  });

  it('does not take a sprite that only ends like the microphone for it', () => {
    button.parentElement!.removeAttribute('data-testid');
    button.removeAttribute('data-testid'); button.removeAttribute('aria-label');
    button.innerHTML = '<svg><use href="#codex-icon-notmicrophone-light-20"></use></svg>';
    expect(api.composerActions()).toBeNull();
  });

  it('does not anchor to a microphone glyph in prose or outside the composer', () => {
    button.parentElement!.removeAttribute('data-testid');
    button.removeAttribute('data-testid'); button.removeAttribute('aria-label');
    button.innerHTML = '<svg><use href="#plus-regular-24"></use></svg>';
    const quote = document.createElement('section'); quote.setAttribute('data-testid', 'conversation-turn-1');
    quote.innerHTML = '<button><svg><use href="#microphone-regular-24"></use></svg></button>';
    document.body.prepend(quote);
    const outside = document.createElement('div');
    outside.innerHTML = '<button><svg><use href="#microphone-light-20"></use></svg></button>';
    document.body.append(outside);
    expect(api.composerActions()).toBeNull();
    expect(api.sendButton()).toBeNull();
    expect(api.generating()).toBe(false);
  });

  it.each(['画像.webp', 'صورة.webp'])('recognizes the provider attachment group independently of translated removal labels (%s)', name => {
    const group = document.createElement('div'); group.setAttribute('role', 'group'); group.setAttribute('aria-label', name);
    group.innerHTML = '<div data-default-action="true"><button type="button">開く</button></div><button aria-label="削除" type="button">×</button>';
    document.querySelector('form')!.append(group);
    expect(api.hasComposerAttachments()).toBe(true);
    group.querySelector('[data-default-action]')!.removeAttribute('data-default-action');
    expect(api.hasComposerAttachments()).toBe(false);
    group.firstElementChild!.setAttribute('data-default-action', 'true');
    group.append(group.lastElementChild!.cloneNode(true));
    expect(api.hasComposerAttachments()).toBe(false);
  });

  it.each(['画像を編集', '分享此图片'])('keeps a localized generated-output action beside a hidden duplicate tool row (%s)', actionLabel => {
    const section = document.createElement('section');
    section.setAttribute('data-testid', 'conversation-turn-output-action');
    section.setAttribute('data-turn', 'assistant');
    section.setAttribute('data-turn-id', 'output-action');
    const layout = document.createElement('div');
    const branch = document.createElement('div');
    const tool = document.createElement('span'); tool.className = 'tool-message'; tool.textContent = 'Called image tool';
    const disclosure = document.createElement('button'); disclosure.setAttribute('aria-label', 'Called image tool');
    const action = document.createElement('button'); action.setAttribute('aria-label', actionLabel);
    branch.append(tool, disclosure, action); layout.append(branch); section.append(layout); document.body.append(section);

    const turn = api.turns().find(item => item.id === 'output-action')!;
    const blocks = api.toolBlocks(turn);
    expect(blocks).toEqual([tool]);
    api.hideActivity(turn, blocks);
    expect(tool.getAttribute('data-clf-native-hidden')).toBe('1');
    expect(disclosure.getAttribute('data-clf-native-hidden')).toBe('1');
    expect(action.closest('[data-clf-native-hidden]')).toBeNull();
  });
});

// 2026-10-15: the diagnostics report says which of ChatGPT's controls the extension still finds,
// so a report after ChatGPT changed its page says what broke without a follow-up question.
describe('page checks for the diagnostics report', () => {
  type Checks = { composer: boolean; sendArea: boolean; modelMenu: boolean; plusMenu: boolean; language: string | null };
  const checks = () => (api as unknown as { pageChecks(): Checks }).pageChecks();

  it('finds the composer, its send area and the model menu on a normal page, and names the page language', () => {
    document.documentElement.lang = 'de-DE';
    const plus = document.createElement('button'); plus.id = 'composer-plus-btn'; document.querySelector('form')!.prepend(plus);
    expect(checks()).toEqual({ composer: true, sendArea: true, modelMenu: true, plusMenu: true, language: 'de-DE' });
    // Measured 2026-10-15: the current composer's + button has no id, only its navigation target.
    plus.removeAttribute('id'); plus.setAttribute('data-composer-navigation-target', 'add-context');
    expect(checks().plusMenu).toBe(true);
    plus.remove();
    expect(checks().plusMenu).toBe(false);
  });

  it('says what is missing when ChatGPT moved things, and reports no text from the page', () => {
    document.querySelector('form')!.remove();
    document.documentElement.lang = 'en <script>';
    expect(checks()).toEqual({ composer: false, sendArea: false, modelMenu: false, plusMenu: false, language: null });
  });
});

/**
 * #1792: ChatGPT turns a pasted URL into a rich-link preview and puts the preview's own <style> inside
 * the editor. Its CSS is part of `textContent` but not of the prompt, so an untouched prompt read as
 * changed: Compact & Resume never sent its handoff ("ChatGPT replaced the composer while inserting the
 * bootstrap"), and a lease on any prompt with a link was lost.
 */
describe('a rich-link preview inside the editor (#1792)', () => {
  const css = '@supports (display:grid){.link-card{display:grid}}@media (min-width:600px){.link-card{gap:8px}}';
  const enrich = () => {
    const card = document.createElement('span');
    card.className = 'link-card';
    const style = document.createElement('style');
    style.textContent = css;
    card.append(style);
    box.append(card);
  };

  it('reads the prompt without the preview stylesheet', () => {
    enrich();
    expect(box.textContent).toContain('@supports');
    expect(api.composerText()).toBe('Exact app prompt');
    expect(api.composerText(box)).toBe('Exact app prompt');
  });

  it('reads nothing from a stylesheet that is itself a direct child of the editor', () => {
    const style = document.createElement('style');
    style.textContent = css;
    box.append(style);
    expect(api.composerText(style)).toBe('');
    expect(api.composerText()).toBe('Exact app prompt');
  });

  it('keeps the lease on an untouched prompt when ChatGPT adds a preview', () => {
    const draft = api.captureComposerDraft('Exact app prompt');
    enrich();
    expect(draft.current()).toBe(true);
  });

  it('still notices a real edit next to a preview', () => {
    const draft = api.captureComposerDraft('Exact app prompt');
    enrich();
    box.append(document.createTextNode(' and more'));
    expect(draft.current()).toBe(false);
  });

  it('keeps literal style text that the prompt itself contains', () => {
    box.textContent = 'Explain <style> tags';
    expect(api.composerText()).toBe('Explain <style> tags');
  });

  it('sends a prompt whose link became a preview while Send waited', async () => {
    const sends = vi.fn(() => { box.textContent = ''; });
    button.addEventListener('click', sends);
    const sent = api.send({ acceptanceTimeoutMs: 1000, beforeSend: async () => { enrich(); return true; } });
    await vi.advanceTimersByTimeAsync(50);
    expect(await sent).toBe(true);
    expect(sends).toHaveBeenCalledTimes(1);
  });
});

describe('whether ChatGPT\'s sidebar lists a Project (#1759)', () => {
  const ours = 'g-p-11111111222233334444555555555555';
  const other = 'g-p-99999999888877776666555555555555';
  // The October 2026 sidebar: the Projects section holds the New project control and one row per
  // Project, collapsed or not, each naming its id (measured 2026-10-23).
  const sidebar = (rows: string[], { collapsed = 'false', create = true } = {}) => {
    const nav = document.createElement('nav');
    nav.innerHTML = `<div data-app-action-sidebar-section="" data-app-action-sidebar-section-collapsed="${collapsed}">
      ${create ? '<button data-app-action-sidebar-project-create="">New project</button>' : ''}
      <div role="list">${rows.map(id => `<div role="listitem"><div data-app-action-sidebar-project-id="${id}" data-app-action-sidebar-project-label="Work" data-app-action-sidebar-project-collapsed="true" role="button"></div></div>`).join('')}</div>
    </div><div data-app-action-sidebar-section="" data-app-action-sidebar-section-collapsed="false"><a href="/c/aaaa">A chat</a></div>`;
    document.body.prepend(nav);
  };

  it('says yes for a listed Project, collapsed rows included, and no for one it does not list', () => {
    sidebar([other, ours.toUpperCase()]);
    expect(api.sidebarListsProject(ours)).toBe(true);
    expect(api.sidebarListsProject('g-p-00000000000000000000000000000000')).toBe(false);
  });

  it('says no for an account whose open Projects section lists none', () => {
    sidebar([]);
    expect(api.sidebarListsProject(ours)).toBe(false);
  });

  it.each([
    ['the sidebar is closed', () => undefined],
    ['the Projects section is collapsed', () => sidebar([other], { collapsed: 'true' })],
    ['no section holds the New project control', () => sidebar([other], { create: false })]
  ])('cannot tell when %s', (_name, build) => {
    build();
    expect(api.sidebarListsProject(ours)).toBeNull();
  });
});
