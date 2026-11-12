/** Single opt-in authority for a userspace Ollama runtime. No weights are opened here. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shell } from 'electron';
import { localLlmPreflight } from './local-llm.js';
import { meshLlm } from './mesh-llm.js';
import { initMarksLlmApiPath, startMarksLlmApi, stopMarksLlmApi, marksLlmApiAddress } from './marksllm-api.js';
import { consumeNativeMarksLlmConsent, type NativeMarksLlmTicket } from './marksllm-consent.js';
import { marksLlmDownloadProgress, marksLlmFreeDiskBytes, isMarksLlmDownloadActive, startMarksLlmDownload, cancelMarksLlmDownload, resetMarksLlmDownload, type PullProgress } from './marksllm-download.js';
import { localLlmDownloadableModel } from '../shared/local-llm.js';

const OLLAMA = 'http://127.0.0.1:11434';
const ROLES = ['programmer','reviewer','operator','reasoning'] as const;
const GIB = 1024 ** 3;
/** Bound decoded upstream JSON as well as the request body. */
async function limitedJson(response:Response,maxBytes:number):Promise<unknown>{
 const size=response.headers?.get('content-length');
 if(size!==null&&size!==undefined&&Number(size)>maxBytes)throw Error('Ollama response too large');
 // Test doubles without a WHATWG body can still provide a json() result.
 if(!response.body)return response.json();
 const reader=response.body.getReader();const chunks:Uint8Array[]=[];let length=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;
 length+=value.byteLength;if(length>maxBytes)throw Error('Ollama response too large');chunks.push(value);}
 }finally{await reader.cancel().catch(()=>{});}
 const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
 return JSON.parse(new TextDecoder().decode(bytes));
}

type Role = typeof ROLES[number];
type Config = { selectedModel: string | null; roles: Record<string,string>; context:number; maxTokens:number; routeByRole:boolean };
export type MarksLlmAction = 'enable'|'disable'|'configure'|'test'|'cancel'|'open-install'|'stop-mesh'|'cancel-download';
export type MarksLlmPayload = { model?:string; role?:string; enabled?:boolean; context?:number; maxTokens?:number; prompt?:string; routeByRole?:boolean };
export type MarksLlmMemoryUsage = { model:string;ramUsedBytes:number;vramUsedBytes:number;sampledAt:number };
export type MarksLlmState = { freeDiskBytes:number|null; download:PullProgress; meshRunning:boolean; ollamaInstalled:boolean; ollamaVersion:string|null; enabled:boolean; apiListening:boolean; apiAddress:string|null; ollamaRunning:boolean; installedModels:string[]; selectedModel:string|null; roles:Record<string,string>; context:number; maxTokens:number; routeByRole:boolean; busy:boolean; error:string|null; hardware:Awaited<ReturnType<typeof localLlmPreflight>>; memoryUsage:MarksLlmMemoryUsage|null; latestTest?:{response:string;latencyMs:number;tokensPerSecond:number;ramUsedBytes:number|null;vramUsedBytes:number|null} };
let root:string|null=null;
let enabled=false;
let pendingMeshStarts=0;
let pendingMarksEnables=0;
let pendingMarksDownloads=0;
let downloadEpoch=0;
let busy=false;
let activeModel:string|null=null;
let controller:AbortController|null=null;
let generation=0;
let lifecycle:Promise<void>=Promise.resolve();
let ready:Promise<void>=Promise.resolve();
function serialize<T>(fn:()=>Promise<T>):Promise<T>{const next=lifecycle.then(fn,fn);lifecycle=next.then(()=>undefined,()=>undefined);return next;}
let latestTest:MarksLlmState['latestTest'];
let error:string|null=null;
let config:Config={selectedModel:null,roles:{},context:4096,maxTokens:256,routeByRole:false};
function validModel(name:unknown):name is string{return typeof name==='string'&&name.length>0&&name.length<=128&&/^[a-zA-Z0-9_.:\/-]+$/.test(name)&&!name.includes('..');}
async function probe():Promise<{models:{name:string;size:number}[];running:boolean}>{
 try{const res=await fetch(`${OLLAMA}/api/tags`,{signal:AbortSignal.timeout(2500),redirect:'error'});
 if(!res.ok)return {running:false,models:[]};
 const json=await limitedJson(res,256*1024) as {models?:unknown};
 const models=Array.isArray(json.models)?json.models.filter((v):v is {name:string;size:number}=>!!v&&typeof v==='object'&&validModel((v as {name?:unknown}).name)&&typeof (v as {size?:unknown}).size==='number'&&Number.isFinite((v as {size:number}).size)&& (v as {size:number}).size>=0).slice(0,100):[];
 return {running:true,models};
 }catch{return {running:false,models:[]};}
}
export function initMarksLlm(rootPath:string):void {downloadEpoch++;resetMarksLlmDownload();root=path.join(rootPath,'marksllm');initMarksLlmApiPath(rootPath);enabled=false;busy=false;activeModel=null;controller=null;generation++;latestTest=undefined;error=null;config={selectedModel:null,roles:{},context:4096,maxTokens:256,routeByRole:false};ready=loadMarksLlmConfig();}
export async function loadMarksLlmConfig():Promise<void>{if(!root)return;try{const directory=await fs.lstat(root);if(!directory.isDirectory()||directory.isSymbolicLink())return;const st=await fs.lstat(path.join(root,'config.json'));if(!st.isFile()||st.isSymbolicLink()||st.size>4096)return;const data=JSON.parse(await fs.readFile(path.join(root,'config.json'),'utf8')) as Partial<Config>;if(validModel(data.selectedModel))config.selectedModel=data.selectedModel;if(Number.isInteger(data.context)&&data.context!>=256&&data.context!<=8192)config.context=data.context!;if(Number.isInteger(data.maxTokens)&&data.maxTokens!>=16&&data.maxTokens!<=2048)config.maxTokens=data.maxTokens!;if(data.routeByRole===true)config.routeByRole=true;if(data.roles&&typeof data.roles==='object'&&!Array.isArray(data.roles))for(const r of ROLES){if(validModel(data.roles[r]))config.roles[r]=data.roles[r]!;}}catch{ /* Read failure never enables runtime. */ }}
async function save():Promise<void>{if(!root)throw Error('MarksLLM unavailable');await fs.mkdir(root,{recursive:true,mode:0o700});const directory=await fs.lstat(root);if(!directory.isDirectory()||directory.isSymbolicLink())throw Error('MarksLLM profile unavailable');const file=path.join(root,'config.json');try{const existing=await fs.lstat(file);if(!existing.isFile()||existing.isSymbolicLink())throw Error('MarksLLM profile unavailable');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}const tmp=path.join(root,`config-${process.pid}-${Date.now()}.tmp`);try{await fs.writeFile(tmp,JSON.stringify(config),{mode:0o600,flag:'wx'});await fs.rename(tmp,file);}finally{await fs.rm(tmp,{force:true}).catch(()=>{});}}
async function ollamaBinaryInstalled():Promise<boolean>{
 const paths=['/usr/local/bin/ollama','/usr/bin/ollama',path.join(os.homedir(),'.local','bin','ollama')];
 for(const name of paths){try{const stat=await fs.lstat(name);if(stat.isFile()||stat.isSymbolicLink())return true;}catch{}}
 return false;
}
async function ollamaVersion():Promise<string|null>{
 try{const reply=await fetch(`${OLLAMA}/api/version`,{signal:AbortSignal.timeout(1500),redirect:'error'});
 if(!reply.ok)return null;const data=await limitedJson(reply,8192) as {version?:unknown};
 return typeof data.version==='string'&&/^[0-9a-zA-Z.+-]{1,40}$/.test(data.version)?data.version:null;
 }catch{return null;}
}
export function marksLlmRuntimeEnabled():boolean{return enabled||pendingMarksEnables>0||pendingMarksDownloads>0||isMarksLlmDownloadActive();}
/** Only configured, installed, executable model names are offered by /v1/models. */
export async function listMarksLlmApiModels():Promise<string[]>{
 await ready;
 if(!enabled||!marksLlmApiAddress())return [];
 const inventory=await probe();
 if(!inventory.running)return [];
 const allowed=new Set([config.selectedModel,...(config.routeByRole?Object.values(config.roles):[])].filter((name):name is string=>!!name));
 return inventory.models.map(item=>item.name).filter(name=>allowed.has(name));
}
/** Ollama's actual resident allocation; missing or malformed /api/ps means unavailable. */
async function residentMemory(model:string):Promise<MarksLlmMemoryUsage|null>{
 try{
  const response=await fetch(`${OLLAMA}/api/ps`,{signal:AbortSignal.timeout(1200),redirect:'error'});
  if(!response.ok)return null;
  const value=await limitedJson(response,256*1024) as {models?:unknown};
  if(!Array.isArray(value.models))return null;
  const row=value.models.find(item=>!!item&&typeof item==='object'&&(item as {name?:unknown}).name===model) as {size?:unknown;size_vram?:unknown}|undefined;
  if(!row||typeof row.size!=='number'||typeof row.size_vram!=='number'||
    !Number.isFinite(row.size)||!Number.isFinite(row.size_vram)||row.size<0||row.size>Number.MAX_SAFE_INTEGER||
    row.size_vram<0||row.size_vram>row.size)return null;
  return {model,ramUsedBytes:row.size-row.size_vram,vramUsedBytes:row.size_vram,sampledAt:Date.now()};
 }catch{return null;}
}
/** Reserve the legacy Mesh start synchronously, before its asynchronous staging. */
export async function guardedMeshStart(action:()=>Promise<void>):Promise<void>{
 if(marksLlmRuntimeEnabled())throw Error('Stop MarksLLM before starting Mesh-LLM.');
 pendingMeshStarts++;
 try{await action();}finally{pendingMeshStarts--;}
}
export async function marksLlmStatus():Promise<MarksLlmState>{await ready;const model=activeModel??config.selectedModel;const epoch=generation;const [ollama,hardware,installed,version,mesh,freeDiskBytes,measured]=await Promise.all([probe(),localLlmPreflight(),ollamaBinaryInstalled(),ollamaVersion(),meshLlm.status().catch(()=>null),marksLlmFreeDiskBytes(),enabled&&busy&&model&&!controller?.signal.aborted?residentMemory(model):Promise.resolve(null)]);const memoryUsage=epoch===generation&&model===(activeModel??config.selectedModel)?measured:null;return {freeDiskBytes,download:marksLlmDownloadProgress(),meshRunning:mesh?.running??false,ollamaInstalled:installed||ollama.running,ollamaVersion:version,enabled,apiListening:marksLlmApiAddress()!==null,apiAddress:marksLlmApiAddress(),ollamaRunning:ollama.running,installedModels:ollama.models.map(m=>m.name),selectedModel:config.selectedModel,roles:{...config.roles},context:config.context,maxTokens:config.maxTokens,routeByRole:config.routeByRole,busy,error,hardware,memoryUsage,latestTest};}
function assertMemory(size:number,available:number,freeGpu:number|null):void {if(size<=0||!Number.isFinite(size))throw Error('Model size unavailable');const vramBudget=Math.max(0,(freeGpu??0)-GIB);const memoryLeft=Math.max(0,size-vramBudget);if(available-memoryLeft<2*GIB)throw Error('Insufficient RAM or VRAM for selected model');}
/** The only inference admission lock, used identically by the panel and loopback API. */
export async function inferMarksLlmStream(modelName:string,messages:{role:string;content:string}[],signal:AbortSignal|undefined,onDelta:(delta:string)=>void){
 return inferMarksLlm(modelName,messages,signal,false,onDelta);
}
export async function inferMarksLlm(modelName:string,messages:{role:string;content:string}[],signal?:AbortSignal,setupTest=false,onDelta?:(delta:string)=>void):Promise<{response:string;latencyMs:number;tokensPerSecond:number;ramUsedBytes:number|null;vramUsedBytes:number|null;promptTokens:number;completionTokens:number}>{
 if(!enabled&&!(setupTest&&localLlmDownloadableModel(modelName)&&isMarksLlmDownloadActive()))throw Error('MarksLLM disabled');if(busy)throw Error('MarksLLM busy');if(isMarksLlmDownloadActive()&&!setupTest)throw Error('Download in progress');if(!validModel(modelName))throw Error('Invalid model');
 const resolvedModel=config.routeByRole&&Object.hasOwn(config.roles,modelName)?config.roles[modelName]!:modelName;
 if(!config.routeByRole&&resolvedModel!==config.selectedModel)throw Error('Model is not selected');
 if(config.routeByRole&&resolvedModel!==config.selectedModel&&!Object.values(config.roles).includes(resolvedModel))throw Error('Model route unavailable');
 if(!validModel(resolvedModel))throw Error('Invalid model');
 busy=true;activeModel=resolvedModel;const epoch=++generation;const own=new AbortController();controller=own;
 const abort=()=>own.abort();signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)own.abort();const timeout=setTimeout(abort,60_000);let dispatched=false;
 try{
 const inventory=await probe();if(!inventory.running)throw Error('Ollama is stopped');const model=inventory.models.find(m=>m.name===resolvedModel);if(!model)throw Error('Model not installed');
 const hw=await localLlmPreflight();assertMemory(model.size,hw.hardware.ramAvailableBytes,hw.hardware.vramFreeBytes);
 // Reject another model already resident in the same Ollama daemon. Without an
 // authoritative /api/ps reply we cannot enforce the one-heavy-model rule.
 const resident=await fetch(`${OLLAMA}/api/ps`,{signal:own.signal,redirect:'error'});
 if(!resident.ok)throw Error('Ollama model admission unavailable');
 const loaded=await limitedJson(resident,256*1024) as {models?:unknown};
 if(!loaded||!Array.isArray(loaded.models))throw Error('Ollama model admission unavailable');
 if(loaded.models.some(item=>!item||typeof item!=='object'||typeof (item as {name?:unknown}).name!=='string'||(item as {name:string}).name!==resolvedModel))
   throw Error('Another Ollama model is loaded');
 if(own.signal.aborted||epoch!==generation)throw Error('Cancelled');
 const start=performance.now();dispatched=true;const res=await fetch(`${OLLAMA}/api/chat`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:resolvedModel,messages,stream:!!onDelta,keep_alive:'5s',options:{num_ctx:config.context,num_predict:config.maxTokens}}),signal:own.signal,redirect:'error'});
 if(!res.ok)throw Error('Ollama inference unavailable');
 let json:{message?:{content?:unknown};eval_count?:number;eval_duration?:number;prompt_eval_count?:number};
 if(onDelta){
   if(!res.body)throw Error('Ollama returned no stream');
   const reader=res.body.getReader(),decoder=new TextDecoder();
   let line='',answer='',done=false,tail:{eval_count?:number;eval_duration?:number;prompt_eval_count?:number}={};
   const consume=(raw:string):void=>{
     if(!raw.trim())return;
     const part=JSON.parse(raw) as {error?:unknown;message?:{content?:unknown};done?:unknown;eval_count?:number;eval_duration?:number;prompt_eval_count?:number};
     if(part.error)throw Error('Ollama inference unavailable');
     if(typeof part.message?.content==='string'){
       const delta=part.message.content;
       if(answer.length+delta.length>16384)throw Error('Ollama response too large');
       if(own.signal.aborted||epoch!==generation)throw Error('Cancelled');
       answer+=delta;if(delta)onDelta(delta);
     }
     if(part.done===true){done=true;tail=part;}
   };
   try{
     while(!done){
       if(own.signal.aborted||epoch!==generation)throw Error('Cancelled');
       const next=await reader.read();if(next.done)break;
       line+=decoder.decode(next.value,{stream:true});
       if(line.length>128*1024)throw Error('Ollama response too large');
       let index=line.indexOf('\n');
       while(index>=0){const raw=line.slice(0,index);line=line.slice(index+1);consume(raw);index=line.indexOf('\n');}
     }
     if(!done){line+=decoder.decode();consume(line);}
     if(!done)throw Error('Ollama stream ended without completion');
     json={message:{content:answer},...tail};
   }finally{await reader.cancel().catch(()=>{});}
 }else json=await limitedJson(res,128*1024) as typeof json;
 if(typeof json.message?.content!=='string')throw Error('Ollama returned invalid response');if(epoch!==generation||own.signal.aborted)throw Error('Cancelled');
 // Model residency reports measured CPU/GPU allocation. Hardware reports system RAM
 // availability and total/free VRAM separately. Neither is a guessed process RSS.
 const memory=await residentMemory(resolvedModel);
 const ramUsedBytes=memory?.ramUsedBytes??null,vramUsedBytes=memory?.vramUsedBytes??null;
 if(own.signal.aborted||epoch!==generation)throw Error('Cancelled');
 const latencyMs=Math.round(performance.now()-start);const completionTokens=Number.isFinite(json.eval_count)?Math.max(0,Math.floor(json.eval_count!)):0;
 const tokensPerSecond=json.eval_duration&&json.eval_duration>0?Math.round(completionTokens*1e11/json.eval_duration)/100:0;
 const result={response:json.message.content.slice(0,16384),latencyMs,tokensPerSecond,ramUsedBytes,vramUsedBytes,promptTokens:Math.max(0,Math.floor(json.prompt_eval_count??0)),completionTokens};
 latestTest={response:result.response,latencyMs,tokensPerSecond,ramUsedBytes,vramUsedBytes};error=null;return result;
 }finally{
 clearTimeout(timeout);signal?.removeEventListener('abort',abort);
 // Release Ollama's resident allocation before another heavy-model admission.
 // Never let an unload error hide a completed/cancelled inference.
 if(dispatched)try{await fetch(`${OLLAMA}/api/generate`,{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({model:resolvedModel,keep_alive:0}),signal:AbortSignal.timeout(2500),redirect:'error'});}catch{}
 if(controller===own){controller=null;activeModel=null;busy=false;}
 }
}
export async function marksLlmAction(action:MarksLlmAction,payload:MarksLlmPayload={}):Promise<MarksLlmState>{
 if(action==='enable')pendingMarksEnables++;
 // Revoke an accepted pull before awaiting initialization or an Ollama preflight.
 if(action==='cancel-download'||action==='disable'){downloadEpoch++;cancelMarksLlmDownload();}
 await ready;
 if(action==='cancel'){controller?.abort();generation++;return marksLlmStatus();}
 if(action==='cancel-download'){controller?.abort();generation++;return marksLlmStatus();}
 if(action==='open-install'){await shell.openExternal('https://ollama.com/download');return marksLlmStatus();}
 if(action==='stop-mesh'){if(enabled||pendingMarksEnables>0)throw Error('Disable MarksLLM first');await meshLlm.action('stop');return marksLlmStatus();}
 if(action==='disable'){generation++;controller?.abort();return serialize(async()=>{enabled=false;await stopMarksLlmApi();return marksLlmStatus();});}
 if(action==='configure')return serialize(async()=>{
 if(isMarksLlmDownloadActive()||pendingMarksDownloads>0)throw Error('Download in progress');
 if(busy)throw Error('MarksLLM busy');const next={...config,roles:{...config.roles}};
 if(payload.model!==undefined){if(!validModel(payload.model))throw Error('Invalid model');next.selectedModel=payload.model;}
 if(payload.role!==undefined){if(!ROLES.includes(payload.role as Role)||!validModel(payload.model))throw Error('Invalid role');next.roles[payload.role]=payload.model;}
 if(payload.context!==undefined){if(!Number.isInteger(payload.context)||payload.context<256||payload.context>8192)throw Error('Invalid context limit');next.context=payload.context;}
 if(payload.maxTokens!==undefined){if(!Number.isInteger(payload.maxTokens)||payload.maxTokens<16||payload.maxTokens>2048)throw Error('Invalid token limit');next.maxTokens=payload.maxTokens;}
 if(payload.routeByRole!==undefined)next.routeByRole=payload.routeByRole===true;
 config=next;await save();return marksLlmStatus();
 });
 if(action==='enable')try{return await serialize(async()=>{if(isMarksLlmDownloadActive()||pendingMarksDownloads>0)throw Error('Download in progress');if(enabled)return marksLlmStatus();if(pendingMeshStarts>0)throw Error('Mesh-LLM is starting; try again');const mesh=await meshLlm.status();if(mesh.running)throw Error('Mesh-LLM is running; stop it first');const status=await probe();if(!status.running)throw Error('Ollama is stopped');if(!config.selectedModel||!status.models.some(m=>m.name===config.selectedModel))throw Error('Selected model not installed');const hw=await localLlmPreflight();assertMemory(status.models.find(m=>m.name===config.selectedModel)!.size,hw.hardware.ramAvailableBytes,hw.hardware.vramFreeBytes);if(isMarksLlmDownloadActive()||pendingMarksDownloads>0)throw Error('Download in progress');await startMarksLlmApi();enabled=true;return marksLlmStatus();});}finally{pendingMarksEnables--;}
 if(action==='test'){if(!config.selectedModel)throw Error('Select a model');const prompt=payload.prompt?.trim()||'Responda em uma frase: qual é o resultado de 2 + 2?';if(prompt.length>1000)throw Error('Test prompt too long');await inferMarksLlm(config.selectedModel,[{role:'user',content:prompt}]);return marksLlmStatus();}
 throw Error('Unsupported operation');
}
export async function shutdownMarksLlm():Promise<void>{downloadEpoch++;cancelMarksLlmDownload();generation++;controller?.abort();await serialize(async()=>{enabled=false;await stopMarksLlmApi();});}

/** Not exposed through marksLlm:action, HTTP control API or MCP.
 * Requires an opaque, one-use ticket generated after main's native CEO confirmation. */
export async function startNativeApprovedMarksLlmDownload(ticket:NativeMarksLlmTicket):Promise<MarksLlmState>{
 // The opaque one-shot ticket carries the native dialog's exact model identity;
 // it is never chosen by a separate untrusted input after confirmation.
 const consent=consumeNativeMarksLlmConsent(ticket);
 const acceptedEpoch=downloadEpoch;
 pendingMarksDownloads++;
 try{
  await ready;
  if(downloadEpoch!==acceptedEpoch)throw Error('Cancelled');
  if(enabled||busy||pendingMeshStarts>0||pendingMarksEnables>0)throw Error('Stop active inference before download');
  const mesh=await meshLlm.status();if(mesh.running)throw Error('Mesh-LLM is running; stop it first');
  if(downloadEpoch!==acceptedEpoch)throw Error('Cancelled');
  if(enabled||busy||pendingMeshStarts>0||pendingMarksEnables>0)throw Error('Stop active inference before download');
  await startMarksLlmDownload(consent,async signal=>{
    if(signal.aborted)throw Error('Cancelled');
    config={...config,selectedModel:consent.model};await save();
    await inferMarksLlm(consent.model,[{role:'user',content:'Responda apenas 4: 2 + 2?'}],signal,true);
  });
  return marksLlmStatus();
 }finally{pendingMarksDownloads--;}
}
