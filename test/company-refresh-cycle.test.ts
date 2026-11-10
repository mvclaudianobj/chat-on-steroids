import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { createCompanyRefreshCycle } from '../src/renderer/company-refresh-cycle.js';

afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
function setup() {
  const dom=new JSDOM('');
  vi.stubGlobal('window',dom.window);
  vi.useFakeTimers();
  let visible=true;
  const refresh=vi.fn(async()=>undefined);
  const cycle=createCompanyRefreshCycle(()=>visible,refresh);
  return {refresh,cycle,setVisible:(value:boolean)=>{visible=value;},close:()=>dom.window.close()};
}
it('defaults to 30 seconds and coalesces 100 change events into one cycle',async()=>{
  const {cycle,refresh,close}=setup();
  for(let i=0;i<100;i++)cycle.arm();
  await vi.advanceTimersByTimeAsync(29999);
  expect(refresh).toHaveBeenCalledTimes(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30000);
  expect(refresh).toHaveBeenCalledTimes(2);
  cycle.stop();close();
});
it('changes cadence to 10 or 60 seconds without parallel timers',async()=>{
  const {cycle,refresh,close}=setup();
  cycle.arm();
  cycle.configure(10);
  await vi.advanceTimersByTimeAsync(10000);
  expect(refresh).toHaveBeenCalledTimes(1);
  cycle.configure(60);
  await vi.advanceTimersByTimeAsync(59000);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(refresh).toHaveBeenCalledTimes(2);
  cycle.stop();close();
});
it('stops while hidden, resumes on visible and refreshes immediately once',async()=>{
  const {cycle,refresh,setVisible,close}=setup();
  cycle.arm();
  await vi.advanceTimersByTimeAsync(5000);
  setVisible(false);cycle.stop();
  await vi.advanceTimersByTimeAsync(120000);
  expect(refresh).not.toHaveBeenCalled();
  setVisible(true);cycle.arm();
  cycle.immediately();
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30000);
  expect(refresh).toHaveBeenCalledTimes(2);
  cycle.stop();close();
});
it('never overlaps ticks when an earlier read has not finished',async()=>{
  const dom=new JSDOM('');vi.stubGlobal('window',dom.window);
  vi.useFakeTimers();
  let release:()=>void=()=>undefined;
  const refresh=vi.fn(()=>new Promise<void>(resolve=>{release=resolve;}));
  const cycle=createCompanyRefreshCycle(()=>true,refresh,10);
  cycle.arm();
  await vi.advanceTimersByTimeAsync(10000);
  expect(refresh).toHaveBeenCalledOnce();
  cycle.immediately();
  await vi.advanceTimersByTimeAsync(60000);
  expect(refresh).toHaveBeenCalledOnce();
  release();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(10000);
  expect(refresh).toHaveBeenCalledTimes(2);
  cycle.stop();dom.window.close();
});
