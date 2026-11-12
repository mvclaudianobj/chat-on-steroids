import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

vi.mock('../src/main/marksllm-runtime.js',()=>({
 inferMarksLlm:vi.fn(async()=>({response:'Four.',latencyMs:120,tokensPerSecond:25,promptTokens:8,completionTokens:3,ramUsedBytes:null,vramUsedBytes:null})),
 listMarksLlmApiModels:vi.fn(async()=>['qwen2.5:7b']),
 inferMarksLlmStream:vi.fn(async(_model:string,_messages:unknown,_signal:AbortSignal,onDelta:(text:string)=>void)=>{onDelta('Four');onDelta('.');return {response:'Four.',promptTokens:8,completionTokens:3};})
}));
import { initMarksLlmApiPath, marksLlmApiAddress, startMarksLlmApi, stopMarksLlmApi } from '../src/main/marksllm-api.js';
import { inferMarksLlm, inferMarksLlmStream, listMarksLlmApiModels } from '../src/main/marksllm-runtime.js';
let home='';
let endpoint='';
let token='';
const post=(auth:string,body:unknown)=>fetch(`${endpoint}/v1/chat/completions`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${auth}`},body:JSON.stringify(body)});
const request={model:'qwen2.5:7b',messages:[{role:'user',content:'What is 2 + 2?'}]};
beforeEach(async()=>{
 vi.mocked(inferMarksLlmStream).mockClear();vi.mocked(listMarksLlmApiModels).mockClear();
 home=await mkdtemp(path.join(tmpdir(),'marksllm-api-'));initMarksLlmApiPath(home);
 await startMarksLlmApi();endpoint=marksLlmApiAddress()!;
 token=await readFile(path.join(home,'marksllm','api-token'),'utf8');
});
afterEach(async()=>{await stopMarksLlmApi();await rm(home,{recursive:true,force:true});vi.mocked(inferMarksLlm).mockClear();});
it('uses a randomized per-launch token stored with restrictive permissions, never accepting unauthenticated requests',async()=>{
 expect(endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
 expect(token).toMatch(/^[a-f0-9]{64}$/);
 expect((await stat(path.join(home,'marksllm','api-token'))).mode&0o777).toBe(0o600);
 expect((await post('invalid',request)).status).toBe(401);
 expect(inferMarksLlm).not.toHaveBeenCalled();
 const response=await post(token,request);expect(response.status).toBe(200);
 const data=await response.json();expect(data.choices[0].message.content).toBe('Four.');
 expect(data.usage).toEqual({prompt_tokens:8,completion_tokens:3,total_tokens:11});
 expect(inferMarksLlm).toHaveBeenCalledWith('qwen2.5:7b',request.messages,expect.any(AbortSignal));
});
it('rejects malformed requests before inference and invalidates old token on restart',async()=>{
 expect((await post(token,{...request,messages:[{role:'tool',content:'disallowed'}]})).status).toBe(400);
 expect((await post(token,{...request,stream:'yes'})).status).toBe(400);
 const tooLarge='x'.repeat(65000);const bad=await post(token,{...request,messages:[{role:'user',content:tooLarge}]});
 expect([400,413]).toContain(bad.status);expect(inferMarksLlm).not.toHaveBeenCalled();
 await stopMarksLlmApi();await startMarksLlmApi();endpoint=marksLlmApiAddress()!;
 expect((await post(token,request)).status).toBe(401);
 const renewed=await readFile(path.join(home,'marksllm','api-token'),'utf8');expect(renewed).not.toBe(token);
 expect((await post(renewed,request)).status).toBe(200);
});
it('rejects over-64 KiB UTF-8 bodies even when every individual message is under 8192 characters',async()=>{
 const messages=Array.from({length:10},()=>({role:'user',content:'🐥'.repeat(2000)}));
 expect(messages.every(message=>message.content.length<=8192)).toBe(true);
 expect(Buffer.byteLength(JSON.stringify({...request,messages,stream:true}),'utf8')).toBeGreaterThan(64*1024);
 const reply=await post(token,{...request,messages,stream:true});
 expect(reply.status).toBe(413);
 expect(inferMarksLlm).not.toHaveBeenCalled();
 expect(inferMarksLlmStream).not.toHaveBeenCalled();
});
it('lists only the runtime-admitted models under the same per-launch bearer',async()=>{
 expect((await fetch(`${endpoint}/v1/models`)).status).toBe(401);
 const reply=await fetch(`${endpoint}/v1/models`,{headers:{authorization:`Bearer ${token}`}});
 expect(reply.status).toBe(200);
 expect(await reply.json()).toEqual({object:'list',data:[{id:'qwen2.5:7b',object:'model',created:0,owned_by:'marksllm'}]});
 expect(listMarksLlmApiModels).toHaveBeenCalledOnce();
});
it('writes OpenAI SSE chunks in sequence with usage and DONE',async()=>{
 const reply=await post(token,{...request,stream:true});
 expect(reply.status).toBe(200);
 expect(reply.headers.get('content-type')).toContain('text/event-stream');
 const lines=(await reply.text()).split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trim());
 expect(lines.at(-1)).toBe('[DONE]');
 const events=lines.slice(0,-1).map(line=>JSON.parse(line));
 expect(events.map(chunk=>chunk.choices[0]?.delta.content).filter(Boolean)).toEqual(['Four','.']);
 expect(events.at(-1).usage).toEqual({prompt_tokens:8,completion_tokens:3,total_tokens:11});
 expect(inferMarksLlmStream).toHaveBeenCalledWith('qwen2.5:7b',request.messages,expect.any(AbortSignal),expect.any(Function));
});
