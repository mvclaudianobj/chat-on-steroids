import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expectPrivateMode } from './helpers.js';
import { companyIpcSchema } from '../src/main/company-ipc.js';
import { COMPANY_ROLES, companySnapshotSchema, demoCompany, emptyCompany, companySeatView, companyRestingSeats, resolveCompanyRole, assertCompanySeparation } from '../src/shared/company.js';
import { activateRealCompany, restoreDemoCompany, getCompany, initCompanyStore, mutateCompany, recordCompanyContextAlert, resetCompanyStoreForTests } from '../src/main/company-store.js';
let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(tmpdir(), 'marks-company-')); initCompanyStore(dir); });
afterEach(async () => { resetCompanyStoreForTests(); await fs.rm(dir, { recursive: true, force: true }); });
const create = { title: 'Synthetic design review', project: 'Prototype', owner: 'marks-cpo' as const, origin: 'ceo' as const, acceptance: 'Include screenshots', engine: 'codex', model: 'example', tokenBudget: 1000, timeBudgetMinutes: 45, dueAt: null };
describe('company contract', () => {
  it('migrates existing company settings and resolves absence windows without overlapping implementation', async () => {
    const legacy = emptyCompany();
    const original = legacy.company.roleAssignments;
    delete (legacy.company as Partial<typeof legacy.company>).roleAssignments;
    const migrated = companySnapshotSchema.parse(legacy);
    expect(migrated.company.roleAssignments).toEqual(original);
    const assignments = structuredClone(original);
    assignments['marks-cto'] = { primary:'marks-cto', substitute:'marks-cqo', awayFrom: 1000, awayUntil: 3000 };
    expect(resolveCompanyRole(assignments, 'marks-cto', 999)).toBe('marks-cto');
    expect(resolveCompanyRole(assignments, 'marks-cto', 1000)).toBe('marks-cqo');
    expect(resolveCompanyRole(assignments, 'marks-cto', 3000)).toBe('marks-cto');
    expect(() => assertCompanySeparation(assignments,'marks-cqo',2000)).toThrow(/distinct/);
    expect(assertCompanySeparation(assignments,'marks3',2000)).toEqual({
      implementer:'marks3',reviewer:'marks-cqo',launcher:'marks-cio'});
    expect(companySnapshotSchema.safeParse({...migrated,company:{...migrated.company,roleAssignments:{...assignments,
      'marks-coo':{primary:'marks1',substitute:'marks1',awayFrom:null,awayUntil:null}}}}).success).toBe(false);
    const actual=await mutateCompany('roleAssignment',{role:'marks-cto',assignment:assignments['marks-cto']});
    expect(actual.company.roleAssignments['marks-cto']).toEqual(assignments['marks-cto']);
    expect(actual.activities[0]?.message).toContain('Role marks-cto');
    resetCompanyStoreForTests(); initCompanyStore(dir);
    expect((await getCompany()).company.roleAssignments['marks-cto']).toEqual(assignments['marks-cto']);
    await expect(mutateCompany('roleAssignment',{role:'marks-coo',
      assignment:{primary:'marks10',substitute:'marks-cpo',awayFrom:null,awayUntil:null}})).rejects.toThrow(/configured/);
  });
  it('keeps seven fixed roles and five named seats', () => { const data = emptyCompany(); expect(data.company.roles).toEqual(COMPANY_ROLES); expect(data.company.seats).toEqual(['marks1','marks2','marks3','marks4','marks5']); expect(companySnapshotSchema.parse(data)).toEqual(data); });
  it('records one durable COO context warning per exact employee chat', async () => {
    await mutateCompany('demo', undefined);
    await activateRealCompany();
    expect(await recordCompanyContextAlert('session-1', 'worker-chat-1', 251_000, 250_000)).toBe(true);
    expect(await recordCompanyContextAlert('session-1', 'worker-chat-1', 270_000, 250_000)).toBe(false);
    const alert = (await getCompany()).activities[0]!;
    expect(alert).toMatchObject({ actor: 'api', kind: 'company' });
    expect(alert.message).toMatch(/COO context alert session-1 worker-chat-1: employee chat is at about 251k/);
  });
  it('requires distinct implementer, reviewer and launcher, including absence overrides', () => {
    const roles=structuredClone(emptyCompany().company.roleAssignments);
    roles['marks-cio']={primary:'marks-cto',substitute:'marks-coo',awayFrom:null,awayUntil:null};
    expect(()=>assertCompanySeparation(roles,'marks1',100)).toThrow(/three distinct/);
    const exception={approvedBy:'ceo' as const,at:90,reason:'CEO exceptional task',
      implementer:'marks1' as const,reviewer:'marks-cto' as const,launcher:'marks-cto' as const};
    expect(assertCompanySeparation(roles,'marks1',100,exception).launcher).toBe('marks-cto');
    expect(()=>assertCompanySeparation(roles,'marks2',100,exception)).toThrow();
    roles['marks-cio']={primary:'marks-cio',substitute:'marks-cto',awayFrom:100,awayUntil:200};
    expect(()=>assertCompanySeparation(roles,'marks1',150)).toThrow();
    expect(assertCompanySeparation(roles,'marks1',200).launcher).toBe('marks-cio');
  });
  it('persists CEO exception per ticket, rejects stale roles, and audits revocation', async () => {
    const id=(await mutateCompany('create',create)).requests[0]!.id;
    await mutateCompany('seat',{id,seat:'marks1'});
    await mutateCompany('roleAssignment',{role:'marks-cio',
      assignment:{primary:'marks-cto',substitute:'marks-coo',awayFrom:null,awayUntil:null}});
    const expected={implementer:'marks1' as const,reviewer:'marks-cto' as const,launcher:'marks-cto' as const};
    await expect(mutateCompany('separationException',{id,expected,reason:''})).rejects.toThrow(/reason/);
    await expect(mutateCompany('separationException',{id,expected:{...expected,launcher:'marks-cio'},reason:'stale'})).rejects.toThrow(/changed/);
    const approved=await mutateCompany('separationException',{id,expected,reason:'CEO special authorization'});
    expect(approved.requests.find(row=>row.id===id)?.separationException).toMatchObject(expected);
    expect(approved.activities[0]?.message).toContain('CEO authorized');
    resetCompanyStoreForTests();initCompanyStore(dir);
    expect((await getCompany()).requests.find(row=>row.id===id)?.separationException?.approvedBy).toBe('ceo');
    await mutateCompany('roleAssignment',{role:'marks-cto',
      assignment:{primary:'marks-cqo',substitute:'marks-cto',awayFrom:null,awayUntil:null}});
    const changed=await getCompany();
    expect(()=>assertCompanySeparation(changed.company.roleAssignments,'marks1',Date.now(),
      changed.requests.find(row=>row.id===id)?.separationException)).not.toThrow();
    await mutateCompany('roleAssignment',{role:'marks-cio',
      assignment:{primary:'marks-cqo',substitute:'marks-coo',awayFrom:null,awayUntil:null}});
    const clashing=await getCompany();
    expect(()=>assertCompanySeparation(clashing.company.roleAssignments,'marks1',Date.now(),
      clashing.requests.find(row=>row.id===id)?.separationException)).toThrow(/three distinct/);
    await mutateCompany('separationExceptionRevoke',{id,expected:{...expected,reviewer:'marks-cqo',launcher:'marks-cqo'}});
    expect((await getCompany()).requests.find(row=>row.id===id)?.separationException).toBeUndefined();
  });
  it('rejects skipped/duplicate seats and assigned work without a seat', () => {
    const value = emptyCompany(); value.company.seats[1] = 'marks4'; expect(companySnapshotSchema.safeParse(value).success).toBe(false);
    const demo = demoCompany(); demo.requests[0]!.status = 'working'; expect(companySnapshotSchema.safeParse(demo).success).toBe(false);
  });
  it('parses synthetic meetings, history and activity', () => { const data = demoCompany(); expect(data.requests).toHaveLength(8); expect(data.meetings).toHaveLength(1); expect(data.activities).toHaveLength(8); expect(companySnapshotSchema.safeParse(data).success).toBe(true); });
  it('validates commands at the IPC edge', () => {
    expect(companyIpcSchema.safeParse({ action: 'move', payload: { id: 'abc', status: 'done' } }).success).toBe(false);
    expect(companyIpcSchema.safeParse({ action: 'demo', extra: 'unsafe' }).success).toBe(false);
    expect(companyIpcSchema.safeParse({ action: 'create', payload: { ...create, tokenBudget: -1 } }).success).toBe(false);
    expect(companyIpcSchema.safeParse({ action: 'create', payload: create }).success).toBe(true);
    expect(companyIpcSchema.safeParse({ action:'activateReal' }).success).toBe(false);
    expect(companyIpcSchema.safeParse({ action:'restoreDemo',consent:false }).success).toBe(false);
    expect(companyIpcSchema.safeParse({ action:'activateReal',consent:true }).success).toBe(true);
    expect(companyIpcSchema.safeParse({ action:'prepare',payload:{id:'invalid',seat:'marks2'} }).success).toBe(false);
  });
});
describe('company durable store', () => {
  it('saves an immutable demo backup before starting an empty real company, survives restart and restores safely', async () => {
    await mutateCompany('demo', undefined);
    await mutateCompany('configure', {name:'Synthetic CEO layout',seatCount:10});
    const source=await getCompany();
    const real=await activateRealCompany();
    expect(real).toMatchObject({demo:false,company:{name:'Synthetic CEO layout',seatCount:10}});
    expect(real.company.seats).toEqual(Array.from({length:10},(_,i)=>`marks${i+1}`));
    expect(real.requests).toEqual([]);
    expect(real.meetings).toEqual([]);
    expect(real.activities).toEqual([]);
    expect(real.delegation).toMatchObject({mode:'manual',binding:null});
    expect(real.demoRecovery?.backupId).toBeDefined();
    const file=path.join(dir,'company','demo-backups',`${real.demoRecovery!.backupId}.json`);
    const persisted=JSON.parse(await fs.readFile(file,'utf8'));
    expect(persisted).toMatchObject({version:1,snapshot:source});
    expectPrivateMode(await fs.stat(file), 0o600);
    resetCompanyStoreForTests();initCompanyStore(dir);
    expect(await getCompany()).toEqual(real);
    expect(await restoreDemoCompany()).toEqual(source);
    expect(await fs.readFile(file,'utf8')).toBe(JSON.stringify(persisted));
    await expect(restoreDemoCompany()).rejects.toThrow(/restore|backup|real/i);
  });
  it('refuses backup overwrite, modified real data and corrupted demo backups without losing work', async () => {
    await expect(activateRealCompany()).rejects.toThrow(/demo/i);
    await mutateCompany('demo', undefined);
    const real=await activateRealCompany();
    await expect(activateRealCompany()).rejects.toThrow(/demo/i);
    await mutateCompany('create',create);
    const actual=await getCompany();
    await expect(restoreDemoCompany()).rejects.toThrow(/real|work|modified/i);
    expect(await getCompany()).toEqual(actual);
    const backup=path.join(dir,'company','demo-backups',`${real.demoRecovery!.backupId}.json`);
    const before=await fs.readFile(backup,'utf8');
    await fs.writeFile(backup,before.replace('Marks Studio','tampered demo'));
    await expect(restoreDemoCompany()).rejects.toThrow();
    expect(await getCompany()).toEqual(actual);
  });
  it('does not replace demo when the backup directory cannot be prepared',async()=>{
    await mutateCompany('demo',undefined);
    const before=await getCompany();
    await fs.writeFile(path.join(dir,'company','demo-backups'),'not a directory');
    await expect(activateRealCompany()).rejects.toThrow();
    expect(await getCompany()).toEqual(before);
  });
  it('prepares one real inbox ticket atomically without inventing broker run or presence',async()=>{
    await mutateCompany('demo',undefined);
    const demoId=(await getCompany()).requests[0]!.id;
    await expect(mutateCompany('prepare',{id:demoId,seat:'marks1'})).rejects.toThrow(/demonstration/i);
    await activateRealCompany();
    const ticket=(await mutateCompany('create',{...create,engine:'chatgpt'})).requests[0]!;
    await expect(mutateCompany('prepare',{id:ticket.id,seat:'marks11'})).rejects.toThrow(/unavailable/i);
    const assigned=await mutateCompany('prepare',{id:ticket.id,seat:'marks2'});
    expect(assigned.requests[0]).toMatchObject({status:'assigned',seat:'marks2'});
    expect(assigned.requests[0]?.execution).toBeUndefined();
    expect(assigned.delegation).toMatchObject({mode:'manual',binding:null});
    await expect(mutateCompany('prepare',{id:ticket.id,seat:'marks3'})).rejects.toThrow(/inbox/i);
  });
  it('starts empty without writing example records', async () => { expect(await getCompany()).toEqual(emptyCompany()); await expect(fs.stat(path.join(dir, 'company', 'company.json'))).rejects.toMatchObject({ code: 'ENOENT' }); });
  it('creates, moves, assigns and persists one request across reads', async () => {
    const added = await mutateCompany('create', create);
    const id = added.requests[0]!.id;
    await mutateCompany('seat', { id, seat: 'marks1' });
    await mutateCompany('move', { id, status: 'assigned' });
    expect((await getCompany()).requests[0]).toMatchObject({ seat: 'marks1', status: 'assigned' });
    await mutateCompany('seat', { id, seat: 'marks3' });
    const stored = JSON.parse(await fs.readFile(path.join(dir, 'company', 'company.json'), 'utf8'));
    expect(companySnapshotSchema.parse(stored).requests[0]).toMatchObject({ seat: 'marks3', status: 'assigned' });
    expect((await getCompany()).activities).toHaveLength(4);
  });
  it('does not mutate an existing file on invalid reassignment or rejected capacity reduction', async () => {
    const added = await mutateCompany('create', create); const id = added.requests[0]!.id;
    await mutateCompany('seat', { id, seat: 'marks5' });
    const file = path.join(dir, 'company', 'company.json'); const before = await fs.readFile(file, 'utf8');
    await expect(mutateCompany('configure', { name: 'Studio', seatCount: 4 })).rejects.toThrow('Reassign');
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });
  it('preserves corrupted state instead of overwriting it with defaults', async () => {
    await fs.mkdir(path.join(dir, 'company'), { recursive: true }); await fs.writeFile(path.join(dir, 'company', 'company.json'), '{broken');
    await expect(getCompany()).rejects.toThrow('could not be read');
    await expect(mutateCompany('demo', undefined)).rejects.toThrow('could not be read');
    expect(await fs.readFile(path.join(dir, 'company', 'company.json'), 'utf8')).toBe('{broken');
  });
  it('inserts sample data only with an explicit action', async () => {
    const sample = await mutateCompany('demo', undefined); expect(sample.demo).toBe(true);
    await expect(mutateCompany('demo', undefined)).rejects.toThrow('empty company');
  });
});


describe('phase 2 pilot safety', () => {
  it('keeps explicit seat and blocks false Done until matching worker report', async () => {
    const ticket = (await mutateCompany('create', create)).requests[0]!;
    await expect(mutateCompany('move',{id:ticket.id,status:'working'})).rejects.toThrow('Working requires verified broker admission');
    await mutateCompany('seat',{id:ticket.id,seat:'marks5'});
    await mutateCompany('move',{id:ticket.id,status:'assigned'});
    await expect(mutateCompany('move',{id:ticket.id,status:'done'})).rejects.toThrow('COO confirmation');
    expect((await getCompany()).requests[0]!.seat).toBe('marks5');
    const ownerId='00000000-0000-4000-8000-000000000201', runId='00000000-0000-4000-8000-000000000202';
    await mutateCompany('authorize',{id:ticket.id,ownerId,runId,workerId:'worker-5',consent:true});
    await expect(mutateCompany('seat',{id:ticket.id,seat:'marks2'})).rejects.toThrow('Cannot silently replace');
    await expect(mutateCompany('report',{id:ticket.id,runId,workerId:'worker-4',reportId:'r1',result:'Done',evidence:'run receipt',outcome:'completed'})).rejects.toThrow('Worker identity mismatch');
    expect((await getCompany()).requests[0]!.status).toBe('working');
    await mutateCompany('report',{id:ticket.id,runId,workerId:'worker-5',reportId:'r1',result:'Finished review',evidence:'session event #123',outcome:'completed'});
    expect((await getCompany()).requests[0]).toMatchObject({status:'review',seat:'marks5',execution:{phase:'reported',reportId:'r1'}});
    await expect(mutateCompany('move',{id:ticket.id,status:'done'})).rejects.toThrow('COO');
    await mutateCompany('confirm',{id:ticket.id,runId,workerId:'worker-5',reportId:'r1',evidence:'Synthetic COO acceptance'});
    expect((await getCompany()).requests[0]!.status).toBe('done');
  });
  it('invites all seats; never presumes presence or saves minutes to Brain', async () => {
    await mutateCompany('configure',{name:'Pilot',seatCount:10});
    const snapshot = await mutateCompany('meeting',{title:'Team sync',agenda:'Planning',durationMinutes:30});
    const meeting = snapshot.meetings[0]!;
    expect(meeting.invitations).toHaveLength(10);
    expect(meeting.invitations!.every(i=>i.state==='invited' && i.confirmedAt===null)).toBe(true);
    await expect(mutateCompany('attendance',{id:meeting.id,seat:'marks1',state:'present',contribution:'Here',evidence:'simulated-signature'})).rejects.toThrow('Presence requires acceptance');
    await mutateCompany('attendance',{id:meeting.id,seat:'marks1',state:'accepted',contribution:'',evidence:'simulated-ack'});
    await mutateCompany('attendance',{id:meeting.id,seat:'marks1',state:'present',contribution:'I can check the tests',evidence:'simulated-message-1'});
    await mutateCompany('minutes',{id:meeting.id,minutes:'Synthetic agenda minutes',decisions:['Continue review']});
    const persisted=(await getCompany()).meetings[0]!;
    expect(persisted.invitations!.filter(i=>i.state==='present')).toHaveLength(1);
    expect(persisted.invitations![1]!.state).toBe('invited');
    expect(persisted.brainSync).toBe('pending');
  });
  it('keeps legacy configurations above ten without deleting seats or tickets', async () => {
    const old = emptyCompany(); old.company.seatCount=20; old.company.seats=Array.from({length:20},(_,i)=>`marks${i+1}`);
    await fs.mkdir(path.join(dir,'company'),{recursive:true});
    await fs.writeFile(path.join(dir,'company','company.json'),JSON.stringify(old));
    const ticket=(await mutateCompany('create',create)).requests[0]!;
    await mutateCompany('seat',{id:ticket.id,seat:'marks20'});
    await mutateCompany('configure',{name:'Still legacy',seatCount:20});
    expect((await getCompany()).company.seats).toContain('marks20');
    await expect(mutateCompany('configure',{name:'Shrink',seatCount:10})).rejects.toThrow('Reassign');
    expect((await getCompany()).requests[0]!.seat).toBe('marks20');
  });
});


describe('rest room eligibility', () => {
  it('separates idle and COO-confirmed workers; blocks ambiguous history, review, CEO and active tickets', async () => {
    const snapshot = emptyCompany();
    expect(companyRestingSeats(snapshot).map(s => s.seat)).toEqual(snapshot.company.seats);
    const ticket=(await mutateCompany('create',create)).requests[0]!;
    await mutateCompany('seat',{id:ticket.id,seat:'marks5'});
    const pending=await getCompany();
    expect(companySeatView(pending,'marks5').state).toBe('busy');
    await mutateCompany('move',{id:ticket.id,status:'assigned'});
    const ownerId='00000000-0000-4000-8000-000000000201',runId='00000000-0000-4000-8000-000000000202';
    await mutateCompany('authorize',{id:ticket.id,ownerId,runId,workerId:'worker-5'});
    expect(companySeatView(await getCompany(),'marks5').state).toBe('busy');
    await mutateCompany('report',{id:ticket.id,runId,workerId:'worker-5',reportId:'receipt5',result:'Synthetic work',evidence:'synthetic trace',outcome:'completed'});
    expect(companySeatView(await getCompany(),'marks5').state).toBe('review');
    await expect(mutateCompany('confirm',{id:ticket.id,runId,workerId:'worker-4',reportId:'receipt5',evidence:'review'})).rejects.toThrow('matching');
    await mutateCompany('confirm',{id:ticket.id,runId,workerId:'worker-5',reportId:'receipt5',evidence:'COO synthetic review'});
    const saved=await getCompany();
    expect(companySeatView(saved,'marks5')).toMatchObject({state:'rest-confirmed',completedRequestId:ticket.id});
    expect(companySeatView(await getCompany(),'marks1').state).toBe('rest-free');
    const reloaded=JSON.parse(await fs.readFile(path.join(dir,'company','company.json'),'utf8'));
    expect(companySeatView(companySnapshotSchema.parse(reloaded),'marks5').state).toBe('rest-confirmed');
    await expect(mutateCompany('confirm',{id:ticket.id,runId,workerId:'worker-5',reportId:'receipt5',evidence:'duplicate'})).rejects.toThrow('matching');
  });
  it('a confirmed meeting invitation takes priority over rest without faking attendance', async () => {
    const snapshot=await mutateCompany('meeting',{title:'Synthetic planning',agenda:'Tasks',durationMinutes:30});
    const meeting=snapshot.meetings[0]!;
    expect(companyRestingSeats(snapshot,meeting.at+100)).toEqual([]);
    expect(companySeatView(snapshot,'marks1',meeting.at+100).state).toBe('meeting-invited');
    await mutateCompany('attendance',{id:meeting.id,seat:'marks1',state:'accepted',contribution:'',evidence:'synthetic-ack'});
    const accepted=await getCompany();
    expect(companySeatView(accepted,'marks1',meeting.at+200).state).toBe('meeting-accepted');
    await mutateCompany('attendance',{id:meeting.id,seat:'marks1',state:'present',contribution:'Synthetic contribution',evidence:'synthetic-presence'});
    expect(companySeatView(await getCompany(),'marks1',meeting.at+300).state).toBe('meeting-present');
    expect(companyRestingSeats(await getCompany(),meeting.at+31*60000)).toHaveLength(5);
  });
  it('legacy Done without exact receipt/COO review never appears resting', () => {
    const sample=demoCompany(); const finished=sample.requests.find(r=>r.status==='done')!;
    expect(companySeatView(sample,'marks5',sample.meetings[0]!.at+86400001).state).toBe('rest-confirmed');
    delete finished.cooConfirmation;
    expect(companySeatView(sample,'marks5').state).toBe('unverified');
    expect(companyRestingSeats(sample).some(r=>r.seat==='marks5')).toBe(false);
  });
});
