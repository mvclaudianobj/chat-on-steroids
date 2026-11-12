/** Per-launch authenticated OpenAI-compatible loopback facade for MarksLLM. */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { inferMarksLlm, inferMarksLlmStream, listMarksLlmApiModels } from './marksllm-runtime.js';
import { MARKSLLM_MAX_BODY_BYTES } from '../shared/marksllm-http.js';

let tokenPath:string|null=null;
export function initMarksLlmApiPath(userData:string):void{tokenPath=path.join(userData,'marksllm','api-token');}
let server:http.Server|null=null;
let token:string|null=null;
/** Main-process-only credential for the selected local endpoint; never sent to renderer. */
export function marksLlmApiCredential():string|null{return server?.listening ? token : null;}
const active=new Set<AbortController>();
function send(res:http.ServerResponse,status:number,body:unknown){if(res.destroyed||res.headersSent)return;const data=JSON.stringify(body);res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Length':Buffer.byteLength(data)});res.end(data);}
function failure(res:http.ServerResponse,status:number,message:string){send(res,status,{error:{message,type:status>=500?'server_error':'invalid_request_error'}});}
function authorized(header:string|undefined):boolean{if(!token||!header?.startsWith('Bearer '))return false;const candidate=header.slice(7);if(candidate.length!==token.length)return false;return timingSafeEqual(Buffer.from(candidate),Buffer.from(token));}
function validBody(value:unknown):value is {model:string;messages:{role:'system'|'user'|'assistant';content:string}[];stream?:boolean}{if(!value||typeof value!=='object'||Array.isArray(value))return false;const o=value as Record<string,unknown>;return typeof o.model==='string'&&o.model.length>0&&o.model.length<=128&&(o.stream===undefined||typeof o.stream==='boolean')&&Array.isArray(o.messages)&&o.messages.length>0&&o.messages.length<=32&&o.messages.every(m=>m&&typeof m==='object'&&['system','user','assistant'].includes((m as {role:string}).role)&&typeof (m as {content:unknown}).content==='string'&&(m as {content:string}).content.length<=8192);}
function event(res:http.ServerResponse,body:unknown):void{if(!res.destroyed&&!res.writableEnded)res.write(`data: ${JSON.stringify(body)}\n\n`);}
async function handle(req:http.IncomingMessage,res:http.ServerResponse):Promise<void>{
 if(!authorized(req.headers.authorization)){failure(res,401,'Authentication required');return;}
 if(req.method==='GET'&&req.url==='/v1/models'){
   try{
     const models=await listMarksLlmApiModels();
     send(res,200,{object:'list',data:models.map(id=>({id,object:'model',created:0,owned_by:'marksllm'}))});
   }catch{failure(res,503,'Model list unavailable');}
   return;
 }
 if(req.method!=='POST'||req.url!=='/v1/chat/completions'){failure(res,404,'Unsupported API route');return;}
 const chunks:Buffer[]=[];let bytes=0;
 try{for await(const chunk of req){const piece=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);bytes+=piece.length;if(bytes>MARKSLLM_MAX_BODY_BYTES){failure(res,413,'Request too large');return;}chunks.push(piece);}
 const value:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!validBody(value)){failure(res,400,'Invalid chat request');return;}
 const ctl=new AbortController();active.add(ctl);const abort=()=>ctl.abort();req.on('aborted',abort);res.on('close',()=>{if(!res.writableEnded)abort();});
 try{
   if(value.stream){
     // Admission happens before HTTP headers: a rejected request never masquerades as a successful stream.
     let opened=false;
     const created=Math.floor(Date.now()/1000), id=`chatcmpl-${randomBytes(12).toString('hex')}`;
     const result=await inferMarksLlmStream(value.model,value.messages,ctl.signal,delta=>{
       if(ctl.signal.aborted||res.destroyed)return;
       if(!opened){res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Connection':'keep-alive'});opened=true;}
       event(res,{id,object:'chat.completion.chunk',created,model:value.model,choices:[{index:0,delta:{content:delta},finish_reason:null}]});
     });
     if(!opened){res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});}
     event(res,{id,object:'chat.completion.chunk',created,model:value.model,choices:[{index:0,delta:{},finish_reason:'stop'}]});
     event(res,{id,object:'chat.completion.chunk',created,model:value.model,choices:[],usage:{prompt_tokens:result.promptTokens,completion_tokens:result.completionTokens,total_tokens:result.promptTokens+result.completionTokens}});
     if(!res.destroyed)res.end('data: [DONE]\n\n');
   }else{
     const result=await inferMarksLlm(value.model,value.messages,ctl.signal);
     send(res,200,{id:'chatcmpl-local',object:'chat.completion',created:Math.floor(Date.now()/1000),model:value.model,choices:[{index:0,message:{role:'assistant',content:result.response},finish_reason:'stop'}],usage:{prompt_tokens:result.promptTokens,completion_tokens:result.completionTokens,total_tokens:result.promptTokens+result.completionTokens}});
   }
 }
 catch(e){const msg=e instanceof Error?e.message:'Inference unavailable';const safe=['MarksLLM disabled','MarksLLM busy','Model not installed','Ollama is stopped','Insufficient RAM or VRAM for selected model','Cancelled'].includes(msg)?msg:'Inference unavailable';if(res.headersSent){event(res,{error:{message:safe,type:'server_error'}});if(!res.destroyed)res.end();}else failure(res,ctl.signal.aborted?499:msg.includes('busy')?429:msg.includes('disabled')?403:msg.includes('not installed')?404:503,safe);}
 finally{active.delete(ctl);req.off('aborted',abort);}
 }catch{failure(res,400,'Invalid request');}
}
export function marksLlmApiAddress():string|null{const address=server?.address();return address&&typeof address==='object'?`http://127.0.0.1:${(address as AddressInfo).port}`:null;}
export async function startMarksLlmApi():Promise<void>{if(server)return;if(!tokenPath)throw Error('Local API unavailable');const next=http.createServer((req,res)=>{void handle(req,res);});next.maxHeadersCount=32;next.requestTimeout=30_000;next.headersTimeout=10_000;const secret=randomBytes(32).toString('hex');try{await new Promise<void>((resolve,reject)=>{next.once('error',reject);next.listen(0,'127.0.0.1',()=>{next.off('error',reject);resolve();});});await fs.mkdir(path.dirname(tokenPath),{recursive:true,mode:0o700});
 const directory=await fs.lstat(path.dirname(tokenPath));if(!directory.isDirectory()||directory.isSymbolicLink())throw Error('Local API unavailable');
 try{const existing=await fs.lstat(tokenPath);if(existing.isSymbolicLink()||!existing.isFile())throw Error('Local API unavailable');await fs.rm(tokenPath);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 await fs.writeFile(tokenPath,secret,{encoding:'utf8',flag:'wx',mode:0o600});
 await fs.chmod(tokenPath,0o600);server=next;token=secret;}catch{next.close();if(tokenPath)await fs.rm(tokenPath,{force:true}).catch(()=>{});throw Error('Local API unavailable');}}
export async function stopMarksLlmApi():Promise<void>{for(const ctl of active)ctl.abort();active.clear();const old=server;server=null;token=null;if(old)await new Promise<void>(resolve=>{old.close(()=>resolve());old.closeAllConnections();});if(tokenPath)await fs.rm(tokenPath,{force:true}).catch(()=>{});}
