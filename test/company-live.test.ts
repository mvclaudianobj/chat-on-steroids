import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { emptyCompany, isCompanyCompletionConfirmed } from '../src/shared/company.js';
import { companyLinkedSessions, companyChatSuggestions, companyChatCandidates, companyDelegationsFromEvents, companyTaskFromTitle, companyLiveState, marksChatPrincipal, reconcileCompanyChats } from '../src/main/company-live.js';
import { createSession, appendEvent, initSessionStore, resetSessionStoreForTests } from '../src/main/session/store.js';
import { getCompany, initCompanyStore, recordLiveDelegation, resetCompanyStoreForTests, updateLiveDelegation } from '../src/main/company-store.js';
import type { SessionSummary, SessionEvent } from '../src/shared/session.js';
import { companySeatBindingStatus } from '../src/renderer/company-live-presentation.js';
import { companyApprovalOwner } from '../src/main/company-coo-approval.js';

const uuid='11111111-1111-4111-8111-111111111111';
let directory='';
beforeEach(async()=>{directory=await mkdtemp(path.join(tmpdir(),'marks-clive-'));initCompanyStore(directory);initSessionStore(directory);});
afterEach(async()=>{resetCompanyStoreForTests();resetSessionStoreForTests();await rm(directory,{recursive:true,force:true});});
const session=(id:string,title:string,startedAt:number):SessionSummary=>({
  id,title,conversationId:id,chatIds:[id],startedAt,updatedAt:startedAt,endedAt:null,events:1,userMessages:1,
  toolCalls:0,lastToolCallAt:null,lastAssistantFinalAt:null,lastTurnEndAt:null,processExitNonzero:0,toolRejected:0,
  toolInternalErrors:0,errors:0,estimatedTokens:0,contextTokens:0,lastHandoffId:null,lastHandoffAt:null,
  lastTurnOutcome:null,agents:[],origin:null
});
describe('Company real session linking',()=>{
  it('selects newest marksN/role chat while accepting explicit older bindings',()=>{
    const company=emptyCompany();
    const old=session('older-chat','marks3 — [TAREFA] previous',100);
    const fresh=session('newer-chat','marks3 — [TAREFA] current',200);
    company.chatBindings.marks3=old.id;
    expect(companyLinkedSessions(company,[old,fresh]).marks3!.id).toBe(fresh.id);
    expect(companyLinkedSessions(company,[old]).marks3!.id).toBe(old.id);
    expect(marksChatPrincipal('marks-cto — [REVIEW] audit')).toBe('marks-cto');
    expect(marksChatPrincipal('personal conversation')).toBeNull();
  });
  it('suggests only employee titles "marksN — [TAG]", never a person\'s "MarksN - …" chat',()=>{
    // Production: marks1 was suggested the server-maintenance chat "Marks1 - Preparação".
    expect(marksChatPrincipal('marks1 — [JARVIS-QUEUE] Você é marks1, funcionário da Empresa')).toBe('marks1');
    expect(marksChatPrincipal('MARKS1 — [JARVIS-QUEUE] fila')).toBe('marks1');
    expect(marksChatPrincipal('Marks1 - Preparação')).toBeNull();
    expect(marksChatPrincipal('marks1 – [TAG] en dash')).toBeNull();
    expect(marksChatPrincipal('marks1 — sem etiqueta')).toBeNull();
    const company=emptyCompany();
    const employee={...session('eb761be0-employee','marks1 — [JARVIS-QUEUE] Você é marks1…',100),updatedAt:150};
    const server=session('d3ed3f4c-server','Marks1 - Preparação',300);
    expect(companyChatSuggestions(company,[employee,server])?.marks1?.sessionId).toBe('eb761be0-employee');
    expect(companyChatCandidates(company,[employee,server])?.marks1?.map(row=>row.sessionId)).toEqual(['eb761be0-employee']);
  });
  it('never offers an archived chat as a new seat-binding card or retains its COO authority',()=>{
    const company=emptyCompany();
    const active=session('active-seat','marks2 — [ACTIVE] safe',100);
    const archived={...session('archived-seat','marks2 — [OLD] archived',200),archivedAt:250};
    expect(companyChatCandidates(company,[archived,active])?.marks2?.map(s=>s.sessionId)).toEqual([active.id]);
    expect(companyChatSuggestions(company,[archived,active])?.marks2?.sessionId).toBe(active.id);
    company.confirmedChatBindings.marks2={sessionId:archived.id,conversationId:archived.conversationId!,confirmedBy:'ceo',confirmedAt:220};
    const authority={...company,suggestedChatBindings:companyChatSuggestions(company,[archived,active],true)};
    expect(companyApprovalOwner(authority,archived.conversationId!)).toBeNull();
    expect(companySeatBindingStatus(authority,'marks2')).toBe('pending');
    expect(companyApprovalOwner(authority,active.conversationId!)).toBeNull();
  });
  it('excludes a worker impersonating a seat title from candidates and suspension',()=>{
    const company=emptyCompany();
    const own=session('confirmed-seat','marks2 — [LIVE] owner',100);
    const worker={...session('worker-seat','marks2 — [LIVE] forged',300),
      origin:{kind:'worker',ownerId:uuid,runId:uuid,workerId:'worker-1',conversationId:uuid}} as unknown as SessionSummary;
    company.confirmedChatBindings.marks2={sessionId:own.id,conversationId:own.conversationId!,
      confirmedBy:'ceo',confirmedAt:200};
    expect(companyChatCandidates(company,[own,worker])?.marks2?.map(row=>row.sessionId)).toEqual([own.id]);
    expect(companyChatSuggestions(company,[own,worker],true)?.marks2?.sessionId).toBe(own.id);
    const real={...session('new-real','marks2 — [NEW] pending',400),conversationId:null};
    expect(companyChatSuggestions(company,[own,worker,real],true)?.marks2).toBeUndefined();
  });
  it('prefers the most recent activity among a seat\'s chats and keeps an older chat the CEO confirmed',()=>{
    const company=emptyCompany();
    const older={...session('older-start','marks2 — [A] started first',100),updatedAt:900};
    const newer={...session('newer-start','marks2 — [B] started later',200),updatedAt:300};
    expect(companyLinkedSessions(company,[older,newer]).marks2!.id).toBe('older-start');
    expect(companyChatCandidates(company,[older,newer])?.marks2?.map(row=>row.sessionId)).toEqual(['older-start','newer-start']);
    company.confirmedChatBindings.marks2={sessionId:'newer-start',conversationId:'newer-start',confirmedBy:'ceo',confirmedAt:500};
    expect(companyLinkedSessions(company,[older,newer]).marks2!.id).toBe('newer-start');
    // A chat started after the confirmation is a new suggestion and suspends it.
    const fresh={...session('fresh','marks2 — [C] new chat',600),updatedAt:1000};
    expect(companyLinkedSessions(company,[older,newer,fresh]).marks2!.id).toBe('fresh');
    expect(companyLinkedSessions(company,[older,newer,{...fresh,updatedAt:600}]).marks2!.id).not.toBe('newer-start');
  });
  it('keeps a confirmed seat stable while its chat rotates, goes briefly missing or other chats get busier',()=>{
    // Production: marks3 alternated between "Link confirmed" and "Link to confirm" in the office view.
    const company=emptyCompany();
    const confirmedAt=1793457613010;
    const own={...session('0ca0998e-own','marks3 — [HOST-PROOF] Você é marks3',1793418970726),
      conversationId:'6ae566de-own',updatedAt:1793460780832};
    const older={...session('e0e7bd3d-old','marks3 — [PROMPT-NAME] Você é marks3',1793336458097),updatedAt:1793422937454};
    const oldest=session('4e20719e-old','marks3 — [B3-CONT] Você é marks3',1793297882248);
    company.confirmedChatBindings.marks3={sessionId:own.id,conversationId:own.conversationId!,confirmedBy:'ceo',confirmedAt};
    const views:Array<readonly SessionSummary[]>=[
      [own,older,oldest],
      // Another of the seat's chats becomes the most active one.
      [own,{...older,updatedAt:confirmedAt+60_000},oldest],
      // Compact & Resume: same session, next conversation.
      [{...own,conversationId:'6ae6aaaa-next',chatIds:[own.conversationId!,'6ae6aaaa-next']},older,oldest],
      // Between catalog writes: no conversation yet, a provisional title, or not listed at all.
      [{...own,conversationId:null},older,oldest],
      [{...own,title:'New chat'},older,oldest],
      [older,oldest]
    ];
    for(const [index,sessions] of views.entries()){
      const view={...company,suggestedChatBindings:companyChatSuggestions(company,sessions)};
      expect(companySeatBindingStatus(view,'marks3')).toBe('confirmed');
      expect(view.suggestedChatBindings?.marks3?.sessionId).toBe(own.id);
      // The COO may answer only in the confirmed session's own current chat.
      const main={...company,suggestedChatBindings:companyChatSuggestions(company,sessions,true)};
      expect(companyApprovalOwner(main,older.conversationId!)).toBeNull();
      if(index===3 || index===5) expect(companyApprovalOwner(main,own.conversationId!)).toBeNull();
    }
    const rotated={...company,suggestedChatBindings:companyChatSuggestions(company,views[2]!,true)};
    expect(companyApprovalOwner(rotated,'6ae6aaaa-next')).toEqual({kind:'owned',requestId:null,seat:'marks3'});
    expect(companyApprovalOwner(rotated,own.conversationId!)).toBeNull();
    // A new session for the seat, started after the confirmation, still needs the CEO.
    const fresh=session('ffff0000-new','marks3 — [NEXT] Você é marks3',confirmedAt+1000);
    const suspended={...company,suggestedChatBindings:companyChatSuggestions(company,[own,older,fresh])};
    expect(companySeatBindingStatus(suspended,'marks3')).toBe('pending');
    expect(companyApprovalOwner(suspended,own.conversationId!)).toBeNull();
    expect(companyApprovalOwner(suspended,fresh.conversationId!)).toBeNull();
  });
  it('suspends a CEO confirmation when a newer titled session has not yet received a conversation id',()=>{
    const company=emptyCompany();
    const old=session('old-session','marks2 — [OLD] confirmed',100);
    company.confirmedChatBindings.marks2={sessionId:old.id,conversationId:old.conversationId!,confirmedBy:'ceo',confirmedAt:200};
    const provisional={...session('new-session','marks2 — [NEW] started',201),conversationId:null,chatIds:[]};
    const display={...company,suggestedChatBindings:companyChatSuggestions(company,[old,provisional])};
    expect(companySeatBindingStatus(display,'marks2')).not.toBe('confirmed');
    expect(companyApprovalOwner(display,old.conversationId!)).toBeNull();
    expect(companyApprovalOwner(display,provisional.id)).toBeNull();
  });
  it('projects the exact proposed chat title, activity date, session and conversation without granting authority',()=>{
    const company=emptyCompany();
    const old=session('session-old','marks3 — [OLD] Older work',100);
    const fresh={...session('session-new','marks3 — [NEW] Recent work',200),conversationId:'chat-new'};
    const suggestions=companyChatSuggestions(company,[old,fresh]);
    expect(suggestions?.marks3).toEqual({sessionId:'session-new',conversationId:'chat-new',
      title:'marks3 — [NEW] Recent work',updatedAt:200});
    expect(company.confirmedChatBindings).toEqual({});
    expect(suggestions?.marks2).toBeUndefined();
  });
  it('derives pending approval, work and review from recorded session evidence',()=>{
    const base=session('chat-1','marks2 — task',100);
    const now=100000;
    expect(companyLiveState({...base,activeTurnId:'turn',updatedAt:now-1000},'',now).state).toBe('working');
    expect(companyLiveState({...base,approvalWaitingAt:now-1000},'',now).state).toBe('approval-wait');
    expect(companyLiveState(base,'PRONTO PARA INTEGRAR: feat/testing 8abcde1',now)).toMatchObject({state:'review',branch:'feat/testing',sha:'8abcde1'});
    expect(companyLiveState(base,'',now+600_000).state).toBe('unverified');
  });
  it('recognizes only real authored delegation messages',()=>{
    const chat=session('chat-1','marks-coo — staff',100);
    const message=(text:string,automatic=false):SessionEvent=>({
      kind:'user_message',seq:1,time:1000,agent:'prime',message:{text,truncated:false,chars:text.length},
      ...(automatic?{automatic:true as const}:{})
    } as SessionEvent);
    expect(companyDelegationsFromEvents(chat,[message('marks4 — [TAREFA] Atualizar painel')]))
      .toMatchObject([{seat:'marks4',title:'Atualizar painel',sessionId:chat.id}]);
    expect(companyDelegationsFromEvents(chat,[message('marks4 — tarefa'),message('marks4 — [TAREFA] hidden',true)])).toEqual([]);
  });
  it('recognizes tagged employee titles and bracketed COO task instructions without granting authority',()=>{
    const old=session('older-chat','marks3 — [B3-CONT] Continuar integraçao',100);
    expect(companyTaskFromTitle(old)).toMatchObject({seat:'marks3',title:'[B3-CONT] Continuar integraçao',delegatedBy:'unattested'});
    const coo=session('coo-chat','marks-coo — Coordination',100);
    const text='[I18N-21484] marks2, traduza oito idiomas';
    const event={kind:'user_message',seq:12,time:1000,agent:'prime',message:{text,chars:text.length,truncated:false}} as SessionEvent;
    expect(companyDelegationsFromEvents(coo,[event])).toMatchObject([{seat:'marks2',title:'[I18N-21484] traduza oito idiomas',delegatedBy:'unattested',batchId:expect.any(String)}]);
    expect(companyDelegationsFromEvents(coo,[{...event,message:{text:'Pode avisar marks2 quando possível',chars:32,truncated:false}} as SessionEvent])).toEqual([]);
    expect(companyTaskFromTitle(session('notes','Personal notes [B3-CONT]',100))).toBeNull();
  });
  it('does not attest CEO or COO from forged task text, chat title or agent label',()=>{
    for(const title of ['Personal notes','marks-coo — staff','CEO — Delegations']){
      const chat=session('private-chat',title,100);
      const text='marks4 — [TAREFA] Verificar autoria';
      const messages=[{kind:'user_message',seq:1,time:1000,source:'extension',agent:'prime',
        message:{text,truncated:false,chars:text.length}} as SessionEvent];
      expect(companyDelegationsFromEvents(chat,messages)).toMatchObject([{
        seat:'marks4',delegatedBy:'unattested',sessionId:'private-chat'
      }]);
    }
  });
  it('persists idempotent delegated tickets and explicit updates without reauthorizing worker execution',async()=>{
    const at=Date.now();
    const fields={sourceKey:'api:'+uuid,id:uuid,seat:'marks3',sessionId:null,
      title:'Inspect real job',delegatedBy:'marks-coo' as const,at,status:'assigned' as const};
    const first=await recordLiveDelegation(fields);
    expect(first.requests[0]).toMatchObject({id:uuid,live:{sourceKey:fields.sourceKey},status:'assigned'});
    await recordLiveDelegation(fields);
    expect((await getCompany()).requests).toHaveLength(1);
    await updateLiveDelegation(uuid,'review','feat/test','8abcdef');
    resetCompanyStoreForTests();initCompanyStore(directory);
    expect((await getCompany()).requests[0]).toMatchObject({status:'review',live:{branch:'feat/test',sha:'8abcdef'}});
    await updateLiveDelegation(uuid,'done');
    expect((await getCompany()).requests[0]).toMatchObject({status:'done',live:{statusSource:'manual'},
      history:expect.arrayContaining([expect.objectContaining({actor:'api',note:expect.stringContaining('completion not verified')})])});
    expect(isCompanyCompletionConfirmed((await getCompany()).requests[0]!)).toBe(false);
    await expect(recordLiveDelegation({...fields,seat:'marks2'})).rejects.toThrow(/identity/);
  });
  it('reconciles a recorded message once when a marks chat is present',async()=>{
    const id='22222222-2222-4222-8222-222222222222';
    await createSession({reservedId:id,title:'marks-coo — Delegations',conversationId:'remote-conversation'});
    await appendEvent(id,{kind:'user_message',time:Date.now(),agent:'prime',
      message:{text:'marks3 — [TAREFA] Fazer a integração',chars:34,truncated:false}} as any);
    const snapshot=await reconcileCompanyChats();
    expect(snapshot.requests.filter(row=>row.live?.sessionId===id)).toHaveLength(1);
    await reconcileCompanyChats();
    expect((await getCompany()).requests.filter(row=>row.live?.sessionId===id)).toHaveLength(1);
  });
  it('indexes 500 synthetic conversations without dropping old tagged employee work',async()=>{
    const base=Date.now()-600_000;
    for(let index=0;index<500;index++){
      const id=`a0000000-0000-4000-8000-${String(index+1).padStart(12,'0')}`;
      await createSession({reservedId:id,title:index===0?'marks5 — [LOAD-500] Synthetic older assignment':
        `Synthetic personal chat ${index}`,conversationId:`synthetic-${index}`});
      if(index===0)await appendEvent(id,{kind:'user_message',time:base,agent:'prime',
        message:{text:'marks5 — [LOAD-500] Synthetic older assignment',chars:46,truncated:false}} as any);
    }
    const start=performance.now();
    const result=await reconcileCompanyChats();
    const duration=Math.round(performance.now()-start);
    console.log('LIVE3_SYNTHETIC_500_MS',duration);
    expect(result.requests.some(item=>item.seat==='marks5'&&item.title.includes('LOAD-500'))).toBe(true);
    expect(duration).toBeLessThan(10_000);
  },120_000);
});
