import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

vi.mock('../src/main/marksllm-runtime.js',()=>({inferMarksLlm:vi.fn(async()=>({response:'Four.',latencyMs:120,tokensPerSecond:25,promptTokens:8,completionTokens:3,ramUsedBytes:null,vramUsedBytes:null}))}));
import { initMarksLlmApiPath, marksLlmApiAddress, startMarksLlmApi, stopMarksLlmApi } from '../src/main/marksllm-api.js';
import { inferMarksLlm } from '../src/main/marksllm-runtime.js';
let home='';
let endpoint='';
let token='';
const post=(auth:string,body:unknown)=>fetch(`${endpoint}/v1/chat/completions`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${auth}`},body:JSON.stringify(body)});
const request={model:'qwen2.5:7b',messages:[{role:'user',content:'What is 2 + 2?'}]};
beforeEach(async()=>{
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
 expect((await post(token,{...request,stream:true})).status).toBe(400);
 const tooLarge='x'.repeat(65000);const bad=await post(token,{...request,messages:[{role:'user',content:tooLarge}]});
 expect([400,413]).toContain(bad.status);expect(inferMarksLlm).not.toHaveBeenCalled();
 await stopMarksLlmApi();await startMarksLlmApi();endpoint=marksLlmApiAddress()!;
 expect((await post(token,request)).status).toBe(401);
 const renewed=await readFile(path.join(home,'marksllm','api-token'),'utf8');expect(renewed).not.toBe(token);
 expect((await post(renewed,request)).status).toBe(200);
});
