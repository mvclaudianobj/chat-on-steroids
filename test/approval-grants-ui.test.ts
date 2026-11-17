import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { initProjectApprovalGrantsUi } from '../src/renderer/approval-grants-ui.js';
import type { AppApi } from '../src/preload/index.js';

const previousDocument=globalThis.document;
afterEach(()=>{globalThis.document=previousDocument;});

it('shows scoped durable grants, last use and count, then revokes only the selected grant',async()=>{
  const dom=new JSDOM('<!doctype html><main><div id="projectApprovalGrantsList"></div></main>');
  globalThis.document=dom.window.document;
  const grant={id:'11111111-1111-4111-8111-111111111111',
    projectId:'22222222-2222-4222-8222-222222222222',agent:'seat-marks2',
    connector:'chat-marks-core',tool:'exec_command',action:'git-status',
    createdAt:1_800_000_000_000,lastUsedAt:1_800_000_050_000,uses:9,revokedAt:null,
    suspiciousCategories:[]};
  const request=vi.fn(async()=>({ok:true as const,data:[grant]}));
  const revoke=vi.fn(async()=>({ok:true as const,data:true}));
  const ui=initProjectApprovalGrantsUi({projectApprovalGrants:request,
    revokeProjectApproval:revoke} as Pick<AppApi,'projectApprovalGrants'|'revokeProjectApproval'>);
  await ui.refresh();
  const host=dom.window.document.getElementById('projectApprovalGrantsList')!;
  expect(host.textContent).toContain('chat-marks-core');
  expect(host.textContent).toContain('seat-marks2');
  expect(host.textContent).toContain('git-status');
  expect(host.textContent).toContain('9');
  expect(host.textContent).toContain('Last use');
  expect(host.textContent).toContain('Suspicious requests require a new CEO confirmation.');
  const button=host.querySelector<HTMLButtonElement>('button')!;
  expect(button.textContent).toBe('Revoke');
  button.click();
  await vi.waitFor(()=>expect(revoke).toHaveBeenCalledWith(grant.id));
  await vi.waitFor(()=>expect(host.textContent).toContain('No saved project approvals.'));
});

it('P1: reports failed durable revocation visibly and allows the CEO to retry it',async()=>{
  const dom=new JSDOM('<!doctype html><main><div id="projectApprovalGrantsList"></div></main>');
  globalThis.document=dom.window.document;
  const grant={id:'11111111-1111-4111-8111-111111111111',
    projectId:'22222222-2222-4222-8222-222222222222',agent:'seat-marks2',
    connector:'chat-marks-core',tool:'exec_command',action:'git-status',
    createdAt:1_800_000_000_000,lastUsedAt:null,uses:0,revokedAt:null,
    suspiciousCategories:[]};
  const request=vi.fn(async()=>({ok:true as const,data:[grant]}));
  const revoke=vi.fn()
    .mockResolvedValueOnce({ok:false,error:'Could not revoke project approval'})
    .mockResolvedValueOnce({ok:true,data:true});
  const ui=initProjectApprovalGrantsUi({projectApprovalGrants:request,
    revokeProjectApproval:revoke} as Pick<AppApi,'projectApprovalGrants'|'revokeProjectApproval'>);
  await ui.refresh();
  const host=dom.window.document.getElementById('projectApprovalGrantsList')!;
  const button=()=>host.querySelector<HTMLButtonElement>('button')!;
  button().click();
  await vi.waitFor(()=>expect(host.querySelector('[role="alert"]')?.textContent)
    .toContain('Could not save this revocation'));
  expect(host.textContent).toContain('it may not survive a restart');
  expect(button().disabled).toBe(false);
  expect(button().textContent).toBe('Try again');
  request.mockRejectedValueOnce(new Error('synthetic read failure'));
  await ui.refresh();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Could not save this revocation');
  button().click();
  await vi.waitFor(()=>expect(revoke).toHaveBeenCalledTimes(2));
  await vi.waitFor(()=>expect(host.textContent).toContain('No saved project approvals.'));
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('P1: a thrown storage error shows a retry control rather than silently enabling Revoke',async()=>{
  const dom=new JSDOM('<!doctype html><main><div id="projectApprovalGrantsList"></div></main>');
  globalThis.document=dom.window.document;
  const grant={id:'11111111-1111-4111-8111-111111111111',
    projectId:'22222222-2222-4222-8222-222222222222',agent:'seat-marks2',
    connector:'chat-marks-core',tool:'exec_command',action:'git-status',
    createdAt:1_800_000_000_000,lastUsedAt:null,uses:0,revokedAt:null,
    suspiciousCategories:[]};
  const revoke=vi.fn().mockRejectedValueOnce(new Error('disk failed'))
    .mockResolvedValueOnce({ok:true,data:true});
  const ui=initProjectApprovalGrantsUi({
    projectApprovalGrants:async()=>({ok:true,data:[grant]}),revokeProjectApproval:revoke
  } as Pick<AppApi,'projectApprovalGrants'|'revokeProjectApproval'>);
  await ui.refresh();
  const host=dom.window.document.getElementById('projectApprovalGrantsList')!;
  host.querySelector('button')!.click();
  await vi.waitFor(()=>expect((host.querySelector('[role="alert"]') as HTMLElement)?.hidden).toBe(false));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Check storage');
  expect(host.textContent).not.toContain('disk failed');
  host.querySelector('button')!.click();
  await vi.waitFor(()=>expect(revoke).toHaveBeenCalledTimes(2));
  await vi.waitFor(()=>expect(host.textContent).toContain('No saved project approvals.'));
});

it('P2: a list response started before revocation cannot resurrect a grant after success',async()=>{
  const dom=new JSDOM('<!doctype html><main><div id="projectApprovalGrantsList"></div></main>');
  globalThis.document=dom.window.document;
  const grant={id:'11111111-1111-4111-8111-111111111111',
    projectId:'22222222-2222-4222-8222-222222222222',agent:'seat-marks2',
    connector:'chat-marks-core',tool:'exec_command',action:'git-status',
    createdAt:1_800_000_000_000,lastUsedAt:null,uses:0,revokedAt:null,
    suspiciousCategories:[]};
  let resolveLate!: (reply: {ok:true;data:typeof grant[]})=>void;
  const held=new Promise<{ok:true;data:typeof grant[]}>(resolve=>{resolveLate=resolve;});
  const request=vi.fn().mockResolvedValueOnce({ok:true,data:[grant]})
    .mockImplementationOnce(()=>held)
    .mockResolvedValue({ok:true,data:[grant]});
  const revoke=vi.fn(async()=>({ok:true as const,data:true}));
  const ui=initProjectApprovalGrantsUi({
    projectApprovalGrants:request,revokeProjectApproval:revoke
  } as Pick<AppApi,'projectApprovalGrants'|'revokeProjectApproval'>);
  const host=dom.window.document.getElementById('projectApprovalGrantsList')!;
  await ui.refresh();
  const oldRefresh=ui.refresh();
  host.querySelector<HTMLButtonElement>('button')!.click();
  await vi.waitFor(()=>expect(host.textContent).toContain('No saved project approvals.'));
  resolveLate({ok:true,data:[grant]});
  await oldRefresh;
  expect(host.textContent).toContain('No saved project approvals.');
  // Even a fresh, eventually stale provider projection cannot reintroduce a
  // grant already acknowledged as revoked by the native backend.
  await ui.refresh();
  expect(host.textContent).toContain('No saved project approvals.');
});

it('P2: refresh during a pending revoke keeps the action disabled and failure retry visible',async()=>{
  const dom=new JSDOM('<!doctype html><main><div id="projectApprovalGrantsList"></div></main>');
  globalThis.document=dom.window.document;
  const grant={id:'11111111-1111-4111-8111-111111111111',
    projectId:'22222222-2222-4222-8222-222222222222',agent:'seat-marks2',
    connector:'chat-marks-core',tool:'exec_command',action:'git-status',
    createdAt:1_800_000_000_000,lastUsedAt:null,uses:0,revokedAt:null,
    suspiciousCategories:[]};
  let resolveFirst!: (reply:{ok:false;error:string})=>void;
  const first=new Promise<{ok:false;error:string}>(resolve=>{resolveFirst=resolve;});
  const revoke=vi.fn().mockImplementationOnce(()=>first)
    .mockResolvedValueOnce({ok:true,data:true});
  const request=vi.fn(async()=>({ok:true as const,data:[grant]}));
  const ui=initProjectApprovalGrantsUi({
    projectApprovalGrants:request,revokeProjectApproval:revoke
  } as Pick<AppApi,'projectApprovalGrants'|'revokeProjectApproval'>);
  const host=dom.window.document.getElementById('projectApprovalGrantsList')!;
  await ui.refresh();
  host.querySelector<HTMLButtonElement>('button')!.click();
  await ui.refresh();
  const pending=host.querySelector<HTMLButtonElement>('button')!;
  expect(pending.disabled).toBe(true);
  pending.click();
  expect(revoke).toHaveBeenCalledTimes(1);
  resolveFirst({ok:false,error:'durable failed'});
  await vi.waitFor(()=>expect((host.querySelector('[role="alert"]') as HTMLElement)?.hidden).toBe(false));
  expect(host.querySelector<HTMLButtonElement>('button')?.disabled).toBe(false);
  expect(host.querySelector<HTMLButtonElement>('button')?.textContent).toBe('Try again');
  host.querySelector<HTMLButtonElement>('button')!.click();
  await vi.waitFor(()=>expect(host.textContent).toContain('No saved project approvals.'));
  expect(revoke).toHaveBeenCalledTimes(2);
});

it('shows the app-wide restart-only grant and revokes that exact process-lifetime authority',async()=>{
  const dom=new JSDOM('<!doctype html><main><div id="projectApprovalGrantsList"></div></main>');
  globalThis.document=dom.window.document;
  const grant={id:'22222222-2222-4222-8222-222222222222',scopeType:'global-until-restart' as const,
    createdAt:1_800_000_000_000,lastUsedAt:1_800_000_050_000,uses:3};
  let current:typeof grant|null=grant;
  const revoke=vi.fn(async(id:string)=>{
    if(id!==grant.id)return {ok:false as const,error:'unknown'};
    current=null;return {ok:true as const,data:true};
  });
  const ui=initProjectApprovalGrantsUi({projectApprovalGrants:async()=>({ok:true as const,data:[]}),
    revokeProjectApproval:async()=>({ok:true as const,data:true}),
    globalUntilRestartApproval:async()=>({ok:true as const,data:current}),
    revokeGlobalUntilRestartApproval:revoke} as Pick<AppApi,'projectApprovalGrants'|'revokeProjectApproval'|
      'globalUntilRestartApproval'|'revokeGlobalUntilRestartApproval'>);
  await ui.refresh();
  const host=document.getElementById('projectApprovalGrantsList')!;
  expect(host.textContent).toContain('Global approval until app restart');
  expect(host.textContent).toContain('All chats and actions, including suspicious and critical requests.');
  expect(host.textContent).toContain('3');
  host.querySelector<HTMLButtonElement>('button')!.click();
  await vi.waitFor(()=>expect(revoke).toHaveBeenCalledWith(grant.id));
  await vi.waitFor(()=>expect(host.textContent).toContain('No saved project approvals.'));
});
