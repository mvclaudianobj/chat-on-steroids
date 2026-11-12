/** Startup dialog for unfinished work. No browser action happens until the user clicks. */
import type { AppApi } from '../preload/index.js';
import type { UnfinishedResumeRow } from '../shared/unfinished-resume.js';
import { currentLanguage, onLanguageChange, t } from './i18n.js';

type RecoveryApi = Pick<AppApi,'unfinishedSessions'|'resumeUnfinishedOne'|'resumeAllUnfinished'>;
const relative = (when:number):string => {
  const minutes=Math.max(0,Math.floor((Date.now()-when)/60_000));
  const hours=Math.floor(minutes/60);
  const unit = minutes<60?'minute':hours<24?'hour':'day';
  const count = unit==='minute'?minutes:unit==='hour'?hours:Math.floor(hours/24);
  return t('Stopped {0}',[new Intl.RelativeTimeFormat(currentLanguage(),{numeric:'always'}).format(-count,unit)]);
};
const reason = (row:UnfinishedResumeRow):string => {
  switch(row.reason){
    case 'history-wait': return t('History limit — wait until {0}',[new Date(row.waitUntil??Date.now()).toLocaleTimeString()]);
    case 'resume-failed':return t('Compact & Resume could not open its new chat');
    case 'resume-pending':return t('Compact & Resume is waiting for browser pickup');
    case 'recovery-stopped':return t('Browser pickup stopped');
    case 'pending-input':return t('Pending message was not delivered');
    default:return t('Turn interrupted');
  }
};
type CheckReason = 'startup' | 'periodic' | 'reconnect' | 'deferred';
export function initUnfinishedResumeModal(api:RecoveryApi):{check:(reason?:CheckReason)=>Promise<void>;open:()=>Promise<void>} {
  const dialog=document.createElement('dialog');
  dialog.className='resume-unfinished-dialog modal-centered';
  dialog.id='resumeUnfinishedDialog';
  dialog.setAttribute('aria-labelledby','resumeUnfinishedTitle');
  const heading=document.createElement('h2'),lead=document.createElement('p');
  heading.id='resumeUnfinishedTitle';lead.className='resume-unfinished-lead';
  const rowsEl=document.createElement('div');rowsEl.className='resume-unfinished-rows';
  const status=document.createElement('p');status.className='resume-unfinished-status';status.setAttribute('role','status');
  const buttons=document.createElement('div');buttons.className='resume-unfinished-actions';
  dialog.append(heading,lead,rowsEl,status,buttons);
  document.body.append(dialog);
  const completed=new Set<string>();
  const queued=new Set<string>();
  const entry=document.getElementById('resumeUnfinishedEntry');
  const count=document.getElementById('resumeUnfinishedCount');
  const entryLabel=document.getElementById('resumeUnfinishedEntryLabel');
  let rows:UnfinishedResumeRow[]=[],slots=0,busy=false,openedOnce=false;
  let loading:Promise<void>|null=null;
  let deferredFor:HTMLDialogElement|null=null;
  let lastPeriodicDiagnosis='';
  function diagnosis(trigger:string,why:string):void {
    const value=`rows=${rows.length} visible=${rows.filter(row=>!completed.has(row.id)).length} slots=${slots} reason=${why}`;
    if(trigger!=='periodic'||lastPeriodicDiagnosis!==value) console.info(`[resume-unfinished] ${trigger}: ${value}`);
    lastPeriodicDiagnosis=value;
  }
  function button(label:string,click:()=>void,disabled=false):HTMLButtonElement {
    const b=document.createElement('button');b.type='button';b.className='btn';b.textContent=t(label);
    b.disabled=disabled;b.addEventListener('click',click);return b;
  }
  async function requestOne(row:UnfinishedResumeRow,mode:'resume'|'retry'|'recreate'):Promise<void>{
    if(busy)return;
    busy=true;paint();
    try {
      const reply=await api.resumeUnfinishedOne(row.id,mode);
      if(!reply.ok)throw new Error(reply.error);
      completed.add(row.id);
      queued.delete(row.id);
      status.textContent=t('Browser reopening requested; delivery is not yet confirmed.');
      await load();
    } catch(error) { status.textContent=error instanceof Error?error.message:t('Resume could not be requested'); }
    finally{busy=false;paint();}
  }
  async function requestAll():Promise<void>{
    if(busy)return;
    busy=true;paint();
    try{
      const result=await api.resumeAllUnfinished();
      if(!result.ok)throw new Error(result.error);
      for(const id of result.data.openedIds)completed.add(id);
      queued.clear();
      for(const id of result.data.queuedIds)queued.add(id);
      status.textContent=t('Requested: {0}. Failed: {1}. Waiting for a free tab: {2}.',
        [result.data.succeeded,result.data.failures,result.data.deferred]);
      await load();
    }catch(error){status.textContent=error instanceof Error?error.message:t('Resume could not be requested');}
    finally{busy=false;paint();}
  }
  function paint():void{
    heading.textContent=t('Resume unfinished chats');
    if(entryLabel)entryLabel.textContent=t('Resume unfinished chats');
    lead.textContent=t('After a restart, reopen these chats to continue their unfinished tasks. Archived chats are excluded.');
    rowsEl.replaceChildren();buttons.replaceChildren();
    const visible=rows.filter(row=>!completed.has(row.id));
    if(count){count.textContent=String(visible.length);count.hidden=visible.length===0;}
    for(const row of visible){
      const card=document.createElement('section');card.className='resume-unfinished-row';card.dataset.sessionId=row.id;
      const title=document.createElement('strong');title.textContent=row.title;
      const task=document.createElement('p');task.className='resume-unfinished-task';task.textContent=t('Task: {0}',[row.task]);
      const meta=document.createElement('small');meta.textContent=`${relative(row.stoppedAt)} · ${reason(row)}`;
      const pickup=document.createElement('small');
      pickup.className='resume-unfinished-pickup';
      const observed=row.pickup;
      pickup.textContent=observed
        ? `${t('Browser pickup')}: ${observed.route==='extension'
            ? observed.host==='cos'?t('Chat Marks browser (built-in)'):t('Browser extension')
            : t('System browser opener')} ${observed.version??''} ${observed.build?`(${observed.build})`:''} · ${observed.state==='claimed'
            ? t('Claimed by page'):observed.state==='offered'?t('Opened, awaiting page pickup'):t('Waiting for extension')}`
        : t('Browser pickup not yet confirmed');
      const actions=document.createElement('div');actions.className='resume-unfinished-row-actions';
      const waiting=row.reason==='history-wait';
      const unavailable=busy||waiting||slots===0||queued.has(row.id);
      actions.append(button('Resume',()=>void requestOne(row,'resume'),unavailable));
      if(row.retry)actions.append(button('Try again',()=>void requestOne(row,'retry'),unavailable));
      if(row.recreate)actions.append(button('Recreate from brief',()=>void requestOne(row,'recreate'),unavailable));
      card.append(title,task,meta,pickup,actions);rowsEl.append(card);
    }
    if(!visible.length) {
      const empty=document.createElement('p');empty.textContent=t('No unfinished chats need reopening.');rowsEl.append(empty);
    }
    const actionable=visible.some(row=>row.reason!=='history-wait'&&!queued.has(row.id));
    buttons.append(button('Resume all',()=>void requestAll(),busy||!actionable||slots===0));
    buttons.append(button('Refresh',()=>{if(!busy)void load().catch(error=>{status.textContent=String(error);});},busy));
    buttons.append(button('Not now',()=>dialog.close()));
  }
  async function load():Promise<void>{
    if(loading)return loading;
    const request=(async()=>{
      const result=await api.unfinishedSessions();
      if(!result.ok)throw new Error(result.error);
      rows=result.data.rows;slots=result.data.slots;paint();
    })();
    loading=request;
    try{await request;}finally{if(loading===request)loading=null;}
  }
  const present=(trigger:string,manual=false):void=>{
    if(dialog.open){diagnosis(trigger,'already-open');return;}
    const other=[...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].find(item=>item!==dialog);
    if(other){
      diagnosis(trigger,'waiting-for-other-dialog');
      if(deferredFor!==other){
        deferredFor=other;
        other.addEventListener('close',()=>{if(deferredFor===other){deferredFor=null;void check('deferred').catch(error=>console.warn('Unfinished recovery deferred check unavailable',error));}},{once:true});
      }
      return;
    }
    dialog.showModal(); // native top layer: focus trap and Esc
    openedOnce=true;
    deferredFor=null;
    dialog.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus();
    diagnosis(trigger,manual?'opened-manually':'opened');
  };
  const check=async(trigger:CheckReason='startup'):Promise<void>=>{
    try{await load();}
    catch(error){diagnosis(trigger,'load-failed');throw error;}
    if(dialog.open){diagnosis(trigger,'already-open');return;}
    if(openedOnce){diagnosis(trigger,'already-shown-or-dismissed');return;}
    if(!rows.length){diagnosis(trigger,'no-unfinished-rows');return;}
    present(trigger);
  };
  const open=async():Promise<void>=>{
    try{await load();}
    catch(error){diagnosis('manual','load-failed');throw error;}
    present('manual',true); // open even with zero rows, so the user can inspect the state
  };
  entry?.addEventListener('click',()=>void open().catch(error=>console.warn('Unfinished recovery manual entry unavailable',error)));
  onLanguageChange(()=>paint());
  return {check,open};
}
