import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  appDraftFingerprints, lineFoldDraftText, loadAppDraftFingerprints, noteHandoutTyped, normalizeDraftText, recordAppDraft, rememberHandout,
  resetAppDraftFingerprintsForTests
} from '../src/main/app-draft-fingerprints.js';

const sha = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

describe('main-owned app draft fingerprints', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'app-draft-fp-'));
    resetDurableForTests();
    initDurableStore(dir);
    resetAppDraftFingerprintsForTests();
  });
  afterEach(async () => {
    resetDurableForTests();
    await rm(dir, { recursive: true, force: true });
  });

  it('records hashes and lengths only, in the same form the page computes', async () => {
    const text = 'Secret opening line\r\nsecond line with words';
    recordAppDraft('session:marks3-test-session-0001', text, 'g-p-11111111222233334444555555555555');
    const [row] = appDraftFingerprints();
    const exact = normalizeDraftText(text);
    expect(row).toMatchObject({
      scope: 'session:marks3-test-session-0001', hash: sha(exact), length: exact.length,
      lhash: sha(lineFoldDraftText(exact)), llen: lineFoldDraftText(exact).length,
      project: 'g-p-11111111222233334444555555555555'
    });
    await flushDurable();
    const stored = await readFile(path.join(dir, 'state', 'app-draft-fingerprints.json'), 'utf8');
    expect(stored).not.toContain('Secret opening');
    expect(stored).not.toContain('second line');
  });

  it('refuses invalid scopes, empty and oversized text, and ignores a malformed project', () => {
    recordAppDraft('not-a-scope', 'x');
    recordAppDraft('session:marks3-test-session-0001', '');
    recordAppDraft('session:marks3-test-session-0001', 'y'.repeat(120_001));
    expect(appDraftFingerprints()).toEqual([]);
    recordAppDraft('ticket:command-1234', 'text', 'not-a-project');
    expect(appDraftFingerprints()[0]).not.toHaveProperty('project');
  });

  it('records only a reported typing, with only the mention the page proved it inserted', () => {
    rememberHandout('worker-command-0001', 'ticket:worker-command-0001', 'opening', 'g-p-11111111222233334444555555555555');
    // Never anticipated: a handout alone records nothing.
    expect(appDraftFingerprints()).toEqual([]);
    expect(noteHandoutTyped('unknown-handout-01', null, null, [])).toBe(false);
    // A mention that is not this app's own name, or another Project than the handout's, is refused.
    expect(noteHandoutTyped('worker-command-0001', 'g-p-11111111222233334444555555555555', 'Chat Marks Core (x)', ['Chat Marks Core (marcos)'])).toBe(false);
    expect(noteHandoutTyped('worker-command-0001', 'g-p-99999999888877776666555555555555', null, [])).toBe(false);
    expect(appDraftFingerprints()).toEqual([]);
    expect(noteHandoutTyped('worker-command-0001', 'g-p-11111111222233334444555555555555', 'Chat Marks Core (marcos)', ['Chat Marks Core (marcos)'])).toBe(true);
    const hashes = appDraftFingerprints().map(row => row.hash);
    expect(hashes).toEqual(expect.arrayContaining([sha(normalizeDraftText('opening')), sha(normalizeDraftText('opening Chat Marks Core (marcos)'))]));
    expect(hashes).not.toContain(sha(normalizeDraftText('opening\nChat Marks Core (marcos)')));
    expect(appDraftFingerprints().every(row => row.project === 'g-p-11111111222233334444555555555555')).toBe(true);
  });

  it('deduplicates the same text and survives a restart', async () => {
    recordAppDraft('session:marks3-test-session-0001', 'same text');
    recordAppDraft('session:marks3-test-session-0001', 'same text');
    expect(appDraftFingerprints()).toHaveLength(1);
    await flushDurable();
    resetAppDraftFingerprintsForTests();
    expect(appDraftFingerprints()).toEqual([]);
    await loadAppDraftFingerprints();
    expect(appDraftFingerprints()).toHaveLength(1);
  });
  it('records a conversation-specific typed handout and refuses a substituted route', () => {
    const chat = '6af8a098-4a74-83e9-8886-26e60054df2f';
    rememberHandout('command-route-0001', 'ticket:command-route-0001', 'app text', null, chat);
    expect(noteHandoutTyped('command-route-0001', null, null, [], 'another-chat-0001')).toBe(false);
    expect(appDraftFingerprints()).toHaveLength(0);
    expect(noteHandoutTyped('command-route-0001', null, null, [], chat)).toBe(true);
    expect(appDraftFingerprints()).toMatchObject([{ conversation: chat }]);
    rememberHandout('command-route-0002', 'ticket:command-route-0002', 'app text');
    expect(noteHandoutTyped('command-route-0002', null, null, [], chat)).toBe(false);
  });
});
