/**
 * Linux X11 desktop backend. All child commands have fixed argv and no shell.
 * Adapted input semantics from alexshpunt/pi-agent-computer-use (MIT License,
 * Copyright 2026 Alex Shpunt); no Pi runtime or AGPL perception code is bundled.
 */
import { spawn } from 'node:child_process';
import { clipboard } from 'electron';
import { linuxSession } from './linux-availability.js';
import type { Action } from './index.js';
export { linuxSession } from './linux-availability.js';

/** Linux accepts the common action vocabulary, not a second model-facing schema. */
export type LinuxAction = Extract<Action, {type:'move'|'click'|'double_click'|'scroll'|'drag'|'keypress'|'type'|'brush_stroke'|'sequence'}>;

export type LinuxActionReceipt = { index: number; type: LinuxAction['type']; outcome: 'delivered' | 'refused' | 'unknown'; reason?: string; completedPoints?: number };
export type LinuxActionResult = { receipts: LinuxActionReceipt[] };

export type LinuxBackendState = { backend: 'x11' | 'wayland' | 'unavailable'; capture: boolean; input: boolean; reason: string };

/** Python's standard-library ctypes calls the installed X11 and XTest libraries directly.
 * No package installation, root access or generated binary is needed. */
const X11 = String.raw`
import ctypes, ctypes.util, json, sys, time, signal
from ctypes import c_void_p, c_int, c_uint, c_ulong, c_char_p
try:
    x = ctypes.CDLL('libX11.so.6'); t = ctypes.CDLL('libXtst.so.6')
    x.XOpenDisplay.argtypes=[c_char_p]; x.XOpenDisplay.restype=c_void_p
    x.XDefaultScreen.argtypes=[c_void_p]; x.XDefaultScreen.restype=c_int
    x.XDisplayWidth.argtypes=[c_void_p,c_int]; x.XDisplayWidth.restype=c_int
    x.XDisplayHeight.argtypes=[c_void_p,c_int]; x.XDisplayHeight.restype=c_int
    x.XStringToKeysym.argtypes=[c_char_p]; x.XStringToKeysym.restype=c_ulong
    x.XKeysymToKeycode.argtypes=[c_void_p,c_ulong]; x.XKeysymToKeycode.restype=c_uint
    x.XFlush.argtypes=[c_void_p]; x.XFlush.restype=c_int
    x.XSync.argtypes=[c_void_p,c_int]; x.XSync.restype=c_int
    x.XCloseDisplay.argtypes=[c_void_p]
    t.XTestFakeMotionEvent.argtypes=[c_void_p,c_int,c_int,c_int,c_ulong]
    t.XTestFakeButtonEvent.argtypes=[c_void_p,c_uint,c_int,c_ulong]
    t.XTestFakeKeyEvent.argtypes=[c_void_p,c_uint,c_int,c_ulong]
    t.XTestQueryExtension.argtypes=[c_void_p,c_void_p,c_void_p,c_void_p,c_void_p]; t.XTestQueryExtension.restype=c_int
    d = x.XOpenDisplay(None)
    if not d: raise RuntimeError('Cannot open the X11 display (check DISPLAY and Xauthority)')
    screen=x.XDefaultScreen(d); w=x.XDisplayWidth(d,screen); h=x.XDisplayHeight(d,screen)
    if w<1 or h<1 or w>16384 or h>16384: raise RuntimeError('Invalid X11 screen geometry')
    e=c_int();v=c_int();major=c_int();minor=c_int()
    if not t.XTestQueryExtension(d,ctypes.byref(e),ctypes.byref(v),ctypes.byref(major),ctypes.byref(minor)): raise RuntimeError('XTest extension unavailable')
    held_buttons=set(); held_keys=set()
    stopped=False
    def ensure_active():
        if stopped: raise RuntimeError('Emergency stop requested')
    def move(px,py):
        ensure_active()
        if not (0<=px<w and 0<=py<h): raise RuntimeError('Coordinates outside current X11 screen')
        if t.XTestFakeMotionEvent(d,screen,px,py,0)==0: raise RuntimeError('X11 pointer rejected')
    def button(n,down):
        ensure_active()
        if down: held_buttons.add(n)
        if t.XTestFakeButtonEvent(d,n,int(down),0)==0: raise RuntimeError('X11 mouse button rejected')
        if not down: held_buttons.discard(n)
    def key(name,down):
        ensure_active()
        ks=x.XStringToKeysym(name.encode('ascii')); code=x.XKeysymToKeycode(d,ks)
        if not code: raise RuntimeError('Key unavailable on the X11 keyboard layout')
        if down: held_keys.add(code)
        if t.XTestFakeKeyEvent(d,code,int(down),0)==0: raise RuntimeError('X11 key rejected')
        if not down: held_keys.discard(code)
    def release_all():
        failure=None
        for n in list(held_buttons):
            try:
                if t.XTestFakeButtonEvent(d,n,0,0)==0 and failure is None: failure=RuntimeError('X11 mouse release rejected')
            except Exception as e:
                if failure is None: failure=e
            finally: held_buttons.discard(n)
        for code in list(held_keys):
            try:
                if t.XTestFakeKeyEvent(d,code,0,0)==0 and failure is None: failure=RuntimeError('X11 key release rejected')
            except Exception as e:
                if failure is None: failure=e
            finally: held_keys.discard(code)
        x.XFlush(d); x.XSync(d,0)
        if failure is not None: raise failure
    def emergency_release(_signum, _frame):
        global stopped
        stopped=True
        try: release_all()
        finally: raise SystemExit(143)
    signal.signal(signal.SIGTERM, emergency_release)
    def press(keys):
        pressed=[]
        try:
            for name in keys: key(name,True); pressed.append(name)
        finally:
            for name in reversed(pressed): key(name,False)
    cmd=json.loads(sys.argv[1]);
    if cmd['type']=='probe': print(json.dumps({'width':w,'height':h})); sys.exit(0)
    if cmd['type']=='keycode':
        code=x.XKeysymToKeycode(d,x.XStringToKeysym(cmd['name'].encode('ascii')))
        if not code: raise RuntimeError('Key unavailable on the X11 keyboard layout')
        print(json.dumps({'keycode':code})); sys.exit(0)
    def run_action(action):
        kind=action['type']; btn={'left':1,'middle':2,'right':3}.get(action.get('button','left'),1)
        if kind=='move':
            move(action['x'],action['y'])
        elif kind in ('click','double_click'):
            move(action['x'],action['y'])
            count=action.get('count',2 if kind=='double_click' else 1)
            for i in range(count):
                button(btn,True);button(btn,False)
                if i+1<count: time.sleep(0.04)
        elif kind=='drag':
            pts=action['path']; count=max(len(pts)-1,action.get('steps',20)); duration=action.get('duration_ms',500)/1000
            samples=[]
            for i in range(count+1):
                pos=i/count*(len(pts)-1); j=min(int(pos),len(pts)-2); frac=pos-j
                samples.append((round(pts[j]['x']+(pts[j+1]['x']-pts[j]['x'])*frac),round(pts[j]['y']+(pts[j+1]['y']-pts[j]['y'])*frac)))
            start=time.monotonic(); move(*samples[0]); button(btn,True)
            try:
                for i,p in enumerate(samples[1:],1):
                    move(*p)
                    target=start+duration*i/count
                    delay=target-time.monotonic()
                    if delay>0: time.sleep(delay)
            finally: button(btn,False)
        elif kind=='brush_stroke':
            pts=action['path']; duration=action.get('duration_ms',500)/1000
            interval=action.get('sample_interval_ms',16)/1000
            count=max(len(pts)-1,1,int(duration/interval) if interval>0 else 1); samples=[]
            for i in range(count+1):
                pos=i/count*(len(pts)-1); j=min(int(pos),len(pts)-2); frac=pos-j
                samples.append((round(pts[j]['x']+(pts[j+1]['x']-pts[j]['x'])*frac),round(pts[j]['y']+(pts[j+1]['y']-pts[j]['y'])*frac)))
            start=time.monotonic(); move(*samples[0]); button(1,True)
            try:
                for i,p in enumerate(samples[1:],1):
                    move(*p)
                    target=start+duration*i/count; delay=target-time.monotonic()
                    if delay>0: time.sleep(delay)
            finally: button(1,False)
        elif kind=='scroll':
            move(action['x'],action['y'])
            for axis,positive,negative in [('scroll_y',4,5),('scroll_x',6,7)]:
                n=action.get(axis,0)
                for _ in range(abs(n)): button(positive if n>0 else negative,True);button(positive if n>0 else negative,False)
        elif kind=='keypress': press(action['keys'])
        elif kind=='type': press(['Control_L','v'])
        else: raise RuntimeError('Unsupported XTest action')
        x.XFlush(d); x.XSync(d,0)
    try:
        for action in cmd['actions']:
            if action['type']=='sequence':
                for step in action['steps']:
                    wait=step.get('wait_ms',0)
                    if wait: time.sleep(wait/1000)
                    run_action(step['action'])
            else: run_action(action)
    finally: release_all()
    print(json.dumps({'width':w,'height':h,'completed':len(cmd['actions'])}))
except Exception as e:
    print(json.dumps({'error':str(e)[:180]}));sys.exit(1)
finally:
    if 'd' in locals() and d:
        try: release_all()
        except Exception: pass
        x.XCloseDisplay(d)
`;

const KEY_NAMES: Record<string,string> = {
  ctrl: 'Control_L', control: 'Control_L', shift: 'Shift_L', alt: 'Alt_L', super: 'Super_L', meta: 'Super_L',
  enter: 'Return', return: 'Return', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'BackSpace',
  delete: 'Delete', space: 'space', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next', insert: 'Insert'
};
export function linuxKeys(keys: readonly string[]): string[] {
  if (!keys.length || keys.length>6) throw new Error('Invalid key chord');
  const mappedKeys = keys.map(key => {
    const name = key.trim().toLowerCase();
    const mapped = KEY_NAMES[name] ?? (/^[a-z0-9]$/.test(name) || /^f(?:[1-9]|1[0-2])$/.test(name) ? name : null);
    if (!mapped) throw new Error('Unsupported Linux key: '+key.slice(0,20));
    return mapped;
  });
  if (new Set(mappedKeys).size !== mappedKeys.length) throw new Error('Duplicate key in Linux chord');
  return mappedKeys;
}

export function createEscapeTripletDetector(escapeKeycode: number, onStop: () => void, now: () => number = Date.now): (keycode: number) => void {
  let presses: number[] = [];
  let stopped = false;
  return keycode => {
    if (stopped || keycode !== escapeKeycode) return;
    const at = now();
    presses = presses.filter(value => at >= value && at - value <= 1000);
    presses.push(at);
    if (presses.length >= 3) { stopped = true; presses = []; onStop(); }
  };
}

export function createXInputRawKeyPressParser(onKeypress: (keycode: number) => void, ignoredSourceId: number): (chunk: string) => void {
  let buffer = '';
  let event: string[] = [];
  const flush = (): void => {
    if (!event[0]?.startsWith('EVENT type 13 (RawKeyPress)')) { event = []; return; }
    const detail = event.map(line => /^\s*detail:\s*(\d+)\s*$/.exec(line)).find(Boolean);
    const source = event.map(line => /^\s*source:\s*(\d+)\s*$/.exec(line)).find(Boolean);
    // Raw events from XTest are still RawKeyPress events. Only a known,
    // non-XTEST source is eligible for the physical emergency gesture.
    if (detail && source && Number(source[1]) !== ignoredSourceId) onKeypress(Number(detail[1]));
    event = [];
  };
  return chunk => {
    buffer = (buffer + chunk).slice(-8192);
    const lines = buffer.split(/\r?\n/); buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (/^EVENT /.test(line)) { flush(); event = [line]; }
      else if (event.length) event.push(line);
    }
  };
}

let escapeChild: ReturnType<typeof spawn> | null = null;
let escapeStartPromise: Promise<boolean> | null = null;
let escapeGeneration = 0;
export function startLinuxEscapeListener(onEmergencyStop: () => void): Promise<boolean> {
  if (linuxSession() !== 'x11') return Promise.resolve(false);
  if (escapeChild && escapeChild.exitCode === null) return escapeStartPromise ?? Promise.resolve(true);
  if (escapeStartPromise) return escapeStartPromise;
  const startGeneration = escapeGeneration;
  const starting = startLinuxEscapeListenerInternal(onEmergencyStop, startGeneration);
  escapeStartPromise = starting;
  void starting.then(() => { if (escapeStartPromise === starting && !escapeChild) escapeStartPromise = null; });
  return starting;
}
async function startLinuxEscapeListenerInternal(onEmergencyStop: () => void, startGeneration: number): Promise<boolean> {
  let keycode: number;
  let xTestKeyboardId: number;
  try {
    const result = JSON.parse((await runtime.run('python3', ['-c', X11, JSON.stringify({type:'keycode',name:'Escape'})])).toString('utf8')) as {keycode?: number};
    if (!Number.isInteger(result.keycode) || !result.keycode) return false;
    keycode = result.keycode;
    const devices = (await runtime.run('xinput', ['list','--id-only','Virtual core XTEST keyboard'])).toString('utf8').trim();
    if (!/^\d+$/.test(devices)) return false;
    xTestKeyboardId = Number(devices);
  } catch { return false; }
  if (startGeneration !== escapeGeneration) return false;
  const started = new Promise<boolean>(resolve => {
    const child = (runtime.spawn ?? spawn)('xinput', ['test-xi2', '--root'], { shell: false, stdio: ['ignore','pipe','ignore'] });
    escapeChild = child;
    const detect = createEscapeTripletDetector(keycode, onEmergencyStop);
    const parse = createXInputRawKeyPressParser(detect, xTestKeyboardId);
    let settled = false;
    let didStart = false;
    const finish = (value: boolean): void => { if (settled) return; settled = true; resolve(value); };
    child.once('spawn', () => {
      if (startGeneration !== escapeGeneration || escapeChild !== child) { child.kill('SIGTERM'); finish(false); return; }
      didStart = true; finish(true);
    });
    child.once('error', () => {
      if (escapeChild === child) escapeChild = null;
      finish(false);
      if (didStart && startGeneration === escapeGeneration) onEmergencyStop();
    });
    child.once('close', () => {
      const unexpected = escapeChild === child && startGeneration === escapeGeneration;
      if (escapeChild === child) { escapeChild = null; escapeStartPromise = null; }
      finish(false);
      if (unexpected && didStart) onEmergencyStop();
    });
    child.stdout.on('data', (chunk: Buffer) => parse(chunk.toString('utf8')));
  });
  return started;
}
export function stopLinuxEscapeListener(): void {
  escapeGeneration++;
  const child = escapeChild; escapeChild = null;
  escapeStartPromise = null;
  if (child && child.exitCode === null) child.kill('SIGTERM');
}

export type LinuxRuntime = {
  run(binary: string, args: string[], input?: Buffer, maxBytes?: number, signal?: AbortSignal): Promise<Buffer>;
  capture(width: number): Promise<Buffer>;
  spawn?: typeof spawn;
};

/** A bounded process runner; child output is never treated as a command. */
async function run(binary: string, args: string[], input?: Buffer, maxBytes=1024, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve,reject) => {
    if (signal?.aborted) { reject(new Error('LINUX_INPUT_ABORTED: action was cancelled before dispatch')); return; }
    const child=spawn(binary,args,{stdio:['pipe','pipe','pipe'],env:process.env});
    let actionProcess = false;
    let operationTimeout = 15_000;
    try {
      const payload=JSON.parse(args[2] ?? '{}');
      actionProcess = binary === 'python3' && payload.type === 'actions';
      if (actionProcess && Array.isArray(payload.actions) && payload.actions.some((action:any)=>action.type==='sequence')) {
        operationTimeout = 30*60_000;
      }
    } catch { /* probe or non-JSON invocation */ }
    if (actionProcess) activeInputChild = child;
    const chunks: Buffer[]=[];let size=0;let error='';let settled=false;let timedOut=false;let killTimer:NodeJS.Timeout|undefined;
    let abort: (() => void) | undefined;
    const done=(reason?: Error) => {if(settled)return;settled=true;clearTimeout(timer);if(killTimer)clearTimeout(killTimer);if(abort)signal?.removeEventListener('abort',abort);if(reason)reject(reason);else resolve(Buffer.concat(chunks));};
    // Do not release the serialized input lease when kill is merely requested:
    // wait for child close so an old XTest process cannot overlap the next action.
    const stopChild = (reason:string) => { if(timedOut)return; timedOut=true;error=reason;child.kill('SIGTERM');killTimer=setTimeout(()=>child.kill('SIGKILL'),500); };
    const timer=setTimeout(()=>stopChild('Linux desktop command timed out; action outcome unknown'),operationTimeout);
    abort = (): void => stopChild('LINUX_INPUT_ABORTED: action was cancelled after dispatch; outcome unknown');
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>maxBytes){stopChild('Linux desktop output too large; action outcome unknown');}else chunks.push(chunk);});
    child.stderr.on('data',(chunk:Buffer)=>{error=(error+chunk.toString()).slice(-250);});
    child.on('error',err=>{if(activeInputChild===child)activeInputChild=null;done(err);});
    child.on('close',code=>{if(activeInputChild===child)activeInputChild=null;done(timedOut?new Error(`${error || 'Linux desktop process stopped'}; action outcome unknown`):code===0?undefined:new Error(`Linux desktop ${binary} exited ${code}: ${error.slice(-160)}`));});
    child.stdin.on('error',()=>undefined);
    child.stdin.end(input);
  });
}

async function capture(width: number): Promise<Buffer> {
  // xwd emits the real root window, ffmpeg converts it to a bounded PNG in memory.
  return new Promise((resolve,reject)=>{
    const xwd=spawn('xwd',['-root','-silent'],{stdio:['ignore','pipe','pipe']});
    const ffmpeg=spawn('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-f','xwd_pipe','-i','pipe:0',
      '-vf',`scale='min(${width},iw)':-2`,'-frames:v','1','-f','image2pipe','-vcodec','png','pipe:1'],{stdio:['pipe','pipe','pipe']});
    let bytes=0;const chunks:Buffer[]=[];let err='';let done=false;let xwdSize=0;
    const finish=(failure?:Error)=>{if(done)return;done=true;clearTimeout(timer);xwd.kill();ffmpeg.kill();if(failure)reject(failure);else resolve(Buffer.concat(chunks));};
    const timer=setTimeout(()=>finish(new Error('Linux screenshot timed out')),12000);
    xwd.stdout.on('data',(chunk:Buffer)=>{xwdSize+=chunk.length;if(xwdSize>80*1024*1024){finish(new Error('X11 capture exceeds memory limit'));return;} if(!ffmpeg.stdin.destroyed&&!ffmpeg.stdin.write(chunk))xwd.stdout.pause();});
    ffmpeg.stdin.on('drain',()=>xwd.stdout.resume());
    xwd.stdout.on('end',()=>ffmpeg.stdin.end());
    ffmpeg.stdin.on('error',()=>undefined);
    ffmpeg.stdout.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>5_000_000)finish(new Error('Linux screenshot is too large'));else chunks.push(chunk);});
    ffmpeg.stderr.on('data',(chunk:Buffer)=>{err=(err+chunk.toString()).slice(-220);});
    xwd.on('error',e=>finish(new Error('xwd unavailable: '+e.message)));
    ffmpeg.on('error',e=>finish(new Error('ffmpeg unavailable: '+e.message)));
    xwd.on('close',code=>{if(code!==0)finish(new Error(`X11 capture failed (${code})`));});
    ffmpeg.on('close',code=>finish(code===0 && bytes>24?undefined:new Error(`X11 PNG conversion failed (${code}): ${err}`)));
  });
}

const real:LinuxRuntime={run,capture,spawn};let runtime:LinuxRuntime=real;
export function configureLinuxRuntimeForTests(value:Partial<LinuxRuntime>|null):void {runtime=value?{...real,...value}:real;}
function ensureX11():void {
  const kind=linuxSession();
  if(kind==='wayland')throw new Error('WAYLAND_CAPTURE_UNAVAILABLE: X11 screenshot and XTest input require an X11 session; Wayland desktop observation uses the separately authorized portal path.');
  if(kind!=='x11')throw new Error('LINUX_DISPLAY_UNAVAILABLE: no X11 DISPLAY is configured.');
}
export async function linuxDimensions():Promise<{width:number;height:number}> {
  ensureX11();
  const data=JSON.parse((await runtime.run('python3',['-c',X11,JSON.stringify({type:'probe'})])).toString('utf8')) as {width?:number;height?:number;error?:string};
  if(data.error||!Number.isInteger(data.width)||!Number.isInteger(data.height))throw new Error(data.error||'X11 geometry unavailable');
  return {width:data.width!,height:data.height!};
}
export async function linuxCapture(maxWidth=1280):Promise<{width:number;height:number;nativeWidth:number;nativeHeight:number;data:string}> {
  const dimensions=await linuxDimensions();
  const png=await runtime.capture(maxWidth);
  if(png.length<24||png.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw new Error('X11 capture returned an invalid PNG');
  const width=png.readUInt32BE(16),height=png.readUInt32BE(20);
  if(!width||!height||width>maxWidth||height>16384)throw new Error('X11 capture returned invalid dimensions');
  return {...dimensions,nativeWidth:dimensions.width,nativeHeight:dimensions.height,width,height,data:png.toString('base64')};
}
let inputQueue: Promise<unknown> = Promise.resolve();
let inputGeneration = 0;
let activeInputChild: ReturnType<typeof spawn> | null = null;
let inputStopped = true;
/** Synchronous emergency stop: fences queued work and asks the active XTest process
 * to run its SIGTERM handler, which releases every held key/button before exit. */
export function stopLinuxInput(): void {
  inputStopped = true;
  inputGeneration++;
  activeInputChild?.kill('SIGTERM');
}
export function linuxInputGeneration(): number { return inputGeneration; }
/** Only an explicit user re-enable of /controlar-maquina may clear the emergency latch. */
export function resumeLinuxInput(): void { inputStopped = false; inputGeneration++; }
const MAX_ACTIONS = 200;
const MAX_SEQUENCE_STEPS = 2000;
function validateLinuxAction(action: LinuxAction, width: number, height: number, depth = 0): string | null {
  const point = (p: {x:number;y:number}) => Number.isInteger(p.x) && Number.isInteger(p.y) && p.x >= 0 && p.y >= 0 && p.x < width && p.y < height;
  if (action.type === 'sequence') {
    if (depth !== 0 || !action.steps.length || action.steps.length > MAX_SEQUENCE_STEPS) return 'INVALID_SEQUENCE';
    let total = 0;
    for (const step of action.steps) {
      const wait = step.wait_ms ?? 0; total += wait;
      if (step.action.type === 'drag' || step.action.type === 'brush_stroke') total += step.action.duration_ms ?? 500;
      if (!Number.isInteger(wait) || wait < 0 || wait > 5000) return 'INVALID_SEQUENCE_WAIT';
      const reason = validateLinuxAction(step.action, width, height, depth + 1);
      if (reason) return reason;
    }
    return total > 900_000 ? 'SEQUENCE_TIME_BUDGET_EXCEEDED' : null;
  }
  if (action.type === 'brush_stroke' && action.pressure !== undefined) return 'PRESSURE_UNSUPPORTED_XTEST';
  if (action.type === 'move' || action.type === 'click' || action.type === 'double_click' || action.type === 'scroll') {
    if (!point(action)) return 'COORDINATE_OUT_OF_BOUNDS';
    if ('count' in action && action.count !== undefined && (!Number.isInteger(action.count) || action.count < 1 || action.count > 3)) return 'INVALID_CLICK_COUNT';
    if ('button' in action && action.button !== undefined && !['left','middle','right'].includes(action.button)) return 'INVALID_BUTTON';
    if (action.type === 'scroll' && (!Number.isInteger(action.scroll_x ?? 0) || !Number.isInteger(action.scroll_y ?? 0) || Math.abs(action.scroll_x ?? 0) > 100 || Math.abs(action.scroll_y ?? 0) > 100)) return 'INVALID_SCROLL_DETENTS';
    return null;
  }
  if (action.type === 'drag' || action.type === 'brush_stroke') {
    if (action.path.length < 2 || action.path.length > 200 || !action.path.every(point)) return 'INVALID_PATH';
    const duration = action.duration_ms ?? 500;
    if (!Number.isInteger(duration) || duration < 0 || duration > 10_000) return 'INVALID_DURATION';
    if (action.type === 'drag' && action.steps !== undefined && (!Number.isInteger(action.steps) || action.steps < 1 || action.steps > 200)) return 'INVALID_DRAG_STEPS';
    if (action.type === 'brush_stroke' && action.sample_interval_ms !== undefined && (!Number.isInteger(action.sample_interval_ms) || action.sample_interval_ms < 1 || action.sample_interval_ms > 100)) return 'INVALID_SAMPLE_INTERVAL';
    if (action.type === 'drag' && action.button !== undefined && !['left','middle','right'].includes(action.button)) return 'INVALID_BUTTON';
    return null;
  }
  if (action.type === 'keypress') {
    try { linuxKeys(action.keys); return null; } catch { return 'INVALID_KEY_CHORD'; }
  }
  if (action.type === 'type') return action.text.length <= 4000 && !action.text.includes('\0') ? null : 'INVALID_TEXT';
  return 'UNSUPPORTED_ACTION';
}

export interface LinuxActOptions { signal?: AbortSignal; authorize?: () => Promise<boolean> }
export function linuxAct(actions:LinuxAction[], options: LinuxActOptions = {}):Promise<LinuxActionResult> {
  const admittedGeneration = inputGeneration;
  const task = inputQueue.then(() => executeLinuxActions(actions, admittedGeneration, options));
  inputQueue = task.catch(() => undefined);
  return task;
}
async function executeLinuxActions(actions:LinuxAction[], admittedGeneration: number, options: LinuxActOptions):Promise<LinuxActionResult> {
  const denied = (reason: string): LinuxActionResult => ({ receipts: Array.isArray(actions)
    ? actions.map((action,index)=>({index,type:action?.type ?? 'move',outcome:'refused',reason}))
    : [{index:0,type:'move',outcome:'refused',reason:'INVALID_ACTION_BATCH'}] });
  const stillAuthorized = async (): Promise<boolean> => {
    if (inputStopped || admittedGeneration !== inputGeneration || options.signal?.aborted) return false;
    if (options.authorize && !await options.authorize()) return false;
    return !inputStopped && admittedGeneration === inputGeneration && !options.signal?.aborted;
  };
  if (!await stillAuthorized()) return denied('COMPUTER_CONTROL_REVOKED');
  if (inputStopped) return { receipts: Array.isArray(actions) ? actions.map((action,index)=>({index,type:action?.type ?? 'move',outcome:'refused',reason:'EMERGENCY_STOP_LATCHED'})) :
    [{index:0,type:'move',outcome:'refused',reason:'INVALID_ACTION_BATCH'}] };
  try { ensureX11(); }
  catch (error) {
    const reason = error instanceof Error ? error.message : 'LINUX_DISPLAY_UNAVAILABLE';
    return { receipts: Array.isArray(actions) ? actions.map((action,index)=>({index,type:action?.type ?? 'move',outcome:'refused',reason})) :
      [{index:0,type:'move',outcome:'refused',reason:'INVALID_ACTION_BATCH'}] };
  }
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > MAX_ACTIONS) {
    return { receipts: [{index:0,type:'move',outcome:'refused',reason:'INVALID_ACTION_BATCH'}] };
  }
  let dimensions: {width:number;height:number};
  try { dimensions = await linuxDimensions(); }
  catch (error) { return { receipts: actions.map((action,index)=>({index,type:action.type,outcome:'refused',reason:error instanceof Error ? error.message : 'X11_UNAVAILABLE'})) }; }
  if (!await stillAuthorized()) return denied('COMPUTER_CONTROL_REVOKED_DURING_PREFLIGHT');
  const invalid = actions.map(action => validateLinuxAction(action, dimensions.width, dimensions.height));
  const invalidIndex = invalid.findIndex(Boolean);
  if (invalidIndex >= 0) return { receipts: actions.map((action,index)=>({index,type:action.type,outcome:'refused',reason:invalid[index] ?? 'BATCH_PREFLIGHT_REFUSED'})) };
  const receipts: LinuxActionReceipt[] = [];
  // Text is pasted via the Electron clipboard owner, rather than typed with layout-dependent keysyms.
  // A clipboard grant must have been checked by the registrar before a type step reaches here.
  for(const [index,action] of actions.entries()){
    try {
      if (!await stillAuthorized()) {
        receipts.push({index,type:action.type,outcome:'refused',reason:'EMERGENCY_STOPPED'});
        for(let later=index+1;later<actions.length;later++) receipts.push({index:later,type:actions[later]!.type,outcome:'refused',reason:'EMERGENCY_STOPPED'});
        break;
      }
      if(action.type!=='type') {
        const result=JSON.parse((await runtime.run('python3',['-c',X11,JSON.stringify({type:'actions',actions:[action]})],undefined,1024,options.signal)).toString('utf8')) as {error?:string};
        if(result.error) throw new Error(result.error);
      } else {
        const old=await clipboard.readText();
        if (!await stillAuthorized()) { receipts.push({index,type:action.type,outcome:'refused',reason:'COMPUTER_CONTROL_REVOKED'}); break; }
        await clipboard.writeText(action.text);
        try {
          if (!await stillAuthorized()) {
            receipts.push({index,type:action.type,outcome:'refused',reason:'EMERGENCY_STOPPED'});
            for(let later=index+1;later<actions.length;later++) receipts.push({index:later,type:actions[later]!.type,outcome:'refused',reason:'EMERGENCY_STOPPED'});
            break;
          }
          const result=JSON.parse((await runtime.run('python3',['-c',X11,JSON.stringify({type:'actions',actions:[{type:'type'}]})],undefined,1024,options.signal)).toString('utf8')) as {error?:string};
          if(result.error)throw new Error(result.error);
          await new Promise(resolve=>setTimeout(resolve,120));
        } finally {
          if(await clipboard.readText()===action.text)await clipboard.writeText(old);
        }
      }
      if (!await stillAuthorized()) {
        receipts.push({index,type:action.type,outcome:'unknown',reason:'EMERGENCY_STOP_DURING_INPUT'});
        for(let later=index+1;later<actions.length;later++) receipts.push({index:later,type:actions[later]!.type,outcome:'refused',reason:'EMERGENCY_STOPPED'});
        break;
      }
      receipts.push({index,type:action.type,outcome:'delivered'});
    } catch (error) {
      // Once a native subprocess has been dispatched, an error cannot prove that
      // zero input reached X11. Treat it as unknown and never retry automatically.
      receipts.push({index,type:action.type,outcome:'unknown',reason:error instanceof Error ? error.message.slice(0,160) : 'XTEST_OUTCOME_UNKNOWN'});
      for(let later=index+1;later<actions.length;later++) receipts.push({index:later,type:actions[later]!.type,outcome:'refused',reason:'PREVIOUS_ACTION_UNKNOWN'});
      break;
    }
  }
  return { receipts };
}
