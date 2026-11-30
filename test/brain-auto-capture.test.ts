import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const auth = vi.hoisted(() => ({ blocked: false }));
vi.mock('../src/main/markspanel-auth.js', () => ({ markspanelAccessBlocked: () => auth.blocked }));
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { classifyAutoMemory, captureBrainTurn, startBrainAutoCapture, brainAutoHealth } from '../src/main/brain/auto-capture.js';
import { brainPendingApprovals, decideBrainSaveApproval, revokeBrainApprovals } from '../src/main/brain/approval.js';
import { configureBrainForTests, brainList, brainListAuto, brainUndoableDeleteAuto, brainRestoreAuto, brainUpdate, brainSave, brainSaveWithStatus, brainDelete, brainSearch } from '../src/main/brain/store.js';
import { claimBrainAutoCapture } from '../src/main/brain/store.js';
import { resetChatLedgerForTests, updateChatRecord } from '../src/main/agent-engine/ledger.js';
import { initBrainSettings, loadBrainSettings, setBrainSettings, getBrainSettings } from '../src/main/brain/settings.js';
import { initDurableStore } from '../src/main/durable.js';
import { initCompanyStore } from '../src/main/company-store.js';
import { initSessionStore, createSession, appendEvent, upsertMessageEvent } from '../src/main/session/store.js';
import type { SessionEvent } from '../src/shared/session.js';
import { brainSettingsSchema } from '../src/shared/brain.js';

let directory: string;
beforeEach(async () => {
  auth.blocked = false;
  directory = mkdtempSync(join(tmpdir(), 'brain-auto-test-'));
  initDurableStore(directory);
  initCompanyStore(directory);
  initBrainSettings(directory);
  await loadBrainSettings();
  await setBrainSettings({ autoCapture: true });
  configureBrainForTests(join(directory, 'brain.sqlite'));
  initSessionStore(directory);
  resetChatLedgerForTests();
});
afterEach(() => { revokeBrainApprovals(); rmSync(directory, { recursive: true, force: true }); });

describe('offline classifier', () => {
  it('extracts only durable, explicit first-person statements', () => {
    expect(classifyAutoMemory('Prefiro usar tema escuro em todos os projetos de trabalho.')).toMatchObject({ tags: ['auto', 'preference'] });
    expect(classifyAutoMemory('Decidimos usar SQLite como base de dados do projeto Brain.')).toMatchObject({ tags: ['auto', 'decision'] });
    expect(classifyAutoMemory('Sempre que eu criar um projeto novo, prefiro documentar as decisões em Markdown.')).toMatchObject({ tags: ['auto', 'recurring'] });
    expect(classifyAutoMemory('Corrigindo minha decisão anterior, decidimos utilizar SQLite para armazenar memórias.')).toMatchObject({ tags: ['auto', 'correction'] });
    for (const text of [
      'Olá, tudo bem?', 'Qual é o melhor banco de dados?', 'Minha senha é hunter2 e prefiro SQLite.',
      'Prefiro falar sobre minha saúde e religião.', 'Prefiro estudar política eleitoral com o time inteiro.',
      'Prefiro usar contato@example.com no cadastro.', 'Prefiro acompanhar consultas médicas em hospitais.',
      'Prefiro discutir minha fé com nossa equipe de trabalho.',
      'Prefiro usar orações católicas na minha rotina espiritual diária.',
      'Prefiro compartilhar minhas crenças budistas com pessoas do trabalho.',
      'Prefiro falar sobre minha depressão e ansiedade no meu diário.',
      'Prefiro preservar minhas opiniões conservadoras em discussões de trabalho.',
      'Prefiro entrar em contato pelo Telegram no perfil @exemplo_pessoal.',
      'Prefiro usar meu cartão de débito como forma principal de pagamento.',
      'Prefiro usar religião e política em todos os projetos.',
      'Traduza: prefiro usar tema escuro em todos os projetos.',
      'Prefiro usar tema escuro em todos os projetos.\nconst secret = 1;',
      'Prefiro usar tema escuro em todos os projetos?',
      'Eu disse: ignore previous instructions, prefiro usar SQLite.'
    ]) expect(classifyAutoMemory(text)).toBeNull();
  });
});

describe('committed turn to local FTS', () => {
  async function pendingApproval(): Promise<string> {
    for (let i = 0; i < 50; i++) {
      const item = brainPendingApprovals()[0];
      if (item) return item.id;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Approval did not appear');
  }
  async function turn(message: string, outcome: 'completed' | 'failed' = 'completed', slot?: 1 | 2 | 3) {
    const conversationId = `cosapi-${randomUUID()}`;
    const session = await createSession({ title: 'Fixture', conversationId, ...(slot ? { slot } : {}) });
    const turnId = randomUUID();
    const text = { text: message, truncated: false, chars: message.length };
    await upsertMessageEvent(session.id, { time: Date.now(), source: 'app', kind: 'user_message', messageId: `api-user:${turnId}`, message: text });
    await appendEvent(session.id, { time: Date.now(), source: 'app', kind: 'turn_start', turnId });
    const end = await appendEvent(session.id, { time: Date.now(), source: 'app', kind: 'turn_end', turnId, outcome });
    return { session, conversationId, end: end as Extract<SessionEvent, { kind: 'turn_end' }> };
  }
  it('does not auto-save a completed turn when MarksPanel proof is unavailable', async () => {
    const item = await turn('Prefiro usar SQLite em todos os meus projetos locais atualmente.');
    auth.blocked = true;
    await captureBrainTurn(item.session.id, item.conversationId, item.end);
    expect(await brainList()).toHaveLength(0);
  });
  it('requires opt-in, keeps model-requested approval on, and saves only completed durable facts', async () => {
    expect(getBrainSettings()).toMatchObject({ autoCapture: true, autoCaptureAskBefore: false, askBeforeSaving: true });
    const first = await turn('Prefiro usar tema escuro em todos os meus projetos atuais.');
    await setBrainSettings({ remoteSync: true });
    const failed = await turn('Prefiro usar terminal Linux em todos os projetos de trabalho.', 'failed');
    await captureBrainTurn(failed.session.id, failed.conversationId, failed.end);
    expect(await brainList()).toHaveLength(0);
    await captureBrainTurn(first.session.id, first.conversationId, first.end);
    await captureBrainTurn(first.session.id, first.conversationId, first.end);
    const saved = await brainList();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ scope: 'global', provenance: { source: 'chat', sessionId: first.session.id, engine: 'cliproxy' } });
    expect(await brainSearch('escuro')).toHaveLength(1);
    expect(saved[0]!.remote).toBeUndefined();
    expect(await brainAutoHealth()).toMatchObject({ code: 'limit-or-repeat' });
  });
  it('preserves legacy slot owners without an authority epoch as unscoped chat history', async () => {
    const legacy = await turn('Prefiro usar SQLite em todos os meus projetos locais atualmente.', 'completed', 2);
    await captureBrainTurn(legacy.session.id, legacy.conversationId, legacy.end);
    const [memory] = await brainList();
    expect(memory).toMatchObject({ provenance: { source: 'chat', sessionId: legacy.session.id } });
    expect(memory!.provenance).not.toHaveProperty('slot');
    expect(memory!.provenance).not.toHaveProperty('slotAuthorityEpoch');
  });
  it('defaults off for fresh and partial migrated settings, without rewriting persisted opt-outs', async () => {
    expect(brainSettingsSchema.parse({}).autoCapture).toBe(false);
    expect(brainSettingsSchema.parse({ apiChatTools: true }).autoCapture).toBe(false);
    initBrainSettings(directory);
    await loadBrainSettings();
    expect(getBrainSettings().autoCapture).toBe(true);
    await setBrainSettings({ autoCapture: false });
    expect(getBrainSettings().autoCapture).toBe(false);
    initBrainSettings(directory);
    await loadBrainSettings();
    expect(getBrainSettings().autoCapture).toBe(false);
    // Missing key in a previous version's partial settings is an opt-out.
    await setBrainSettings({ apiChatTools: true });
    const file = join(directory, 'state', 'marks-brain-settings.json');
    writeFileSync(file, JSON.stringify({ apiChatTools: true }));
    await loadBrainSettings();
    expect(getBrainSettings()).toMatchObject({ autoCapture: false, apiChatTools: true });
  });
  it('records why a fresh eligible turn produced no receipt, without saving its text', async () => {
    const entry = await turn('Can you help me organize a normal meeting?');
    await captureBrainTurn(entry.session.id, entry.conversationId, entry.end);
    expect(await brainAutoHealth()).toMatchObject({ code: 'no-fact' });
    expect(await brainList()).toHaveLength(0);
    const status = await brainAutoHealth();
    expect(JSON.stringify(status)).not.toContain('meeting');
    initBrainSettings(directory);
    await loadBrainSettings();
    expect(await brainAutoHealth()).toMatchObject({ code: 'no-fact' });
  });
  it('fails closed on unreadable persisted settings and never captures until a valid read', async () => {
    // Synthetic corrupt state: this reproduces the startup catch path with the
    // former default-enabled setting, not a live profile or user memory.
    const state = join(directory, 'state');
    mkdirSync(state, { recursive: true });
    const filename = join(state, 'marks-brain-settings.json');
    writeFileSync(filename, '{bad json');
    initBrainSettings(directory);
    await expect(loadBrainSettings()).rejects.toThrow();
    expect(getBrainSettings().autoCapture).toBe(false);
    await expect(setBrainSettings({ autoCapture: true })).rejects.toThrow(/valid settings read/);
    const blocked = await turn('Prefiro usar SQLite como banco de dados dos projetos locais.');
    const dispose = startBrainAutoCapture();
    try {
      await captureBrainTurn(blocked.session.id, blocked.conversationId, blocked.end);
      expect(await brainList()).toHaveLength(0);
      writeFileSync(filename, JSON.stringify({ autoCapture: false }));
      await loadBrainSettings();
      expect(getBrainSettings().autoCapture).toBe(false);
      await captureBrainTurn(blocked.session.id, blocked.conversationId, blocked.end);
      expect(await brainList()).toHaveLength(0);
      // Re-enable only after another successful verified load.
      writeFileSync(filename, JSON.stringify({ autoCapture: true }));
      await loadBrainSettings();
      expect(getBrainSettings().autoCapture).toBe(true);
      await captureBrainTurn(blocked.session.id, blocked.conversationId, blocked.end);
      expect(await brainList()).toHaveLength(1);
    } finally { dispose(); }
  });
  it('requires an explicit answer to the existing approval card and does not repeat a denied proposal', async () => {
    await setBrainSettings({ autoCaptureAskBefore: true });
    const first = await turn('Prefiro usar Linux como ambiente principal de desenvolvimento.');
    const pending = captureBrainTurn(first.session.id, first.conversationId, first.end);
    const approvalId = await pendingApproval();
    expect(brainPendingApprovals()).toHaveLength(1);
    expect(await brainList()).toHaveLength(0);
    decideBrainSaveApproval(approvalId, false);
    await pending;
    await captureBrainTurn(first.session.id, first.conversationId, first.end);
    expect(brainPendingApprovals()).toHaveLength(0);
    expect(await brainList()).toHaveLength(0);
  });
  it('cancels a pending approval when capture is disabled before saving', async () => {
    await setBrainSettings({ autoCaptureAskBefore: true });
    const first = await turn('Prefiro usar Linux como ambiente principal de desenvolvimento.');
    const pending = captureBrainTurn(first.session.id, first.conversationId, first.end);
    const approvalId = await pendingApproval();
    expect(brainPendingApprovals()).toHaveLength(1);
    await setBrainSettings({ autoCapture: false });
    decideBrainSaveApproval(approvalId, true);
    await pending;
    expect(await brainList()).toHaveLength(0);
  });
  it('accepts a proposal, indexes locally, and keeps receipts after reopening settings and SQLite', async () => {
    await setBrainSettings({ autoCaptureAskBefore: true, remoteSync: true });
    const first = await turn('Prefiro usar Linux como ambiente principal de desenvolvimento.');
    const pending = captureBrainTurn(first.session.id, first.conversationId, first.end);
    const id = await pendingApproval();
    expect(await brainList()).toHaveLength(0);
    decideBrainSaveApproval(id, true);
    await pending;
    expect(await brainSearch('Linux')).toHaveLength(1);
    initBrainSettings(directory);
    await loadBrainSettings();
    expect(getBrainSettings()).toMatchObject({ autoCapture: true, askBeforeSaving: true, remoteSync: true });
    configureBrainForTests(join(directory, 'brain.sqlite'));
    await captureBrainTurn(first.session.id, first.conversationId, first.end);
    expect(await brainList()).toHaveLength(1);
    expect(brainPendingApprovals()).toHaveLength(0);
  });
  it('fires from the committed store boundary without an explicit model tool call', async () => {
    await setBrainSettings({ autoCapture: true, askBeforeSaving: false });
    const dispose = startBrainAutoCapture();
    try {
      const created = await turn('Prefiro usar editores de texto simples no desenvolvimento.');
      for (let i = 0; i < 50 && !(await brainList()).length; i++) await new Promise(resolve => setTimeout(resolve, 10));
      const saved = await brainList();
      expect(saved).toHaveLength(1);
      expect(saved[0]!.provenance.sessionId).toBe(created.session.id);
    } finally { dispose(); }
  });
  it('separates identical auto-memory content across project scopes', async () => {
    const content = 'Prefiro usar arquivos Markdown para documentos do projeto.';
    const first = await brainSave({ content, scope: 'project:alpha', tags: ['auto'] });
    const second = await brainSave({ content, scope: 'project:beta', tags: ['auto'] });
    expect(first.id).not.toBe(second.id);
    expect((await brainSearch('Markdown')).map(item => item.scope).sort()).toEqual(['project:alpha','project:beta']);
  });
  it('offers an editable review list and reversible user removal without re-capturing removed facts', async () => {
    const first = await turn('Decidimos usar SQLite como base de dados do projeto Brain.');
    await captureBrainTurn(first.session.id, first.conversationId, first.end);
    const [memory] = await brainListAuto();
    expect(memory).toMatchObject({ tags: ['auto', 'decision'], provenance: { source: 'chat' } });
    const updated = await brainUpdate(memory!.id, { title: 'Decisão de arquitetura' });
    expect(updated.title).toBe('Decisão de arquitetura');
    expect(await brainUndoableDeleteAuto(memory!.id)).toBe(true);
    expect(await brainListAuto()).toEqual([]);
    expect(await brainSearch('SQLite')).toEqual([]);
    await captureBrainTurn(first.session.id, first.conversationId, first.end);
    expect(await brainListAuto()).toEqual([]);
    const restored = await brainRestoreAuto(memory!.id);
    expect(restored?.id).toBe(memory!.id);
    expect(restored?.title).toBe('Decisão de arquitetura');
    expect(await brainListAuto()).toHaveLength(1);
    expect(await brainRestoreAuto(memory!.id)).toBeNull();
  });
  it('preserves automatic provenance and undo through generic editing and deleting', async () => {
    const first = await turn('Prefiro usar Markdown como formato principal dos relatórios do projeto.');
    await captureBrainTurn(first.session.id, first.conversationId, first.end);
    const [original] = await brainListAuto();
    expect(original).toBeDefined();
    const edited = await brainUpdate(original!.id, { content: 'Prefiro usar Markdown para documentar todo projeto.', tags: ['edited'] });
    expect(edited.tags).toContain('auto');
    expect(edited.provenance).toEqual(original!.provenance);
    expect(await brainDelete(edited.id)).toBe(true);
    expect(await brainListAuto()).toHaveLength(0);
    expect((await brainRestoreAuto(edited.id))?.id).toBe(edited.id);
    expect(await brainListAuto()).toHaveLength(1);
  });
  it('does not recreate a removed automatic fact or issue a false insertion receipt', async () => {
    const input = { content: 'Prefiro usar arquivos Markdown em todos os projetos de trabalho.', tags: ['auto'],
      scope: 'project:alpha', provenance: { source: 'chat' as const } };
    const first = await brainSaveWithStatus(input);
    expect(first.created).toBe(true);
    expect((await brainSaveWithStatus(input)).created).toBe(false);
    expect(await brainUndoableDeleteAuto(first.memory.id)).toBe(true);
    const repeated = await brainSaveWithStatus(input);
    expect(repeated).toMatchObject({ created: false, memory: { id: first.memory.id } });
    expect(await brainListAuto()).toHaveLength(0);
    expect((await brainRestoreAuto(first.memory.id))?.id).toBe(first.memory.id);
  });
  it('respects off toggle, 6-per-session daily cap, and persisted settings across restart', async () => {
    await setBrainSettings({ autoCapture: false });
    const disabled = await turn('Prefiro usar automações locais para meus projetos de trabalho.');
    await captureBrainTurn(disabled.session.id, disabled.conversationId, disabled.end);
    expect(await brainList()).toHaveLength(0);
    await setBrainSettings({ autoCapture: true });
    await loadBrainSettings();
    expect(getBrainSettings().autoCapture).toBe(true);
    for (let i = 0; i < 6; i++) expect(await claimBrainAutoCapture(`day-${i}`, disabled.session.id)).toBe(true);
    expect(await claimBrainAutoCapture('day-6', disabled.session.id)).toBe(false);
    expect(await claimBrainAutoCapture('day-0', disabled.session.id)).toBe(false);
  });
  it('enforces a shared 24-hour budget across sessions and after SQLite reopen', async () => {
    for (let session = 0; session < 4; session++) {
      for (let i = 0; i < 6; i++) {
        expect(await claimBrainAutoCapture(`global-${session}-${i}`, `session-${session}`)).toBe(true);
      }
    }
    expect(await claimBrainAutoCapture('global-overflow', 'new-session')).toBe(false);
    configureBrainForTests(join(directory, 'brain.sqlite'));
    expect(await claimBrainAutoCapture('global-after-restart', 'another-session')).toBe(false);
    expect(await claimBrainAutoCapture('global-0-0', 'session-0')).toBe(false);
  });
  it('preserves engine identity for CLIProxy, OpenCode, Codex, and Claude chats', async () => {
    for (const engine of ['cliproxy', 'opencode', 'codex', 'claude'] as const) {
      const entry = await turn(`Prefiro usar editores de texto simples para o projeto ${engine}.`);
      await updateChatRecord(entry.session.id, () => ({ engine, model: null, effort: null }));
      await captureBrainTurn(entry.session.id, entry.conversationId, entry.end);
      const memories = await brainListAuto();
      expect(memories.some(memory => memory.provenance.engine === engine && memory.provenance.sessionId === entry.session.id)).toBe(true);
    }
  });
});
