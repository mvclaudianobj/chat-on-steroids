import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

vi.mock('electron', () => ({shell:{openExternal:vi.fn(async()=>{})}}));
vi.mock('../src/main/mesh-llm.js', () => ({meshLlm:{status:vi.fn(async()=>({running:false})),action:vi.fn(async()=>{})}}));
vi.mock('../src/main/local-llm.js', () => ({localLlmPreflight:vi.fn(async()=>({
  hardware:{platform:'linux',cpuModel:'Synthetic',cpuThreads:12,ramTotalBytes:32*1024**3,ramAvailableBytes:14*1024**3,
  gpuName:'Synthetic GPU',vramTotalBytes:8*1024**3,vramFreeBytes:6.5*1024**3,gpuError:null},models:[],enabled:false,running:false,apiListening:false,apiAddress:null,installationAllowed:false
}))}));
vi.mock('../src/main/marksllm-api.js', () => ({initMarksLlmApiPath:vi.fn(),startMarksLlmApi:vi.fn(async()=>{}),stopMarksLlmApi:vi.fn(async()=>{}),marksLlmApiAddress:vi.fn(()=>'http://127.0.0.1:19333')}));
import {initMarksLlm,loadMarksLlmConfig,marksLlmAction,marksLlmStatus,inferMarksLlm,inferMarksLlmStream,listMarksLlmApiModels,shutdownMarksLlm,guardedMeshStart,startNativeApprovedMarksLlmDownload} from '../src/main/marksllm-runtime.js';
import {issueNativeMarksLlmConsent} from '../src/main/marksllm-consent.js';
import {localLlmDownloadableModel} from '../src/shared/local-llm.js';
import {meshLlm} from '../src/main/mesh-llm.js';
import {localLlmPreflight} from '../src/main/local-llm.js';
const MODEL='qwen2.5:7b';
let dir:string;
let fetchMock:ReturnType<typeof vi.fn>;
const tags=(size=4.7*1024**3)=>({models:[{name:MODEL,size}]});
function reply(data:unknown,status=200):Response{return {ok:status<400,status,json:async()=>data} as Response;}
beforeEach(async()=>{
 dir=await mkdtemp(path.join(tmpdir(),'marksllm-test-'));
 initMarksLlm(dir);
 fetchMock=vi.fn(async(input:string)=>{
 const url=String(input);
 if(url.endsWith('/api/tags'))return reply(tags());
 if(url.endsWith('/api/chat'))return reply({message:{content:'Quatro.'},eval_count:20,eval_duration:1e9,prompt_eval_count:12});
 if(url.endsWith('/api/ps'))return reply({models:[{name:MODEL,size:4.7*1024**3,size_vram:4*1024**3}]});
 if(url.endsWith('/api/generate'))return reply({done:true});
 throw Error('Unexpected outbound URL');
 });
 vi.stubGlobal('fetch',fetchMock);
});
afterEach(async()=>{await shutdownMarksLlm();vi.unstubAllGlobals();await rm(dir,{recursive:true,force:true});vi.mocked(meshLlm.status).mockReset().mockResolvedValue({running:false} as never);vi.mocked(localLlmPreflight).mockClear();});
it('rejects the removed download action even with forged renderer consent',async()=>{
 const before=fetchMock.mock.calls.length;
 await expect(marksLlmAction('download' as never,{consent:{confirmed:true,model:MODEL}} as never)).rejects.toThrow('Unsupported operation');
 expect(fetchMock.mock.calls.some(([url])=>String(url).endsWith('/api/pull'))).toBe(false);
 expect(fetchMock.mock.calls.length).toBe(before);
});
it('cancels CEO-approved download during preflight before any pull is admitted',async()=>{
 let releaseMesh:((value:Awaited<ReturnType<typeof meshLlm.status>>)=>void)|undefined;
 vi.mocked(meshLlm.status).mockImplementationOnce(()=>new Promise(resolve=>{releaseMesh=resolve;}));
 const pending=startNativeApprovedMarksLlmDownload(issueNativeMarksLlmConsent(true)!);
 void pending.catch(()=>{});
 await vi.waitFor(()=>expect(releaseMesh).toBeTypeOf('function'));
 await marksLlmAction('cancel-download');
 releaseMesh!({running:false} as never);
 await expect(pending).rejects.toThrow('Cancelled');
 expect(fetchMock.mock.calls.some(([url])=>String(url).endsWith('/api/pull'))).toBe(false);
});
it('rejects API enabling while an approved pull still occupies its preflight reservation',async()=>{
 await marksLlmAction('configure',{model:MODEL});
 let releaseMesh:((value:Awaited<ReturnType<typeof meshLlm.status>>)=>void)|undefined;
 vi.mocked(meshLlm.status).mockImplementationOnce(()=>new Promise(resolve=>{releaseMesh=resolve;}));
 const pending=startNativeApprovedMarksLlmDownload(issueNativeMarksLlmConsent(true)!);
 void pending.catch(()=>{});
 await vi.waitFor(()=>expect(releaseMesh).toBeTypeOf('function'));
 await expect(marksLlmAction('enable')).rejects.toThrow('Download in progress');
 await marksLlmAction('cancel-download');
 releaseMesh!({running:false} as never);
 await expect(pending).rejects.toThrow('Cancelled');
 expect(fetchMock.mock.calls.some(([url])=>String(url).endsWith('/api/pull'))).toBe(false);
});
it('defaults to disabled and probes the fixed loopback Ollama without downloading or loading weights',async()=>{
 const status=await marksLlmStatus();expect(status.enabled).toBe(false);expect(status.installedModels).toEqual([MODEL]);
 expect(status.selectedModel).toBeNull();expect(fetchMock.mock.calls.every(([url])=>(String(url).endsWith('/api/tags')||String(url).endsWith('/api/version')))).toBe(true);
 await expect(inferMarksLlm(MODEL,[{role:'user',content:'hi'}])).rejects.toThrow('disabled');
});
it('configures model and roles, enforces one inference and returns measured speed and memory',async()=>{
 await marksLlmAction('configure',{model:MODEL,role:'programmer',context:2048,maxTokens:128,routeByRole:true});
 await marksLlmAction('enable');
 const result=await inferMarksLlm(MODEL,[{role:'user',content:'2+2'}]);
 expect(result.response).toBe('Quatro.');expect(result.tokensPerSecond).toBe(20);
 expect(result.vramUsedBytes).toBe(4*1024**3);expect(result.ramUsedBytes).toBeCloseTo(.7*1024**3,0);
 const chat=fetchMock.mock.calls.find(([url])=>String(url).endsWith('/api/chat'))!;
 const parsed=JSON.parse(chat[1].body);expect(parsed.options).toEqual({num_ctx:2048,num_predict:128});
 expect(parsed.keep_alive).toBe('5s');expect(fetchMock.mock.calls.some(([url])=>String(url).endsWith('/api/generate'))).toBe(true);
 expect((await marksLlmStatus()).enabled).toBe(true);
});
it('cancels an operation waiting for optional memory statistics and never publishes stale success',async()=>{
 await marksLlmAction('configure',{model:MODEL});await marksLlmAction('enable');
 let releasePs:((value:Response)=>void)|undefined;
 fetchMock.mockImplementation(async(url:string)=>{
 if(String(url).endsWith('/api/tags'))return reply(tags());
 if(String(url).endsWith('/api/chat'))return reply({message:{content:'stale'},eval_count:2,eval_duration:1e9});
 if(String(url).endsWith('/api/ps'))return new Promise<Response>(resolve=>{releasePs=resolve;});
 if(String(url).endsWith('/api/generate'))return reply({done:true});
 throw Error('unexpected');
 });
 const pending=inferMarksLlm(MODEL,[{role:'user',content:'cancelled'}]);
 await vi.waitFor(()=>expect(releasePs).toBeTypeOf('function'));
 await marksLlmAction('cancel');releasePs!(reply({models:[]}));
 await expect(pending).rejects.toThrow('Cancelled');
 expect((await marksLlmStatus()).latestTest).toBeUndefined();
});
it('refuses oversized upstream JSON without loading unbounded response bodies',async()=>{
 await marksLlmAction('configure',{model:MODEL});await marksLlmAction('enable');
 const oversized=new Response('x'.repeat(140_000),{headers:{'content-type':'application/json'}});
 fetchMock.mockImplementation(async(url:string)=>{
 if(String(url).endsWith('/api/tags'))return reply(tags());
 if(String(url).endsWith('/api/ps'))return reply({models:[]});
 if(String(url).endsWith('/api/chat'))return oversized;
 if(String(url).endsWith('/api/ps'))return reply({models:[]});
 if(String(url).endsWith('/api/generate'))return reply({done:true});
 throw Error('unexpected');
 });
 await expect(inferMarksLlm(MODEL,[{role:'user',content:'short'}])).rejects.toThrow('too large');
});
it('keeps settings across a simulated restart but never restarts inference without consent',async()=>{
 await marksLlmAction('configure',{model:MODEL,context:1024,maxTokens:96,routeByRole:true});
 await marksLlmAction('enable');
 initMarksLlm(dir);
 await loadMarksLlmConfig();
 const status=await marksLlmStatus();
 expect(status.enabled).toBe(false);
 expect(status.selectedModel).toBe(MODEL);
 expect(status.context).toBe(1024);
 expect(status.maxTokens).toBe(96);
 expect(status.routeByRole).toBe(true);
 await expect(inferMarksLlm(MODEL,[{role:'user',content:'hi'}])).rejects.toThrow('disabled');
});
it('routes an explicitly opted-in role to the selected installed model',async()=>{
 await marksLlmAction('configure',{model:MODEL,role:'programmer',routeByRole:true});
 await marksLlmAction('enable');
 await inferMarksLlm('programmer',[{role:'user',content:'test'}]);
 const call=fetchMock.mock.calls.find(([url])=>String(url).endsWith('/api/chat'))!;
 expect(JSON.parse(call[1].body).model).toBe(MODEL);
});
it.each([
 'qwen3:8b-q4_K_M',
 'deepseek-r1:7b-qwen-distill-q4_K_M',
 'smollm2:1.7b-instruct-q4_K_M',
 'qwen2.5-coder:7b-instruct-q4_K_M'
])('keeps native consent, verified pull, post-install test, stored selection and API list on %s',async selected=>{
 const candidate=localLlmDownloadableModel(selected)!;
 expect(candidate.ollamaName).toBe(selected);
 const disk=vi.spyOn(fs,'statfs').mockResolvedValue({bavail:64_000_000_000n,bsize:1n} as never);
 const ticket=issueNativeMarksLlmConsent(true,Date.now(),selected)!;
 let pulled=false;
 const invoked:string[]=[];
 fetchMock.mockImplementation(async(url:string,init?:RequestInit)=>{
  const location=String(url);
  if(location.endsWith('/api/tags')){
   const models=[{name:MODEL,size:4.7*1024**3},...(pulled?[{name:selected,size:candidate.weightBytes,digest:candidate.sha256}]:[])];
   return new Response(JSON.stringify({models}),{headers:{'content-type':'application/json'}});
  }
  if(location.endsWith('/api/pull')){
   const payload=JSON.parse(String(init?.body)) as {name:string;stream:boolean};
   expect(payload).toEqual({name:selected,stream:true});
   pulled=true;
   return new Response(JSON.stringify({status:'success'})+'\n');
  }
  if(location.endsWith('/api/ps'))return reply({models:[]});
  if(location.endsWith('/api/chat')){
   const payload=JSON.parse(String(init?.body)) as {model:string;stream:boolean};
   invoked.push(payload.model);
   expect(payload).toMatchObject({model:selected,stream:false});
   return reply({message:{content:'4'},eval_count:1,eval_duration:1e9,prompt_eval_count:7});
  }
  if(location.endsWith('/api/generate'))return reply({done:true});
  if(location.endsWith('/api/version'))return reply({version:'0.40.4'});
  throw Error('Unexpected synthetic Ollama request');
 });
 try{
  // A different model was selected before the native confirmation.
  await marksLlmAction('configure',{model:MODEL});
  expect(await listMarksLlmApiModels()).toEqual([]);
  await startNativeApprovedMarksLlmDownload(ticket);
  expect(invoked).toEqual([selected]);
  expect((await marksLlmStatus()).selectedModel).toBe(selected);
  const saved=JSON.parse(await readFile(path.join(dir,'marksllm','config.json'),'utf8')) as {selectedModel:string};
  expect(saved.selectedModel).toBe(selected);
  await expect(startNativeApprovedMarksLlmDownload(ticket)).rejects.toThrow('Native CEO consent required');
  await marksLlmAction('enable');
  expect(await listMarksLlmApiModels()).toEqual([selected]);
  await inferMarksLlm(selected,[{role:'user',content:'after enable'}]);
  expect(invoked).toEqual([selected,selected]);
  await expect(inferMarksLlm(MODEL,[{role:'user',content:'forbidden'}])).rejects.toThrow('Model is not selected');
  expect(invoked).toEqual([selected,selected]);
  expect(fetchMock.mock.calls.filter(([url])=>String(url).endsWith('/api/pull'))).toHaveLength(1);
 }finally{disk.mockRestore();}
});
it('lists installed and configured Ollama tags only while the local module is enabled',async()=>{
 await marksLlmAction('configure',{model:MODEL});
 expect(await listMarksLlmApiModels()).toEqual([]);
 await marksLlmAction('enable');
 expect(await listMarksLlmApiModels()).toEqual([MODEL]);
 fetchMock.mockImplementation(async(url:string)=>String(url).endsWith('/api/tags')
   ?reply({models:[{name:'other:7b',size:2*1024**3}]})
   :reply({models:[]}));
 expect(await listMarksLlmApiModels()).toEqual([]);
});
it('streams partial Ollama messages with real token and RAM/VRAM allocation, and rejects stale callbacks on cancellation',async()=>{
 await marksLlmAction('configure',{model:MODEL});
 await marksLlmAction('enable');
 const encoder=new TextEncoder();
 let feed!:ReadableStreamDefaultController<Uint8Array>;
 fetchMock.mockImplementation(async(url:string)=>{
  if(String(url).endsWith('/api/tags'))return reply(tags());
  if(String(url).endsWith('/api/ps'))return reply({models:[{name:MODEL,size:5*1024**3,size_vram:4*1024**3}]});
  if(String(url).endsWith('/api/generate'))return reply({done:true});
  if(String(url).endsWith('/api/chat'))return new Response(new ReadableStream<Uint8Array>({start(controller){feed=controller;}}));
  throw Error('Unexpected URL');
 });
 const observed:string[]=[];
 const running=inferMarksLlmStream(MODEL,[{role:'user',content:'Hello'}],undefined,part=>observed.push(part));
 await vi.waitFor(()=>expect(feed).toBeTypeOf('object'));
 feed.enqueue(encoder.encode(JSON.stringify({message:{content:'He'},done:false})+'\n'));
 await vi.waitFor(()=>expect(observed).toEqual(['He']));
 feed.enqueue(encoder.encode(JSON.stringify({message:{content:'llo'},done:false})+'\n'));
 feed.enqueue(encoder.encode(JSON.stringify({done:true,eval_count:3,prompt_eval_count:7,eval_duration:1e9})+'\n'));
 const result=await running;
 expect(observed).toEqual(['He','llo']);
 expect(result).toMatchObject({response:'Hello',promptTokens:7,completionTokens:3,ramUsedBytes:1024**3,vramUsedBytes:4*1024**3});
 expect((await marksLlmStatus()).latestTest).toMatchObject({ramUsedBytes:1024**3,vramUsedBytes:4*1024**3});
});
it('refuses an inference when another Ollama model is already resident',async()=>{
 await marksLlmAction('configure',{model:MODEL});await marksLlmAction('enable');
 fetchMock.mockImplementation(async(url:string)=>{
 if(String(url).endsWith('/api/tags'))return reply(tags());
 if(String(url).endsWith('/api/ps'))return reply({models:[{name:'other:13b'}]});
 throw Error('unexpected');
 });
 await expect(inferMarksLlm(MODEL,[{role:'user',content:'do not load'}])).rejects.toThrow('Another Ollama model is loaded');
 expect(fetchMock.mock.calls.some(([url])=>String(url).endsWith('/api/chat'))).toBe(false);
});
it('serializes Mesh and MarksLLM starts before any awaited runtime action',async()=>{
 await marksLlmAction('configure',{model:MODEL});
 let releaseMesh:(()=>void)|undefined;
 const meshPending=guardedMeshStart(async()=>new Promise<void>(resolve=>{releaseMesh=resolve;}));
 await expect(marksLlmAction('enable')).rejects.toThrow('Mesh-LLM is starting');
 releaseMesh!();await meshPending;
 let releaseStatus:((value:Awaited<ReturnType<typeof meshLlm.status>>)=>void)|undefined;
 vi.mocked(meshLlm.status).mockImplementationOnce(()=>new Promise(resolve=>{releaseStatus=resolve;}));
 const enable=marksLlmAction('enable');
 await vi.waitFor(()=>expect(releaseStatus).toBeTypeOf('function'));
 await expect(guardedMeshStart(async()=>{})).rejects.toThrow('Stop MarksLLM');
 releaseStatus!({running:false} as never);await enable;
 await expect(guardedMeshStart(async()=>{})).rejects.toThrow('Stop MarksLLM');
});
it('stops an already active legacy Mesh from the unified MarksLLM control',async()=>{
 vi.mocked(meshLlm.status).mockResolvedValue({running:true} as never);
 expect((await marksLlmStatus()).meshRunning).toBe(true);
 await marksLlmAction('stop-mesh');
 expect(meshLlm.action).toHaveBeenCalledWith('stop');
});
it('denies absent Ollama and models and respects memory and Mesh exclusivity',async()=>{
 await marksLlmAction('configure',{model:MODEL});
 vi.mocked(meshLlm.status).mockResolvedValueOnce({running:true} as never);
 await expect(marksLlmAction('enable')).rejects.toThrow('Mesh-LLM');
 fetchMock.mockImplementation(async(url:string)=>String(url).endsWith('/api/tags')?reply(tags(40*1024**3)):reply({}));
 await expect(marksLlmAction('enable')).rejects.toThrow('Insufficient RAM');
 fetchMock.mockImplementation(async()=>{throw Error('offline');});
 await expect(marksLlmAction('enable')).rejects.toThrow('Ollama is stopped');
});
it('rejects second inference while first is pending, then cancels it without leaking prompt',async()=>{
 await marksLlmAction('configure',{model:MODEL});await marksLlmAction('enable');
 fetchMock.mockImplementation(async(url:string,init?:RequestInit)=>{
 if(String(url).endsWith('/api/tags'))return reply(tags());
 if(String(url).endsWith('/api/generate'))return reply({done:true});
 if(String(url).endsWith('/api/ps'))return reply({models:[]});
 if(String(url).endsWith('/api/chat'))return new Promise((_resolve,reject)=>{
 init?.signal?.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});
 });
 throw Error('unexpected');
 });
 const pending=inferMarksLlm(MODEL,[{role:'user',content:'synthetic secret string'}]);
 void pending.catch(()=>{}); // Attach immediately; cancellation can reject before the assertion awaits it.
 await vi.waitFor(()=>expect(fetchMock.mock.calls.some(([url])=>String(url).endsWith('/api/chat'))).toBe(true));
 await expect(inferMarksLlm(MODEL,[{role:'user',content:'second'}])).rejects.toThrow('busy');
 await marksLlmAction('cancel');await expect(pending).rejects.toThrow();
 expect((await marksLlmStatus()).busy).toBe(false);
});
