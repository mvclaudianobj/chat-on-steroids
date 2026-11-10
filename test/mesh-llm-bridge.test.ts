import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import vm from 'node:vm';
import { RUNNER_SOURCE } from '../src/main/mesh-llm-bridge.js';
import { createMeshProxy, waitForClose, verifyMeshScopeInactive, MESH_MAX_REQUEST_BYTES, MESH_RESOURCE_LIMITS, type MeshBridgeHandle } from '../src/main/mesh-llm-bridge.js';
import type { ChildProcess } from 'node:child_process';

const handles: MeshBridgeHandle[] = [];
const tokens: string[] = [];
class FakeTransport {
  child = new EventEmitter() as ChildProcess;
  commands: unknown[] = [];
  listeners = new Set<(event: any) => void>();
  send = vi.fn((command: unknown) => { this.commands.push(command); return true; });
  onEvent = (listener: (event: any) => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  alive = () => true;
  stopScope = vi.fn(async () => undefined);
  emit(event: unknown) { for (const listener of this.listeners) listener(event); }
}
async function setup() {
  const transport = new FakeTransport();
  const token = 'test-mesh-bearer-token-01234567890123456789';
  const bridge = await createMeshProxy(transport as any, token, 0);
  handles.push(bridge); tokens.push(token);
  return { transport, bridge, url: `http://127.0.0.1:${bridge.port}`, token };
}
function sendRequest(url: string, options: { method?: string; headers?: Record<string,string>; body?: string } = {}) {
  return new Promise<{status:number;body:string}>((resolve,reject)=>{
    const req=httpRequest(url,{method:options.method??'GET',headers:options.headers},res=>{
      const chunks:Buffer[]=[];res.on('data',chunk=>chunks.push(Buffer.from(chunk)));
      res.on('end',()=>resolve({status:res.statusCode??0,body:Buffer.concat(chunks).toString('utf8')}));
    });
    req.once('error',reject);req.end(options.body);
  });
}
afterEach(async () => { for (const bridge of handles.splice(0)) await bridge.stop(); tokens.length = 0; });

it('compiles the isolated runner source without executing any Mesh binary',()=>{
  expect(()=>new vm.Script(RUNNER_SOURCE)).not.toThrow();
});

it('recognizes a runner that exited from a signal even while exitCode is null', async () => {
  const child = new EventEmitter() as ChildProcess;
  Object.defineProperties(child, {
    exitCode: { value: null, configurable: true },
    signalCode: { value: 'SIGTERM', configurable: true }
  });
  await expect(waitForClose(child, 100)).resolves.toBe(true);
});

it.each([0, 1, 4, null])('retains Mesh run snapshots for unverified systemctl exit %s', async code => {
  const child = new EventEmitter() as ChildProcess;
  const spawn = vi.fn(() => child);
  const pending = verifyMeshScopeInactive('/usr/bin/systemctl', 'chat-marks-mesh-fake.scope', spawn as never, 50);
  child.emit('close', code, null);
  await expect(pending).rejects.toThrow('snapshot retained');
  expect(spawn).toHaveBeenCalledWith('/usr/bin/systemctl',
    ['--user', 'is-active', '--quiet', 'chat-marks-mesh-fake.scope'], { stdio: 'ignore' });
});

it('accepts only explicit systemctl inactive exit 3', async () => {
  const child = new EventEmitter() as ChildProcess;
  const pending = verifyMeshScopeInactive('/usr/bin/systemctl', 'test.scope', (() => child) as never, 50);
  child.emit('close', 3, null);
  await expect(pending).resolves.toBeUndefined();
});

it('treats spawn errors, signals and timeouts as unknown systemd state', async () => {
  const errored = new EventEmitter() as ChildProcess;
  const failed = verifyMeshScopeInactive('/usr/bin/systemctl', 'test.scope', (() => errored) as never, 50);
  errored.emit('error', new Error('synthetic permission error'));
  await expect(failed).rejects.toThrow('snapshot retained');
  const signaled = new EventEmitter() as ChildProcess;
  const signaledCheck = verifyMeshScopeInactive('/usr/bin/systemctl', 'test.scope', (() => signaled) as never, 50);
  signaled.emit('close', null, 'SIGTERM');
  await expect(signaledCheck).rejects.toThrow('snapshot retained');
  const stuck = Object.assign(new EventEmitter(), { kill: vi.fn(() => true) }) as unknown as ChildProcess;
  await expect(verifyMeshScopeInactive('/usr/bin/systemctl', 'test.scope', (() => stuck) as never, 5))
    .rejects.toThrow('timed out; snapshot retained');
  expect(stuck.kill).toHaveBeenCalledOnce();
});

it('declares fail-closed CPU-only resource budgets',()=>{
  expect(MESH_RESOURCE_LIMITS).toEqual({
    memoryBytes:12*1024*1024*1024,cpuQuotaPercent:200,processAndThreadLimit:16,
    inferenceConcurrency:1,threadsPerInference:2,gpuAccess:false
  });
});

it('requires a bearer token, rejects browser origins and proxies only an authenticated models request', async () => {
  const f = await setup();
  expect((await sendRequest(f.url + '/v1/models')).status).toBe(401);
  expect((await sendRequest(f.url + '/v1/models', { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
  expect((await sendRequest(f.url + '/v1/models', { headers: { authorization: `Bearer ${f.token}`, origin: 'https://evil.example' } })).status).toBe(403);
  const accepted = sendRequest(f.url + '/v1/models', { headers: { authorization: `Bearer ${f.token}` } });
  await vi.waitFor(() => expect(f.transport.commands).toHaveLength(1));
  const request = f.transport.commands[0] as { id: number };
  f.transport.emit({ type: 'headers', id: request.id, status: 200, contentType: 'application/json' });
  f.transport.emit({ type: 'chunk', id: request.id, data: Buffer.from('{"data":[]}').toString('base64') });
  expect((f.transport.commands[1] as { type: string }).type).toBe('ack');
  f.transport.emit({ type: 'end', id: request.id });
  const response = await accepted;
  expect(response.status).toBe(200);
  expect(JSON.parse(response.body)).toEqual({ data: [] });
});

it('rejects unbounded bodies and unsupported methods before dispatch', async () => {
  const f = await setup();
  const headers = { authorization: `Bearer ${f.token}` };
  expect((await sendRequest(f.url + '/v1/chat/completions', { method: 'POST', headers, body: 'x' })).status).toBe(415);
  expect((await sendRequest(f.url + '/v1/not-allowed', { headers })).status).toBe(404);
  const tooLarge = await sendRequest(f.url + '/v1/chat/completions', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: ' '.repeat(MESH_MAX_REQUEST_BYTES + 1)
  });
  expect(tooLarge.status).toBe(413);
  expect(f.transport.commands).toHaveLength(0);
});

it('forwards a bounded large request through the framed runner protocol', async () => {
  const f = await setup();
  const body = JSON.stringify({ model: 'local-model', messages: [{ role: 'user', content: 'x'.repeat(1024 * 1024) }] });
  const pending = sendRequest(f.url + '/v1/chat/completions', {
    method: 'POST', headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' }, body
  });
  await vi.waitFor(() => expect(f.transport.commands).toHaveLength(1));
  const command = f.transport.commands[0] as { id:number; body:string };
  expect(command.body.length).toBeGreaterThan(128 * 1024);
  expect(Buffer.from(command.body,'base64').length).toBe(Buffer.byteLength(body));
  f.transport.emit({type:'headers',id:command.id,status:200,contentType:'application/json'});
  f.transport.emit({type:'chunk',id:command.id,data:Buffer.from('{"ok":true}').toString('base64')});
  f.transport.emit({type:'end',id:command.id});
  expect((await pending).status).toBe(200);
});

it('cancels an upstream response once the aggregate response byte budget is exceeded', async () => {
  const f = await setup();
  const pending = sendRequest(f.url + '/v1/models', { headers: { authorization: `Bearer ${f.token}` } });
  await vi.waitFor(() => expect(f.transport.commands).toHaveLength(1));
  const id = (f.transport.commands[0] as {id:number}).id;
  f.transport.emit({type:'headers',id,status:200,contentType:'text/event-stream'});
  const data = Buffer.alloc(64*1024, 0x61).toString('base64');
  for(let i=0;i<513;i++) {
    const acknowledgements = f.transport.commands.filter((row:any)=>row.type==='ack'&&row.id===id).length;
    f.transport.emit({type:'chunk',id,data});
    await vi.waitFor(()=>expect(
      f.transport.commands.some((row:any)=>row.type==='cancel'&&row.id===id) ||
      f.transport.commands.filter((row:any)=>row.type==='ack'&&row.id===id).length>acknowledgements
    ).toBe(true));
    if(f.transport.commands.some((row:any)=>row.type==='cancel'&&row.id===id))break;
  }
  expect(f.transport.commands.some((row:any)=>row.type==='cancel'&&row.id===id)).toBe(true);
  await pending;
});

it('reserves the only inference slot before awaiting a slow request body', async () => {
  const f = await setup();
  const slow = httpRequest(f.url + '/v1/chat/completions', { method: 'POST',
    headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json', 'transfer-encoding': 'chunked' } });
  slow.on('error',()=>undefined);
  slow.write('{');
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = await sendRequest(f.url + '/v1/models', { headers: { authorization: `Bearer ${f.token}` } });
  expect(second.status).toBe(429);
  slow.destroy();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(f.transport.commands).toHaveLength(0);
});

it('cancels an active runner request when the HTTP client disconnects', async () => {
  const f = await setup();
  const client = httpRequest(f.url + '/v1/models', { headers: { authorization: `Bearer ${f.token}` } });
  client.on('error',()=>undefined);
  client.end();
  await vi.waitFor(() => expect(f.transport.commands).toHaveLength(1));
  client.destroy();
  await vi.waitFor(() => expect(f.transport.commands.some((row:any)=>row.type==='cancel')).toBe(true));
  await f.bridge.stop();
  expect(f.transport.stopScope).toHaveBeenCalledOnce();
});
