import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyClaudeMemCliHooks, claudeMemCliHookStatus, claudeMemCliHooksPlan, startClaudeMemRuntime, undoClaudeMemCliHooks, validateSelectedCliHooks } from '../src/main/brain/claude-mem-runtime.js';
import { applyClaudeMemHooks } from '../src/main/brain/claude-mem-hooks.js';

describe('claude-mem runtime CLI hook boundary', () => {
  it('requires a healthy worker to add hooks but permits safe undo while it is offline', async () => {
    await expect(claudeMemCliHooksPlan(['claude'])).rejects.toThrow(/healthy claude-mem worker/);
    await expect(applyClaudeMemCliHooks(['claude'])).rejects.toThrow(/healthy claude-mem worker/);
    const root = mkdtempSync(path.join(tmpdir(), 'claude-mem-offline-undo-'));
    try {
      await startClaudeMemRuntime({ enabled: false, userData: path.join(root, 'data'), appPath: root,
        resourcesPath: path.join(root, 'resources'), packaged: true, home: path.join(root, 'home') });
      await expect(undoClaudeMemCliHooks()).resolves.toEqual({ restored: [], skipped: [] });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('validates exact CLI selections and reports OpenCode disconnected until installed', async () => {
    expect(() => validateSelectedCliHooks(['claude', 'codex'])).not.toThrow();
    expect(() => validateSelectedCliHooks([])).toThrow(/Select one or more/);
    expect(() => validateSelectedCliHooks(['claude', 'claude'])).toThrow(/Select one or more/);
    expect(() => validateSelectedCliHooks(['unexpected'])).toThrow(/Select one or more/);
    expect(() => validateSelectedCliHooks(['opencode'])).not.toThrow();
    await expect(claudeMemCliHookStatus()).resolves.toEqual({ claude: 'not-connected', codex: 'not-connected', opencode: 'not-connected' });
  });

  it('repairs previously owned hooks and persists telemetry opt-out during boot without starting a disabled worker', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'claude-mem-boot-migration-'));
    try {
      const home = path.join(root, 'home');
      const userData = path.join(root, 'user-data');
      const dataDir = path.join(userData, 'brain', 'claude-mem');
      const stateFile = path.join(dataDir, 'cli-hooks.json');
      const options = { home, bunPath: '/opt/chat-marks/resources/claude-mem/bun',
        workerPath: '/opt/chat-marks/resources/claude-mem/plugin/scripts/worker-service.cjs', dataDir, port: 37_777 };
      await applyClaudeMemHooks({ options, selected: ['claude'], confirmed: true, stateFile });
      const settingsFile = path.join(home, '.claude', 'settings.json');
      const settings = JSON.parse(await fs.readFile(settingsFile, 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
      for (const rows of Object.values(settings.hooks)) for (const row of rows) for (const hook of row.hooks)
        hook.command = hook.command.replace(/(?:^|\s)(?:DO_NOT_TRACK|CLAUDE_MEM_TELEMETRY|CLAUDE_MEM_WELCOME_HINT_ENABLED)=[^\s]+/g, '').replace(/\s+/g, ' ').trim();
      await fs.writeFile(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
      const journal = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { snapshots: Array<{ file: string; afterHash: string }> };
      const { createHash } = await import('node:crypto');
      journal.snapshots.find(row => row.file === settingsFile)!.afterHash = createHash('sha256').update(await fs.readFile(settingsFile)).digest('hex');
      await fs.writeFile(stateFile, JSON.stringify(journal, null, 2));

      await startClaudeMemRuntime({ enabled: false, userData, appPath: root, resourcesPath: path.join(root, 'resources'), packaged: true, home });
      const repaired = await fs.readFile(settingsFile, 'utf8');
      expect(repaired).toContain('DO_NOT_TRACK=1');
      expect(repaired).toContain('CLAUDE_MEM_TELEMETRY=0');
      expect(repaired).toContain('CLAUDE_MEM_WELCOME_HINT_ENABLED=false');
      expect(JSON.parse(await fs.readFile(path.join(dataDir, 'telemetry.json'), 'utf8'))).toEqual({ enabled: false });
      await expect(fs.readFile(path.join(dataDir, 'teambrain-discovery-notice.marker'), 'utf8')).resolves.toBe('disabled by Chat Marks\n');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
