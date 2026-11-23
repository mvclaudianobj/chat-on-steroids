import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserControlBroker } from '../src/main/browser-control.js';
import { browserToolWrites } from '../src/shared/browser-control.js';

const browser = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const slot = 1 as const;
const brokers: BrowserControlBroker[] = [];
function setup() {
  const wake = vi.fn(), broker = new BrowserControlBroker(wake); brokers.push(broker);
  const {epoch} = broker.poll(slot,browser,'Test Chrome',true);
  return {broker,wake,epoch};
}
afterEach(() => { brokers.splice(0).forEach(b => b.reset()); vi.useRealTimers(); });

describe('browser RPC custody', () => {
  it('hands out one exact browser/principal claim, never a duplicate', async () => {
    const {broker,epoch,wake} = setup();
    const work = broker.execute('browser_action',{tabId:`${browser}:12`,action:'click'},'session:A','chat-A',async () => true,slot);
    const [request] = broker.poll(slot,browser,'Test Chrome',true).requests;
    expect(wake).toHaveBeenCalledOnce();
    expect(await broker.claim(slot,other,request!,epoch)).toBeNull();
    const command = await broker.claim(slot,browser,request!,epoch);
    expect(command).toMatchObject({owner:'session:A',conversationId:'chat-A',args:{tabId:12}});
    expect(await broker.claim(slot,browser,request!,epoch)).toBeNull();
    expect(broker.poll(slot,browser,'Test Chrome',true).requests).toEqual([]);
    expect(broker.result(slot,other,request!,epoch,{value:'foreign'})).toBe(false);
    expect(broker.result(slot,browser,request!,epoch,{value:{accepted:true}})).toBe(true);
    expect(await work).toEqual({value:{accepted:true}});
    expect(broker.result(slot,browser,request!,epoch,{value:'duplicate'})).toBe(false);
  });

  it('keeps pending requests isolated by owning slot and revokes one slot without affecting another', async () => {
    const {broker,epoch}=setup();
    const slot1=broker.execute('browser_tabs',{action:'list'},'session:one',null,async()=>true,1);
    const slot2Client=broker.poll(2,browser,'Chrome',true);
    const slot2=broker.execute('browser_tabs',{action:'list'},'session:two',null,async()=>true,2);
    const id1=broker.poll(1,browser,'Chrome',true).requests[0]!;
    const id2=slot2Client.requests[0] ?? broker.poll(2,browser,'Chrome',true).requests[0]!;
    expect(id2).not.toBe(id1);
    expect(await broker.claim(2,browser,id1,epoch)).toBeNull();
    expect(await broker.claim(1,browser,id2,epoch)).toBeNull();
    expect(broker.browsers(1)).toHaveLength(1);
    expect(broker.browsers(2)).toHaveLength(1);
    broker.revokeSlot(2);
    expect(await slot2).toMatchObject({error:expect.stringContaining('PERMISSION_REVOKED')});
    expect(await broker.claim(2,browser,id2,epoch)).toBeNull();
    expect(await broker.claim(1,browser,id1,epoch)).toMatchObject({owner:'session:one'});
    broker.result(1,browser,id1,epoch,{value:'ok'});
    expect(await slot1).toEqual({value:'ok'});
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
    expect(list.value).toMatchObject({browsers:expect.arrayContaining([{id:browser,name:'Test Chrome',enabled:true,slot},{id:other,name:'Edge',enabled:true,slot}])});
    expect(await broker.execute('browser_action',{tabId:'123'},'A',null,async () => true,slot)).toMatchObject({error:expect.stringContaining('TAB_INVALID')});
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
