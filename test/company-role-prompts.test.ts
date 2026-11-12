import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { COMPANY_ROLES, COMPANY_ROLE_DEFAULT_INSTRUCTIONS, COMPANY_WORKERS_PREAMBLE, companyRoleInstructions,
  companySeatRoleInstructions, companySnapshotSchema, emptyCompany } from '../src/shared/company.js';
import { companyIpcSchema } from '../src/main/company-ipc.js';
import { getCompany, initCompanyStore, mutateCompany, resetCompanyStoreForTests } from '../src/main/company-store.js';
import { createCompanyBroker, type CompanyWorkerBackend } from '../src/main/company-broker.js';
import { createCompanyOrchestrator } from '../src/main/company-orchestrator.js';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(tmpdir(), 'marks-role-prompts-')); initCompanyStore(root); });
afterEach(async () => { resetCompanyStoreForTests(); await fs.rm(root, { recursive: true, force: true }); });

describe('Company role instructions', () => {
  it('migrates existing Company snapshots and supplies a distinct default for each immutable role', () => {
    const legacy = emptyCompany();
    delete (legacy.company as Partial<typeof legacy.company>).rolePrompts;
    const parsed = companySnapshotSchema.parse(legacy);
    expect(parsed.company.rolePrompts).toEqual({});
    expect(parsed.company.roles).toEqual(COMPANY_ROLES);
    for (const role of COMPANY_ROLES) {
      expect(companyRoleInstructions(role, parsed.company.rolePrompts)).toBe(COMPANY_ROLE_DEFAULT_INSTRUCTIONS[role]);
      expect(companyRoleInstructions(role).length).toBeGreaterThan(30);
    }
  });

  it('stores CEO edits and restores defaults across restart without changing bindings, appointments or approvals', async () => {
    const original = await getCompany();
    const changed = await mutateCompany('rolePrompt', { role: 'marks-cto', prompt: ' Review release evidence. ' });
    expect(changed.company.rolePrompts).toEqual({ 'marks-cto': 'Review release evidence.' });
    expect(changed.company.roleAssignments).toEqual(original.company.roleAssignments);
    expect(changed.company.roles).toEqual(original.company.roles);
    expect(changed.confirmedChatBindings).toEqual(original.confirmedChatBindings);
    expect(changed.cooHostApproval).toEqual(original.cooHostApproval);
    expect(changed.delegation).toEqual(original.delegation);
    resetCompanyStoreForTests();
    initCompanyStore(root);
    expect(companyRoleInstructions('marks-cto', (await getCompany()).company.rolePrompts)).toBe('Review release evidence.');
    const restored = await mutateCompany('rolePrompt', { role: 'marks-cto', prompt: null });
    expect(restored.company.rolePrompts).toEqual({});
    expect(companyRoleInstructions('marks-cto', restored.company.rolePrompts)).toBe(COMPANY_ROLE_DEFAULT_INSTRUCTIONS['marks-cto']);
    expect(restored.activities[0]?.message).toContain('restored to default');
  });

  it('refuses unknown role IDs, invalid controls and unexpected IPC payload fields', async () => {
    for (const role of ['CEO', 'marks-unknown', 'marks1', '__proto__']) {
      expect(companyIpcSchema.safeParse({ action: 'rolePrompt', payload: { role, prompt: 'Test' } }).success).toBe(false);
      await expect(mutateCompany('rolePrompt', { role, prompt: 'Test' })).rejects.toThrow();
    }
    for (const prompt of [' ', 'bad\u0000text', 'x'.repeat(4001)]) {
      expect(companyIpcSchema.safeParse({ action: 'rolePrompt', payload: { role: 'marks-coo', prompt } }).success).toBe(false);
      await expect(mutateCompany('rolePrompt', { role: 'marks-coo', prompt })).rejects.toThrow();
    }
    expect(companyIpcSchema.safeParse({ action: 'rolePrompt', payload: { role: 'marks-coo', prompt: null } }).success).toBe(true);
    expect(companyIpcSchema.safeParse({ action: 'rolePrompt', payload: { role: 'marks-coo', prompt: 'Text', roleId: 'marks-cto' } }).success).toBe(false);
    const invalid = emptyCompany();
    invalid.company.rolePrompts['marks-unknown'] = 'Should reject';
    expect(companySnapshotSchema.safeParse(invalid).success).toBe(false);
  });

  it('routes guidance by the persisted effective appointment, including temporary substitutes', () => {
    const company = emptyCompany().company;
    company.rolePrompts['marks-cto'] = 'Check every changed file.';
    company.roleAssignments['marks-cto'] = { primary: 'marks1', substitute: 'marks2', awayFrom: 100, awayUntil: 200 };
    expect(companySeatRoleInstructions(company.roleAssignments, company.rolePrompts, 'marks1', 99))
      .toContain('marks-cto: Check every changed file.');
    expect(companySeatRoleInstructions(company.roleAssignments, company.rolePrompts, 'marks1', 100)).toBe('');
    expect(companySeatRoleInstructions(company.roleAssignments, company.rolePrompts, 'marks2', 100))
      .toContain('marks-cto: Check every changed file.');
  });

  it('injects role guidance into newly authorized seat workers without granting new authority', async () => {
    let task = '';
    const runId = '00000000-0000-4000-8000-000000000202';
    const backend: CompanyWorkerBackend = {
      async spawn(_owner, _label, instructions) { task = instructions; return { runId, workerId: 'worker-5' }; },
      async status() { return { runId, workers: [] }; },
      async reports() { return []; },
      async send() { return 'queue-1'; },
      async ack() {}
    };
    const created = await mutateCompany('create', {
      title: 'Review patch', project: 'Example', owner: 'marks-coo', origin: 'ceo',
      acceptance: 'Independent test proof', engine: 'chatgpt', model: 'gpt-6',
      tokenBudget: 1000, timeBudgetMinutes: 20, dueAt: null
    });
    const id = created.requests[0]!.id;
    await mutateCompany('seat', { id, seat: 'marks1' });
    await mutateCompany('move', { id, status: 'assigned' });
    await mutateCompany('roleAssignment', { role: 'marks-cto', assignment: {
      primary: 'marks1', substitute: 'marks-cqo', awayFrom: null, awayUntil: null
    } });
    await mutateCompany('rolePrompt', { role: 'marks-cto', prompt: 'Check independent test proof.' });
    await createCompanyBroker(backend).dispatch(id);
    expect(task).toContain('Company ticket ' + id);
    expect(task).toContain('You are marks1');
    expect(task).toContain('marks-cto: Check independent test proof.');
    expect(task).toContain('does not grant permissions');
    expect(task.startsWith(COMPANY_WORKERS_PREAMBLE)).toBe(true);
    expect(task.indexOf('Company ticket')).toBeGreaterThan(COMPANY_WORKERS_PREAMBLE.length - 1);
    expect(task.indexOf('Task: Review patch')).toBeLessThan(task.indexOf('marks-cto: Check independent test proof.'));
    expect(task.length).toBeLessThanOrEqual(4000);
    expect((await getCompany()).requests[0]?.execution?.phase).toBe('admitted');
  });

  it('uses the saved COO instructions in a newly created planner, without rewriting the Company identity', async () => {
    let task = '';
    const backend: CompanyWorkerBackend = {
      async spawn(_owner, _label, instructions) {
        task = instructions;
        return { runId: '00000000-0000-4000-8000-000000000203', workerId: 'worker-2' };
      },
      async status() { return { runId: null, workers: [] }; },
      async reports() { return []; },
      async send() { return 'queue-1'; },
      async ack() {}
    };
    await mutateCompany('rolePrompt', { role: 'marks-coo', prompt: 'Keep the full CEO task.' });
    const id = (await mutateCompany('create', {
      title: 'Split two tasks', project: 'Prototype', owner: 'marks-coo', origin: 'ceo',
      acceptance: 'Both reviewed', engine: 'chatgpt', model: 'fixture', tokenBudget: 1200,
      timeBudgetMinutes: 30, dueAt: null, autoRun: true
    })).requests[0]!.id;
    await createCompanyOrchestrator(backend).start(id);
    expect(task).toContain('COO role guidance');
    expect(task).toContain('Keep the full CEO task.');
    expect(task).toContain('COMPANY_PLAN:');
    expect(task.startsWith(COMPANY_WORKERS_PREAMBLE)).toBe(true);
    expect(task.indexOf('Title: Split two tasks')).toBeGreaterThan(COMPANY_WORKERS_PREAMBLE.length - 1);
    expect(task.indexOf('COO role guidance')).toBeGreaterThan(task.indexOf('Title: Split two tasks'));
    expect(task.length).toBeLessThanOrEqual(4000);
    expect((await getCompany()).company.roles).toEqual(COMPANY_ROLES);
  });

  it('rejects an oversized effective role task before making a durable worker reservation', async () => {
    let spawned = 0;
    const backend: CompanyWorkerBackend = {
      async spawn() { spawned++; return { runId: '00000000-0000-4000-8000-000000000204', workerId: 'worker-3' }; },
      async status() { return { runId: null, workers: [] }; },
      async reports() { return []; },
      async send() { return 'queue-1'; },
      async ack() {}
    };
    await mutateCompany('rolePrompt', { role: 'marks-coo', prompt: 'x'.repeat(4000) });
    const id = (await mutateCompany('create', {
      title: 'Plan', project: 'Example', owner: 'marks-coo', origin: 'ceo',
      acceptance: 'Two reviews', engine: 'chatgpt', model: 'fixture',
      tokenBudget: 1000, timeBudgetMinutes: 30, dueAt: null, autoRun: true
    })).requests[0]!.id;
    await expect(createCompanyOrchestrator(backend).start(id)).rejects.toThrow(/4000-character worker task limit/);
    expect(spawned).toBe(0);
    expect((await getCompany()).requests[0]?.workflow?.planner).toBeNull();
  });

  it('keeps the fixed preamble outside editable role prompts', async () => {
    expect(COMPANY_WORKERS_PREAMBLE.length).toBeLessThanOrEqual(300);
    const roleText = 'My edited role definition';
    await mutateCompany('rolePrompt', { role: 'marks-coo', prompt: roleText });
    expect(companyRoleInstructions('marks-coo', (await getCompany()).company.rolePrompts)).toBe(roleText);
    expect(companyRoleInstructions('marks-coo')).not.toContain(COMPANY_WORKERS_PREAMBLE);
    expect((await getCompany()).company.rolePrompts['marks-coo']).not.toContain(COMPANY_WORKERS_PREAMBLE);
  });

  it('counts the preamble in the broker limit before reserving a seat worker', async () => {
    let spawns = 0;
    const backend: CompanyWorkerBackend = {
      async spawn() { spawns++; return { runId: '00000000-0000-4000-8000-000000000205', workerId: 'worker-4' }; },
      async status() { return { runId: null, workers: [] }; },
      async reports() { return []; },
      async send() { return 'queue-1'; },
      async ack() {}
    };
    const id = (await mutateCompany('create', {
      title: 'Verify budget', project: 'Example', owner: 'marks-coo', origin: 'ceo',
      acceptance: 'Signed evidence', engine: 'chatgpt', model: 'fixture',
      tokenBudget: 1000, timeBudgetMinutes: 20, dueAt: null
    })).requests[0]!.id;
    await mutateCompany('seat', { id, seat: 'marks1' });
    await mutateCompany('move', { id, status: 'assigned' });
    await mutateCompany('roleAssignment', { role: 'marks-cto', assignment: {
      primary: 'marks1', substitute: 'marks-cqo', awayFrom: null, awayUntil: null
    } });
    await mutateCompany('rolePrompt', { role: 'marks-cto', prompt: 'x'.repeat(4000) });
    await expect(createCompanyBroker(backend).dispatch(id)).rejects.toThrow(/4000-character worker task limit/);
    expect(spawns).toBe(0);
    expect((await getCompany()).requests[0]?.execution).toBeFalsy();
  });

  it('has complete translated controls in all 12 Company languages', async () => {
    for (const lang of ['de','es','fr','ja','ko','pt-BR','pt-PT','ru','tr','vi','zh-CN','zh-TW']) {
      const table = JSON.parse(await fs.readFile(new URL(`../src/renderer/locales/${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>;
      for (const key of ['Role instructions', 'Custom instructions', 'Default instructions',
        'Behavior and instructions', 'Save instructions',
        'Enter instructions between 1 and 4000 characters.',
        'Instructions guide newly created Company agents. Technical role IDs, chat links and approval permissions remain unchanged.']) {
        expect(table[key], `${lang}: ${key}`).toBeTruthy();
      }
    }
  });
});
