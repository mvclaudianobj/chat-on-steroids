import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expectPrivateMode } from './helpers.js';
import { configureBrainForTests, brainSave, brainSearch, brainUpdate, brainDelete, brainList, brainStatus, brainDoctor,
  brainAgentScope, brainSaveAgent, brainSaveAgentWithStatus, brainSearchAgent, brainListAgent,
  brainUndoableDeleteAuto, brainUndoAgentSupersede } from '../src/main/brain/store.js';

const folders: string[] = [];
function fixture(): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'marks-brain-test-'));
  folders.push(folder);
  const file = path.join(folder, 'brain.sqlite');
  configureBrainForTests(file);
  return file;
}
afterEach(() => {
  configureBrainForTests(path.join(tmpdir(), 'marks-brain-unused.sqlite'));
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('H1a local Brain store', () => {
  it('isolates equal agent facts by stable scope, and rejects ambiguous identities', async () => {
    const file = fixture();
    expect(brainAgentScope(' Marks1 ')).toBe('agent:marks1');
    expect(() => brainAgentScope('marks1/../../marks2')).toThrow();
    const first = await brainSaveAgent('marks1','profile','Works on the Brain capture subsystem');
    const second = await brainSaveAgent('marks2','profile','Works on the Brain capture subsystem');
    expect(first.id).not.toBe(second.id);
    expect((await brainSearchAgent('marks1','capture')).map(row => row.id)).toEqual([first.id]);
    expect((await brainSearchAgent('marks2','capture')).map(row => row.id)).toEqual([second.id]);
    expect((await brainListAgent('marks1')).map(row => row.scope)).toEqual(['agent:marks1']);
    expect(await brainSearch('capture')).toEqual([]);
    configureBrainForTests(file);
    expect((await brainSearchAgent('marks2','capture')).map(row => row.id)).toEqual([second.id]);
  });
  it('isolates model-facing agent memories by exact slot incarnation while leaving the explicit list global', async () => {
    fixture();
    const slotOne = await brainSaveAgent('marks1', 'decision', 'BluePex course decision belongs to slot one', {
      sessionId: 'session-one', slot: 1, slotAuthorityEpoch: 'epoch-one'
    });
    const slotTwo = await brainSaveAgent('marks1', 'decision', 'BluePex course decision belongs to slot one', {
      sessionId: 'session-two', slot: 2, slotAuthorityEpoch: 'epoch-two'
    });
    expect(slotTwo.id).not.toBe(slotOne.id);
    expect((await brainSearchAgent('marks1', 'BluePex course', 6, { chatIdentity: { slot: 2, slotAuthorityEpoch: 'epoch-two' } }))
      .map(row => row.id)).toEqual([slotTwo.id]);
    expect((await brainListAgent('marks1', { chatIdentity: { slot: 1, slotAuthorityEpoch: 'epoch-one' } }))
      .map(row => row.id)).toEqual([slotOne.id]);
    expect(await brainSearchAgent('marks1', 'BluePex course', 6, { chatIdentity: null })).toEqual([]);
    expect((await brainSearchAgent('marks1', 'BluePex course', 6, { chatIdentity: { slot: 2, slotAuthorityEpoch: 'epoch-two' }, includeHistory: true }))
      .map(row => row.id)).toEqual(expect.arrayContaining([slotOne.id, slotTwo.id]));
    expect(await brainListAgent('marks1')).toHaveLength(2);
    await expect(brainSaveAgent('marks1', 'decision', 'Replacement from another slot', {
      slot: 2, slotAuthorityEpoch: 'epoch-two', supersedes: slotOne.id
    })).rejects.toThrow(/another slot incarnation/);
  });
  it('atomically supersedes an agent handoff and allows exact undo across restarts', async () => {
    const file = fixture();
    const original = await brainSaveAgent('marks1','next-step','Investigate automatic Brain receipts');
    const replacement = await brainSaveAgent('marks1','next-step','Verify Brain receipt recovery and privacy', { supersedes: original.id });
    expect(replacement.tags).toContain(`supersedes:${original.id}`);
    expect((await brainListAgent('marks1')).map(row => row.id)).toEqual([replacement.id]);
    await expect(brainSaveAgent('marks2','next-step','Cannot replace another agent', {supersedes: replacement.id})).rejects.toThrow();
    expect((await brainListAgent('marks1')).map(row => row.id)).toEqual([replacement.id]);
    configureBrainForTests(file);
    expect(await brainUndoAgentSupersede('marks2',replacement.id)).toBe(false);
    expect(await brainUndoAgentSupersede('marks1',replacement.id)).toBe(true);
    expect((await brainListAgent('marks1')).map(row => row.id)).toEqual([original.id]);
    expect(await brainUndoAgentSupersede('marks1',replacement.id)).toBe(false);
  });
  it('enforces the agent limit without consuming another employee quota', async () => {
    fixture();
    for (let i = 0; i < 100; i++) await brainSaveAgent('marks1', 'decision', `Decision number ${i}: keep versioned changes locally`);
    await expect(brainSaveAgent('marks1','decision','Another decision after the limit')).rejects.toThrow(/limit/);
    expect(await brainListAgent('marks1')).toHaveLength(100);
    expect(await brainListAgent('marks2')).toEqual([]);
    expect((await brainSaveAgent('marks2','decision','Independent decision at next sprint')).scope).toBe('agent:marks2');
  });
  it('does not silently resurrect an employee auto-memory removed by the user', async () => {
    fixture();
    const first = await brainSaveAgentWithStatus('marks1','profile','Prefiro manter todas as mudanças locais.',
      { automatic: true, sessionId: 'local-session', conversationId: 'chat-one' });
    expect(first.created).toBe(true);
    expect(await brainUndoableDeleteAuto(first.memory.id)).toBe(true);
    const again = await brainSaveAgentWithStatus('marks1','profile','Prefiro manter todas as mudanças locais.',
      { automatic: true, sessionId: 'local-session', conversationId: 'chat-two' });
    expect(again).toMatchObject({ created: false, memory: { id: first.memory.id } });
    expect(await brainListAgent('marks1')).toEqual([]);
  });
  it('refuses a serialized write after MarksPanel proof is revoked, without inserting local memory', async () => {
    fixture();
    let blocked = false;
    const assertAuthorized = () => { if (blocked) throw Error('MarksPanel blocked'); };
    blocked = true;
    await expect(brainSave({ content: 'Do not persist during revoked session' }, assertAuthorized)).rejects.toThrow(/MarksPanel blocked/);
    expect(await brainList()).toEqual([]);
  });
  it('creates a private database, deduplicates and searches accented text', async () => {
    const file = fixture();
    const first = await brainSave({ content: 'Discussão técnica sobre integração e memória', tags: ['Projeto'] });
    const again = await brainSave({ content: '  DISCUSSÃO  técnica sobre integração e memória  ' });
    expect(again.id).toBe(first.id);
    expectPrivateMode(statSync(file), 0o600);
    expect((await brainSearch('integracao')).map(x => x.id)).toContain(first.id);
    expect((await brainStatus()).count).toBe(1);
    expect(await brainDoctor()).toEqual({ available: true, quickCheck: true, fts: true });
  });

  it('scopes model-facing chat recall to one exact slot incarnation while preserving explicit shared memories', async () => {
    fixture();
    const slotOne = await brainSave({ content: 'BluePex course notes are private to slot one', provenance: {
      source: 'chat', sessionId: 'session-one', slot: 1, slotAuthorityEpoch: 'epoch-one'
    } });
    const slotTwo = await brainSave({ content: 'BluePex course notes are private to slot two', provenance: {
      source: 'chat', sessionId: 'session-two', slot: 2, slotAuthorityEpoch: 'epoch-two'
    } });
    const shared = await brainSave({ content: 'BluePex course uses a shared account', provenance: { source: 'user' } });

    expect((await brainSearch('BluePex course', 6, { chatIdentity: { slot: 2, slotAuthorityEpoch: 'epoch-two' } }))
      .map(row => row.id)).toEqual(expect.arrayContaining([slotTwo.id, shared.id]));
    expect((await brainSearch('BluePex course', 6, { chatIdentity: { slot: 2, slotAuthorityEpoch: 'epoch-two' } }))
      .map(row => row.id)).not.toContain(slotOne.id);
    expect((await brainSearch('BluePex course', 6, { chatIdentity: null })).map(row => row.id)).toEqual([shared.id]);
    // The explicit user Brain panel keeps its intentional cross-chat search behavior.
    expect((await brainSearch('BluePex course')).map(row => row.id)).toEqual(expect.arrayContaining([slotOne.id, slotTwo.id, shared.id]));
  });

  it('updates and soft-deletes memories without showing deleted content in search', async () => {
    fixture();
    const initial = await brainSave({ content: 'An old description' });
    await brainUpdate(initial.id, { content: 'An updated description' });
    expect((await brainSearch('updated')).length).toBe(1);
    expect(await brainDelete(initial.id)).toBe(true);
    expect(await brainList()).toEqual([]);
    expect(await brainSearch('updated')).toEqual([]);
  });

  it('redacts credential-shaped data before persistence', async () => {
    fixture();
    const item = await brainSave({ content: `Token ghp_${'A'.repeat(40)} must never appear` });
    expect(item.content).toContain('[redacted]');
    expect(item.content).not.toContain('ghp_');
    expect((await brainList())[0]?.content).not.toContain('ghp_');
  });

  it('rejects overlong content without writing anything', async () => {
    fixture();
    await expect(brainSave({ content: 'x'.repeat(4001) })).rejects.toThrow();
    expect(await brainList()).toEqual([]);
  });

  it('fails closed on damaged existing database without replacing the bytes', async () => {
    const file = fixture();
    const original = Buffer.from('not a SQLite database');
    writeFileSync(file, original); chmodSync(file, 0o600);
    expect(await brainStatus()).toMatchObject({ available: false });
    await expect(brainSave({ content: 'Must not recover by overwriting' })).rejects.toThrow();
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(file)).toEqual(original);
  });
});
