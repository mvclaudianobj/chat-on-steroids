import { describe, expect, it } from 'vitest';
import { unfinishedResumeRows, resumeWave } from '../src/shared/unfinished-resume.js';
import type { SessionSummary } from '../src/shared/session.js';

function session(id: string, delta: Partial<SessionSummary> = {}): SessionSummary {
  return { id, title: 'marks2 — [WORK] unfinished', conversationId: id, chatIds: [id],
    startedAt: 10, updatedAt: 20, endedAt: null, events: 2, userMessages: 1,
    toolCalls: 0, lastToolCallAt: null, lastAssistantFinalAt: null,
    processExitNonzero: 0, toolRejected: 0, toolInternalErrors: 0, errors: 0,
    estimatedTokens: 100, contextTokens: 100, lastHandoffId: null,
    lastHandoffAt: null, lastTurnOutcome: 'interrupted', agents: [], origin: null, ...delta };
}

describe('resume unfinished admission', () => {
  it('excludes archived, deleted, ended, dismissed, helper, API, completed and user-stopped chats', () => {
    const rows = unfinishedResumeRows([
      session('good'), session('archived', { archivedAt: 25 }), session('ended', { endedAt: 25 }),
      session('dismissed', { browserRecoveryDismissedAt: 25 }),
      session('helper', { origin: {kind:'helper', fromSessionId:null, agentId:null, task:''} }),
      session('cosapi-hidden'), session('completed', {lastTurnOutcome:'completed'}),
      session('stopped', {lastTurnOutcome:'stopped'}),
      session('finished-worker', {origin:{kind:'worker',fromSessionId:null,agentId:'worker-1',task:'task'},lastFinishReportAt:50})
    ]);
    expect(rows.map(row => row.id)).toEqual(['good']);
  });
  it('shows an interrupted task, history wait and a recoverable failed Compact & Resume without opening either', () => {
    const rows = unfinishedResumeRows([session('a'),session('b',{lastTurnOutcome:'completed'}),session('c')],{
      waiting:new Map([['a',Date.now()+60_000]]),
      jobs:new Map([['b',{stage:'failed',canRetry:true,destinationUnsent:true}]]),
      objectives:new Map([['a','finish implementation']])
    });
    expect(rows.find(row=>row.id==='a')).toMatchObject({reason:'history-wait',task:'finish implementation'});
    expect(rows.find(row=>row.id==='b')).toMatchObject({reason:'resume-failed',retry:true,recreate:true});
    expect(rows.find(row=>row.id==='c')?.reason).toBe('interrupted');
  });
  it('does not resume a completed Goal from its retained objective, or an explicit Stop',()=>{
    const rows=unfinishedResumeRows([session('goal',{lastTurnOutcome:'completed'}),session('stop',{lastTurnOutcome:'stopped'})],{
      objectives:new Map([['goal','Finish build'],['stop','Stop was explicit']])
    });
    expect(rows).toEqual([]);
  });
  it('uses at most three concurrent openings and never exceeds available tab slots', async () => {
    let active = 0, peak = 0, called = 0;
    const result = await resumeWave(Array.from({length:12},(_,i)=>i), 5, async () => {
      called++; active++; peak=Math.max(peak,active); await new Promise(resolve=>setTimeout(resolve,5)); active--;
    });
    expect(result).toEqual({attempted:5,succeeded:5,failures:0});
    expect(peak).toBe(3);expect(called).toBe(5);
    expect((await resumeWave([1,2],0,async()=>{throw Error('should not open');})).attempted).toBe(0);
  });
});
