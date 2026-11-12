import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { createLocalLlmUi } from '../src/renderer/local-llm-ui.js';

const windows: JSDOM[]=[];
afterEach(()=>{vi.unstubAllGlobals();windows.splice(0).forEach(w=>w.window.close());});
const hw={hardware:{cpuModel:'Synthetic CPU',cpuThreads:16,ramAvailableBytes:14*1024**3,ramTotalBytes:32*1024**3,gpuName:'RTX synthetic',vramFreeBytes:6.5*1024**3,vramTotalBytes:8*1024**3,gpuError:null,platform:'linux'},models:[],enabled:false,running:false,apiListening:false,apiAddress:null,installationAllowed:false};
const state={enabled:false,apiListening:false,apiAddress:null,ollamaRunning:true,installedModels:['qwen2.5:7b'],selectedModel:null,roles:{},context:4096,maxTokens:256,routeByRole:false,busy:false,error:null,hardware:hw};
function setup(api:{marksLlmStatus:()=>Promise<any>;marksLlmAction:(action:string,payload?:unknown)=>Promise<any>;marksLlmRequestDownload?:()=>Promise<any>}){const dom=new JSDOM('<main id="parent"></main>',{url:'http://localhost/'});windows.push(dom);vi.stubGlobal('window',dom.window);vi.stubGlobal('document',dom.window.document);const parent=dom.window.document.getElementById('parent')!;const ui=createLocalLlmUi(api as never,parent);return {parent,ui,window:dom.window};}
it('does not start Ollama, send prompts or download merely by opening Modules',()=>{const api={marksLlmStatus:vi.fn(),marksLlmAction:vi.fn()};const {parent}=setup(api);expect(api.marksLlmStatus).not.toHaveBeenCalled();expect(api.marksLlmAction).not.toHaveBeenCalled();expect(parent.querySelector('#marksLlmDownload')).not.toBeNull();expect((parent.querySelector('#marksLlmDownload') as HTMLButtonElement).disabled).toBe(true);expect(parent.querySelectorAll('#localLlmModule')).toHaveLength(1);});
it('lists installed models, RAM/VRAM budgets, keeps route opt-in and uses main as action authority',async()=>{const api={marksLlmStatus:vi.fn(async()=>({ok:true,data:state})),marksLlmAction:vi.fn(async(action:string,payload:any)=>({ok:true,data:{...state,...(action==='configure'?{selectedModel:payload.model}:{}),enabled:action==='enable'}}))};const {parent,ui}=setup(api);await ui.refresh();expect(parent.textContent).toContain('qwen2.5:7b');expect(parent.textContent).toContain('14.0 GiB');expect(parent.textContent).toContain('6.5 GiB');expect((parent.querySelector('#marksLlmSave') as HTMLButtonElement).disabled).toBe(false);(parent.querySelector('#marksLlmSave') as HTMLButtonElement).click();await vi.waitFor(()=>expect(api.marksLlmAction).toHaveBeenCalledWith('configure',expect.objectContaining({model:'qwen2.5:7b',context:4096,maxTokens:256,routeByRole:false})));expect(api.marksLlmAction).not.toHaveBeenCalledWith('test',expect.anything());});
it('hides thrown IPC details and keeps explicit actions gated',async()=>{const api={marksLlmStatus:vi.fn(async()=>{throw Error('secret /home/private-token');}),marksLlmAction:vi.fn()};const {parent,ui}=setup(api);await ui.refresh();expect(parent.textContent).toContain('Status unavailable');expect(parent.textContent).not.toContain('private-token');expect((parent.querySelector('#marksLlmTest') as HTMLButtonElement).disabled).toBe(true);});
it('opens consent dialog only on a user click, requires checkbox and transmits exact model and origin',async()=>{
 const initial={...state,ollamaInstalled:true,freeDiskBytes:9_000_000_000,download:{stage:'idle',completed:0,total:4_680_000_000,speedBytesPerSecond:0,digest:null,message:null}};
 const api={marksLlmStatus:vi.fn(async()=>({ok:true,data:initial})),marksLlmAction:vi.fn(),marksLlmRequestDownload:vi.fn(async()=>({ok:true,data:{...initial,download:{...initial.download,stage:'completed'}}}))};
 const {parent,ui,window}=setup(api);
 const proto=window.HTMLDialogElement.prototype;
 proto.showModal=function(){this.open=true;this.setAttribute('open','');};
 proto.close=function(){this.open=false;this.removeAttribute('open');this.dispatchEvent(new window.Event('close'));};
 await ui.refresh();expect(api.marksLlmAction).not.toHaveBeenCalled();
 const open=parent.querySelector<HTMLButtonElement>('#marksLlmDownload')!;expect(open.disabled).toBe(false);open.click();
 const dialog=parent.querySelector<HTMLDialogElement>('#marksLlmConsentDialog')!;
 expect(dialog.open).toBe(true);expect(dialog.textContent).toContain('4.68');
 expect(dialog.textContent).toContain('registry.ollama.com');expect(dialog.textContent).toContain('Apache-2.0');
 const confirm=parent.querySelector<HTMLButtonElement>('#marksLlmConfirmDownload')!;
 expect(confirm.disabled).toBe(true);expect(api.marksLlmAction).not.toHaveBeenCalled();
 const check=parent.querySelector<HTMLInputElement>('#marksLlmExplicitConsent')!;
 check.checked=true;check.dispatchEvent(new window.Event('change',{bubbles:true}));
 expect(confirm.disabled).toBe(false);confirm.click();
 await vi.waitFor(()=>expect(api.marksLlmRequestDownload).toHaveBeenCalledOnce());
 expect(dialog.open).toBe(false);
});
it('blocks consent when free disk space is too low',async()=>{
 const api={marksLlmStatus:vi.fn(async()=>({ok:true,data:{...state,ollamaInstalled:true,freeDiskBytes:1024,download:{stage:'idle'}}})),marksLlmAction:vi.fn()};
 const {parent,ui}=setup(api);await ui.refresh();
 parent.querySelector<HTMLButtonElement>('#marksLlmDownload')!.click();
 expect(parent.querySelector('[role="alert"]')?.textContent).toContain('Insufficient disk space');
 expect(api.marksLlmAction).not.toHaveBeenCalled();
});
