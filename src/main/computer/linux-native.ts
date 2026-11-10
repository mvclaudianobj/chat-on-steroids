/** Linux X11 desktop backend. All child commands have fixed argv and no shell. */
import { spawn } from 'node:child_process';
import { clipboard } from 'electron';
import { linuxSession } from './linux-availability.js';
export { linuxSession } from './linux-availability.js';

export type LinuxAction =
  | { type: 'move' | 'click' | 'double_click'; x: number; y: number; button?: 'left' | 'middle' | 'right' }
  | { type: 'scroll'; x: number; y: number; scroll_x?: number; scroll_y?: number }
  | { type: 'drag'; path: Array<{ x: number; y: number }>; button?: 'left' | 'middle' | 'right' }
  | { type: 'keypress'; keys: string[] }
  | { type: 'type'; text: string };

export type LinuxBackendState = { backend: 'x11' | 'wayland' | 'unavailable'; capture: boolean; input: boolean; reason: string };

/** Python's standard-library ctypes calls the installed X11 and XTest libraries directly.
 * No package installation, root access or generated binary is needed. */
const X11 = String.raw`
import ctypes, ctypes.util, json, sys, time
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
    def move(px,py):
        if not (0<=px<w and 0<=py<h): raise RuntimeError('Coordinates outside current X11 screen')
        if t.XTestFakeMotionEvent(d,screen,px,py,0)==0: raise RuntimeError('X11 pointer rejected')
    def button(n,down):
        if t.XTestFakeButtonEvent(d,n,int(down),0)==0: raise RuntimeError('X11 mouse button rejected')
    def key(name,down):
        ks=x.XStringToKeysym(name.encode('ascii')); code=x.XKeysymToKeycode(d,ks)
        if not code: raise RuntimeError('Key unavailable on the X11 keyboard layout')
        if t.XTestFakeKeyEvent(d,code,int(down),0)==0: raise RuntimeError('X11 key rejected')
    def press(keys):
        pressed=[]
        try:
            for name in keys: key(name,True); pressed.append(name)
        finally:
            for name in reversed(pressed): key(name,False)
    cmd=json.loads(sys.argv[1]);
    if cmd['type']=='probe': print(json.dumps({'width':w,'height':h})); sys.exit(0)
    for action in cmd['actions']:
        kind=action['type']; btn={'left':1,'middle':2,'right':3}.get(action.get('button','left'),1)
        if kind in ('move','click','double_click'):
            move(action['x'],action['y'])
            if kind!='move':
                for _ in range(2 if kind=='double_click' else 1): button(btn,True);button(btn,False)
        elif kind=='drag':
            pts=action['path']; move(pts[0]['x'],pts[0]['y']); button(btn,True)
            try:
                for p in pts[1:]: move(p['x'],p['y'])
            finally: button(btn,False)
        elif kind=='scroll':
            move(action['x'],action['y'])
            for axis,positive,negative in [('scroll_y',4,5),('scroll_x',6,7)]:
                n=action.get(axis,0)
                for _ in range(abs(n)): button(positive if n>0 else negative,True);button(positive if n>0 else negative,False)
        elif kind=='keypress': press(action['keys'])
        elif kind=='type': press(['Control_L','v'])
        x.XFlush(d)
    print(json.dumps({'width':w,'height':h,'completed':len(cmd['actions'])}))
except Exception as e:
    print(json.dumps({'error':str(e)[:180]}));sys.exit(1)
finally:
    if 'd' in locals() and d: x.XCloseDisplay(d)
`;

const KEY_NAMES: Record<string,string> = {
  ctrl: 'Control_L', control: 'Control_L', shift: 'Shift_L', alt: 'Alt_L', super: 'Super_L', meta: 'Super_L',
  enter: 'Return', return: 'Return', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'BackSpace',
  delete: 'Delete', space: 'space', up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next', insert: 'Insert'
};
export function linuxKeys(keys: readonly string[]): string[] {
  if (!keys.length || keys.length>6) throw new Error('Invalid key chord');
  return keys.map(key => {
    const name = key.trim().toLowerCase();
    const mapped = KEY_NAMES[name] ?? (/^[a-z0-9]$/.test(name) || /^f(?:[1-9]|1[0-2])$/.test(name) ? name : null);
    if (!mapped) throw new Error('Unsupported Linux key: '+key.slice(0,20));
    return mapped;
  });
}

export type LinuxRuntime = {
  run(binary: string, args: string[], input?: Buffer, maxBytes?: number): Promise<Buffer>;
  capture(width: number): Promise<Buffer>;
};

/** A bounded process runner; child output is never treated as a command. */
async function run(binary: string, args: string[], input?: Buffer, maxBytes=1024): Promise<Buffer> {
  return new Promise((resolve,reject) => {
    const child=spawn(binary,args,{stdio:['pipe','pipe','pipe'],env:process.env});
    const chunks: Buffer[]=[];let size=0;let error='';let settled=false;
    const done=(reason?: Error) => {if(settled)return;settled=true;clearTimeout(timer);if(reason)reject(reason);else resolve(Buffer.concat(chunks));};
    const timer=setTimeout(()=>{child.kill();done(new Error('Linux desktop command timed out'));},15000);
    child.stdout.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>maxBytes){child.kill();done(new Error('Linux desktop output too large'));}else chunks.push(chunk);});
    child.stderr.on('data',(chunk:Buffer)=>{error=(error+chunk.toString()).slice(-250);});
    child.on('error',err=>done(err));
    child.on('close',code=>done(code===0?undefined:new Error(`Linux desktop ${binary} exited ${code}: ${error.slice(-160)}`)));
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

const real:LinuxRuntime={run,capture};let runtime:LinuxRuntime=real;
export function configureLinuxRuntimeForTests(value:Partial<LinuxRuntime>|null):void {runtime=value?{...real,...value}:real;}
function ensureX11():void {
  const kind=linuxSession();
  if(kind==='wayland')throw new Error('WAYLAND_PORTAL_UNAVAILABLE: native screen/input require an authorized ScreenCast and RemoteDesktop portal session; no PipeWire portal session is established. Switch to X11 for native desktop control.');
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
export function linuxAct(actions:LinuxAction[]):Promise<void> {
  const task = inputQueue.then(() => executeLinuxActions(actions));
  inputQueue = task.catch(() => undefined);
  return task;
}
async function executeLinuxActions(actions:LinuxAction[]):Promise<void> {
  ensureX11();
  // Text is pasted via the Electron clipboard owner, rather than typed with layout-dependent keysyms.
  // A clipboard grant must have been checked by the registrar before a type step reaches here.
  for(const action of actions){
    if(action.type!=='type') {
      const result=JSON.parse((await runtime.run('python3',['-c',X11,JSON.stringify({type:'actions',actions:[action]})])).toString('utf8')) as {error?:string};
      if(result.error)throw new Error(result.error);
      continue;
    }
    const old=await clipboard.readText();
    await clipboard.writeText(action.text);
    try {
      // Text never appears in the child argv or process listing; only the clipboard holds it.
      const result=JSON.parse((await runtime.run('python3',['-c',X11,JSON.stringify({type:'actions',actions:[{type:'type'}]})])).toString('utf8')) as {error?:string};
      if(result.error)throw new Error(result.error);
      await new Promise(resolve=>setTimeout(resolve,120));
    } finally {
      // Do not overwrite another application's clipboard update.
      if(await clipboard.readText()===action.text)await clipboard.writeText(old);
    }
  }
}
