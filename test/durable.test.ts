import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const renameSyncMock = vi.hoisted(() => vi.fn());
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, renameSync: renameSyncMock };
});

import { getLog, resetLoggerForTests } from '../src/main/logger.js';
import {
  durableRevision,
  flushDurable,
  initDurableStore,
  readDurable,
  recoverDurable,
  resetDurableForTests,
  writeDurableNow,
  writeDurableNowIf,
  writeDurableSoon,
  writeDurableSnapshotSoon
} from '../src/main/durable.js';

const cleanup: string[] = [];

it('invalidates only the recovered ledger projection after a successful atomic recovery', async () => {
  const dir = await tempStore();
  await writeDurableNow('probe', []);
  const before = durableRevision('probe'), other = durableRevision('other');
  const file = path.join(dir, 'state', 'probe.json');
  await fs.writeFile(file, '{broken');
  const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('injected recovery failure'));
  await expect(recoverDurable('probe', [])).rejects.toThrow('injected recovery failure');
  expect(durableRevision('probe')).toBe(before);
  rename.mockRestore();
  await recoverDurable('probe', []);
  expect(durableRevision('probe')).toBeGreaterThan(before);
  expect(durableRevision('other')).toBe(other);
});

afterEach(async () => {
  vi.restoreAllMocks();
  renameSyncMock.mockReset();
  resetDurableForTests();
  resetLoggerForTests();
  for (const dir of cleanup.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempStore(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clf-durable-'));
  cleanup.push(dir);
  initDurableStore(dir);
  return dir;
}

describe('durable state commit boundary', () => {
  it('does not commit a revoked ACK during a held temporary-file write', async () => {
    await tempStore();
    await writeDurableNow('receipt', { state: 'tool' });
    const realWrite = fs.writeFile.bind(fs);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    const write = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      if (first && String(args[0]).endsWith('receipt.json.tmp')) {
        first = false;
        entered();
        await held;
      }
      return realWrite(...args);
    });
    let allowed = true;
    const pending = writeDurableNowIf('receipt', { state: 'sent' }, async () => allowed);
    try {
      await started;
      allowed = false;
      release();
      expect(await pending).toBe(false);
      expect(await readDurable('receipt')).toEqual({ state: 'tool' });
    } finally {
      release();
      write.mockRestore();
    }
  });
  it('cancels a synchronous grant commit when logout happens during temporary-file writing',async()=>{
    const dir=await tempStore();
    const realWrite=fs.writeFile.bind(fs);
    let entered!:()=>void,release!:()=>void;
    const started=new Promise<void>(resolve=>{entered=resolve;});
    const held=new Promise<void>(resolve=>{release=resolve;});
    const write=vi.spyOn(fs,'writeFile').mockImplementation(async(...args)=>{
      if(String(args[0]).endsWith('approval-project-grants.json.tmp')) {
        entered();await held;
      }
      return realWrite(...args);
    });
    let epoch=1;
    const pending=writeDurableNowIf('approval-project-grants',{grants:['should-not-commit']},
      ()=>epoch===1,true);
    try {
      await started;
      epoch=2;
      release();
      expect(await pending).toBe(false);
      expect(renameSyncMock).not.toHaveBeenCalled();
      expect(await readDurable('approval-project-grants',{strict:true})).toBeNull();
      await flushDurable();
      expect(await readDurable('approval-project-grants',{strict:true})).toBeNull();
      await expect(fs.stat(path.join(dir,'state','approval-project-grants.json.tmp')))
        .rejects.toMatchObject({code:'ENOENT'});
    } finally {release();write.mockRestore();}
  });
  it('keeps synchronous authority validation and atomic rename in the same event-loop turn', async () => {
    await tempStore();
    let revoked = false;
    const realRenameSync = (await vi.importActual<typeof import('node:fs')>('node:fs')).renameSync;
    renameSyncMock.mockImplementation((from, to) => {
      expect(revoked).toBe(false);
      return realRenameSync(from, to);
    });
    const committed = writeDurableNowIf('native-claim', { owner: 'generation-a' }, () => {
      queueMicrotask(() => { revoked = true; });
      return !revoked;
    }, true);
    expect(await committed).toBe(true);
    await Promise.resolve();
    expect(revoked).toBe(true);
    expect(renameSyncMock).toHaveBeenCalledTimes(1);
    await expect(readDurable('native-claim')).resolves.toEqual({ owner: 'generation-a' });
  });
  it('allows a missing strict ledger and reads a committed one', async () => {
    await tempStore();
    await expect(readDurable('probe', { strict: true })).resolves.toBeNull();
    await writeDurableNow('probe', { generation: 1 });
    await expect(readDurable('probe', { strict: true })).resolves.toEqual({ generation: 1 });
  });

  it.each(['malformed JSON', 'JSON null'])('rejects %s without exposing its contents, preserving tolerant reads', async kind => {
    const dir = await tempStore();
    await writeDurableNow('probe', {});
    const file = path.join(dir, 'state', 'probe.json');
    const broken = kind === 'JSON null' ? 'null' : '{"private-diagnostic":"fixture-only"';
    await fs.writeFile(file, broken);
    await expect(readDurable('probe', { strict: true })).rejects.toThrow(/^Could not read probe state$/);
    await expect(readDurable('probe')).resolves.toBeNull();
    expect(await fs.readFile(file, 'utf8')).toBe(broken);
  });

  it('rejects a strict I/O failure instead of treating it as a missing ledger', async () => {
    await tempStore();
    vi.spyOn(fs, 'readFile').mockRejectedValue(Object.assign(new Error('fixture-only diagnostic'), { code: 'EACCES' }));
    await expect(readDurable('probe', { strict: true })).rejects.toThrow(/^Could not read probe state$/);
    await expect(readDurable('probe')).resolves.toBeNull();
  });

  it('logs once why a strict read failed, naming only the safe cause, and again when the cause changes (#2308)', async () => {
    const dir = await tempStore();
    await writeDurableNow('probe', {});
    const file = path.join(dir, 'state', 'probe.json');
    await fs.writeFile(file, '{"private-diagnostic":"fixture-only"');
    for (let i = 0; i < 3; i++) await expect(readDurable('probe', { strict: true })).rejects.toThrow();
    const read = vi.spyOn(fs, 'readFile').mockRejectedValue(Object.assign(new Error(`read '${file}' fixture-only`), { code: 'EBUSY' }));
    for (let i = 0; i < 3; i++) await expect(readDurable('probe', { strict: true })).rejects.toThrow();
    read.mockRestore();
    const lines = getLog().map(entry => entry.message).filter(line => line.includes('probe state'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('damaged');
    expect(lines[1]).toContain('EBUSY');
    expect(lines.join('\n')).not.toMatch(/fixture-only|private-diagnostic/);
    // A read that works again clears the memory, so a later failure is reported again.
    await writeDurableNow('probe', {});
    await readDurable('probe', { strict: true });
    await fs.writeFile(file, 'null');
    await expect(readDurable('probe', { strict: true })).rejects.toThrow();
    expect(getLog().map(entry => entry.message).filter(line => line.includes('probe state'))).toHaveLength(3);
  });

  it('logs once when a tolerant read finds a damaged file and treats it as empty, without its content', async () => {
    const dir = await tempStore();
    // A file that is not there is the normal first run: still silent.
    await expect(readDurable('probe')).resolves.toBeNull();
    expect(getLog().map(entry => entry.message).filter(line => line.includes('probe state'))).toHaveLength(0);
    await writeDurableNow('probe', {});
    const file = path.join(dir, 'state', 'probe.json');
    const broken = '{"private-diagnostic":"fixture-only"';
    await fs.writeFile(file, broken);
    for (let i = 0; i < 3; i++) await expect(readDurable('probe')).resolves.toBeNull();
    const lines = getLog().map(entry => entry.message).filter(line => line.includes('probe state'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('damaged');
    expect(lines[0]).not.toMatch(/fixture-only|private-diagnostic/);
    // The file is left as it is, and a strict read of the same file does not log it a second time.
    expect(await fs.readFile(file, 'utf8')).toBe(broken);
    await expect(readDurable('probe', { strict: true })).rejects.toThrow();
    expect(getLog().map(entry => entry.message).filter(line => line.includes('probe state'))).toHaveLength(1);
    // A file that reads again clears the memory, so a later damage is reported again.
    await writeDurableNow('probe', {});
    await readDurable('probe');
    await fs.writeFile(file, broken);
    await expect(readDurable('probe')).resolves.toBeNull();
    expect(getLog().map(entry => entry.message).filter(line => line.includes('probe state'))).toHaveLength(2);
  });

  it('keeps the strict failure memory across a tolerant read of a file that still fails strictly (#2308)', async () => {
    const dir = await tempStore();
    await writeDurableNow('probe', {});
    await fs.writeFile(path.join(dir, 'state', 'probe.json'), 'null');
    await expect(readDurable('probe', { strict: true })).rejects.toThrow();
    await expect(readDurable('probe')).resolves.toBeNull();
    await expect(readDurable('probe', { strict: true })).rejects.toThrow();
    expect(getLog().map(entry => entry.message).filter(line => line.includes('probe state'))).toHaveLength(1);
  });

  it('starts independent pending files during flush without duplicating an active immediate write', async () => {
    await tempStore();
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const realRename = fs.rename.bind(fs);
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return realRename(...args);
    });
    const first = writeDurableNow('first', { version: 1 });
    await blocked;
    writeDurableSoon('independent', { ready: true });
    const flushing = flushDurable();
    try {
      await vi.waitFor(async () => expect(await readDurable('independent')).toEqual({ ready: true }));
    } finally { release(); }
    await Promise.all([first, flushing]);
    expect(rename).toHaveBeenCalledTimes(2);
  });

  it('lets an independent file commit while preserving the blocked file FIFO', async () => {
    await tempStore();
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return realRename(...args);
    });
    const first = writeDurableNow('first', { version: 1 });
    await blocked;
    const second = writeDurableNow('first', { version: 2 });
    try {
      await writeDurableNow('independent', { ready: true });
      await expect(readDurable('independent')).resolves.toEqual({ ready: true });
      await expect(readDurable('first')).resolves.toBeNull();
    } finally { release(); }
    await Promise.all([first, second]);
    await expect(readDurable('first')).resolves.toEqual({ version: 2 });
  });

  it('coalesces lazy allocations and retains a captured snapshot after a failed write', async () => {
    await tempStore();
    let version = 1;
    const snapshot = vi.fn(() => ({ version }));
    for (let i = 0; i < 50; i++) writeDurableSnapshotSoon('projection', snapshot);
    expect(snapshot).not.toHaveBeenCalled();
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('busy'));
    await expect(flushDurable()).rejects.toThrow('busy');
    expect(snapshot).toHaveBeenCalledTimes(1);
    version = 2;
    rename.mockRestore();
    await flushDurable();
    expect(snapshot).toHaveBeenCalledTimes(1);
    await expect(readDurable('projection')).resolves.toEqual({ version: 1 });
  });

  it('never substitutes a later lazy projection for an immediate commit generation', async () => {
    await tempStore();
    const writes: unknown[] = [];
    const realWrite = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      writes.push(JSON.parse(String(args[1])));
      return realWrite(...args);
    });
    const immediate = writeDurableNow('projection', { version: 1 });
    writeDurableSnapshotSoon('projection', () => ({ version: 2 }));
    await immediate;
    await flushDurable();
    expect(writes).toEqual([{ version: 1 }, { version: 2 }]);
  });

  it('rejects a failed immediate atomic rename and preserves the snapshot for retry', async () => {
    await tempStore();
    const busy = Object.assign(new Error('injected rename contention'), { code: 'EBUSY' });
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(busy);

    await expect(writeDurableNow('probe', { generation: 1 })).rejects.toMatchObject({ code: 'EBUSY' });
    expect(rename).toHaveBeenCalledTimes(1);

    rename.mockRestore();
    await flushDurable();
    await expect(readDurable('probe')).resolves.toEqual({ generation: 1 });
  });

  it('never lets an older in-flight generation erase a newer pending value', async () => {
    await tempStore();
    let releaseRename: () => void = () => undefined;
    const renameEntered = new Promise<void>((resolve) => {
      vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
        resolve();
        await new Promise<void>((release) => {
          releaseRename = release;
        });
        return vi.importActual<typeof import('node:fs/promises')>('node:fs/promises').then((real) =>
          real.rename(args[0] as string, args[1] as string)
        );
      });
    });

    try {
      const first = writeDurableNow('probe', { generation: 1 });
      await renameEntered;
      writeDurableSoon('probe', { generation: 2 });
      releaseRename();
      await first;
      await flushDurable();

      await expect(readDurable('probe')).resolves.toEqual({ generation: 2 });
    } finally {
      releaseRename();
    }
  });

  it('notifies only the persisted newer generation when an overlapping older write fails', async () => {
    await tempStore();
    const notifications: string[] = [];
    const firstNotified = vi.fn(() => { notifications.push('first'); });
    const secondNotified = vi.fn(() => { notifications.push('second'); });
    let renameEntered!: () => void;
    let releaseRename!: () => void;
    const entered = new Promise<void>(resolve => { renameEntered = resolve; });
    const held = new Promise<void>(resolve => { releaseRename = resolve; });
    const realRename = fs.rename.bind(fs);
    const failure = Object.assign(new Error('injected first-generation failure'), { code: 'EBUSY' });
    let attempts = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
      if (String(args[1]).endsWith('probe.json') && ++attempts === 1) {
        renameEntered();
        await held;
        throw failure;
      }
      return realRename(...args);
    });

    const first = writeDurableNow('probe', { generation: 1 }, { onPersisted: firstNotified });
    await entered;
    const second = writeDurableNow('probe', { generation: 2 }, { onPersisted: secondNotified });
    expect(notifications).toEqual([]);
    releaseRename();

    await expect(first).rejects.toMatchObject({ code: 'EBUSY' });
    await second;
    expect(notifications).toEqual(['second']);
    expect(firstNotified).not.toHaveBeenCalled();
    expect(secondNotified).toHaveBeenCalledTimes(1);
    await flushDurable();
    expect(notifications).toEqual(['second']);
    await expect(readDurable('probe')).resolves.toEqual({ generation: 2 });
  });

  it('flushes pending state even when its debounce timer is no longer the authority', async () => {
    await tempStore();
    writeDurableSoon('probe', { generation: 3 });
    await flushDurable();
    await expect(readDurable('probe')).resolves.toEqual({ generation: 3 });
  });

  it('attempts every pending state file even when one shutdown flush fails', async () => {
    await tempStore();
    const failed = Object.assign(new Error('injected swarm rename failure'), { code: 'EBUSY' });
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith(`${path.sep}swarm.json`)) throw failed;
      return realRename(from, to);
    });

    // Keep the failing entry first: the regression is that flushDurable used to throw here
    // and never even try the unrelated continuation snapshot queued behind it.
    writeDurableSoon('swarm', { run: 1 });
    writeDurableSoon('continuations', { token: 'safe' });

    await expect(flushDurable()).rejects.toMatchObject({ code: 'EBUSY' });
    await expect(readDurable('continuations')).resolves.toEqual({ token: 'safe' });
  });
});
