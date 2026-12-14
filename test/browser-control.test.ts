import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserControlBroker } from '../src/main/browser-control.js';
import { browserToolWrites } from '../src/shared/browser-control.js';
import { mintWorkerInstance, releaseWorkerInstance, resetWorkerInstances } from '../src/main/cos-browser/worker-instance.js';

const browser = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const slot = 1 as const;
const brokers: BrowserControlBroker[] = [];
function setup() {
  const wake = vi.fn(), broker = new BrowserControlBroker(wake); brokers.push(broker);
  const {epoch} = broker.poll(slot,browser,'Test Chrome',true);
  return {broker,wake,epoch};
}
afterEach(() => { brokers.splice(0).forEach(b => b.reset()); resetWorkerInstances(); vi.useRealTimers(); });

describe('browser RPC custody', () => {
  it('reports which browser transport actually claims navigation tools', async () => {
    const broker = new BrowserControlBroker(() => {}); brokers.push(broker);
    const epoch = broker.poll(2, browser, 'Embedded Slot 2', true, 'cos').epoch;
    const route = vi.fn();
    const work = broker.execute('browser_tabs', { action: 'list' }, 'session:A', 'chat-A', async () => true, 2, route);
    expect(route).toHaveBeenCalledWith('cos');
    const [request] = broker.poll(2, browser, 'Embedded Slot 2', true, 'cos').requests;
    await broker.claim(2, browser, request!, epoch);
    broker.result(2, browser, request!, epoch, { value: { tabs: [] } });
    await work;
  });

  it('hands out one exact browser/principal claim, never a duplicate', async () => {
    const {broker,epoch,wake} = setup();
    const work = broker.execute('browser_action',{tabId:`${browser}:12`,action:'click'},'session:A','chat-A',async () => true,slot);
    const [request] = broker.poll(slot,browser,'Test Chrome',true).requests;
    expect(wake).toHaveBeenCalledOnce();
    expect(await broker.claim(slot,other,request!,epoch)).toBeNull();
    const command = await broker.claim(slot,browser,request!,epoch);
    expect(command).toMatchObject({slot:1,owner:'session:A',conversationId:'chat-A',args:{tabId:12}});
    expect(await broker.claim(slot,browser,request!,epoch)).toBeNull();
    expect(broker.poll(slot,browser,'Test Chrome',true).requests).toEqual([]);
    expect(broker.result(slot,other,request!,epoch,{value:'foreign'})).toBe(false);
    expect(broker.result(slot,browser,request!,epoch,{value:{accepted:true}})).toBe(true);
    expect(await work).toEqual({value:{accepted:true}});
    expect(broker.result(slot,browser,request!,epoch,{value:'duplicate'})).toBe(false);
  });

  it('routes a Slot 1 browser tool through the paired accessory transport without changing chat custody', async () => {
    const broker = new BrowserControlBroker();
    const profile = '33333333-3333-4333-8333-333333333333';
    const embedded = '44444444-4444-4444-8444-444444444444';
    const { epoch } = broker.poll(2, profile, 'Paired Chrome', true, 'chrome-accessory');
    broker.poll(1, embedded, 'Embedded Slot 1', true, 'cos');
    const route = vi.fn();
    const work = broker.execute('browser_snapshot', {}, 'session:slot-one',
      'conversation-slot-one', async () => true, 1, route, 'chrome-accessory');
    const [request] = broker.poll(2, profile, 'Paired Chrome', true, 'chrome-accessory').requests;
    expect(broker.poll(1, embedded, 'Embedded Slot 1', true, 'cos').requests).toEqual([]);
    expect(route).toHaveBeenCalledWith('chrome-accessory');
    const command = await broker.claim(2, profile, request!, epoch);
    expect(command).toMatchObject({ slot: 1, owner: 'session:slot-one', conversationId: 'conversation-slot-one' });
    expect(broker.result(2, profile, request!, epoch, { value: { title: 'BluePex' } })).toBe(true);
    await expect(work).resolves.toEqual({ value: { title: 'BluePex' } });
    broker.reset();
  });

  it('routes a Slot 2 request through the one connected Chrome profile while retaining slot custody', async () => {
    const {broker,epoch}=setup();
    let allowed = true;
    const slot2Work=broker.execute('browser_tabs',{action:'list'},'session:two','chat-two',async()=>allowed,2);
    const id=broker.poll(1,browser,'Chrome',true).requests[0]!;
    expect(id).toBeTruthy();
    expect(broker.poll(2,browser,'Chrome',true).requests).toEqual([id]);
    const command=await broker.claim(2,browser,id,epoch);
    expect(command).toMatchObject({slot:2,owner:'session:two',conversationId:'chat-two'});
    expect(await broker.check(2,browser,id,epoch)).toBe(true);
    allowed = false;
    expect(await broker.check(2,browser,id,epoch)).toBe(false);
    expect(broker.result(1,browser,id,epoch,{value:'foreign route'})).toBe(false);
    expect(broker.result(2,browser,id,epoch,{value:'ok'})).toBe(true);
    expect(await slot2Work).toEqual({value:'ok'});

    const revoked=broker.execute('browser_tabs',{action:'list'},'session:two','chat-two',async()=>true,2);
    broker.revokeSlot(2);
    expect(await revoked).toMatchObject({error:expect.stringContaining('PERMISSION_REVOKED')});
  });

  it('holds an exclusive accessory lease for one slot and rejects a competing slot immediately', async () => {
    const broker = new BrowserControlBroker(() => {}); brokers.push(broker);
    const profile = '55555555-5555-4555-8555-555555555555';
    const {epoch} = broker.poll(2,profile,'Paired Chrome accessory',true,'chrome-accessory');
    const slotOne = broker.execute('browser_snapshot',{},'session:one','chat-one',async()=>true,1,undefined,'chrome-accessory');
    expect(broker.accessoryLeaseStatus()).toMatchObject({ slot: 1 });
    expect(broker.accessoryNeedsPoll(profile)).toBe(true);
    await expect(broker.execute('browser_tabs',{action:'list'},'session:two','chat-two',async()=>true,2,undefined,'chrome-accessory'))
      .resolves.toMatchObject({error:expect.stringContaining('em uso pelo Slot 1')});
    const requests = broker.poll(2,profile,'Paired Chrome accessory',true,'chrome-accessory').requests;
    expect(requests).toHaveLength(1);
    const command = await broker.claim(2,profile,requests[0]!,epoch);
    expect(command).toMatchObject({slot:1,owner:'session:one',conversationId:'chat-one'});
    expect(broker.result(2,profile,requests[0]!,epoch,{value:{readBy:'slot-one'}})).toBe(true);
    await expect(slotOne).resolves.toEqual({value:{readBy:'slot-one'}});
    expect(broker.accessoryNeedsPoll(profile)).toBe(false);
    expect(broker.releaseAccessoryLease('manual',profile)).toBe(true);
    const slotTwo = broker.execute('browser_tabs',{action:'list'},'session:two','chat-two',async()=>true,2,undefined,'chrome-accessory');
    const next = broker.poll(2,profile,'Paired Chrome accessory',true,'chrome-accessory').requests[0]!;
    expect(await broker.claim(2,profile,next,epoch)).toMatchObject({slot:2,owner:'session:two'});
    expect(broker.result(2,profile,next,epoch,{value:{readBy:'slot-two'}})).toBe(true);
    await expect(slotTwo).resolves.toMatchObject({value:{readBy:'slot-two',browser:{slot:2,transport:'chrome-accessory'}}});
  });

  it('expires an idle accessory lease before admitting the next slot', async () => {
    vi.useFakeTimers();
    const broker = new BrowserControlBroker(() => {}, 120_000); brokers.push(broker);
    const profile = '55555555-5555-4555-8555-555555555555';
    const {epoch} = broker.poll(2,profile,'Paired Chrome accessory',true,'chrome-accessory');
    const first = broker.execute('browser_snapshot',{},'session:one','chat-one',async()=>true,1,undefined,'chrome-accessory');
    const request = broker.poll(2,profile,'Paired Chrome accessory',true,'chrome-accessory').requests[0]!;
    await broker.claim(2,profile,request,epoch);
    broker.result(2,profile,request,epoch,{value:'done'});
    await first;
    await vi.advanceTimersByTimeAsync(120_001);
    expect(broker.accessoryLeaseStatus()).toBeNull();
    broker.poll(2,profile,'Paired Chrome accessory',true,'chrome-accessory');
    const second = broker.execute('browser_tabs',{action:'list'},'session:two','chat-two',async()=>true,2,undefined,'chrome-accessory');
    const next = broker.poll(2,profile,'Paired Chrome accessory',true,'chrome-accessory').requests[0]!;
    expect(await broker.claim(2,profile,next,epoch)).toMatchObject({slot:2});
    broker.result(2,profile,next,epoch,{value:'ok'});
    await expect(second).resolves.toEqual({value:'ok'});
  });

  it('prefers a Chrome profile paired with the requesting slot when multiple profiles are connected', async () => {
    const {broker,epoch}=setup();
    broker.poll(2,other,'Slot 2 Chrome',true);
    const work=broker.execute('browser_tabs',{action:'list'},'session:two',null,async()=>true,2);
    const slot1Requests=broker.poll(1,browser,'Chrome',true).requests;
    const slot2Requests=broker.poll(2,other,'Slot 2 Chrome',true).requests;
    expect(slot1Requests).toEqual([]);
    expect(slot2Requests).toHaveLength(1);
    const id=slot2Requests[0]!;
    const command=await broker.claim(2,other,id,epoch);
    expect(command).toMatchObject({slot:2,owner:'session:two'});
    broker.result(2,other,id,epoch,{value:'slot 2'});
    expect(await work).toEqual({value:'slot 2'});
  });

  it('does not publish a claim after revocation or an A/B lifecycle replacement', async () => {
    const {broker,epoch} = setup(); let allow!: (value:boolean) => void;
    const work = broker.execute('browser_tabs',{action:'new'},'A',null,() => new Promise(resolve => {allow = resolve;}),slot);
    const [request] = broker.poll(slot,browser,'Chrome',true).requests;
    const claim = broker.claim(slot,browser,request!,epoch);
    broker.reset(); broker.poll(slot,browser,'Chrome',true); allow(true);
    expect(await claim).toBeNull();
    expect(await work).toMatchObject({error:expect.stringContaining('NOT_DISPATCHED')});
  });
  it('aliases only request owners with exact proof for the current durable session', async () => {
    const {broker,epoch}=setup();
    const work=broker.execute('browser_tabs',{action:'list'},'session:A','chat-A',async()=>true,slot);
    const [request]=broker.poll(slot,browser,'Chrome',true).requests;
    const command=await broker.claim(slot,browser,request!,epoch,[
      {owner:'request:old-turn',sessionId:'A'}, {owner:'request:foreign',sessionId:'B'},
      {owner:'unattributed',sessionId:'A'}, {owner:'session:B',sessionId:'A'}
    ]);
    expect(command?.ownerAliases).toEqual(['request:old-turn']);
    expect(command?.owner).toBe('session:A');
    broker.result(slot,browser,request!,epoch,{value:true});await work;
  });

  it('rechecks current permission after handout before page input', async () => {
    const {broker,epoch} = setup(); let allowed = true;
    const work = broker.execute('browser_evaluate',{tabId:`${browser}:3`},'A',null,async () => allowed,slot);
    const [request] = broker.poll(slot,browser,'Chrome',true).requests;
    await broker.claim(slot,browser,request!,epoch);
    expect(await broker.check(slot,browser,request!,epoch)).toBe(true);
    allowed = false;
    expect(await broker.check(slot,browser,request!,epoch)).toBe(false);
    broker.result(slot,browser,request!,epoch,{error:'revoked'}); await work;
  });

  it('distinguishes timeout before dispatch from an unconfirmed action without replay', async () => {
    vi.useFakeTimers(); const {broker,epoch} = setup();
    const first = broker.execute('browser_tabs',{action:'new'},'A',null,async () => true,slot);
    await vi.advanceTimersByTimeAsync(25000);
    expect(await first).toMatchObject({error:expect.stringContaining('NOT_DISPATCHED')});
    const second = broker.execute('browser_tabs',{action:'new'},'A',null,async () => true,slot);
    const [request] = broker.poll(slot,browser,'Chrome',true).requests;
    await broker.claim(slot,browser,request!,epoch);
    await vi.advanceTimersByTimeAsync(25000);
    expect(await second).toMatchObject({error:expect.stringContaining('UNCONFIRMED')});
    expect(broker.poll(slot,browser,'Chrome',true).requests).toEqual([]);
  });

  it('lists competing browsers instead of guessing one and rejects old tab handles', async () => {
    const {broker} = setup(); broker.poll(slot,other,'Edge',true);
    const list = await broker.execute('browser_tabs',{action:'list'},'A',null,async () => true,slot);
    expect(list.value).toMatchObject({browsers:expect.arrayContaining([
      {id:browser,name:'Test Chrome',enabled:true,slot,transport:'chrome-accessory',host:'unknown',binding:{verified:false}},
      {id:other,name:'Edge',enabled:true,slot,transport:'chrome-accessory',host:'unknown',binding:{verified:false}}
    ])});
    expect(await broker.execute('browser_action',{tabId:'123'},'A',null,async () => true,slot)).toMatchObject({error:expect.stringContaining('TAB_INVALID')});
  });

  // #482 on the Chat Marks slot model: the browser list carries each browser's transport, and a tab list
  // names the browser that answered from the broker's own record of the poll, never from the reply.
  it('names the browser that answered a tab list, with its slot and transport (#482)', async () => {
    const {broker,epoch} = setup();
    const work = broker.execute('browser_tabs',{action:'list'},'A',null,async () => true,slot);
    const [request] = broker.poll(slot,browser,'Test Chrome',true).requests;
    await broker.claim(slot,browser,request!,epoch);
    broker.result(slot,browser,request!,epoch,{value:{browserId:browser,tabs:[],total:0}});
    expect(await work).toEqual({value:{browserId:browser,tabs:[],total:0,browser:{id:browser,name:'Test Chrome',slot,transport:'chrome-accessory',host:'unknown',binding:{verified:false}}}});
  });
  it('does not add the browser to results that are not a tab list, and keeps the extension\'s own fields', async () => {
    const {broker,epoch} = setup();
    const work = broker.execute('browser_tabs',{action:'attach',tabId:`${browser}:3`},'A',null,async () => true,slot);
    const [request] = broker.poll(slot,browser,'Test Chrome',true).requests;
    await broker.claim(slot,browser,request!,epoch);
    broker.result(slot,browser,request!,epoch,{value:{attached:true}});
    expect(await work).toEqual({value:{attached:true}});
  });
  it('treats JavaScript, new tabs and close as writes and bounds result bytes', async () => {
    expect(browserToolWrites('browser_tabs',{action:'list'})).toBe(false);
    expect(browserToolWrites('browser_tabs',{action:'new'})).toBe(true);
    expect(browserToolWrites('browser_tabs',{action:'close'})).toBe(true);
    expect(browserToolWrites('browser_evaluate',{})).toBe(true);
    const {broker,epoch} = setup();
    const work = broker.execute('browser_snapshot',{tabId:`${browser}:1`},'A',null,async () => true,slot);
    const [request] = broker.poll(slot,browser,'Chrome',true).requests;
    await broker.claim(slot,browser,request!,epoch);
    broker.result(slot,browser,request!,epoch,{value:'x'.repeat(1_800_001)});
    expect(await work).toMatchObject({error:expect.stringContaining('TOO_LARGE')});
  });
});

// Verified built-in browser binding (#2356, AGENTS.md "Verified browser binding"): the app, not a companion's
// header, says which poller is the built-in browser's own worker, and a call can name the generation it expects.
describe('verified built-in browser binding', () => {
  let WORKER_A: string, WORKER_B: string;
  beforeEach(() => { WORKER_A = mintWorkerInstance(); WORKER_B = mintWorkerInstance(); });
  const cosClient = (broker: BrowserControlBroker, instance?: string) => broker.poll(slot, browser, 'Built-in', true, 'cos', 'cos', instance);
  const replaceWorker = (broker: BrowserControlBroker) => { releaseWorkerInstance(WORKER_A); return cosClient(broker, WORKER_B); };
  const bindingOf = (broker: BrowserControlBroker, id = browser) => broker.browsers(slot).find(entry => entry.id === id)?.binding;
  const dispatch = (broker: BrowserControlBroker, expectedGeneration?: string) =>
    broker.execute('browser_snapshot', { tabId: `${browser}:1`, ...(expectedGeneration === undefined ? {} : { expectedGeneration }) }, 'session:A', 'chat-A', async () => true, slot);

  it('shows a generation only for a poll carrying the worker instance the app minted', () => {
    const { broker } = setup();
    cosClient(broker, WORKER_A);
    expect(bindingOf(broker)).toEqual({ verified: true, generation: expect.stringMatching(/^[a-f\d-]{36}$/i) });
  });
  it('does not verify a companion that only reports host cos, and does not let one take over the built-in browser id', () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const generation = bindingOf(broker)!.generation;
    broker.poll(slot, other, 'Edge', true, 'cos', 'cos');
    expect(bindingOf(broker, other)).toEqual({ verified: false });
    expect(bindingOf(broker, other)).not.toHaveProperty('generation');
    // Another companion reporting the verified browser's id, without the app's instance proof: it gets nothing and
    // changes nothing (name, host, binding), and it does not keep a dead worker looking alive either.
    expect(broker.poll(slot, browser, 'Impostor', true, 'cos', 'cos')).toEqual({ epoch, requests: [], unproven: true });
    expect(broker.browsers(slot).find(entry => entry.id === browser)).toMatchObject({ name: 'Built-in', host: 'cos', binding: { verified: true, generation } });
  });
  it('keeps one generation while the same worker keeps polling, and mints a new one for a replacement', () => {
    const { broker } = setup();
    cosClient(broker, WORKER_A);
    const first = bindingOf(broker)!.generation;
    cosClient(broker, WORKER_A);
    expect(bindingOf(broker)!.generation).toBe(first);
    replaceWorker(broker);
    expect(bindingOf(broker)!.generation).not.toBe(first);
  });
  it('lets a live successor take over after the old worker proof is released and refuses the stale generation', async () => {
    const { broker, wake } = setup();
    cosClient(broker, WORKER_A);
    const stale = bindingOf(broker)!.generation!;
    const successor = replaceWorker(broker);
    expect(successor.unproven).toBeUndefined();
    expect(bindingOf(broker)!.generation).not.toBe(stale);
    expect(await dispatch(broker, stale)).toMatchObject({ error: expect.stringContaining('BROWSER_BINDING_STALE') });
    expect(wake).not.toHaveBeenCalled();
  });
  it('mints a new generation after the browser disconnected and after the broker was reset', () => {
    vi.useFakeTimers();
    const { broker } = setup();
    cosClient(broker, WORKER_A);
    const first = bindingOf(broker)!.generation;
    vi.advanceTimersByTime(80_000);
    cosClient(broker, WORKER_A);
    const second = bindingOf(broker)!.generation;
    expect(second).not.toBe(first);
    broker.reset();
    cosClient(broker, WORKER_A);
    expect(bindingOf(broker)!.generation).not.toBe(second);
  });
  it('refuses a call naming a stale generation without dispatching it', async () => {
    const { broker, wake } = setup();
    cosClient(broker, WORKER_A);
    const stale = bindingOf(broker)!.generation!;
    replaceWorker(broker);
    expect(await dispatch(broker, stale)).toMatchObject({ error: expect.stringContaining('BROWSER_BINDING_STALE') });
    expect(wake).not.toHaveBeenCalled();
    expect(broker.poll(slot, browser, 'Built-in', true, 'cos', 'cos', WORKER_B).requests).toEqual([]);
  });
  it('refuses a call naming a generation for an unverified browser', async () => {
    const { broker, wake } = setup();
    expect(await dispatch(broker, 'made-up-generation')).toMatchObject({ error: expect.stringContaining('BROWSER_BINDING_STALE') });
    expect(wake).not.toHaveBeenCalled();
  });
  it('refuses at the claim when the generation went stale after queueing, and runs nothing', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const generation = bindingOf(broker)!.generation!;
    const work = dispatch(broker, generation);
    const [request] = cosClient(broker, WORKER_A).requests;
    expect(request).toBeDefined();
    replaceWorker(broker);
    expect(await broker.claim(slot, browser, request!, epoch)).toBeNull();
    expect(await work).toMatchObject({ error: expect.stringContaining('BROWSER_BINDING_STALE') });
  });
  it('keeps an outcome unknown when the host is replaced after dispatch, and never accepts or replays the late result', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const generation = bindingOf(broker)!.generation!;
    const work = dispatch(broker, generation);
    const [request] = cosClient(broker, WORKER_A).requests;
    expect(await broker.claim(slot, browser, request!, epoch)).not.toBeNull();
    const replacement = replaceWorker(broker);
    expect(replacement.requests).toEqual([]);
    expect(broker.result(slot, browser, request!, epoch, { value: 'late success from the old host' })).toBe(false);
    expect(await work).toMatchObject({ error: expect.stringContaining('BROWSER_RESULT_UNCONFIRMED') });
    expect(cosClient(broker, WORKER_B).requests).toEqual([]);
  });
  it('accepts the result of a call whose generation is still current', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const generation = bindingOf(broker)!.generation!;
    const work = dispatch(broker, generation);
    const [request] = cosClient(broker, WORKER_A).requests;
    await broker.claim(slot, browser, request!, epoch);
    expect(broker.result(slot, browser, request!, epoch, { value: { ok: true } })).toBe(true);
    expect(await work).toEqual({ value: { ok: true } });
  });
  it('behaves as before for a call that names no generation, verified or not, even across a replacement', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    replaceWorker(broker);
    const work = dispatch(broker);
    const [request] = cosClient(broker, WORKER_B).requests;
    expect(await broker.claim(slot, browser, request!, epoch)).toMatchObject({ args: { tabId: 1 } });
    expect(broker.result(slot, browser, request!, epoch, { value: 'fine' })).toBe(true);
    expect(await work).toEqual({ value: 'fine' });
    const plain = setup();
    const unverified = dispatch(plain.broker);
    const [plainRequest] = plain.broker.poll(slot, browser, 'Test Chrome', true).requests;
    expect(await plain.broker.claim(slot, browser, plainRequest!, plain.epoch)).not.toBeNull();
    plain.broker.result(slot, browser, plainRequest!, plain.epoch, { value: 'fine' });
    expect(await unverified).toEqual({ value: 'fine' });
  });
  it('names the binding of the host that claimed a tab list, not the one that was connected when it queued', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const work = broker.execute('browser_tabs', { action: 'list', browserId: browser }, 'session:A', 'chat-A', async () => true, slot);
    const [request] = cosClient(broker, WORKER_A).requests;
    replaceWorker(broker);
    const replacement = bindingOf(broker)!;
    const command = await broker.claim(slot, browser, request!, epoch);
    expect(command).not.toBeNull();
    // Another replacement after the claim must not rewrite who answered.
    releaseWorkerInstance(WORKER_B);
    cosClient(broker, mintWorkerInstance());
    expect(broker.result(slot, browser, request!, epoch, { value: { browserId: browser, tabs: [], total: 0 } })).toBe(true);
    expect(await work).toMatchObject({ value: { browser: { id: browser, binding: replacement } } });
  });
  it('names the host that began the claim when a replacement lands during the permission wait', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const first = bindingOf(broker)!;
    let release!: (value: boolean) => void;
    const gate = new Promise<boolean>(resolve => { release = resolve; });
    const work = broker.execute('browser_tabs', { action: 'list', browserId: browser }, 'session:A', 'chat-A', () => gate, slot);
    const [request] = cosClient(broker, WORKER_A).requests;
    const claiming = broker.claim(slot, browser, request!, epoch);
    replaceWorker(broker);
    expect(bindingOf(broker)).not.toEqual(first);
    release(true);
    expect(await claiming).not.toBeNull();
    expect(broker.result(slot, browser, request!, epoch, { value: { browserId: browser, tabs: [], total: 0 } })).toBe(true);
    expect(await work).toMatchObject({ value: { browser: { id: browser, binding: first } } });
  });
  it('drops a claim whose request expired during the permission wait, and refuses its late result', async () => {
    vi.useFakeTimers();
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    let release!: (value: boolean) => void;
    const gate = new Promise<boolean>(resolve => { release = resolve; });
    const work = broker.execute('browser_tabs', { action: 'list', browserId: browser }, 'session:A', 'chat-A', () => gate, slot);
    const [request] = cosClient(broker, WORKER_A).requests;
    const claiming = broker.claim(slot, browser, request!, epoch);
    await vi.advanceTimersByTimeAsync(25_000);
    release(true);
    expect(await claiming).toBeNull();
    expect(await work).toMatchObject({ error: expect.stringContaining('BROWSER_NOT_DISPATCHED') });
    expect(broker.result(slot, browser, request!, epoch, { value: { browserId: browser, tabs: [], total: 0 } })).toBe(false);
  });
  it('does not let a rejected poll keep a dead verified worker listed as present', () => {
    vi.useFakeTimers();
    const { broker } = setup();
    cosClient(broker, WORKER_A);
    vi.advanceTimersByTime(74_000);
    broker.poll(slot, browser, 'Impostor', true, 'cos', 'cos');
    vi.advanceTimersByTime(2_000);
    expect(broker.browsers(slot).find(entry => entry.id === browser)).toBeUndefined();
  });
  it('never forwards the expected generation to the extension', async () => {
    const { broker, epoch } = setup();
    cosClient(broker, WORKER_A);
    const work = dispatch(broker, bindingOf(broker)!.generation!);
    const [request] = cosClient(broker, WORKER_A).requests;
    const command = await broker.claim(slot, browser, request!, epoch);
    expect(command!.args).not.toHaveProperty('expectedGeneration');
    broker.result(slot, browser, request!, epoch, { value: 1 });
    await work;
  });
});
