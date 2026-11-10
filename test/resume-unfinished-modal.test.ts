import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { UnfinishedResumeRow } from '../src/shared/unfinished-resume.js';

const row = (id: string, reason: UnfinishedResumeRow['reason'] = 'interrupted'): UnfinishedResumeRow =>
  ({ id, title: 'marks2 — [TASK] Unfinished', task: 'Finish the changes', stoppedAt: Date.now()-90_000,
    reason, waitUntil: reason === 'history-wait' ? Date.now()+300_000 : null,
    retry: reason === 'resume-failed', recreate: reason === 'resume-failed' });

let dom: JSDOM | null = null;
async function setup(rows: UnfinishedResumeRow[]) {
  dom = new JSDOM('<!doctype html><html><body><footer><button id="resumeUnfinishedEntry"><span id="resumeUnfinishedEntryLabel"></span><span id="resumeUnfinishedCount" hidden></span></button></footer></body></html>',{url:'https://chatmarks.test'});
  const w=dom.window;
  for (const name of ['window','document','HTMLElement','HTMLDialogElement','Node'] as const)
    vi.stubGlobal(name,w[name]);
  w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  w.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new w.Event('close'));};
  const api={
    unfinishedSessions:vi.fn(async()=>({ok:true as const,data:{rows,slots:3}})),
    resumeUnfinishedOne:vi.fn(async()=>({ok:true as const,data:true})),
    resumeAllUnfinished:vi.fn(async()=>({ok:true as const,data:{attempted:1,succeeded:1,failures:0,deferred:1,openedIds:['active']}}))
  };
  const { initUnfinishedResumeModal }=await import('../src/renderer/resume-unfinished-modal.js');
  const modal=initUnfinishedResumeModal(api as never);
  return {w,api,modal,dialog:w.document.getElementById('resumeUnfinishedDialog') as HTMLDialogElement};
}
afterEach(()=>{dom?.window.close();dom=null;vi.unstubAllGlobals();vi.resetModules();});
it('starts with an actionable but consent-gated dialog: no reopening happens before clicking Resume',async()=>{
  const {w,api,modal,dialog}=await setup([row('active')]);
  await modal.check();
  expect(dialog.open).toBe(true);
  expect(dialog.textContent).toContain('Finish the changes');
  expect(api.resumeUnfinishedOne).not.toHaveBeenCalled();
  const resume=[...w.document.querySelectorAll<HTMLButtonElement>('.resume-unfinished-row button')].find(b=>b.textContent==='Resume')!;
  resume.click();
  await vi.waitFor(()=>expect(api.resumeUnfinishedOne).toHaveBeenCalledWith('active','resume'));
});
it('marks history-limited work as waiting and forbids an early resume',async()=>{
  const {api,modal,dialog}=await setup([row('held','history-wait')]);
  await modal.check();
  expect(dialog.textContent).toContain('History limit');
  const buttons=dialog.querySelectorAll<HTMLButtonElement>('button');
  expect([...buttons].find(b=>b.textContent==='Resume')?.disabled).toBe(true);
  expect([...buttons].find(b=>b.textContent==='Resume all')?.disabled).toBe(true);
  expect(api.resumeUnfinishedOne).not.toHaveBeenCalled();
});
it('offers retry and recreate by brief for a failed continuation',async()=>{
  const {api,modal,dialog}=await setup([row('failed','resume-failed')]);
  await modal.check();
  const retry=[...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent==='Try again')!;
  const recreate=[...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent==='Recreate from brief')!;
  expect(recreate).toBeDefined();
  retry.click();await vi.waitFor(()=>expect(api.resumeUnfinishedOne).toHaveBeenCalledWith('failed','retry'));
});
it('only asks main to reopen a bounded batch and skips the dialog if there is no unfinished work',async()=>{
  const first=await setup([]);
  await first.modal.check();expect(first.dialog.open).toBe(false);
  dom?.window.close();vi.unstubAllGlobals();vi.resetModules();
  const second=await setup([row('active'),row('held','history-wait')]);
  await second.modal.check();
  [...second.dialog.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent==='Resume all')!.click();
  await vi.waitFor(()=>expect(second.api.resumeAllUnfinished).toHaveBeenCalledTimes(1));
});
it('shows a persistent footer count and manual entry even after the startup dialog was dismissed',async()=>{
  const {w,api,modal,dialog}=await setup([row('active'),row('held','history-wait')]);
  await modal.check();
  const badge=w.document.getElementById('resumeUnfinishedCount')!;
  expect(badge.textContent).toBe('2');
  expect(badge.hidden).toBe(false);
  expect(w.document.getElementById('resumeUnfinishedEntryLabel')!.textContent).toBe('Resume unfinished chats');
  dialog.close();
  await modal.check('periodic');
  expect(dialog.open).toBe(false);
  w.document.getElementById('resumeUnfinishedEntry')!.click();
  await vi.waitFor(()=>expect(dialog.open).toBe(true));
  expect(api.resumeUnfinishedOne).not.toHaveBeenCalled();
});
it('rechecks empty startup results on reconnect/periodic and logs counts without task content',async()=>{
  const {api,modal,dialog,w}=await setup([]);
  const log=vi.spyOn(console,'info').mockImplementation(()=>{});
  try{
    await modal.check('startup');
    expect(dialog.open).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('rows=0 visible=0 slots=3 reason=no-unfinished-rows'));
    api.unfinishedSessions.mockResolvedValue({ok:true,data:{rows:[row('later')],slots:3}});
    await modal.check('reconnect');
    expect(dialog.open).toBe(true);
    expect(w.document.getElementById('resumeUnfinishedCount')!.textContent).toBe('1');
    expect(log.mock.calls.flat().join(' ')).not.toContain('Finish the changes');
  }finally{log.mockRestore();}
});
it('waits for another native dialog and rechecks after it closes without replaying work',async()=>{
  const {w,api,modal,dialog}=await setup([row('active')]);
  const other=w.document.createElement('dialog');w.document.body.append(other);other.showModal();
  await modal.check();
  expect(dialog.open).toBe(false);
  expect(api.unfinishedSessions).toHaveBeenCalledTimes(1);
  other.close();
  await vi.waitFor(()=>expect(dialog.open).toBe(true));
  expect(api.resumeUnfinishedOne).not.toHaveBeenCalled();
});
