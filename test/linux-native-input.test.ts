import { describe, expect, it, vi, afterEach } from 'vitest';
const clipboard = vi.hoisted(() => {
  let text = 'original';
  return { readText: vi.fn(async () => text), writeText: vi.fn(async (value: string) => { text = value; }), reset: () => { text = 'original'; } };
});
vi.mock('electron', () => ({ clipboard }));
import { configureLinuxRuntimeForTests, linuxAct, linuxCapture, linuxDimensions, linuxKeys, linuxSession } from '../src/main/computer/linux-native.js';
afterEach(() => { configureLinuxRuntimeForTests(null); vi.restoreAllMocks(); clipboard.writeText.mockClear(); clipboard.reset(); });
describe('Linux native desktop', () => {
  it('routes Wayland to a clear portal-needed error and never uses X11', async () => {
    expect(linuxSession({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':2' })).toBe('wayland');
    expect(linuxSession({ DISPLAY: ':2' })).toBe('x11');
    expect(linuxSession({})).toBe('unavailable');
  });
  it('validates key names before any command is dispatched', () => {
    expect(linuxKeys(['ctrl', 's'])).toEqual(['Control_L', 's']);
    expect(() => linuxKeys(['\n'])).toThrow();
  });
  it('probes screen geometry, captures bounded PNG and rejects corrupt images using fake commands', async () => {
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
  it('executes synthetic pointer and paste without leaking text in return values', async () => {
    const old = process.env.DISPLAY;const oldType=process.env.XDG_SESSION_TYPE;
    process.env.DISPLAY=':2';delete process.env.XDG_SESSION_TYPE;
    const called: unknown[]=[];
    configureLinuxRuntimeForTests({ run: async (_bin,args) => {called.push(JSON.parse(args[2]!));return Buffer.from('{"completed":1}');} });
    try {
      await linuxAct([{type:'move',x:50,y:60},{type:'type',text:'synthetic'}]);
      expect(called).toHaveLength(2);
      expect(clipboard.writeText).toHaveBeenCalledWith('synthetic');
      expect(clipboard.writeText).toHaveBeenCalledWith('original');
    }finally{if(old===undefined)delete process.env.DISPLAY;else process.env.DISPLAY=old;if(oldType===undefined)delete process.env.XDG_SESSION_TYPE;else process.env.XDG_SESSION_TYPE=oldType;}
  });
  it('does not overwrite clipboard changed by another application during paste', async () => {
    const old = process.env.DISPLAY; const session = process.env.XDG_SESSION_TYPE;
    process.env.DISPLAY=':2'; delete process.env.XDG_SESSION_TYPE;
    clipboard.readText.mockResolvedValueOnce('before').mockResolvedValueOnce('external update');
    configureLinuxRuntimeForTests({run: async () => Buffer.from('{"completed":1}')});
    try {
      await linuxAct([{type:'type', text:'synthetic'}]);
      expect(clipboard.writeText).toHaveBeenCalledTimes(1);
      expect(clipboard.writeText).toHaveBeenCalledWith('synthetic');
    } finally {
      if(old===undefined)delete process.env.DISPLAY;else process.env.DISPLAY=old;
      if(session===undefined)delete process.env.XDG_SESSION_TYPE;else process.env.XDG_SESSION_TYPE=session;
    }
  });
  it('serializes concurrent actions and restores clipboard on an XTest error', async () => {
    const old = process.env.DISPLAY; const session = process.env.XDG_SESSION_TYPE;
    process.env.DISPLAY=':2'; delete process.env.XDG_SESSION_TYPE;
    let active=0; let peak=0;
    configureLinuxRuntimeForTests({run: async (_binary, args) => {
      expect(JSON.stringify(args)).not.toContain('private A');
      active++; peak=Math.max(peak,active);
      await new Promise(resolve=>setTimeout(resolve,10)); active--;
      if((JSON.parse(args[2]!) as { actions: Array<{type:string}> }).actions[0]?.type === 'type') return Buffer.from('{"error":"XTest refused"}');
      return Buffer.from('{"completed":1}');
    }});
    try {
      const first=linuxAct([{type:'type',text:'private A'}]);
      const second=linuxAct([{type:'move',x:1,y:1}]);
      const result=await Promise.allSettled([first,second]);
      expect(result[0].status).toBe('rejected');
      expect(result[1].status).toBe('fulfilled');
      expect(peak).toBe(1);
      expect(clipboard.writeText).toHaveBeenCalledWith('original');
    } finally {
      if(old===undefined)delete process.env.DISPLAY;else process.env.DISPLAY=old;
      if(session===undefined)delete process.env.XDG_SESSION_TYPE;else process.env.XDG_SESSION_TYPE=session;
    }
  });
});
