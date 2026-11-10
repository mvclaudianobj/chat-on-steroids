import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { reconcileCompanyOffice } from '../src/renderer/company-office-dom.js';

const doms: JSDOM[]=[];
afterEach(()=>{for(const dom of doms)dom.window.close();doms.length=0;});
function fixture() {
  const dom=new JSDOM('<main id="office"></main>');
  doms.push(dom);
  const office=dom.window.document.getElementById('office')!;
  const project=(phase:string,extra='')=>{
    const next=dom.window.document.createElement('main');
    next.innerHTML=`<section class="company-room" data-room-key="role:coo">
      <div class="company-room-head"><h2>COO</h2></div>
      <div class="company-desks"><button class="manager">COO</button>
      <button data-seat="marks1" data-state="${phase}"><span>${phase}</span></button>
      <button data-seat="marks2" data-state="working"><span>working</span></button></div></section>
      <section class="company-room" data-room-key="rest">
      <div class="company-room-head">Rest</div><ul class="company-rest-list"></ul>
      <p class="company-rest-demo">Disconnected status is not work</p></section>${extra}`;
    return next;
  };
  return {office,project,dom};
}
it('keeps desks, focus and click handlers when one seat state changes',()=>{
  const {office,project,dom}=fixture();
  reconcileCompanyOffice(office,project('working'));
  const room=office.querySelector('[data-room-key="role:coo"]');
  const first=office.querySelector<HTMLButtonElement>('[data-seat="marks1"]')!;
  const second=office.querySelector('[data-seat="marks2"]');
  const onClick=vi.fn();
  first.addEventListener('click',onClick);
  first.focus();
  reconcileCompanyOffice(office,project('needs-ceo'));
  expect(office.querySelector('[data-room-key="role:coo"]')).toBe(room);
  expect(office.querySelector('[data-seat="marks1"]')).toBe(first);
  expect(office.querySelector('[data-seat="marks2"]')).toBe(second);
  expect(first.dataset.state).toBe('needs-ceo');
  expect(first.textContent).toBe('needs-ceo');
  expect(dom.window.document.activeElement).toBe(first);
  first.click();
  expect(onClick).toHaveBeenCalledOnce();
  reconcileCompanyOffice(office,project('needs-ceo'));
  expect(office.querySelector('[data-seat="marks1"]')).toBe(first);
});
it('moves a seat button into meeting without duplicating or replacing its node',()=>{
  const {office,project,dom}=fixture();
  reconcileCompanyOffice(office,project('working'));
  const actor=office.querySelector<HTMLElement>('[data-seat="marks1"]')!;
  const next=project('working',`<section data-room-key="meeting" class="company-room company-meeting">
    <h2>Meeting</h2><button class="company-desk" data-seat="marks1">marks1</button></section>`);
  next.querySelector('[data-room-key="role:coo"] [data-seat="marks1"]')!.remove();
  reconcileCompanyOffice(office,next);
  expect(office.querySelectorAll('[data-seat="marks1"]')).toHaveLength(1);
  expect(office.querySelector('[data-room-key="meeting"] [data-seat="marks1"]')).toBe(actor);
  expect(office.querySelector('[data-seat="marks2"]')).not.toBeNull();
  expect(dom.window.document.querySelectorAll('[data-room-key]')).toHaveLength(3);
});
it('keeps room identity and cleans old chair when lounge uses a different semantic element',()=>{
  const {office,project}=fixture();
  reconcileCompanyOffice(office,project('working'));
  const rest=office.querySelector('[data-room-key="rest"]');
  const next=project('working');
  next.querySelector('[data-room-key="role:coo"] [data-seat="marks1"]')!.remove();
  next.querySelector('.company-rest-list')!.innerHTML='<li data-seat="marks1"><button>View worker</button></li>';
  reconcileCompanyOffice(office,next);
  expect(office.querySelector('[data-room-key="rest"]')).toBe(rest);
  expect(office.querySelectorAll('[data-seat="marks1"]')).toHaveLength(1);
  expect(office.querySelector('.company-rest-list [data-seat="marks1"]')).not.toBeNull();
});
