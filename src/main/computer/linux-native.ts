/**
 * Linux X11 desktop backend. All child commands have fixed argv and no shell.
 * Adapted input semantics from alexshpunt/pi-agent-computer-use (MIT License,
 * Copyright 2026 Alex Shpunt); no Pi runtime or AGPL perception code is bundled.
 */
import { spawn } from 'node:child_process';
import { clipboard } from 'electron';
import { linuxSession } from './linux-availability.js';
import { linuxMonitorTopologyFingerprint, parseXrandrMonitors, pathWithinLinuxMonitors, pointWithinLinuxMonitors,
  normalizeLinuxMonitorsToVirtualRoot, type LinuxMonitorInfo } from '../../shared/linux-monitors.js';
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
import ctypes, json, sys, time, signal, subprocess, re, math
from ctypes import c_void_p, c_int, c_uint, c_ulong, c_long, c_char_p
input_started=False
class PolicyRefusal(Exception):
    def __init__(self, code): self.code=code
def mark_input_started():
    global input_started
    input_started=True
try:
    x = ctypes.CDLL('libX11.so.6'); t = ctypes.CDLL('libXtst.so.6')
    x.XOpenDisplay.argtypes=[c_char_p]; x.XOpenDisplay.restype=c_void_p
    x.XDefaultScreen.argtypes=[c_void_p]; x.XDefaultScreen.restype=c_int
    x.XDefaultRootWindow.argtypes=[c_void_p]; x.XDefaultRootWindow.restype=c_ulong
    x.XDisplayWidth.argtypes=[c_void_p,c_int]; x.XDisplayWidth.restype=c_int
    x.XDisplayHeight.argtypes=[c_void_p,c_int]; x.XDisplayHeight.restype=c_int
    x.XStringToKeysym.argtypes=[c_char_p]; x.XStringToKeysym.restype=c_ulong
    x.XKeysymToKeycode.argtypes=[c_void_p,c_ulong]; x.XKeysymToKeycode.restype=c_uint
    x.XFlush.argtypes=[c_void_p]; x.XFlush.restype=c_int
    x.XSync.argtypes=[c_void_p,c_int]; x.XSync.restype=c_int
    x.XCloseDisplay.argtypes=[c_void_p]
    x.XGrabServer.argtypes=[c_void_p]; x.XUngrabServer.argtypes=[c_void_p]
    x.XGetInputFocus.argtypes=[c_void_p,ctypes.POINTER(c_ulong),ctypes.POINTER(c_int)]; x.XGetInputFocus.restype=c_int
    x.XQueryTree.argtypes=[c_void_p,c_ulong,ctypes.POINTER(c_ulong),ctypes.POINTER(c_ulong),ctypes.POINTER(ctypes.POINTER(c_ulong)),ctypes.POINTER(c_uint)]; x.XQueryTree.restype=c_int
    x.XFree.argtypes=[c_void_p]; x.XFree.restype=c_int
    x.XGetGeometry.argtypes=[c_void_p,c_ulong,ctypes.POINTER(c_ulong),ctypes.POINTER(c_int),ctypes.POINTER(c_int),ctypes.POINTER(c_uint),ctypes.POINTER(c_uint),ctypes.POINTER(c_uint),ctypes.POINTER(c_uint)]; x.XGetGeometry.restype=c_int
    x.XTranslateCoordinates.argtypes=[c_void_p,c_ulong,c_ulong,c_int,c_int,ctypes.POINTER(c_int),ctypes.POINTER(c_int),ctypes.POINTER(c_ulong)]; x.XTranslateCoordinates.restype=c_int
    x.XInternAtom.argtypes=[c_void_p,c_char_p,c_int]; x.XInternAtom.restype=c_ulong
    x.XGetWindowProperty.argtypes=[c_void_p,c_ulong,c_ulong,c_long,c_long,c_int,c_ulong,ctypes.POINTER(c_ulong),ctypes.POINTER(c_int),ctypes.POINTER(c_ulong),ctypes.POINTER(c_ulong),ctypes.POINTER(c_void_p)]; x.XGetWindowProperty.restype=c_int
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
    server_grabbed=False
    def ensure_active():
        if stopped: raise RuntimeError('Emergency stop requested')
    cmd=json.loads(sys.argv[1])
    def read_topology():
        result=subprocess.run(['xrandr','--current'],capture_output=True,text=True,timeout=2,check=True)
        rows=[]
        for line in result.stdout.splitlines():
            match=re.match(r'^(\S+)\s+connected(?:\s+(primary))?(?:\s+(\d{1,5})x(\d{1,5})([+-]\d{1,6})([+-]\d{1,6}))?(?:\s|$)',line)
            if match and match.group(3):
                rows.append([match.group(1),int(match.group(5)),int(match.group(6)),int(match.group(3)),int(match.group(4)),bool(match.group(2))])
        if not rows: raise RuntimeError('No connected X11 monitors')
        origin_x=min(0,min(row[1] for row in rows)); origin_y=min(0,min(row[2] for row in rows))
        bounding_right=max(row[1]+row[3] for row in rows); bounding_bottom=max(row[2]+row[4] for row in rows)
        if (origin_x<0 or origin_y<0) and (bounding_right-origin_x!=w or bounding_bottom-origin_y!=h):
            raise RuntimeError('Negative XRandR origin cannot be verified against the X11 virtual root')
        for row in rows:
            row[1]-=origin_x; row[2]-=origin_y
            if row[1]<0 or row[2]<0 or row[1]+row[3]>w or row[2]+row[4]>h:
                raise RuntimeError('X11 monitor outside virtual root')
        return sorted(rows,key=lambda row:row[0])
    def ensure_topology():
        if read_topology()!=cmd.get('topology'): raise RuntimeError('X11 monitor topology changed')
    allowed=cmd.get('allowed',[])
    def rect_allowed(x0,y0,width,height):
        if width<1 or height<1: return False
        x1=x0+width; y1=y0+height
        edges=sorted({y0,y1,*[max(y0,r[2]) for r in allowed if r[2]<y1 and r[2]+r[4]>y0],
                      *[min(y1,r[2]+r[4]) for r in allowed if r[2]<y1 and r[2]+r[4]>y0]})
        for top,bottom in zip(edges,edges[1:]):
            if bottom<=top: continue
            spans=sorted((r[1],r[1]+r[3]) for r in allowed if r[2]<=top and r[2]+r[4]>=bottom)
            covered=x0
            for left,right in spans:
                if left>covered: break
                covered=max(covered,right)
                if covered>=x1: break
            if covered<x1: return False
        return len(edges)>=2
    def ensure_keyboard_target():
        target=cmd.get('keyboard_target')
        if not isinstance(target,dict) or type(target.get('pid')) is not int or target['pid']<1:
            raise PolicyRefusal('KEYBOARD_TARGET_UNVERIFIABLE')
        bounds=target.get('bounds')
        if not isinstance(bounds,dict) or not all(isinstance(bounds.get(k),(int,float)) and math.isfinite(bounds[k]) for k in ('x','y','width','height')) or bounds['width']<1 or bounds['height']<1:
            raise PolicyRefusal('KEYBOARD_TARGET_UNVERIFIABLE')
        focus=c_ulong(); revert=c_int()
        if x.XGetInputFocus(d,ctypes.byref(focus),ctypes.byref(revert))==0 or focus.value in (0,1):
            raise PolicyRefusal('KEYBOARD_FOCUS_UNVERIFIED')
        root=x.XDefaultRootWindow(d); current=focus.value; focused_candidates=[]
        pid_atom=x.XInternAtom(d,b'_NET_WM_PID',0)
        def window_pid(window):
            actual_type=c_ulong(); actual_format=c_int(); count=c_ulong(); remaining=c_ulong(); data=c_void_p()
            status=x.XGetWindowProperty(d,window,pid_atom,0,1,0,0,ctypes.byref(actual_type),ctypes.byref(actual_format),
                                        ctypes.byref(count),ctypes.byref(remaining),ctypes.byref(data))
            try:
                if status!=0 or actual_format.value!=32 or count.value<1 or not data.value: return None
                return int(ctypes.cast(data,ctypes.POINTER(c_ulong))[0] & 0xffffffff)
            finally:
                if data.value: x.XFree(data)
        def window_rect(window):
            geometry_root=c_ulong(); gx=c_int(); gy=c_int(); gw=c_uint(); gh=c_uint(); border=c_uint(); depth=c_uint()
            if x.XGetGeometry(d,window,ctypes.byref(geometry_root),ctypes.byref(gx),ctypes.byref(gy),
                              ctypes.byref(gw),ctypes.byref(gh),ctypes.byref(border),ctypes.byref(depth))==0:
                return None
            rx=c_int(); ry=c_int(); child=c_ulong()
            if x.XTranslateCoordinates(d,window,root,0,0,ctypes.byref(rx),ctypes.byref(ry),ctypes.byref(child))==0:
                return None
            return (rx.value-border.value,ry.value-border.value,gw.value+2*border.value,gh.value+2*border.value)
        for _ in range(64):
            if window_pid(current)==target['pid']:
                rect=window_rect(current)
                if rect and all(abs(rect[i]-float(bounds[k]))<=2 for i,k in enumerate(('x','y','width','height'))):
                    focused_candidates.append(rect)
            root_return=c_ulong(); parent=c_ulong(); children=ctypes.POINTER(c_ulong)(); count=c_uint()
            if x.XQueryTree(d,current,ctypes.byref(root_return),ctypes.byref(parent),ctypes.byref(children),ctypes.byref(count))==0:
                raise PolicyRefusal('KEYBOARD_FOCUS_UNVERIFIED')
            if children: x.XFree(children)
            if current==root or parent.value==root: break
            if parent.value in (0,current): raise PolicyRefusal('KEYBOARD_FOCUS_UNVERIFIED')
            current=parent.value
        else: raise PolicyRefusal('KEYBOARD_FOCUS_UNVERIFIED')
        if len(focused_candidates)!=1:
            raise PolicyRefusal('KEYBOARD_FOCUS_MISMATCH')
        if not rect_allowed(*focused_candidates[0]):
            raise PolicyRefusal('KEYBOARD_TARGET_OUTSIDE_AUTHORIZED_MONITORS')
    def point_allowed(px,py):
        return any(px>=r[1] and py>=r[2] and px<r[1]+r[3] and py<r[2]+r[4] for r in allowed)
    def segment_allowed(a,b):
        intervals=[]
        for r in allowed:
            low=0.0; high=1.0; valid=True
            for start,delta,minimum,maximum in ((a[0],b[0]-a[0],r[1],r[1]+r[3]),(a[1],b[1]-a[1],r[2],r[2]+r[4])):
                if delta==0:
                    if start<minimum or start>=maximum: valid=False; break
                else:
                    first=(minimum-start)/delta; last=(maximum-start)/delta
                    if first>last: first,last=last,first
                    low=max(low,first); high=min(high,last)
                    if low>high: valid=False; break
            if valid and high>=0 and low<=1: intervals.append((max(0.0,low),min(1.0,high)))
        intervals.sort()
        covered=0.0
        for start,end in intervals:
            if start>covered+1e-9: return False
            covered=max(covered,end)
            if covered>=1.0-1e-9: return True
        return False
    def path_allowed(points):
        if len(points)<2 or not all(point_allowed(p['x'],p['y']) for p in points): return False
        return all(segment_allowed((a['x'],a['y']),(b['x'],b['y'])) for a,b in zip(points,points[1:]))
    def move(px,py):
        ensure_active()
        ensure_topology()
        if not (0<=px<w and 0<=py<h): raise RuntimeError('Coordinates outside current X11 screen')
        if not point_allowed(px,py): raise RuntimeError('Coordinates outside authorized X11 monitors')
        mark_input_started()
        if t.XTestFakeMotionEvent(d,screen,px,py,0)==0: raise RuntimeError('X11 pointer rejected')
    def button(n,down):
        ensure_active()
        ensure_topology()
        if down: held_buttons.add(n)
        mark_input_started()
        if t.XTestFakeButtonEvent(d,n,int(down),0)==0: raise RuntimeError('X11 mouse button rejected')
        if not down: held_buttons.discard(n)
    def key(name,down):
        ensure_active()
        ensure_topology()
        ensure_keyboard_target()
        ks=x.XStringToKeysym(name.encode('ascii')); code=x.XKeysymToKeycode(d,ks)
        if not code: raise RuntimeError('Key unavailable on the X11 keyboard layout')
        mark_input_started()
        if t.XTestFakeKeyEvent(d,code,int(down),0)==0: raise RuntimeError('X11 key rejected')
        if down: held_keys.add(code)
        else: held_keys.discard(code)
    def release_all():
        global server_grabbed
        failure=None
        for n in list(held_buttons):
            try:
                if t.XTestFakeButtonEvent(d,n,0,0)==0 and failure is None: failure=RuntimeError('X11 mouse release rejected')
            except Exception as e:
                if failure is None: failure=e
            finally: held_buttons.discard(n)
        own_grab=bool(held_keys) and not server_grabbed
        if own_grab:
            x.XGrabServer(d); x.XSync(d,0); server_grabbed=True
        try:
            for code in list(held_keys):
                try:
                    if t.XTestFakeKeyEvent(d,code,0,0)==0 and failure is None: failure=RuntimeError('X11 key release rejected')
                except Exception as e:
                    if failure is None: failure=e
                finally: held_keys.discard(code)
            x.XFlush(d); x.XSync(d,0)
        finally:
            if own_grab:
                x.XUngrabServer(d); server_grabbed=False; x.XSync(d,0)
        if failure is not None: raise failure
    def emergency_release(_signum, _frame):
        global stopped
        stopped=True
        try: release_all()
        finally: raise SystemExit(143)
    signal.signal(signal.SIGTERM, emergency_release)
    def press(keys):
        global server_grabbed
        ensure_active(); ensure_topology()
        x.XGrabServer(d); x.XSync(d,0); server_grabbed=True
        pressed=[]
        try:
            for name in keys:
                pressed.append(name)
                key(name,True)
        finally:
            try:
                for name in reversed(pressed):
                    code=x.XKeysymToKeycode(d,x.XStringToKeysym(name.encode('ascii')))
                    if code in held_keys: key(name,False)
                x.XFlush(d); x.XSync(d,0)
            finally:
                x.XUngrabServer(d); server_grabbed=False; x.XSync(d,0)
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
            if not path_allowed(pts): raise RuntimeError('Trajectory crosses an unauthorized X11 monitor or gap')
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
            if not path_allowed(pts): raise RuntimeError('Trajectory crosses an unauthorized X11 monitor or gap')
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
        ensure_topology()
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
    if isinstance(e,PolicyRefusal) and not input_started:
        print(json.dumps({'refused':e.code}));sys.exit(0)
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

export interface LinuxKeyboardWindowTarget { id: string; pid: number; x: number; y: number; width: number; height: number }
/** agent-desktop 1.0.2's Linux id is AT-SPI bus/path identity, not an XID.
 * Resolve it only through its freshly verified process and exact window bounds. */
export function linuxKeyboardTargetPayload(target: LinuxKeyboardWindowTarget | null | undefined):
  { pid: number; bounds: { x: number; y: number; width: number; height: number } } | null {
  if (!target || target.id.length > 128 || !/^w-[0-9]+\.[0-9]+-[A-Za-z0-9_-]+$/.test(target.id) ||
      !Number.isSafeInteger(target.pid) || target.pid < 1 || target.pid > 0xffffffff ||
      ![target.x,target.y,target.width,target.height].every(Number.isFinite) || target.width < 1 || target.height < 1)
    return null;
  return { pid: target.pid, bounds: { x: target.x, y: target.y, width: target.width, height: target.height } };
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
  captureMonitor(monitor: LinuxMonitorInfo): Promise<Buffer>;
  spawn?: typeof spawn;
};

export interface LinuxWindowPlacementTarget {
  pid: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LinuxWindowPlacementMonitor {
  x: number;
  y: number;
  width: number;
  height: number;
}

const PLACE_AND_MAXIMIZE_WINDOW = String.raw`
import ctypes, json, sys, time
from ctypes import c_void_p, c_int, c_uint, c_ulong, c_long
class Data(ctypes.Union):
    _fields_=[('b',ctypes.c_char*20),('s',ctypes.c_short*10),('l',c_long*5)]
class ClientMessage(ctypes.Structure):
    _fields_=[('type',c_int),('serial',c_ulong),('send_event',c_int),('display',c_void_p),('window',c_ulong),
              ('message_type',c_ulong),('format',c_int),('data',Data)]
class Event(ctypes.Union):
    _fields_=[('type',c_int),('xclient',ClientMessage),('pad',c_long*24)]
def answer(ok, reason, bounds=None, outer=None):
    print(json.dumps({'ok':ok,'reason':reason,'bounds':bounds,'outerBounds':outer},separators=(',',':')))
try:
    request=json.loads(sys.argv[1])
    pid=request['pid']; expected=request['bounds']; monitor=request['monitor']
    if type(pid) is not int or pid<1 or pid>0xffffffff or any(type(expected[k]) not in (int,float) for k in ('x','y','width','height')):
        raise ValueError('INVALID_TARGET')
    if any(type(monitor[k]) is not int for k in ('x','y','width','height')) or monitor['x']<0 or monitor['y']<0 or monitor['width']<1 or monitor['height']<1:
        raise ValueError('INVALID_MONITOR')
    x=ctypes.CDLL('libX11.so.6')
    x.XOpenDisplay.argtypes=[ctypes.c_char_p]; x.XOpenDisplay.restype=c_void_p
    x.XInternAtom.argtypes=[c_void_p,ctypes.c_char_p,c_int]; x.XInternAtom.restype=c_ulong
    x.XCloseDisplay.argtypes=[c_void_p]
    x.XDefaultRootWindow.argtypes=[c_void_p]; x.XDefaultRootWindow.restype=c_ulong
    x.XQueryTree.argtypes=[c_void_p,c_ulong,ctypes.POINTER(c_ulong),ctypes.POINTER(c_ulong),ctypes.POINTER(ctypes.POINTER(c_ulong)),ctypes.POINTER(c_uint)]; x.XQueryTree.restype=c_int
    x.XFree.argtypes=[c_void_p]
    x.XGetWindowProperty.argtypes=[c_void_p,c_ulong,c_ulong,c_long,c_long,c_int,c_ulong,ctypes.POINTER(c_ulong),ctypes.POINTER(c_int),ctypes.POINTER(c_ulong),ctypes.POINTER(c_ulong),ctypes.POINTER(c_void_p)]; x.XGetWindowProperty.restype=c_int
    x.XGetGeometry.argtypes=[c_void_p,c_ulong,ctypes.POINTER(c_ulong),ctypes.POINTER(c_int),ctypes.POINTER(c_int),ctypes.POINTER(c_uint),ctypes.POINTER(c_uint),ctypes.POINTER(c_uint),ctypes.POINTER(c_uint)]; x.XGetGeometry.restype=c_int
    x.XTranslateCoordinates.argtypes=[c_void_p,c_ulong,c_ulong,c_int,c_int,ctypes.POINTER(c_int),ctypes.POINTER(c_int),ctypes.POINTER(c_ulong)]; x.XTranslateCoordinates.restype=c_int
    x.XSendEvent.argtypes=[c_void_p,c_ulong,c_int,c_long,ctypes.POINTER(Event)]; x.XSendEvent.restype=c_int
    x.XFlush.argtypes=[c_void_p]; x.XFlush.restype=c_int
    x.XSync.argtypes=[c_void_p,c_int]
    d=x.XOpenDisplay(None)
    if not d: answer(False,'X11_UNAVAILABLE'); sys.exit(0)
    root=x.XDefaultRootWindow(d)
    def atom(name): return x.XInternAtom(d,name.encode(),0)
    pid_atom=atom('_NET_WM_PID'); state_atom=atom('_NET_WM_STATE')
    max_v=atom('_NET_WM_STATE_MAXIMIZED_VERT'); max_h=atom('_NET_WM_STATE_MAXIMIZED_HORZ')
    frame_atom=atom('_NET_FRAME_EXTENTS'); moveresize=atom('_NET_MOVERESIZE_WINDOW')
    def prop(window, name, length=16):
        actual=c_ulong(); fmt=c_int(); count=c_ulong(); after=c_ulong(); data=c_void_p()
        status=x.XGetWindowProperty(d,window,name,0,length,0,0,ctypes.byref(actual),ctypes.byref(fmt),ctypes.byref(count),ctypes.byref(after),ctypes.byref(data))
        try:
            if status!=0 or fmt.value!=32 or not data.value: return []
            return [int(ctypes.cast(data,ctypes.POINTER(c_ulong))[i] & 0xffffffff) for i in range(count.value)]
        finally:
            if data.value: x.XFree(data)
    def client_bounds(window):
        r=c_ulong(); gx=c_int(); gy=c_int(); gw=c_uint(); gh=c_uint(); border=c_uint(); depth=c_uint()
        if x.XGetGeometry(d,window,ctypes.byref(r),ctypes.byref(gx),ctypes.byref(gy),ctypes.byref(gw),ctypes.byref(gh),ctypes.byref(border),ctypes.byref(depth))==0: return None
        rx=c_int(); ry=c_int(); child=c_ulong()
        if x.XTranslateCoordinates(d,window,root,0,0,ctypes.byref(rx),ctypes.byref(ry),ctypes.byref(child))==0: return None
        return {'x':rx.value,'y':ry.value,'width':gw.value,'height':gh.value}
    def outer_bounds(window):
        rect=client_bounds(window)
        if not rect: return None
        ext=prop(window,frame_atom,4)
        left,right,top,bottom=ext[:4] if len(ext)>=4 else (0,0,0,0)
        return {'x':rect['x']-left,'y':rect['y']-top,'width':rect['width']+left+right,'height':rect['height']+top+bottom}
    def descendants(parent, depth=0):
        if depth>6: return []
        rr=c_ulong(); pp=c_ulong(); children=ctypes.POINTER(c_ulong)(); count=c_uint()
        if x.XQueryTree(d,parent,ctypes.byref(rr),ctypes.byref(pp),ctypes.byref(children),ctypes.byref(count))==0: return []
        try: rows=[int(children[i]) for i in range(min(count.value,4096))] if children else []
        finally:
            if children: x.XFree(children)
        result=[]
        for child in rows:
            if prop(child,pid_atom,1)[:1]==[pid]: result.append(child)
            if depth<6: result.extend(descendants(child,depth+1))
        return result
    def send(window, message, values):
        event=Event(); event.xclient.type=33; event.xclient.serial=0; event.xclient.send_event=1
        event.xclient.display=d; event.xclient.window=window; event.xclient.message_type=message; event.xclient.format=32
        for i,value in enumerate(values): event.xclient.data.l[i]=int(value)
        sent=x.XSendEvent(d,root,0,0x00180000,ctypes.byref(event))
        x.XFlush(d); x.XSync(d,0)
        return sent!=0
    candidates=[]
    for window in set(descendants(root)):
        rect=client_bounds(window)
        if not rect: continue
        score=sum(abs(rect[k]-float(expected[k])) for k in ('x','y','width','height'))
        if score<=64: candidates.append((score,window,rect))
    candidates.sort(key=lambda row:row[0])
    if not candidates: answer(False,'WINDOW_IDENTITY_NOT_FOUND')
    elif len(candidates)>1 and candidates[1][0]-candidates[0][0]<8: answer(False,'WINDOW_IDENTITY_AMBIGUOUS')
    else:
        score,window,initial=candidates[0]
        if not send(window,moveresize,[0x100|0x1|0x2,monitor['x'],monitor['y'],0,0]): answer(False,'WINDOW_MANAGER_UNAVAILABLE')
        elif not send(window,state_atom,[1,max_v,max_h,1,0]): answer(False,'WINDOW_MANAGER_UNAVAILABLE')
        else:
            stable=0; last=None; final=None; deadline=time.monotonic()+3.0
            while time.monotonic()<deadline:
                if prop(window,pid_atom,1)[:1]!=[pid]: break
                final=client_bounds(window); outer=outer_bounds(window); states=prop(window,state_atom,64)
                inside=outer and outer['x']>=monitor['x'] and outer['y']>=monitor['y'] and outer['x']+outer['width']<=monitor['x']+monitor['width'] and outer['y']+outer['height']<=monitor['y']+monitor['height']
                maximized=max_v in states and max_h in states
                if inside and maximized:
                    key=tuple(final[k] for k in ('x','y','width','height'))+tuple(outer[k] for k in ('x','y','width','height'))
                    stable=stable+1 if key==last else 1; last=key
                    if stable>=3: break
                else: stable=0; last=None
                time.sleep(0.08)
            if final and outer and stable>=3: answer(True,'PLACED_AND_MAXIMIZED',final,outer)
            else: answer(False,'WINDOW_PLACEMENT_UNCONFIRMED',final,outer)
    x.XCloseDisplay(d)
except SystemExit: pass
except Exception as error:
    answer(False,str(error)[:80] if str(error) in ('INVALID_TARGET','INVALID_MONITOR') else 'WINDOW_PLACEMENT_FAILED')
`;

/** Move and maximize one freshly inventoried X11 window; no arbitrary command or shell. */
export async function linuxPlaceAndMaximizeWindow(
  target: LinuxWindowPlacementTarget,
  monitor: LinuxWindowPlacementMonitor,
  signal?: AbortSignal
): Promise<{ ok: boolean; reason: string; bounds?: LinuxWindowPlacementTarget; outerBounds?: Omit<LinuxWindowPlacementTarget, 'pid'> }> {
  ensureX11();
  const validTarget = Number.isSafeInteger(target.pid) && target.pid > 0 && target.pid <= 0xffffffff &&
    [target.x, target.y, target.width, target.height].every(Number.isFinite) && target.width > 0 && target.height > 0;
  const validMonitor = [monitor.x, monitor.y, monitor.width, monitor.height].every(Number.isSafeInteger) &&
    monitor.x >= 0 && monitor.y >= 0 && monitor.width > 0 && monitor.height > 0 &&
    monitor.x + monitor.width <= 16384 && monitor.y + monitor.height <= 16384;
  if (!validTarget || !validMonitor) return { ok: false, reason: 'INVALID_TARGET_OR_MONITOR' };
  const response = JSON.parse((await runtime.run('python3', ['-c', PLACE_AND_MAXIMIZE_WINDOW,
    JSON.stringify({ pid: target.pid, bounds: { x: target.x, y: target.y, width: target.width, height: target.height },
      monitor: { x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height } })], undefined, 2048, signal)).toString('utf8')) as {
      ok?: unknown; reason?: unknown; bounds?: Record<string, unknown> | null; outerBounds?: Record<string, unknown> | null;
    };
  const bounds = response.bounds && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(response.bounds![key]))
    ? { pid: target.pid, x: Number(response.bounds.x), y: Number(response.bounds.y),
      width: Number(response.bounds.width), height: Number(response.bounds.height) } : undefined;
  const outerBounds = response.outerBounds && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(response.outerBounds![key]))
    ? { x: Number(response.outerBounds.x), y: Number(response.outerBounds.y),
      width: Number(response.outerBounds.width), height: Number(response.outerBounds.height) } : undefined;
  const ok = response.ok === true && !!bounds && !!outerBounds;
  const rawReason = typeof response.reason === 'string' ? response.reason.slice(0, 80) : 'WINDOW_PLACEMENT_FAILED';
  return { ok, reason: ok ? rawReason : rawReason === 'PLACED_AND_MAXIMIZED' ? 'WINDOW_PLACEMENT_UNCONFIRMED' : rawReason,
    ...(bounds ? { bounds } : {}), ...(outerBounds ? { outerBounds } : {}) };
}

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

async function captureMonitor(monitor: LinuxMonitorInfo): Promise<Buffer> {
  // Capture only the selected output rectangle. Do not acquire the full X11 root
  // and crop afterward: pixels from unselected monitors must never enter this path.
  if (monitor.x < 0 || monitor.y < 0 || monitor.width < 1 || monitor.height < 1) {
    throw new Error('X11 monitor geometry cannot be captured safely.');
  }
  const display = process.env.DISPLAY;
  if (!display || !/^[A-Za-z0-9:._-]{1,128}$/.test(display)) throw new Error('LINUX_DISPLAY_UNAVAILABLE');
  return new Promise((resolve,reject)=>{
    const ffmpeg=spawn('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-f','x11grab','-framerate','1',
      '-video_size',`${monitor.width}x${monitor.height}`,'-i',`${display}+${monitor.x},${monitor.y}`,
      '-frames:v','1','-f','image2pipe','-vcodec','png','pipe:1'],{stdio:['ignore','pipe','pipe'],env:process.env});
    let bytes=0;const chunks:Buffer[]=[];let err='';let done=false;
    const finish=(failure?:Error)=>{if(done)return;done=true;clearTimeout(timer);ffmpeg.kill();if(failure)reject(failure);else resolve(Buffer.concat(chunks));};
    const timer=setTimeout(()=>finish(new Error('Linux screenshot timed out')),12000);
    ffmpeg.stdout.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>5_000_000)finish(new Error('Linux screenshot is too large'));else chunks.push(chunk);});
    ffmpeg.stderr.on('data',(chunk:Buffer)=>{err=(err+chunk.toString()).slice(-220);});
    ffmpeg.on('error',e=>finish(new Error('ffmpeg x11grab unavailable: '+e.message)));
    ffmpeg.on('close',code=>finish(code===0 && bytes>24?undefined:new Error(`X11 monitor capture failed (${code}): ${err}`)));
  });
}

const real:LinuxRuntime={run,captureMonitor,spawn};let runtime:LinuxRuntime=real;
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
export async function linuxMonitors():Promise<LinuxMonitorInfo[]> {
  ensureX11();
  const output=(await runtime.run('xrandr',['--current'],undefined,128*1024)).toString('utf8');
  const raw = parseXrandrMonitors(output);
  const dimensions = await linuxDimensions();
  return normalizeLinuxMonitorsToVirtualRoot(raw, dimensions.width, dimensions.height);
}
export async function linuxCaptureMonitor(id:string):Promise<{monitor:LinuxMonitorInfo;topologyFingerprint:string;data:string}> {
  const before=await linuxMonitors();
  const monitor=before.find(value=>value.id===id);
  if(!monitor)throw new Error('LINUX_MONITOR_NOT_AVAILABLE');
  const dimensions=await linuxDimensions();
  if(monitor.x<0||monitor.y<0||monitor.x+monitor.width>dimensions.width||monitor.y+monitor.height>dimensions.height)
    throw new Error('LINUX_MONITOR_GEOMETRY_OUTSIDE_ROOT');
  const png=await runtime.captureMonitor(monitor);
  if(png.length<24||png.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw new Error('X11 monitor capture returned an invalid PNG');
  const width=png.readUInt32BE(16),height=png.readUInt32BE(20);
  if(width!==monitor.width||height!==monitor.height)throw new Error('X11 monitor capture returned mismatched dimensions');
  const after=await linuxMonitors();
  const topologyFingerprint=linuxMonitorTopologyFingerprint(before);
  if(linuxMonitorTopologyFingerprint(after)!==topologyFingerprint)throw new Error('X11 monitor topology changed during capture');
  return {monitor,topologyFingerprint,data:png.toString('base64')};
}
/** Internal composer capture is restricted to the primary X11 output as well. */
export async function linuxCapture(_maxWidth=1920):Promise<{width:number;height:number;nativeWidth:number;nativeHeight:number;data:string}> {
  const monitors = await linuxMonitors();
  const primary = monitors.find(monitor => monitor.primary);
  if (!primary) throw new Error('LINUX_PRIMARY_MONITOR_UNAVAILABLE');
  const capture = await linuxCaptureMonitor(primary.id);
  return { width: primary.width, height: primary.height, nativeWidth: primary.width,
    nativeHeight: primary.height, data: capture.data };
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
function validateLinuxAction(action: LinuxAction, monitors: readonly LinuxMonitorInfo[], width: number, height: number, depth = 0): string | null {
  const pointReason = (p: {x:number;y:number}): string | null => {
    if (!Number.isInteger(p.x) || !Number.isInteger(p.y) || p.x < 0 || p.y < 0 || p.x >= width || p.y >= height)
      return 'COORDINATE_OUT_OF_BOUNDS';
    return pointWithinLinuxMonitors(p, monitors) ? null : 'COORDINATE_OUTSIDE_AUTHORIZED_MONITORS';
  };
  if (action.type === 'sequence') {
    if (depth !== 0 || !action.steps.length || action.steps.length > MAX_SEQUENCE_STEPS) return 'INVALID_SEQUENCE';
    let total = 0;
    for (const step of action.steps) {
      const wait = step.wait_ms ?? 0; total += wait;
      if (step.action.type === 'drag' || step.action.type === 'brush_stroke') total += step.action.duration_ms ?? 500;
      if (!Number.isInteger(wait) || wait < 0 || wait > 5000) return 'INVALID_SEQUENCE_WAIT';
      const reason = validateLinuxAction(step.action, monitors, width, height, depth + 1);
      if (reason) return reason;
    }
    return total > 900_000 ? 'SEQUENCE_TIME_BUDGET_EXCEEDED' : null;
  }
  if (action.type === 'brush_stroke' && action.pressure !== undefined) return 'PRESSURE_UNSUPPORTED_XTEST';
  if (action.type === 'move' || action.type === 'click' || action.type === 'double_click' || action.type === 'scroll') {
    const invalidPoint = pointReason(action);
    if (invalidPoint) return invalidPoint;
    if ('count' in action && action.count !== undefined && (!Number.isInteger(action.count) || action.count < 1 || action.count > 3)) return 'INVALID_CLICK_COUNT';
    if ('button' in action && action.button !== undefined && !['left','middle','right'].includes(action.button)) return 'INVALID_BUTTON';
    if (action.type === 'scroll' && (!Number.isInteger(action.scroll_x ?? 0) || !Number.isInteger(action.scroll_y ?? 0) || Math.abs(action.scroll_x ?? 0) > 100 || Math.abs(action.scroll_y ?? 0) > 100)) return 'INVALID_SCROLL_DETENTS';
    return null;
  }
  if (action.type === 'drag' || action.type === 'brush_stroke') {
    if (action.path.length < 2 || action.path.length > 200 || action.path.some(point => pointReason(point)) ||
        !pathWithinLinuxMonitors(action.path, monitors)) return 'TRAJECTORY_OUTSIDE_AUTHORIZED_MONITORS';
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

export interface LinuxActOptions {
  signal?: AbortSignal;
  authorize?: () => Promise<boolean>;
  /** Trusted main-process selection from the exact active chat control lease. */
  allowedMonitorIds?: readonly string[];
  /** Topology observed with the single-use screenshot frame. */
  expectedTopologyFingerprint?: string;
  /** Exact authorized window returned by the observation that produced these coordinates. */
  expectedWindow?: LinuxKeyboardWindowTarget | null;
}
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
  const requestedIds = [...new Set(options.allowedMonitorIds ?? [])];
  if (!requestedIds.length || requestedIds.length !== (options.allowedMonitorIds?.length ?? 0) || !options.expectedTopologyFingerprint) {
    return denied('NO_AUTHORIZED_MONITORS');
  }
  let dimensions: {width:number;height:number};
  try { dimensions = await linuxDimensions(); }
  catch (error) { return { receipts: actions.map((action,index)=>({index,type:action.type,outcome:'refused',reason:error instanceof Error ? error.message : 'X11_UNAVAILABLE'})) }; }
  if (!await stillAuthorized()) return denied('COMPUTER_CONTROL_REVOKED_DURING_PREFLIGHT');
  let topology: LinuxMonitorInfo[];
  try { topology = await linuxMonitors(); }
  catch (error) { return denied(error instanceof Error ? error.message : 'XRANDR_UNAVAILABLE'); }
  const topologyFingerprint = linuxMonitorTopologyFingerprint(topology);
  if (topologyFingerprint !== options.expectedTopologyFingerprint) return denied('MONITOR_TOPOLOGY_CHANGED');
  const selected = topology.filter(monitor => requestedIds.includes(monitor.id));
  if (selected.length !== requestedIds.length) return denied('MONITOR_SELECTION_INVALID');
  if (selected.some(monitor => monitor.x < 0 || monitor.y < 0 || monitor.x + monitor.width > dimensions.width || monitor.y + monitor.height > dimensions.height))
    return denied('MONITOR_GEOMETRY_OUTSIDE_ROOT');
  const invalid = actions.map(action => validateLinuxAction(action, selected, dimensions.width, dimensions.height));
  const invalidIndex = invalid.findIndex(Boolean);
  if (invalidIndex >= 0) return { receipts: actions.map((action,index)=>({index,type:action.type,outcome:'refused',reason:invalid[index] ?? 'BATCH_PREFLIGHT_REFUSED'})) };
  const needsKeyboardTarget = actions.some(action => action.type === 'keypress' || action.type === 'type' ||
    action.type === 'sequence' && action.steps.some(step => step.action.type === 'keypress'));
  // The Linux backend's w- id encodes an AT-SPI bus and object path. The native
  // X11 process maps that exact, freshly authorized row using its unique PID/bounds.
  const keyboardTarget = needsKeyboardTarget ? linuxKeyboardTargetPayload(options.expectedWindow) : null;
  if (needsKeyboardTarget && keyboardTarget === null) return denied('KEYBOARD_TARGET_UNVERIFIABLE');
  const nativePolicy = {
    topology: [...topology].sort((a,b)=>a.name.localeCompare(b.name)).map(monitor =>
      [monitor.name,monitor.x,monitor.y,monitor.width,monitor.height,monitor.primary]),
    allowed: selected.map(monitor => [monitor.name,monitor.x,monitor.y,monitor.width,monitor.height]),
    ...(keyboardTarget === null ? {} : { keyboard_target: keyboardTarget })
  };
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
        const result=JSON.parse((await runtime.run('python3',['-c',X11,JSON.stringify({type:'actions',actions:[action],...nativePolicy})],undefined,1024,options.signal)).toString('utf8')) as {error?:string;refused?:string};
        if (['KEYBOARD_TARGET_UNVERIFIABLE','KEYBOARD_FOCUS_UNVERIFIED','KEYBOARD_FOCUS_MISMATCH',
          'KEYBOARD_TARGET_OUTSIDE_AUTHORIZED_MONITORS'].includes(result.refused ?? '')) {
          receipts.push({index,type:action.type,outcome:'refused',reason:result.refused});
          for(let later=index+1;later<actions.length;later++) receipts.push({index:later,type:actions[later]!.type,outcome:'refused',reason:'PREVIOUS_ACTION_REFUSED'});
          break;
        }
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
          const result=JSON.parse((await runtime.run('python3',['-c',X11,JSON.stringify({type:'actions',actions:[{type:'type'}],...nativePolicy})],undefined,1024,options.signal)).toString('utf8')) as {error?:string;refused?:string};
          if (['KEYBOARD_TARGET_UNVERIFIABLE','KEYBOARD_FOCUS_UNVERIFIED','KEYBOARD_FOCUS_MISMATCH',
            'KEYBOARD_TARGET_OUTSIDE_AUTHORIZED_MONITORS'].includes(result.refused ?? '')) {
            receipts.push({index,type:action.type,outcome:'refused',reason:result.refused});
            for(let later=index+1;later<actions.length;later++) receipts.push({index:later,type:actions[later]!.type,outcome:'refused',reason:'PREVIOUS_ACTION_REFUSED'});
            break;
          }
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
