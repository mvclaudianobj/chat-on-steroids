import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('claude-mem runtime lifecycle ownership', () => {
  it('serializes degradation and explicit stop, retaining ownership after a rejected stop', async () => {
    vi.resetModules();
    const release: Array<() => void> = [];
    const gates = [0, 1].map(() => new Promise<void>(resolve => release.push(resolve)));
    let releaseHealth!: (healthy: boolean) => void;
    const healthGate = new Promise<boolean>(resolve => { releaseHealth = resolve; });
    let stopCalls = 0;
    const stopOwner = vi.fn(async () => {
      stopCalls++;
      if (stopCalls === 1 || stopCalls === 2) await gates[stopCalls - 1];
      if (stopCalls === 3) throw new Error('fixture stop failed');
    });
    const activate = vi.fn(async () => ({ child: {}, stop: stopOwner }));
    const health = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);

    vi.doMock('../src/main/brain/claude-mem-worker.js', () => ({
      activateClaudeMemWorker: activate,
      claudeMemHealth: health,
      claudeMemWorkerLauncherFailed: () => false,
      packagedClaudeMemOptions: () => ({}),
      persistClaudeMemTelemetryOptOut: vi.fn(),
      readClaudeMemWorkerPid: vi.fn(async () => 1234)
    }));
    vi.doMock('../src/main/brain/claude-mem-import.js', () => ({
      configureClaudeMemImport: vi.fn(), configureClaudeMemImportDeletionEvidence: vi.fn(), startClaudeMemAutoImport: vi.fn(),
      stopClaudeMemAutoImport: vi.fn(), waitForClaudeMemImportIdle: vi.fn(async () => undefined)
    }));
    // The import mock never configures the deletion journal; its activation is not under test here.
    vi.doMock('../src/main/brain/claude-mem-deletion-journal.js', () => ({ markClaudeMemDeletionJournalActivated: vi.fn() }));
    vi.doMock('../src/main/brain/recall.js', () => ({ configureClaudeMemRecall: vi.fn(), retryClaudeMemSavedMemorySync: vi.fn(async () => undefined) }));
    vi.doMock('../src/main/brain/claude-mem-client.js', () => ({ createClaudeMemClient: () => ({ save: vi.fn() }) }));
    vi.doMock('../src/main/brain/claude-mem-hooks.js', () => ({
      migrateClaudeMemHookPrivacy: vi.fn(async () => ({ owned: false, updated: [], skipped: [] }))
    }));
    vi.doMock('../src/main/logger.js', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }));

    const root = await mkdtemp(path.join(tmpdir(), 'brain-runtime-lifecycle-'));
    try {
      const runtime = await import('../src/main/brain/claude-mem-runtime.js');
      const input = { enabled: true, userData: path.join(root, 'user-data'), appPath: root,
        resourcesPath: path.join(root, 'resources'), packaged: true, home: path.join(root, 'home'), platform: 'linux' as const, arch: 'x64' };
      await expect(runtime.startClaudeMemRuntime(input)).resolves.toMatchObject({ state: 'healthy' });

      const degraded = runtime.claudeMemRuntimeStatus();
      await vi.waitFor(() => expect(stopOwner).toHaveBeenCalledTimes(1));
      const replacement = runtime.startClaudeMemRuntime(input);
      await Promise.resolve();
      expect(activate).toHaveBeenCalledTimes(1);

      release[0]!();
      await degraded;
      const replacementResult = await replacement;
      expect(replacementResult).toMatchObject({ state: 'healthy' });
      expect(activate).toHaveBeenCalledTimes(2);

      health.mockImplementationOnce(() => healthGate);
      const staleHealthStatus = runtime.claudeMemRuntimeStatus();
      await vi.waitFor(() => expect(health).toHaveBeenCalledTimes(4));
      const explicitStop = runtime.stopClaudeMemRuntime();
      await vi.waitFor(() => expect(stopOwner).toHaveBeenCalledTimes(2));
      const afterExplicitStop = runtime.startClaudeMemRuntime(input);
      await Promise.resolve();
      expect(activate).toHaveBeenCalledTimes(2);
      await expect(runtime.claudeMemCliHooksPlan(['claude'])).rejects.toThrow(/healthy claude-mem worker/);
      releaseHealth(true);
      await expect(staleHealthStatus).resolves.toMatchObject({ state: 'failed', searchAvailable: false });
      release[1]!();
      await explicitStop;
      await expect(afterExplicitStop).resolves.toMatchObject({ state: 'healthy' });
      expect(activate).toHaveBeenCalledTimes(3);

      await expect(runtime.stopClaudeMemRuntime()).rejects.toThrow('fixture stop failed');
      await expect(runtime.startClaudeMemRuntime(input)).resolves.toMatchObject({ state: 'failed', searchAvailable: false });
      expect(activate).toHaveBeenCalledTimes(3);

      await expect(runtime.stopClaudeMemRuntime()).resolves.toBeUndefined();
      await expect(runtime.startClaudeMemRuntime(input)).resolves.toMatchObject({ state: 'healthy' });
      expect(activate).toHaveBeenCalledTimes(4);
      await runtime.stopClaudeMemRuntime();
    } finally {
      release.forEach(resolve => resolve());
      await rm(root, { recursive: true, force: true });
      vi.doUnmock('../src/main/brain/claude-mem-worker.js');
      vi.doUnmock('../src/main/brain/claude-mem-import.js');
      vi.doUnmock('../src/main/brain/recall.js');
      vi.doUnmock('../src/main/brain/claude-mem-deletion-journal.js');
      vi.doUnmock('../src/main/brain/claude-mem-client.js');
      vi.doUnmock('../src/main/brain/claude-mem-hooks.js');
      vi.doUnmock('../src/main/logger.js');
      vi.resetModules();
    }
  });
});
