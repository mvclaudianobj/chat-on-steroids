import { afterEach, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDurableStore, readDurable, resetDurableForTests } from '../src/main/durable.js';
import { getMixedMode, resetMixedModeForTests, setMixedMode } from '../src/main/mixed-mode/store.js';
import { mixedChatSchema, mixedStepSchema, mixedStoreSchema, type MixedModeChat } from '../src/shared/mixed-mode.js';

let dir = '';
const chat = (engine: 'codex' | 'claude' = 'codex'): MixedModeChat => ({ enabled: false, steps: [{ id: '00000000-0000-4000-8000-000000000001', engine, route: 'direct', model: 'model-a', effort: null, approval: 'ask', limits: { maxTurnsPerHour: 8, maxTokensPerDay: null } }] });
const step = (engine: string, route?: string) => ({ id: '00000000-0000-4000-8000-000000000001', engine, ...(route ? { route } : {}), model: 'model-a', effort: null, approval: 'ask', limits: { maxTurnsPerHour: null, maxTokensPerDay: null } });
async function setup(): Promise<void> { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mixed-mode-')); initDurableStore(dir); resetMixedModeForTests(); }

afterEach(async () => { resetMixedModeForTests(); resetDurableForTests(); if (dir) await fs.rm(dir, { recursive: true, force: true }); dir = ''; });

it('defaults to no stored opt-in for an unseen chat', async () => { await setup(); await expect(getMixedMode('cosapi-one')).resolves.toBeNull(); });

it('rejects unknown keys and invalid engine or bounds instead of normalizing them', () => {
  expect(mixedChatSchema.safeParse({ ...chat(), enabled: true, extra: true }).success).toBe(false);
  expect(mixedChatSchema.safeParse({ enabled: false, steps: [{ ...chat().steps[0], engine: 'future-engine' }] }).success).toBe(false);
  expect(mixedChatSchema.safeParse({ enabled: false, steps: [{ ...chat().steps[0], limits: { maxTurnsPerHour: 0, maxTokensPerDay: null } }] }).success).toBe(false);
  expect(mixedStoreSchema.safeParse({ 'cosapi-one': chat(), foreign: { nonsense: true } }).success).toBe(false);
});

it('accepts route variants only for Codex and Claude Code, and rejects every other engine-route pair', () => {
  for (const engine of ['codex', 'claude']) {
    expect(mixedStepSchema.safeParse(step(engine)).success, `${engine} without explicit route`).toBe(true);
    for (const route of ['direct', 'router']) expect(mixedStepSchema.safeParse(step(engine, route)).success, `${engine}/${route}`).toBe(true);
  }
  for (const engine of ['cliproxy', 'opencode', 'markscode']) {
    expect(mixedStepSchema.safeParse(step(engine)).success, `${engine} without route`).toBe(true);
    for (const route of ['direct', 'router']) expect(mixedStepSchema.safeParse(step(engine, route)).success, `${engine}/${route}`).toBe(false);
  }
});

it('does not accept null, blank, or literal default as an enabled model', () => {
  for (const model of [null, '', '   ', 'default', 'DEFAULT']) {
    expect(mixedChatSchema.safeParse({ enabled: true, steps: [{ ...chat().steps[0], model }] }).success).toBe(false);
  }
  expect(mixedChatSchema.safeParse({ enabled: false, steps: [{ ...chat().steps[0], model: null }] }).success).toBe(true);
});

it('allows routes only for Codex and Claude and requires a model before opt-in', () => {
  const base = chat();
  expect(mixedChatSchema.safeParse({ ...base, steps: [{ ...base.steps[0], engine: 'codex', route: 'direct' }] }).success).toBe(true);
  expect(mixedChatSchema.safeParse({ ...base, steps: [{ ...base.steps[0], engine: 'claude', route: 'router' }] }).success).toBe(true);
  for (const engine of ['cliproxy', 'opencode', 'markscode'] as const) {
    expect(mixedChatSchema.safeParse({ ...base, steps: [{ ...base.steps[0], engine, route: 'direct' }] }).success).toBe(false);
  }
  expect(mixedChatSchema.safeParse({ enabled: true, steps: [{ ...base.steps[0], model: null }] }).success).toBe(false);
  expect(mixedChatSchema.safeParse({ enabled: false, steps: [{ ...base.steps[0], model: null }] }).success).toBe(true);
});

it('isolates records by session, persists CRUD and ordering across store reload', async () => {
  await setup();
  const first = chat(); const second = chat('claude');
  await setMixedMode('cosapi-one', first);
  await setMixedMode('cosapi-two', second);
  expect(await getMixedMode('cosapi-one')).toEqual(first);
  second.steps.unshift({ ...second.steps[0]!, id: '00000000-0000-4000-8000-000000000002', model: 'model-b' } as (typeof second.steps)[number]);
  await setMixedMode('cosapi-two', second);
  resetMixedModeForTests();
  expect(await getMixedMode('cosapi-two')).toEqual(second);
  expect((await getMixedMode('cosapi-two'))!.steps.map(step => step.model)).toEqual(['model-b', 'model-a']);
  await setMixedMode('cosapi-one', null);
  expect(await getMixedMode('cosapi-one')).toBeNull();
  expect(await getMixedMode('cosapi-two')).toEqual(second);
});

it('fails closed on corrupt or unknown persisted records without overwriting them', async () => {
  await setup();
  const file = path.join(dir, 'state', 'marks-mixed-mode.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const invalid = JSON.stringify({ 'cosapi-one': { ...chat(), unknown: 'foreign-version' } });
  await fs.writeFile(file, invalid);
  await expect(getMixedMode('cosapi-one')).rejects.toThrow('unreadable');
  expect(await fs.readFile(file, 'utf8')).toBe(invalid);
  resetMixedModeForTests();
  await fs.writeFile(file, '{broken');
  await expect(getMixedMode('cosapi-one')).rejects.toThrow('Could not read marks-mixed-mode state');
});

it('disable and delete only update mixed configuration; they do not contain owner or chat mutations', async () => {
  await setup();
  const enabled = { ...chat(), enabled: true };
  await setMixedMode('cosapi-one', enabled);
  await setMixedMode('cosapi-one', { ...enabled, enabled: false });
  expect(await getMixedMode('cosapi-one')).toEqual({ ...enabled, enabled: false });
  await setMixedMode('cosapi-one', null);
  expect(await getMixedMode('cosapi-one')).toBeNull();
  // The store's contract has no session deletion, engine ledger or chat mutation dependency.
  await expect(readDurable('marks-mixed-mode')).resolves.toEqual({});
});

it('2.1.49.3: accepts a ChatGPT web step with the account default model only', () => {
  const chatgpt = { id: '00000000-0000-4000-8000-000000000009', engine: 'chatgpt', model: null, effort: null, approval: 'ask', limits: { maxTurnsPerHour: null, maxTokensPerDay: null } };
  expect(mixedChatSchema.safeParse({ enabled: true, steps: [chatgpt] }).success).toBe(true);
  expect(mixedChatSchema.safeParse({ enabled: false, steps: [{ ...chatgpt, model: 'gpt-5' }] }).success).toBe(false);
  expect(mixedChatSchema.safeParse({ enabled: false, steps: [{ ...chatgpt, route: 'router' }] }).success).toBe(false);
});
