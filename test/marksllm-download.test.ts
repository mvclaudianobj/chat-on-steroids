import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { RECOMMENDED_MODEL,RECOMMENDED_ORIGIN,RECOMMENDED_LICENSE,RECOMMENDED_BYTES,OFFICIAL_DIGEST_PREFIX,marksLlmDownloadProgress,startMarksLlmDownload,cancelMarksLlmDownload,resetMarksLlmDownload } from '../src/main/marksllm-download.js';
import { localLlmDownloadableModel, LOCAL_LLM_MODELS } from '../src/shared/local-llm.js';
const consent={model:RECOMMENDED_MODEL,origin:RECOMMENDED_ORIGIN,license:RECOMMENDED_LICENSE,sizeBytes:RECOMMENDED_BYTES,confirmed:true as const};
const recommended=localLlmDownloadableModel(RECOMMENDED_MODEL)!;
const digest=recommended.sha256!;
const reply=(body:unknown)=>new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});
const stream=(lines:unknown[])=>new Response(lines.map(x=>JSON.stringify(x)+'\n').join(''),{headers:{'content-type':'application/x-ndjson'}});
let network:ReturnType<typeof vi.fn>;
const success=()=>stream([{status:'downloading',completed:100,total:recommended.pullBytes},{status:'success',total:recommended.pullBytes,completed:recommended.pullBytes}]);
beforeEach(()=>{
 resetMarksLlmDownload();
 vi.spyOn(fs,'statfs').mockResolvedValue({bavail:8_000_000_000n,bsize:1n} as never);
 let tags=0;
 network=vi.fn(async(url:string)=>{
 if(url.endsWith('/api/tags'))return reply({models:tags++? [{name:RECOMMENDED_MODEL,digest}]:[]});
 if(url.endsWith('/api/pull'))return success();
 throw Error('Forbidden URL');
 });vi.stubGlobal('fetch',network);
});
afterEach(()=>{resetMarksLlmDownload();vi.restoreAllMocks();vi.unstubAllGlobals();});
it('requires exact per-click consent before any network request',async()=>{
 await expect(startMarksLlmDownload({...consent,origin:'https://example.org'},async()=>{})).rejects.toThrow('Explicit model consent required');
 await expect(startMarksLlmDownload({...consent,confirmed:false as true},async()=>{})).rejects.toThrow('Explicit model consent required');
 expect(network).not.toHaveBeenCalled();expect(marksLlmDownloadProgress().stage).toBe('idle');
});
it('streams Ollama /api/pull progress, checks official digest, then runs the automatic test callback',async()=>{
 const test=vi.fn(async()=>{});
 await startMarksLlmDownload(consent,test);
 expect(network.mock.calls.find(([url])=>url.endsWith('/api/pull'))![1]).toMatchObject({method:'POST'});
 const request=JSON.parse(network.mock.calls.find(([url])=>url.endsWith('/api/pull'))![1].body);
 expect(request).toEqual({name:RECOMMENDED_MODEL,stream:true});
 expect(test).toHaveBeenCalledOnce();expect(marksLlmDownloadProgress()).toMatchObject({stage:'completed',completed:recommended.pullBytes,digest});
});
it('fails closed before pull when insufficient disk space is reported',async()=>{
 vi.mocked(fs.statfs).mockResolvedValue({bavail:1_000_000_000n,bsize:1n} as never);
 await expect(startMarksLlmDownload(consent,async()=>{})).rejects.toThrow('Insufficient disk space');
 expect(network).not.toHaveBeenCalled();expect(marksLlmDownloadProgress().stage).toBe('error');
});
it('rejects a mismatched manifest digest and never executes the automatic test',async()=>{
 let count=0;network.mockImplementation(async(url:string)=>{
 if(url.endsWith('/api/tags'))return reply({models:count++? [{name:RECOMMENDED_MODEL,digest:'b'.repeat(64)}]:[]});
 if(url.endsWith('/api/pull'))return success();throw Error('unexpected');
 });
 const after=vi.fn(async()=>{});
 await expect(startMarksLlmDownload(consent,after)).rejects.toThrow('Invalid model digest');
 expect(after).not.toHaveBeenCalled();expect(marksLlmDownloadProgress().stage).toBe('error');
});
it('allows cancellation during a partial pull and resumes only on a second confirmed click',async()=>{
 let requests=0;network.mockImplementation(async(url:string,init?:RequestInit)=>{
 if(url.endsWith('/api/tags'))return reply({models:requests? [{name:RECOMMENDED_MODEL,digest}]:[]});
 if(url.endsWith('/api/pull')){requests++;
 if(requests===2)return success();
 return new Response(new ReadableStream({start(controller){
 controller.enqueue(new TextEncoder().encode(JSON.stringify({status:'downloading',completed:512,total:recommended.pullBytes})+'\n'));
 init?.signal?.addEventListener('abort',()=>controller.error(new DOMException('Cancelled','AbortError')),{once:true});
 }}));
 }throw Error('unexpected');
 });
 const pending=startMarksLlmDownload(consent,async()=>{});const rejected=expect(pending).rejects.toThrow('Download cancelled');
 await vi.waitFor(()=>expect(marksLlmDownloadProgress().completed).toBe(512));
 cancelMarksLlmDownload();await rejected;
 expect(marksLlmDownloadProgress().stage).toBe('cancelled');
 await startMarksLlmDownload(consent,async()=>{});
 expect(requests).toBe(2);expect(marksLlmDownloadProgress().stage).toBe('completed');
});
it('shows a redacted actionable error for offline Ollama or failed pull',async()=>{
 network.mockImplementation(async()=>{throw Error('secret /home/person/token');});
 await expect(startMarksLlmDownload(consent,async()=>{})).rejects.toThrow('Ollama is stopped');
 expect(marksLlmDownloadProgress().message).not.toContain('secret');
});
it('pins the entire official manifest digest, not just the historical prefix',async()=>{
 const prefixMatch=OFFICIAL_DIGEST_PREFIX+'f'.repeat(64-OFFICIAL_DIGEST_PREFIX.length);
 let tags=0;
 network.mockImplementation(async(url:string)=>{
  if(url.endsWith('/api/tags'))return reply({models:tags++?[{name:RECOMMENDED_MODEL,digest:prefixMatch}]:[]});
  if(url.endsWith('/api/pull'))return success();throw Error('unexpected');
 });
 const after=vi.fn(async()=>{});
 await expect(startMarksLlmDownload(consent,after)).rejects.toThrow('Invalid model digest');
 expect(after).not.toHaveBeenCalled();
});
it('downloads each reviewed model using the exact per-model consent and digest',async()=>{
 for(const model of LOCAL_LLM_MODELS.filter(item=>item.ollamaName && item.ollamaName!==RECOMMENDED_MODEL)){
  resetMarksLlmDownload();
  const allowed={model:model.ollamaName!,origin:model.source,license:model.license,sizeBytes:model.weightBytes,confirmed:true as const};
  let tags=0;
  network.mockImplementation(async(url:string,request?:RequestInit)=>{
   if(url.endsWith('/api/tags'))return reply({models:tags++?[{name:model.ollamaName,digest:model.sha256}]:[]});
   if(url.endsWith('/api/pull')){
    expect(JSON.parse(String(request?.body))).toEqual({name:model.ollamaName,stream:true});
    return stream([{status:'downloading',total:model.pullBytes,completed:500},{status:'success'}]);
   }
   throw Error('unexpected');
  });
  const after=vi.fn(async()=>{});
  await startMarksLlmDownload(allowed,after);
  expect(marksLlmDownloadProgress().digest).toBe(model.sha256);
  expect(after).toHaveBeenCalledOnce();
  await expect(startMarksLlmDownload({...allowed,sizeBytes:allowed.sizeBytes+1},after)).rejects.toThrow('Explicit model consent required');
 }
});
