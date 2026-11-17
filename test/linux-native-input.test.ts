import { describe, expect, it, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configureLinuxRuntimeForTests, createEscapeTripletDetector, createXInputRawKeyPressParser, linuxAct, linuxCapture, linuxDimensions, linuxInputGeneration, linuxKeys, linuxSession, startLinuxEscapeListener, stopLinuxInput, resumeLinuxInput, stopLinuxEscapeListener } from '../src/main/computer/linux-native.js';
afterEach(() => { stopLinuxInput(); stopLinuxEscapeListener(); configureLinuxRuntimeForTests(null); vi.restoreAllMocks(); });
describe('Linux native desktop', () => {
  it('keeps the embedded X11 probe syntactically valid', () => {
    const source=readFileSync(fileURLToPath(new URL('../src/main/computer/linux-native.ts',import.meta.url)),'utf8');
    const match=source.match(/const X11 = String\.raw`([\s\S]*?)`;\s*\n/);
    expect(match?.[1]).toBeTruthy();
    execFileSync('python3',['-c','import ast,sys; ast.parse(sys.stdin.read())'],{input:match![1],stdio:['pipe','pipe','pipe']});
  });
  it('routes Wayland to a clear portal-needed error and never uses X11', () => {
    expect(linuxSession({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':2' })).toBe('wayland');
    expect(linuxSession({ DISPLAY: ':2' })).toBe('x11');
    expect(linuxSession({})).toBe('unavailable');
  });
  it('describes the Wayland limitation as screenshot capture, not native input', async () => {
    const old = process.env.DISPLAY; const oldType = process.env.XDG_SESSION_TYPE;
    process.env.DISPLAY = ':2'; process.env.XDG_SESSION_TYPE = 'wayland';
    const run = vi.fn(async () => Buffer.from('{}'));
    configureLinuxRuntimeForTests({ run });
    try {
      await expect(linuxDimensions()).rejects.toThrow(/WAYLAND_CAPTURE_UNAVAILABLE: X11 screenshot and XTest input require an X11 session/i);
      expect(run).not.toHaveBeenCalled();
    } finally {
      if (old === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = old;
      if (oldType === undefined) delete process.env.XDG_SESSION_TYPE; else process.env.XDG_SESSION_TYPE = oldType;
    }
  });
  it('validates key names before any command is dispatched', () => {
    expect(linuxKeys(['ctrl', 's'])).toEqual(['Control_L', 's']);
    expect(() => linuxKeys(['\n'])).toThrow();
  });
  it('probes screen geometry and captures bounded PNG using fake commands', async () => {
    const old = process.env.DISPLAY; const oldType = process.env.XDG_SESSION_TYPE;
    process.env.DISPLAY = ':2'; delete process.env.XDG_SESSION_TYPE;
    const png = Buffer.alloc(24); Buffer.from('89504e470d0a1a0a','hex').copy(png); png.writeUInt32BE(640,16);png.writeUInt32BE(360,20);
    const calls: string[]=[];
    configureLinuxRuntimeForTests({ run: async (bin) => { calls.push(bin);return Buffer.from('{"width":1280,"height":720}'); }, capture: async () => png });
    try {
      expect(await linuxDimensions()).toEqual({width:1280,height:720});
      expect(await linuxCapture(640)).toMatchObject({width:640,height:360,nativeWidth:1280,nativeHeight:720});
      expect(calls).toEqual(['python3','python3']);
    } finally { if(old===undefined)delete process.env.DISPLAY;else process.env.DISPLAY=old;if(oldType===undefined)delete process.env.XDG_SESSION_TYPE;else process.env.XDG_SESSION_TYPE=oldType; }
  });
  it('dispatches validated physical actions through the XTest runtime after explicit re-enable', async () => {
    const old = process.env.DISPLAY; const oldType = process.env.XDG_SESSION_TYPE;
    process.env.DISPLAY = ':2'; delete process.env.XDG_SESSION_TYPE;
    const calls: unknown[] = [];
    configureLinuxRuntimeForTests({ run: async (_bin, args) => {
      const command = JSON.parse(args[2] ?? '{}'); calls.push(command);
      return Buffer.from(command.type === 'probe' ? '{"width":1280,"height":720}' : '{"completed":1}');
    } });
    try {
      resumeLinuxInput();
      const result = await linuxAct([{type:'click',x:1,y:1},{type:'keypress',keys:['ctrl','s']}]);
      expect(result.receipts).toHaveLength(2);
      expect(result.receipts.every(row => row.outcome === 'delivered')).toBe(true);
      expect(calls.filter((row: any) => row.type === 'actions')).toHaveLength(2);
    } finally { stopLinuxInput(); if(old===undefined)delete process.env.DISPLAY;else process.env.DISPLAY=old;if(oldType===undefined)delete process.env.XDG_SESSION_TYPE;else process.env.XDG_SESSION_TYPE=oldType; }
  });
  it('aborts a dispatched XTest action on Stop and refuses queued work from the old generation', async () => {
    const old = process.env.DISPLAY; const oldType = process.env.XDG_SESSION_TYPE;
    process.env.DISPLAY = ':2'; delete process.env.XDG_SESSION_TYPE;
    let release!: (value: Buffer) => void;
    let actionStarted!: () => void;
    const started = new Promise<void>(resolve => { actionStarted = resolve; });
    configureLinuxRuntimeForTests({ run: async (_bin, args, _input, _max, signal) => {
      const command = JSON.parse(args[2] ?? '{}');
      if (command.type === 'probe') return Buffer.from('{"width":1280,"height":720}');
      actionStarted();
      return new Promise<Buffer>(resolve => { release = resolve; signal?.addEventListener('abort', () => resolve(Buffer.from('{}')), { once: true }); });
    } });
    try {
      resumeLinuxInput();
      const pending = linuxAct([{type:'drag',path:[{x:1,y:1},{x:100,y:100}],duration_ms:1000}]);
      await started;
      stopLinuxInput();
      release(Buffer.from('{}'));
      const result = await pending;
      expect(result.receipts[0]).toMatchObject({outcome:'unknown',reason:'EMERGENCY_STOP_DURING_INPUT'});
      const denied = await linuxAct([{type:'move',x:1,y:1}]);
      expect(denied.receipts[0]?.outcome).toBe('refused');
    } finally { stopLinuxInput(); if(old===undefined)delete process.env.DISPLAY;else process.env.DISPLAY=old;if(oldType===undefined)delete process.env.XDG_SESSION_TYPE;else process.env.XDG_SESSION_TYPE=oldType; }
  });
  it('advances the input generation on Stop and only explicit reactivation clears the latch', async () => {
    const before = linuxInputGeneration();
    stopLinuxInput();
    const stopped = linuxInputGeneration();
    expect(stopped).toBe(before + 1);
    const denied = await linuxAct([{type:'move',x:1,y:1}]);
    expect(denied.receipts[0]).toMatchObject({outcome:'refused'});
    resumeLinuxInput();
    expect(linuxInputGeneration()).toBe(stopped + 1);
    expect(linuxInputGeneration()).toBe(stopped + 1);
  });
  it('recognizes three physical raw Escape keypresses within one second', () => {
    let now = 1000; const stopped = vi.fn();
    const detect = createEscapeTripletDetector(9, stopped, () => now);
    detect(10); detect(9); now += 250; detect(9); now += 250; detect(9);
    expect(stopped).toHaveBeenCalledTimes(1);
    detect(9); expect(stopped).toHaveBeenCalledTimes(1);
  });
  it('emergency listener consumes XInput2 RawKeyPress only, not synthetic core XTest key events', () => {
    const keypress = vi.fn();
    const parse = createXInputRawKeyPressParser(keypress, 5);
    parse('EVENT type 2 (KeyPress)\n    detail: 9\nEVENT type 13 (RawKeyPress)\n    detail: 9\n    source: 5\n');
    parse('EVENT type 13 (RawKeyPress)\n    source: 7\n    detail: 9\nEVENT type 14 (RawKeyRelease)\n    detail: 9\n');
    expect(keypress).toHaveBeenCalledTimes(1);
    expect(keypress).toHaveBeenCalledWith(9);
  });
  it('shares a pending Escape-listener start and globally stops if the listener exits unexpectedly', async () => {
    const old = process.env.DISPLAY; const oldType = process.env.XDG_SESSION_TYPE;
    process.env.DISPLAY = ':2'; delete process.env.XDG_SESSION_TYPE;
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; exitCode: number | null; kill: ReturnType<typeof vi.fn> };
    child.stdout = new EventEmitter(); child.exitCode = null; child.kill = vi.fn(() => true);
    const spawn = vi.fn(() => { queueMicrotask(() => child.emit('spawn')); return child as never; });
    const run = vi.fn(async (_binary: string, args: string[]) => Buffer.from(args[0] === 'list' ? '5\n' : '{"keycode":9}'));
    configureLinuxRuntimeForTests({ run, spawn: spawn as never });
    try {
      const emergency = vi.fn();
      const first = startLinuxEscapeListener(emergency);
      const second = startLinuxEscapeListener(emergency);
      expect(await first).toBe(true);
      expect(await second).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(1);
      child.emit('close', 1);
      expect(emergency).toHaveBeenCalledTimes(1);
    } finally {
      stopLinuxEscapeListener();
      if (old === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = old;
      if (oldType === undefined) delete process.env.XDG_SESSION_TYPE; else process.env.XDG_SESSION_TYPE = oldType;
    }
  });
  it('cancels a listener process that has been spawned but has not emitted its spawn event', async () => {
    const old = process.env.DISPLAY; const oldType = process.env.XDG_SESSION_TYPE;
    process.env.DISPLAY = ':2'; delete process.env.XDG_SESSION_TYPE;
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; exitCode: number | null; kill: ReturnType<typeof vi.fn> };
    child.stdout = new EventEmitter(); child.exitCode = null; child.kill = vi.fn(() => true);
    const spawn = vi.fn(() => child as never);
    configureLinuxRuntimeForTests({
      run: async (_binary, args) => Buffer.from(args[0] === 'list' ? '5' : '{"keycode":9}'),
      spawn: spawn as never
    });
    try {
      const starting = startLinuxEscapeListener(vi.fn());
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
      stopLinuxEscapeListener();
      child.emit('spawn');
      expect(await starting).toBe(false);
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    } finally {
      stopLinuxEscapeListener();
      if (old === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = old;
      if (oldType === undefined) delete process.env.XDG_SESSION_TYPE; else process.env.XDG_SESSION_TYPE = oldType;
    }
  });
});
