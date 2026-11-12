/** Explicit, single-model Ollama setup. Never reads, stores or downloads weights directly. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localLlmDownloadableModel, type LocalLlmModel } from '../shared/local-llm.js';

import { RECOMMENDED_MODEL, RECOMMENDED_ORIGIN, RECOMMENDED_BYTES, type PullProgress, type DownloadConsent } from '../shared/marksllm-install.js';
export { RECOMMENDED_MODEL, RECOMMENDED_ORIGIN, RECOMMENDED_LICENSE, RECOMMENDED_BYTES, REQUIRED_FREE_BYTES, OFFICIAL_DIGEST_PREFIX } from '../shared/marksllm-install.js';
export type { PullProgress, DownloadConsent } from '../shared/marksllm-install.js';
const OLLAMA='http://127.0.0.1:11434';
const MAX_EVENT_BYTES=16*1024;
let downloadController:AbortController|null=null;
let progress:PullProgress={stage:'idle',completed:0,total:RECOMMENDED_BYTES,speedBytesPerSecond:0,digest:null,message:null};
let reservation=0;
export function isMarksLlmDownloadActive():boolean{return reservation>0;}
export function marksLlmDownloadProgress():PullProgress{return {...progress};}
export function resetMarksLlmDownload():void{downloadController?.abort();downloadController=null;reservation=0;progress={stage:'idle',completed:0,total:RECOMMENDED_BYTES,speedBytesPerSecond:0,digest:null,message:null};}
export function cancelMarksLlmDownload():void{downloadController?.abort();}
export function ollamaModelDirectory():string{const supplied=process.env.OLLAMA_MODELS;return supplied&&path.isAbsolute(supplied)?supplied:path.join(os.homedir(),'.ollama','models');}
export async function marksLlmFreeDiskBytes():Promise<number|null>{try{
 // Only stat filesystem metadata, never inspect model content.
 let current=ollamaModelDirectory();
 for(let i=0;i<5;i++){try{const st=await fs.statfs(current,{bigint:true});return Number(st.bavail*st.bsize);}catch{const next=path.dirname(current);if(next===current)break;current=next;}}
 }catch{}return null;}
function safeError(error:unknown):string{
 const e=error instanceof Error?error.message:'';
 if(e==='Cancelled'||(error instanceof Error&&error.name==='AbortError'))return 'Download cancelled';
 if(['Insufficient disk space','Invalid model digest','Ollama is stopped','Model already installed','Another Ollama model is loaded','Insufficient RAM or VRAM for selected model','Ollama model admission unavailable'].includes(e))return e;
 if(e==='Invalid pull response'||e==='Ollama pull failed'||e==='Download integrity unavailable')return e;
 return 'Download failed: check network and Ollama';
}
async function boundedPullStream(response:Response,controller:AbortController,expectedBytes:number):Promise<void>{
 if(!response.ok||!response.body)throw Error('Ollama pull failed');
 const reader=response.body.getReader();const decoder=new TextDecoder();let pending='';let lastBytes=0;let lastTime=Date.now();let sawSuccess=false;
 try{while(true){const {done,value}=await reader.read();if(done)break;if(controller.signal.aborted)throw Error('Cancelled');
 if(value.byteLength>1024*1024)throw Error('Invalid pull response');pending+=decoder.decode(value,{stream:true});
 let index:number;while((index=pending.indexOf('\n'))>=0){const line=pending.slice(0,index).trim();pending=pending.slice(index+1);if(line.length>MAX_EVENT_BYTES)throw Error('Invalid pull response');if(!line)continue;
 let evt:Record<string,unknown>;try{evt=JSON.parse(line) as Record<string,unknown>;}catch{throw Error('Invalid pull response');}
 if(evt.error)throw Error('Ollama pull failed');
 if(typeof evt.total==='number'&&Number.isFinite(evt.total)&&evt.total>=0&&evt.total<=expectedBytes*2)progress.total=Math.max(progress.total,Math.floor(evt.total));
 if(typeof evt.completed==='number'&&Number.isFinite(evt.completed)&&evt.completed>=0&&typeof evt.total==='number'&&evt.total>=expectedBytes*0.7){
 progress.completed=Math.min(Math.floor(evt.completed),progress.total||expectedBytes*2);
 const now=Date.now();const delta=now-lastTime;if(delta>=50){progress.speedBytesPerSecond=Math.max(0,Math.round((progress.completed-lastBytes)*1000/delta));lastTime=now;lastBytes=progress.completed;}
 }
 if(evt.status==='success')sawSuccess=true;
 }if(pending.length>MAX_EVENT_BYTES)throw Error('Invalid pull response');}
 pending+=decoder.decode();if(pending.trim()){if(pending.length>MAX_EVENT_BYTES)throw Error('Invalid pull response');let event:Record<string,unknown>;try{event=JSON.parse(pending.trim()) as Record<string,unknown>;}catch{throw Error('Invalid pull response');}if(event.error)throw Error('Ollama pull failed');if(event.status==='success')sawSuccess=true;}
 if(controller.signal.aborted)throw Error('Cancelled');if(!sawSuccess)throw Error('Invalid pull response');
 }finally{await reader.cancel().catch(()=>{});}
}
async function verifyManifestDigest(controller:AbortController,model:LocalLlmModel):Promise<string>{
 const response=await fetch(`${OLLAMA}/api/tags`,{signal:controller.signal,redirect:'error'});
 if(!response.ok)throw Error('Download integrity unavailable');
 const size=Number(response.headers?.get('content-length')??0);if(size>256*1024)throw Error('Download integrity unavailable');
 let body='';if(response.body){const reader=response.body.getReader();const dec=new TextDecoder();try{while(true){const {done,value}=await reader.read();if(done)break;body+=dec.decode(value,{stream:true});if(body.length>256*1024)throw Error('Download integrity unavailable');}body+=dec.decode();}finally{await reader.cancel().catch(()=>{});}}else{body=await response.text();if(body.length>256*1024)throw Error('Download integrity unavailable');}
 let json:{models?:unknown};try{json=JSON.parse(body) as {models?:unknown};}catch{throw Error('Download integrity unavailable');}
 const models=Array.isArray(json.models)?json.models:[];
 const match=models.find(item=>item&&typeof item==='object'&&(item as {name?:string}).name===model.ollamaName) as {digest?:unknown}|undefined;
 const digest=typeof match?.digest==='string'?match.digest.replace(/^sha256:/,'').toLowerCase():'';
 if(!/^[a-f0-9]{64}$/.test(digest)||digest!==model.sha256)throw Error('Invalid model digest');
 return digest;
}
/** Consent is intentionally a one-shot action argument, never a stored flag. */
export async function startMarksLlmDownload(consent:DownloadConsent,afterInstall:(signal:AbortSignal)=>Promise<void>):Promise<void>{
 if(reservation)throw Error('Download already running');
 // The main-process one-shot native ticket is consumed by marksllm-runtime
 // before this function is reached. Verify the exact dialog facts again before
 // disk inspection or the first network request.
 const model=localLlmDownloadableModel(consent?.model);
 const expectedOrigin=model?.ollamaName===RECOMMENDED_MODEL?RECOMMENDED_ORIGIN:model?.source;
 if(consent?.confirmed!==true||!model||consent.origin!==expectedOrigin||consent.license!==model.license||consent.sizeBytes!==model.weightBytes)throw Error('Explicit model consent required');
 const expectedBytes=model.pullBytes!;
 reservation++;
 const own=new AbortController();downloadController=own;
 progress={stage:'downloading',completed:0,total:expectedBytes,speedBytesPerSecond:0,digest:null,message:null};
 const task=(async()=>{
 try{
 const free=await marksLlmFreeDiskBytes();if(free===null||free<expectedBytes+1024**3)throw Error('Insufficient disk space');
 const tags=await fetch(`${OLLAMA}/api/tags`,{signal:own.signal,redirect:'error'}).catch(()=>{throw Error('Ollama is stopped');});
 if(!tags.ok)throw Error('Ollama is stopped');
 if(own.signal.aborted)throw Error('Cancelled');
 const pull=await fetch(`${OLLAMA}/api/pull`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:model.ollamaName,stream:true}),signal:own.signal,redirect:'error'});
 await boundedPullStream(pull,own,expectedBytes);
 progress.stage='verifying';
 const digest=await verifyManifestDigest(own,model);if(own.signal.aborted)throw Error('Cancelled');progress.digest=digest;
 progress.stage='testing';await afterInstall(own.signal);if(own.signal.aborted)throw Error('Cancelled');
 progress.stage='completed';progress.completed=progress.total;progress.message=null;
 }catch(e){const message=safeError(e);progress.stage=message==='Download cancelled'?'cancelled':'error';progress.message=message;throw Error(message);}
 finally{if(downloadController===own)downloadController=null;reservation--;}
 })();await task;
}
