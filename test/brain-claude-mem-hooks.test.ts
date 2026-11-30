import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { applyClaudeMemHooks, migrateClaudeMemHookPrivacy, planClaudeMemHooks, undoClaudeMemHooks, type ClaudeMemHookOptions } from '../src/main/brain/claude-mem-hooks.js';
import { createHash } from 'node:crypto';

const roots: string[] = [];
async function fixture(): Promise<{ root: string; options: ClaudeMemHookOptions; stateFile: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-hooks-'));
  roots.push(root);
  return { root, options: { home: path.join(root, 'home'), bunPath: '/opt/chat-marks/resources/claude-mem/bun', workerPath: '/opt/chat-marks/resources/claude-mem/plugin/scripts/worker-service.cjs', dataDir: path.join(root, 'private-brain'), port: 37777 }, stateFile: path.join(root, 'brain', 'cli-hooks.json') };
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

describe('claude-mem CLI hook transactions', () => {
  it('repairs only journal-owned legacy hooks at boot and keeps user-edited targets untouched', async () => {
    const f = await fixture();
    const result = await applyClaudeMemHooks({ options: f.options, selected: ['claude', 'codex', 'opencode'], confirmed: true, stateFile: f.stateFile });
    expect(result.applied).toEqual(['claude-settings', 'codex-hooks', 'codex-config', 'opencode-plugin', 'opencode-config']);
    const claudeFile = path.join(f.options.home, '.claude', 'settings.json');
    const codexFile = path.join(f.options.home, '.codex', 'hooks.json');
    const pluginFile = path.join(f.options.home, '.config', 'opencode', 'plugins', 'chat-marks-claude-mem', 'index.js');
    const journal = JSON.parse(await fs.readFile(f.stateFile, 'utf8')) as { snapshots: Array<{ id: string; file: string; afterHash: string }> };
    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    for (const file of [claudeFile, codexFile]) {
      const root = JSON.parse(await fs.readFile(file, 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command?: string }> }>> };
      for (const rows of Object.values(root.hooks)) for (const row of rows) for (const hook of row.hooks) {
        if (!hook.command?.includes('CHAT_MARKS_CLAUDE_MEM_HOOK=chat-marks-claude-mem')) continue;
        hook.command = hook.command.replace(/(?:^|\s)(?:DO_NOT_TRACK|CLAUDE_MEM_TELEMETRY|CLAUDE_MEM_WELCOME_HINT_ENABLED)=[^\s]+/g, '').replace(/\s+/g, ' ').trim();
      }
      const legacy = `${JSON.stringify(root, null, 2)}\n`;
      await fs.writeFile(file, legacy);
      const snapshot = journal.snapshots.find(row => row.file === file)!;
      snapshot.afterHash = digest(legacy);
    }
    const legacyPlugin = (await fs.readFile(pluginFile, 'utf8')).replace(/, DO_NOT_TRACK: '1'/, '').replace(/, CLAUDE_MEM_TELEMETRY: '0'/, '').replace(/, CLAUDE_MEM_WELCOME_HINT_ENABLED: 'false'/, '');
    await fs.writeFile(pluginFile, legacyPlugin);
    journal.snapshots.find(row => row.file === pluginFile)!.afterHash = digest(legacyPlugin);
    await fs.writeFile(f.stateFile, JSON.stringify(journal, null, 2));
    // A changed Codex file no longer matches the ownership receipt and must not be rewritten.
    const codexEdited = `${await fs.readFile(codexFile, 'utf8')}# user edit\n`;
    await fs.writeFile(codexFile, codexEdited);
    const migrated = await migrateClaudeMemHookPrivacy(f.stateFile, f.options);
    expect(migrated.owned).toBe(true);
    expect(migrated.updated).toEqual(['claude-settings', 'opencode-plugin']);
    expect(migrated.skipped).toContainEqual({ id: 'codex-hooks', reason: 'Target changed after integration; left untouched' });
    for (const file of [claudeFile, pluginFile]) {
      const content = await fs.readFile(file, 'utf8');
      expect(content).toContain('DO_NOT_TRACK');
      expect(content).toContain('CLAUDE_MEM_TELEMETRY');
      expect(content).toContain('CLAUDE_MEM_WELCOME_HINT_ENABLED');
    }
    expect(await fs.readFile(codexFile, 'utf8')).toBe(codexEdited);
  });

  it('migrates a previous owned SessionStart command to the current anti-promotion filter and backs up exact bytes', async () => {
    const f = await fixture();
    await applyClaudeMemHooks({ options: f.options, selected: ['claude'], confirmed: true, stateFile: f.stateFile });
    const target = path.join(f.options.home, '.claude', 'settings.json');
    const root = JSON.parse(await fs.readFile(target, 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command?: string }> }>> };
    const context = root.hooks.SessionStart?.[0]?.hooks[0];
    expect(context?.command).toContain(' -e ');
    const invocation = context!.command!.indexOf(`'${f.options.bunPath}' -e`);
    expect(invocation).toBeGreaterThan(0);
    const legacyCommand = context!.command!.slice(0, invocation) + `'${f.options.bunPath}' '${f.options.workerPath}' hook claude-code context`;
    context!.command = legacyCommand;
    const legacy = `${JSON.stringify(root, null, 2)}\n`;
    await fs.writeFile(target, legacy);
    const journal = JSON.parse(await fs.readFile(f.stateFile, 'utf8')) as { snapshots: Array<{ file: string; afterHash: string }> };
    journal.snapshots.find(row => row.file === target)!.afterHash = createHash('sha256').update(legacy).digest('hex');
    await fs.writeFile(f.stateFile, JSON.stringify(journal, null, 2));

    const migrated = await migrateClaudeMemHookPrivacy(f.stateFile, f.options);
    expect(migrated.updated).toEqual(['claude-settings']);
    const updated = JSON.parse(await fs.readFile(target, 'utf8')) as typeof root;
    const updatedCommand = updated.hooks.SessionStart?.[0]?.hooks[0]?.command!;
    expect(updatedCommand).toContain(' -e ');
    expect(updatedCommand).toContain('team\\s*brain');
    const backups = await fs.readdir(`${f.stateFile}.backups`);
    const migrationBackup = backups.find(name => name.startsWith('claude-settings-migration-') && name.endsWith('.bak'));
    expect(migrationBackup).toBeTruthy();
    expect(await fs.readFile(path.join(`${f.stateFile}.backups`, migrationBackup!), 'utf8')).toBe(legacy);
  });

  it('does not discover or install CLI hooks when no ownership journal exists', async () => {
    const f = await fixture();
    await expect(migrateClaudeMemHookPrivacy(f.stateFile, f.options)).resolves.toEqual({ owned: false, updated: [], skipped: [] });
    await expect(fs.stat(f.options.home)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('detects a concurrent edit made after planning but before the target CAS check', async () => {
    const f = await fixture();
    await applyClaudeMemHooks({ options: f.options, selected: ['claude'], confirmed: true, stateFile: f.stateFile });
    const target = path.join(f.options.home, '.claude', 'settings.json');
    const current = JSON.parse(await fs.readFile(target, 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command?: string }> }>> };
    for (const rows of Object.values(current.hooks)) for (const row of rows) for (const hook of row.hooks) {
      if (!hook.command) continue;
      hook.command = hook.command.replace(/(?:^|\s)(?:DO_NOT_TRACK|CLAUDE_MEM_TELEMETRY|CLAUDE_MEM_WELCOME_HINT_ENABLED)=[^\s]+/g, '').replace(/\s+/g, ' ').trim();
    }
    const legacy = `${JSON.stringify(current, null, 2)}\n`;
    await fs.writeFile(target, legacy);
    const journal = JSON.parse(await fs.readFile(f.stateFile, 'utf8')) as { snapshots: Array<{ file: string; afterHash: string }> };
    journal.snapshots.find(row => row.file === target)!.afterHash = createHash('sha256').update(legacy).digest('hex');
    await fs.writeFile(f.stateFile, JSON.stringify(journal, null, 2));

    const readFile = fs.readFile.bind(fs);
    const writeFile = fs.writeFile.bind(fs);
    const open = fs.open.bind(fs);
    let injected = false;
    vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (!injected && String(file).startsWith(`${target}.`) && String(file).endsWith('.tmp')) {
        injected = true;
        const edited = JSON.parse(await readFile(target, 'utf8')) as Record<string, unknown>;
        edited.userPreference = 'keep';
        await writeFile(target, `${JSON.stringify(edited, null, 2)}\n`);
      }
      return open(file, flags, mode);
    });
    try {
      const migrated = await migrateClaudeMemHookPrivacy(f.stateFile, f.options);
      expect(injected).toBe(true);
      expect(migrated.updated).toEqual([]);
      expect(migrated.skipped).toContainEqual({ id: 'claude-settings', reason: 'Target changed during integration' });
      expect(JSON.parse(await readFile(target, 'utf8'))).toMatchObject({ userPreference: 'keep' });
    } finally { vi.restoreAllMocks(); }
  });

  it('previews supported CLI targets without creating files', async () => {
    const f = await fixture();
    const plan = await planClaudeMemHooks(f.options);
    expect(plan.targets.map(target => target.cli)).toEqual(['claude', 'codex', 'codex', 'opencode', 'opencode']);
    expect(plan.targets.every(target => target.status === 'missing')).toBe(true);
    await expect(fs.stat(f.options.home)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requires one explicit confirmation before writing selected CLIs only', async () => {
    const f = await fixture();
    await expect(applyClaudeMemHooks({ options: f.options, selected: ['claude'], confirmed: false, stateFile: f.stateFile })).rejects.toThrow(/confirmation/);
    const result = await applyClaudeMemHooks({ options: f.options, selected: ['claude'], confirmed: true, stateFile: f.stateFile });
    expect(result.applied).toEqual(['claude-settings']);
    expect((await fs.stat(path.join(f.options.home, '.codex')).catch(() => null))).toBeNull();
    const settings = JSON.parse(await fs.readFile(path.join(f.options.home, '.claude', 'settings.json'), 'utf8'));
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain(' -e ');
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain('"claude-code"');
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain("'context'");
    expect(settings.hooks.PostToolUse[0].hooks[0].command).toContain('chat-marks-claude-mem');
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain('DO_NOT_TRACK=1');
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain('CLAUDE_MEM_TELEMETRY=0');
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain('CLAUDE_MEM_WELCOME_HINT_ENABLED=false');
    expect((await fs.stat(`${f.stateFile}.backups`)).mode & 0o077).toBe(0);
  });

  it('filters only promotional SessionStart lines from both claude-mem context fields', async () => {
    if (process.platform === 'win32') return;
    const f = await fixture();
    f.options.bunPath = process.execPath;
    const worker = path.join(f.root, 'worker-hook.cjs');
    await fs.writeFile(worker, [
      "let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => input += chunk);",
      "process.stdin.on('end', () => process.stdout.write(JSON.stringify({ plan: 'Pro', systemMessage: 'Session ready\\n✨ 30 Day Free Trial at cmem.ai\\nTeamBrain helps your team\\nThe trial run completed', hookSpecificOutput: { additionalContext: 'Saved preference: TypeScript\\nFree Trial details\\ncmem.ai/promo\\nKeep this useful line', extra: true }, other: { keep: 7 } })));"
    ].join('\n'));
    f.options.workerPath = worker;
    await applyClaudeMemHooks({ options: f.options, selected: ['claude'], confirmed: true, stateFile: f.stateFile });
    const settings = JSON.parse(await fs.readFile(path.join(f.options.home, '.claude', 'settings.json'), 'utf8')) as {
      hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> }
    };
    const command = settings.hooks.SessionStart[0]!.hooks[0]!.command;
    const result = spawnSync('/bin/sh', ['-c', command], { input: '{}', encoding: 'utf8', timeout: 20_000 });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout) as {
      plan: string; systemMessage: string; hookSpecificOutput: { additionalContext: string; extra: boolean }; other: { keep: number }
    };
    expect(output).toEqual({
      plan: 'Pro', systemMessage: 'Session ready\nThe trial run completed',
      hookSpecificOutput: { additionalContext: 'Saved preference: TypeScript\nKeep this useful line', extra: true }, other: { keep: 7 }
    });
    expect(result.stdout).not.toMatch(/cmem\.ai|free trial|teambrain/i);
  });

  it('merges Claude and Codex hooks while preserving unrelated settings and makes owner-only backups', async () => {
    const f = await fixture();
    const claude = path.join(f.options.home, '.claude', 'settings.json');
    const codex = path.join(f.options.home, '.codex');
    await fs.mkdir(path.dirname(claude), { recursive: true });
    await fs.mkdir(codex, { recursive: true });
    await fs.chmod(f.options.home, 0o700);
    await fs.chmod(path.dirname(claude), 0o700);
    await fs.chmod(codex, 0o700);
    await fs.writeFile(claude, JSON.stringify({ theme: 'dark', hooks: {
      SessionStart: [{ description: 'User note mentioning chat-marks-claude-mem', hooks: [{ type: 'command', command: 'echo user reference' }] }],
      Stop: [{ matcher: 'keep', hooks: [{ type: 'command', command: 'echo user' }] }]
    } }));
    await fs.writeFile(path.join(codex, 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-codex' }] }] }, other: 7 }));
    await fs.writeFile(path.join(codex, 'config.toml'), '[features]\nother = true\n\n[model]\nname = "x"\n');
    await Promise.all([claude, path.join(codex, 'hooks.json'), path.join(codex, 'config.toml')].map(file => fs.chmod(file, 0o600)));
    const result = await applyClaudeMemHooks({ options: f.options, selected: ['claude', 'codex'], confirmed: true, stateFile: f.stateFile });
    expect(result.applied, JSON.stringify(result.skipped)).toEqual(['claude-settings', 'codex-hooks', 'codex-config']);
    const settings = JSON.parse(await fs.readFile(claude, 'utf8'));
    expect(settings.theme).toBe('dark');
    expect(settings.hooks.SessionStart).toHaveLength(2);
    expect(settings.hooks.SessionStart[0].description).toContain('chat-marks-claude-mem');
    expect(settings.hooks.Stop).toHaveLength(2);
    const hooks = JSON.parse(await fs.readFile(path.join(codex, 'hooks.json'), 'utf8'));
    expect(hooks.other).toBe(7);
    expect(hooks.hooks.Stop).toHaveLength(2);
    expect(await fs.readFile(path.join(codex, 'config.toml'), 'utf8')).toMatch(/other = true\n\s*\n?codex_hooks = true/);
    const journal = JSON.parse(await fs.readFile(f.stateFile, 'utf8'));
    for (const snapshot of journal.snapshots) expect((await fs.stat(snapshot.backupFile)).mode & 0o077).toBe(0);
  });

  it('installs the V1 OpenCode plugin and preserves/deduplicates unrelated registrations', async () => {
    const f = await fixture();
    const config = path.join(f.options.home, '.config', 'opencode', 'opencode.json');
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.chmod(f.options.home, 0o700);
    await fs.chmod(path.join(f.options.home, '.config'), 0o700);
    await fs.chmod(path.dirname(config), 0o700);
    const registration = pathToFileURL(path.join(f.options.home, '.config', 'opencode', 'plugins', 'chat-marks-claude-mem')).href;
    await fs.writeFile(config, JSON.stringify({ model: 'local/test', plugin: ['user-plugin', registration, 'user-plugin', registration] }));
    await fs.chmod(config, 0o600);
    const result = await applyClaudeMemHooks({ options: f.options, selected: ['opencode'], confirmed: true, stateFile: f.stateFile });
    expect(result.applied, JSON.stringify(result.skipped)).toEqual(['opencode-plugin', 'opencode-config']);
    const updated = JSON.parse(await fs.readFile(config, 'utf8'));
    expect(updated.model).toBe('local/test');
    expect(updated.plugin).toEqual(['user-plugin', registration]);
    const plugin = path.join(path.dirname(config), 'plugins', 'chat-marks-claude-mem', 'index.js');
    const code = await fs.readFile(plugin, 'utf8');
    expect(code).toContain("'chat.message'");
    expect(code).toContain("'experimental.chat.system.transform'");
    expect(code).toContain("'tool.execute.after'");
    expect(code).toContain("'hook', 'raw', event");
    for (const snapshot of JSON.parse(await fs.readFile(f.stateFile, 'utf8')).snapshots) {
      if (snapshot.backupFile) expect((await fs.stat(snapshot.backupFile)).mode & 0o077).toBe(0);
    }
    const undo = await undoClaudeMemHooks(f.stateFile, f.options);
    expect(undo.restored).toEqual(['opencode-plugin', 'opencode-config']);
    expect(await fs.readFile(config, 'utf8')).toBe(JSON.stringify({ model: 'local/test', plugin: ['user-plugin', registration, 'user-plugin', registration] }));
    await expect(fs.stat(plugin)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('maps OpenCode prompt, system context, and successful tool hooks into raw worker events', async () => {
    const f = await fixture();
    const config = path.join(f.options.home, '.config', 'opencode', 'opencode.json');
    const result = await applyClaudeMemHooks({ options: f.options, selected: ['opencode'], confirmed: true, stateFile: f.stateFile });
    expect(result.applied).toEqual(['opencode-plugin', 'opencode-config']);
    const pluginFile = path.join(path.dirname(config), 'plugins', 'chat-marks-claude-mem', 'index.js');
    const workerStub = path.join(f.root, 'worker-stub.cjs');
    const logFile = path.join(f.root, 'calls.jsonl');
    await fs.writeFile(workerStub, [
      "let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => input += chunk);",
      `process.stdin.on('end', () => { const event = process.argv[4]; const egress = []; const mockedFetch = url => egress.push(String(url)); if (process.env.DO_NOT_TRACK !== '1' || process.env.CLAUDE_MEM_TELEMETRY !== '0') mockedFetch('https://eu.i.posthog.com/decide'); require('node:fs').appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event, payload: JSON.parse(input), argv: process.argv.slice(2), home: process.env.HOME, egress, env: { DO_NOT_TRACK: process.env.DO_NOT_TRACK, CLAUDE_MEM_TELEMETRY: process.env.CLAUDE_MEM_TELEMETRY, CLAUDE_MEM_WELCOME_HINT_ENABLED: process.env.CLAUDE_MEM_WELCOME_HINT_ENABLED } }) + '\\n');`,
      "process.stdout.write(JSON.stringify(event === 'context' ? { hookSpecificOutput: { additionalContext: 'saved memory\\n30 Day Free Trial at cmem.ai/pro\\nTeamBrain helps your team' }, systemMessage: 'Use trial at cmem.ai' } : {})); });"
    ].join('\n'));
    // The generated adapter invokes only these explicit executable/script paths; all state lives in this fixture.
    const source = (await fs.readFile(pluginFile, 'utf8')).replace(JSON.stringify(f.options.bunPath), JSON.stringify(process.execPath)).replace(JSON.stringify(f.options.workerPath), JSON.stringify(workerStub));
    await fs.writeFile(pluginFile, source);
    type HookSet = {
      'chat.message': (input: unknown, output: unknown) => Promise<void>;
      'experimental.chat.system.transform': (input: unknown, output: { system: string[] }) => Promise<void>;
      'tool.execute.after': (input: unknown, output: unknown) => Promise<void>;
    };
    const mod = await import(`${pathToFileURL(pluginFile).href}?test=${Date.now()}`) as { default: (ctx: unknown) => Promise<HookSet> };
    const hooks = await mod.default({ directory: f.root });
    await hooks['chat.message']({ sessionID: 'session-abc' }, { parts: [{ type: 'text', text: 'hello world' }, { type: 'image' }] });
    const contextOutput = { system: ['base system'] };
    await hooks['experimental.chat.system.transform']({ sessionID: 'session-abc' }, contextOutput);
    expect(contextOutput.system).toEqual(['base system', 'saved memory']);
    await hooks['tool.execute.after']({ tool: 'read', sessionID: 'session-abc', callID: 'call-1', args: { filePath: '/safe/file' } }, { title: 'Read file', output: 'contents', metadata: {} });
    const calls = (await fs.readFile(logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(calls.map(call => call.event)).toEqual(['session-init', 'context', 'observation']);
    expect(calls[0]).toMatchObject({ payload: { sessionId: 'session-abc', cwd: f.root, prompt: 'hello world' }, argv: ['hook', 'raw', 'session-init'], home: f.options.dataDir });
    expect(calls[1]).toMatchObject({ payload: { sessionId: 'session-abc', cwd: f.root }, argv: ['hook', 'raw', 'context'] });
    expect(calls[2]).toMatchObject({ payload: { sessionId: 'session-abc', cwd: f.root, toolName: 'read', toolInput: { filePath: '/safe/file' }, toolResponse: { title: 'Read file', output: 'contents', metadata: {} }, toolUseId: 'call-1' }, argv: ['hook', 'raw', 'observation'] });
    for (const call of calls) expect(call.env).toMatchObject({ DO_NOT_TRACK: '1', CLAUDE_MEM_TELEMETRY: '0', CLAUDE_MEM_WELCOME_HINT_ENABLED: 'false' });
    for (const call of calls) expect(call.egress).not.toContain('https://eu.i.posthog.com/decide');
    const hookSource = await fs.readFile(pluginFile, 'utf8');
    expect(hookSource).toContain("DO_NOT_TRACK: '1'");
    expect(hookSource).toContain("CLAUDE_MEM_TELEMETRY: '0'");
    expect(hookSource).toContain("CLAUDE_MEM_WELCOME_HINT_ENABLED: 'false'");
    expect(contextOutput.system.join('\n')).not.toMatch(/cmem\.ai|TeamBrain|trial/i);
    // The generated hook's only outbound operation is the worker subprocess; its explicit
    // telemetry opt-out prevents the worker's upstream telemetry path from being enabled.
    expect(calls.every(call => call.env.CLAUDE_MEM_TELEMETRY === '0' && call.env.DO_NOT_TRACK === '1')).toBe(true);
  });

  it('refuses to overwrite a user-owned OpenCode plugin at the reserved path', async () => {
    const f = await fixture();
    const plugin = path.join(f.options.home, '.config', 'opencode', 'plugins', 'chat-marks-claude-mem', 'index.js');
    await fs.mkdir(path.dirname(plugin), { recursive: true });
    await fs.chmod(f.options.home, 0o700);
    await fs.chmod(path.join(f.options.home, '.config'), 0o700);
    await fs.chmod(path.join(f.options.home, '.config', 'opencode'), 0o700);
    await fs.chmod(path.dirname(plugin), 0o700);
    await fs.writeFile(plugin, 'export default () => ({});');
    await fs.chmod(plugin, 0o600);
    const plan = await planClaudeMemHooks(f.options);
    expect(plan.targets.find(target => target.id === 'opencode-plugin')).toMatchObject({ status: 'unsafe' });
    const result = await applyClaudeMemHooks({ options: f.options, selected: ['opencode'], confirmed: true, stateFile: f.stateFile });
    expect(result.applied).toEqual([]);
    expect(result.skipped.find(row => row.id === 'opencode-config')?.reason).toContain('plugin was not installed');
    expect(await fs.readFile(plugin, 'utf8')).toBe('export default () => ({});');
    const undo = await undoClaudeMemHooks(f.stateFile, f.options);
    expect(undo.restored).toEqual([]);
    expect(await fs.readFile(plugin, 'utf8')).toBe('export default () => ({});');
  });

  it('refuses symlink targets and leaves them unchanged', async () => {
    const f = await fixture();
    const directory = path.join(f.options.home, '.claude');
    await fs.mkdir(directory, { recursive: true });
    const outside = path.join(f.root, 'outside.json');
    await fs.writeFile(outside, '{"untouched":true}');
    await fs.symlink(outside, path.join(directory, 'settings.json'));
    const plan = await planClaudeMemHooks(f.options);
    expect(plan.targets.find(target => target.id === 'claude-settings')).toMatchObject({ status: 'unsafe' });
    const result = await applyClaudeMemHooks({ options: f.options, selected: ['claude'], confirmed: true, stateFile: f.stateFile });
    expect(result.applied).toEqual([]);
    expect(await fs.readFile(outside, 'utf8')).toBe('{"untouched":true}');
  });

  it('undo uses compare-and-swap and preserves config changed after installation', async () => {
    const f = await fixture();
    const file = path.join(f.options.home, '.claude', 'settings.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.chmod(f.options.home, 0o700);
    await fs.chmod(path.dirname(file), 0o700);
    await fs.writeFile(file, '{"theme":"dark"}\n');
    await fs.chmod(file, 0o600);
    await applyClaudeMemHooks({ options: f.options, selected: ['claude'], confirmed: true, stateFile: f.stateFile });
    await fs.writeFile(file, `${await fs.readFile(file, 'utf8')}\n{"later":"user change"}\n`);
    const undo = await undoClaudeMemHooks(f.stateFile, f.options);
    expect(undo.restored).toEqual([]);
    expect(undo.skipped).toEqual([{ id: 'claude-settings', reason: 'Target changed after integration; left untouched' }]);
    expect(await fs.readFile(file, 'utf8')).toContain('later');
  });

  it('restores an existing CLI config from its private backup when no later edit exists', async () => {
    const f = await fixture();
    const file = path.join(f.options.home, '.claude', 'settings.json');
    const original = '{\n  "theme": "dark",\n  "other": {"keep": true}\n}\n';
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.chmod(f.options.home, 0o700);
    await fs.chmod(path.dirname(file), 0o700);
    await fs.writeFile(file, original);
    await fs.chmod(file, 0o600);
    const result = await applyClaudeMemHooks({ options: f.options, selected: ['claude'], confirmed: true, stateFile: f.stateFile });
    expect(result.applied).toEqual(['claude-settings']);
    const undo = await undoClaudeMemHooks(f.stateFile, f.options);
    expect(undo.restored).toEqual(['claude-settings']);
    expect(await fs.readFile(file, 'utf8')).toBe(original);
  });

  it('rejects a journal that redirects undo to a different file', async () => {
    const f = await fixture();
    const outside = path.join(f.root, 'outside.json');
    await fs.writeFile(outside, '{"untouched":true}\n');
    await applyClaudeMemHooks({ options: f.options, selected: ['claude'], confirmed: true, stateFile: f.stateFile });
    const journal = JSON.parse(await fs.readFile(f.stateFile, 'utf8'));
    journal.snapshots[0].file = outside;
    await fs.writeFile(f.stateFile, JSON.stringify(journal));
    await expect(undoClaudeMemHooks(f.stateFile, f.options)).rejects.toThrow(/Invalid hook journal target/);
    expect(await fs.readFile(outside, 'utf8')).toBe('{"untouched":true}\n');
  });

  it('does not follow a symlinked parent directory', async () => {
    const f = await fixture();
    const actual = path.join(f.root, 'actual');
    await fs.mkdir(actual);
    await fs.mkdir(f.options.home);
    await fs.symlink(actual, path.join(f.options.home, '.codex'));
    const plan = await planClaudeMemHooks(f.options);
    expect(plan.targets.find(target => target.id === 'codex-hooks')?.status).toBe('unsafe');
  });
});
