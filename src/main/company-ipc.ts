import { registerMarkspanelProtectedIpc } from './markspanel-ipc-guard.js';
import { requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { dialog, type BrowserWindow } from 'electron';
import { requireMarksFeature } from './platform.js';
import { z } from 'zod';
import { companyRoleSchema, companyRoleAssignmentSchema, companyRolePromptSchema, companyPresenceSchema, companySeatSchema, companyStateNameSchema, companyMeetingKindSchema, companyChiefSchema, companyDelegationScopeSchema, companyChiefTitleSchema, cooHostApprovalTermSchema, cooRiskCategoriesSchema, cooHostApprovalModeSchema, companyChangePrincipals, companyDisplayAliasSchema } from '../shared/company.js';
import { reconcileCompanyChats, companyChatSuggestions, companyChatCandidates, companySeatCandidates } from './company-live.js';
import { indexedSessions } from './session/store.js';
import { listProjects } from './projects.js';
import { activateRealCompany, restoreDemoCompany, mutateCompany as persistCompanyMutation, onCompanySaved, getCompany } from './company-store.js';
function mutateCompany(...args: Parameters<typeof persistCompanyMutation>): ReturnType<typeof persistCompanyMutation> {
  requireMarkspanelAccess();
  return persistCompanyMutation(args[0], args[1], requireMarkspanelAccess);
}
import { createCompanyBroker } from './company-broker.js';
import { createCompanyOrchestrator } from './company-orchestrator.js';
import { createCompanyObserver } from './company-observability.js';
import { cooHostApprover, sweepCooHostApprovals } from './company-coo-approval.js';
import { mainText } from './main-texts.js';
import { companyLocalConsentCopy, localGrantDecision, readLocalCompanyGrants, recordLocalCompanyRequest, revokeLocalCompanyGrant, verifyLocalCompanyGrant, companyLocalSubjectSchema,
  type CompanyLocalAttestation } from './company-local-grants.js';
import { companyChatSourceEligible } from './company-chat-link-eligibility.js';
import { attestCompanyLocalSubject } from './company-local-attestation.js';
import { approvalBlanketWaitingCount, companyApprovalBlankets, grantCompanyApprovalBlankets, grantCompanyProjectBlanket, revokeCompanyApprovalBlanket } from './approval-blanket.js';
import { approvalDecisionSummary, copyableApprovalCardDiagnostics } from './approval-card-diagnostics.js';
import { approvalNoticeStatus, unsilenceApprovalNotices } from './approval-notice-cooldown.js';

export const companyIpcSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get') }).strict(),
  z.object({ action: z.literal('resumeSeatOffers') }).strict(),
  z.object({ action: z.literal('staleRescueOffers') }).strict(),
  z.object({ action: z.literal('migratedArchiveOffers') }).strict(),
  z.object({ action: z.literal('resumeSeatContext'), sessionId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('approvalBlanketCompanyList') }).strict(),
  z.object({ action: z.literal('approvalCardsCopy') }).strict(),
  z.object({ action: z.literal('approvalNoticeStatus') }).strict(),
  z.object({ action: z.literal('approvalDecisionSummary') }).strict(),
  z.object({ action: z.literal('approvalNoticeUnsilence') }).strict(),
  z.object({ action: z.literal('approvalBlanketCompanyGrant') }).strict(),
  z.object({ action: z.literal('approvalBlanketProjectGrant') }).strict(),
  z.object({ action: z.literal('approvalBlanketCompanyRevoke'), payload: z.object({ id: z.string().uuid() }).strict() }).strict(),
  z.object({action:z.literal('confirmChatBindings'),payload:z.object({entries:z.array(z.object({seat:companySeatSchema,sessionId:z.string().min(8).max(80),conversationId:z.string().min(1).max(160)}).strict()).min(1).max(99)}).strict()}).strict(),
  z.object({action:z.literal('revokeConfirmedChatBinding'),payload:z.object({seat:companySeatSchema}).strict()}).strict(),
  z.object({ action: z.literal('roleAssignment'), payload: z.object({ role: companyRoleSchema, assignment: companyRoleAssignmentSchema }).strict() }).strict(),
  z.object({ action: z.literal('rolePrompt'), payload: z.object({ role: companyRoleSchema, prompt: companyRolePromptSchema.nullable() }).strict() }).strict(),
  z.object({ action: z.literal('displayAlias'), payload: z.object({ principal: companyChiefSchema, alias: companyDisplayAliasSchema.nullable() }).strict() }).strict(),
  z.object({action:z.literal('separationException'),payload:z.object({id:z.string().uuid(),
    reason:z.string().trim().min(3).max(400),consent:z.literal(true)}).strict()}).strict(),
  z.object({action:z.literal('separationExceptionRevoke'),payload:z.object({id:z.string().uuid(),
    consent:z.literal(true)}).strict()}).strict(),
  z.object({ action: z.literal('cooHostPolicy'), payload: z.object({ enabled: z.boolean(),
    riskTerms: z.array(cooHostApprovalTermSchema).max(64), categories: cooRiskCategoriesSchema.optional(),
    mode: cooHostApprovalModeSchema.optional() }).strict()
    // Enabling names its mode, so the native confirmation describes exactly what is stored.
    .refine(payload => !payload.enabled || payload.mode !== undefined, { message: 'An enabled COO host approval needs an explicit mode' }) }).strict(),
  z.object({ action: z.literal('localGrants'), payload: z.object({ subject: companyLocalSubjectSchema }).strict().optional() }).strict(),
  z.object({ action: z.literal('localGrantRevoke'), payload: z.object({ id: z.string().uuid() }).strict() }).strict(),
  z.object({ action: z.literal('localGrantRequest'), payload: z.object({
    mode: z.enum(['task', 'agent', 'coo']), scope: z.enum(['company-local-read', 'company-local-triage', 'company-local-review']),
    subject: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('coo'), principal: z.literal('marks-coo') }).strict(),
      z.object({ kind: z.literal('worker'), ownerId: z.string().uuid(), runId: z.string().uuid(),
        workerId: z.string().regex(/^worker-[1-9]\d*$/), conversationId: z.string().min(8).max(160) }).strict()
    ]), requestId: z.string().uuid()
  }).strict() }).strict(),
  z.object({ action: z.literal('observe') }).strict(),
  z.object({ action:z.literal('startCompanyWork'),payload:z.object({id:z.string().uuid()}).strict() }).strict(),
  z.object({ action:z.literal('advanceCompanyWork'),payload:z.object({id:z.string().uuid()}).strict() }).strict(),
  z.object({ action: z.literal('dispatch'), payload: z.object({ id: z.string().uuid(), consent: z.literal(true) }).strict() }).strict(),
  z.object({ action: z.literal('refreshBroker'), payload: z.object({ id: z.string().uuid() }).strict() }).strict(),
  z.object({ action: z.literal('reviewBroker'), payload: z.object({ id: z.string().uuid(), evidence: z.string().trim().min(3).max(400), consent: z.literal(true) }).strict() }).strict(),
  z.object({ action: z.literal('delegationGrant'), payload: z.object({ delegate: companyChiefSchema, scope: companyDelegationScopeSchema, chiefTitle: companyChiefTitleSchema.optional() }).strict() }).strict(),
  z.object({ action: z.literal('delegationRevoke') }).strict(),
  z.object({ action: z.literal('syncDelegatedTriage') }).strict(),
  z.object({ action: z.literal('sendInvitations'), payload: z.object({ id: z.string().uuid(), consent: z.literal(true) }).strict() }).strict(),
  z.object({ action: z.literal('reconcileMeeting'), payload: z.object({ id: z.string().uuid() }).strict() }).strict(),
  z.object({ action: z.literal('demo') }).strict(),
  z.object({ action: z.literal('activateReal'), consent: z.literal(true) }).strict(),
  z.object({ action: z.literal('restoreDemo'), consent: z.literal(true) }).strict(),
  z.object({ action: z.literal('configure'), payload: z.object({ name: z.string().trim().min(1).max(100), seatCount: z.number().int().min(1).max(99) }).strict() }).strict(),
  z.object({ action: z.literal('create'), payload: z.object({ title: z.string().trim().min(1).max(160), project: z.string().trim().min(1).max(120), owner: companyRoleSchema, origin: z.union([z.literal('ceo'), companyRoleSchema]), acceptance: z.string().trim().min(1).max(1200), engine: z.string().trim().min(1).max(60), model: z.string().trim().min(1).max(120), tokenBudget: z.number().int().min(0).max(10_000_000), timeBudgetMinutes: z.number().int().min(0).max(525600), dueAt: z.number().int().nonnegative().nullable(), autoRun:z.boolean().optional() }).strict() }).strict(),
  z.object({ action: z.literal('prepare'), payload: z.object({ id: z.string().uuid(), seat: companySeatSchema }).strict() }).strict(),
  z.object({ action: z.literal('move'), payload: z.object({ id: z.string().uuid(), status: companyStateNameSchema }).strict() }).strict(),
  z.object({ action: z.literal('authorize'), payload: z.object({ id: z.string().uuid(), ownerId: z.string().uuid(), workerId: z.string().regex(/^worker-[1-9][0-9]*$/), runId: z.string().uuid(), consent: z.literal(true) }).strict() }).strict(),
  z.object({ action: z.literal('report'), payload: z.object({ id: z.string().uuid(), workerId: z.string().regex(/^worker-[1-9][0-9]*$/), runId: z.string().uuid(), reportId: z.string().min(1).max(100), result: z.string().trim().min(1).max(1200), evidence: z.string().trim().min(1).max(1200), outcome: z.enum(['completed','failed']) }).strict() }).strict(),
  z.object({ action: z.literal('confirm'), payload: z.object({ id: z.string().uuid(), workerId: z.string().regex(/^worker-[1-9][0-9]*$/), runId: z.string().uuid(), reportId: z.string().trim().min(1).max(100), evidence: z.string().trim().min(1).max(400) }).strict() }).strict(),
  z.object({ action: z.literal('meeting'), payload: z.object({ title: z.string().trim().min(1).max(160), agenda: z.string().trim().min(1).max(2400), durationMinutes: z.number().int().min(1).max(480), kind: companyMeetingKindSchema.optional() }).strict() }).strict(),
  z.object({ action: z.literal('attendance'), payload: z.object({ id: z.string().uuid(), seat: companySeatSchema, state: companyPresenceSchema, contribution: z.string().max(1600), evidence: z.string().min(1).max(400) }).strict() }).strict(),
  z.object({ action: z.literal('minutes'), payload: z.object({ id: z.string().uuid(), minutes: z.string().max(5000), decisions: z.array(z.string().trim().min(1).max(800)).max(30) }).strict() }).strict(),
  z.object({ action: z.literal('seat'), payload: z.object({ id: z.string().uuid(), seat: companySeatSchema.nullable() }).strict() }).strict()
]);
export type CompanyIpcRequest = z.infer<typeof companyIpcSchema>;
export function registerCompanyIpc(
  getWindow: () => BrowserWindow | null,
  /** Only main-process, locally verified attestation can supply this. Never pass renderer/broker text. */
  resolveLocalAttestation: (subject?: CompanyLocalAttestation['subject']) => Promise<CompanyLocalAttestation | null> =
    async (subject) => attestCompanyLocalSubject(subject ?? { kind: 'coo', principal: 'marks-coo' })
): void {
  const broker = createCompanyBroker();
  const observer = createCompanyObserver();
  onCompanySaved(() => {
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send('marksCompany:changed');
  });
  registerMarkspanelProtectedIpc('marksCompany:request', async (event, payload: unknown) => {
    const window = getWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      return { ok: false, error: 'Unauthorized company window' };
    const parsed = companyIpcSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, error: 'Invalid company request' };
    try {
      if (!['view', 'status', 'get', 'resumeSeatOffers', 'staleRescueOffers', 'migratedArchiveOffers', 'resumeSeatContext', 'localGrants', 'localGrantRevoke'].includes(parsed.data.action)) requireMarksFeature('company');
      if (parsed.data.action === 'authorize' || parsed.data.action === 'report' || parsed.data.action === 'confirm' || parsed.data.action === 'attendance') return { ok: false, error: 'Broker/COO identity and evidence verification are not yet connected; operation refused' };
      const request = parsed.data;
      if (request.action === 'resumeSeatOffers') return { ok: true, data:
        await (await import('./resume-newchat-fallback.js')).listResumeSeatTransferOffers() };
      if (request.action === 'staleRescueOffers') return { ok: true, data:
        await (await import('./resume-newchat-fallback.js')).listStaleUnprovenRescueOffers() };
      if (request.action === 'migratedArchiveOffers') return { ok: true, data:
        await (await import('./migrated-archive.js')).listMigratedArchiveOffers() };
      if (request.action === 'resumeSeatContext') return { ok: true, data:
        await (await import('./resume-newchat-fallback.js')).untransferredResumeSeatContext(request.sessionId) };
      if(request.action==='confirmChatBindings' || request.action==='revokeConfirmedChatBinding'){
        // Capture BEFORE async preflight and native consent. The saved cutoff must never
        // move forward merely because the CEO spent time reading the dialog. Subtract one
        // clock tick conservatively so a session born in the same millisecond cannot inherit.
        const consentStartedAt=Math.max(0,Date.now()-1);
        const original=await getCompany();
        if(original.demo)return {ok:false,error:'Only real Company chats can be confirmed'};
        // A confirmation names one of the chats currently titled for that seat: the suggestion,
        // or another candidate the CEO picked. Titles only propose; this CEO gesture decides.
        const candidateFor=(sessions:Awaited<ReturnType<typeof indexedSessions>>,entry:{seat:string;sessionId:string;conversationId:string})=>
          companySeatCandidates(sessions,entry.seat).find(row=>row.id===entry.sessionId&&row.conversationId===entry.conversationId);
        const currentSessions=await indexedSessions();
        // The grant's preflight cutoff stays immutable across native dialog/persistence.
        // Otherwise a session born during consent and titled only afterward can inherit ownership.
        // Opening the native dialog fixes the candidate catalog. A newly titled session
        // during consent makes the previously displayed choice stale, even without a chat id.
        const candidateChanged=(before:typeof currentSessions,after:typeof currentSessions,seat:string)=>{
          const named=(rows:typeof currentSessions)=>rows.filter(s=>companyChatSourceEligible(s)&&
            s.title.toLowerCase().startsWith(`${seat.toLowerCase()} — [`));
          const old=new Map(named(before).map(s=>[s.id,s]));
          return named(after).some(s=>!old.has(s.id)||old.get(s.id)!.title!==s.title||
            old.get(s.id)!.conversationId!==s.conversationId);
        };
        if(request.action==='confirmChatBindings'&&request.payload.entries.some(entry=>!candidateFor(currentSessions,entry)))
          return {ok:false,error:'Chat suggestion changed; refresh before confirming'};
        const affected=request.action==='confirmChatBindings'?request.payload.entries.map(row=>row.seat):[request.payload.seat];
        // The exact pairs stay dynamic: the CEO confirms these seats, chats and ids, not a summary.
        const pairs=request.action==='confirmChatBindings'?request.payload.entries.map(entry=>{
          const session=candidateFor(currentSessions,entry);
          return mainText('{0} → {1} | last activity: {2} | session {3} | conversation {4}')
            .replace('{0}',()=>entry.seat).replace('{1}',()=>session?.title||mainText('(untitled)'))
            .replace('{2}',()=>session?.updatedAt?new Date(session.updatedAt).toLocaleString():mainText('unknown'))
            .replace('{3}',()=>entry.sessionId.slice(0,8)).replace('{4}',()=>entry.conversationId.slice(0,8));
        }).join('\n'):affected.join(', ');
        const choice=await dialog.showMessageBox(window,{type:'warning',title:mainText('Confirm Company chat links'),
          message:request.action==='confirmChatBindings'?mainText('CEO: confirm these chats belong to their seats for COO approvals?'):mainText('CEO: revoke the confirmed ownership of this chat?'),
          detail:`${pairs}\n\n${mainText('This decision grants no permission for risky commands; risks stay with the CEO.')}`,
          buttons:[mainText('Cancel'),mainText('Confirm')],defaultId:0,cancelId:0,noLink:true});
        if(choice.response!==1||window.isDestroyed()||event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame)
          return {ok:false,error:'Explicit CEO confirmation required'};
        requireMarkspanelAccess();
        await cooHostApprover().revoke('CEO changed confirmed chat bindings');
        if(request.action==='confirmChatBindings'){
          const refreshed=await indexedSessions();
          if(request.payload.entries.some(entry=>!candidateFor(refreshed,entry)||candidateChanged(currentSessions,refreshed,entry.seat)))
            return {ok:false,error:'Chat changed during confirmation'};
        }
        requireMarkspanelAccess();
        const data=await mutateCompany(request.action,request.action==='confirmChatBindings'
          ?{...request.payload,confirmedAt:consentStartedAt}:request.payload);
        if(request.action==='confirmChatBindings'&&data.cooHostApproval.enabled)
          void sweepCooHostApprovals().catch(()=>undefined);
        const sessions=await indexedSessions();
        return {ok:true,data:{...data,suggestedChatBindings:companyChatSuggestions(data,sessions),chatCandidates:companyChatCandidates(data,sessions)}};
      }
      if(request.action==='separationException' || request.action==='separationExceptionRevoke'){
        const snapshot=await getCompany();
        const ticket=snapshot.requests.find(row=>row.id===request.payload.id);
        if(snapshot.demo||!ticket?.seat||ticket.status==='done')return {ok:false,error:'Change is not eligible for CEO exception'};
        const expected=companyChangePrincipals(snapshot.company.roleAssignments,ticket.seat);
        const revoke=request.action==='separationExceptionRevoke';
        if(!revoke && new Set(Object.values(expected)).size===3)
          return {ok:false,error:'The three responsible principals are already distinct'};
        if(revoke && !ticket.separationException)return {ok:false,error:'No exception to revoke'};
        const decision=await dialog.showMessageBox(window,{
          type:'warning',title:mainText('Authorize'),
          message:revoke?'Revoke the exception for this one change?':'CEO: authorize overlapping roles for this exact change?',
          detail:`Change: ${ticket.title} (${ticket.id})\nImplementer: ${expected.implementer}\nCTO reviewer: ${expected.reviewer}\nCIO launcher: ${expected.launcher}`+
            (revoke?'':`\nCEO reason: ${request.payload.reason}\nRecorded in the Company audit for this ticket. Any role change invalidates this exception.`),
          buttons:[mainText('Cancel'),mainText('Authorize')],defaultId:0,cancelId:0,noLink:true
        });
        if(decision.response!==1||window.isDestroyed()||event.sender!==window.webContents||
          event.senderFrame!==window.webContents.mainFrame)
          return {ok:false,error:'Human CEO authorization was not granted'};
        requireMarkspanelAccess();
        return {ok:true,data:await mutateCompany(request.action,{
          id:request.payload.id,expected,...(!revoke?{reason:request.payload.reason}:{})
        })};
      }
      if (request.action === 'roleAssignment' && request.payload.role === 'marks-coo') {
        // Withdraw any answer before the appointment/away window is persisted.
        requireMarkspanelAccess();
        await cooHostApprover().revoke('CEO changed the COO appointment or availability window');
      }
      if (request.action === 'approvalBlanketCompanyList') {
        const state = await companyApprovalBlankets();
        const waiting = await approvalBlanketWaitingCount();
        return { ok: true, data: { ...state, ...waiting } };
      }
      if (request.action === 'approvalCardsCopy') {
        requireMarkspanelAccess();
        return { ok: true, data: await copyableApprovalCardDiagnostics() };
      }
      if (request.action === 'approvalNoticeStatus') {
        requireMarkspanelAccess();
        return { ok: true, data: await approvalNoticeStatus() };
      }
      if (request.action === 'approvalDecisionSummary') {
        requireMarkspanelAccess();
        return { ok: true, data: await approvalDecisionSummary() };
      }
      if (request.action === 'approvalNoticeUnsilence') {
        requireMarkspanelAccess();
        await unsilenceApprovalNotices();
        return { ok: true, data: await approvalNoticeStatus() };
      }
      if (request.action === 'approvalBlanketCompanyRevoke') {
        requireMarkspanelAccess();
        return { ok: true, data: await revokeCompanyApprovalBlanket(request.payload.id) };
      }
      if (request.action === 'approvalBlanketCompanyGrant') {
        const before = await companyApprovalBlankets();
        if (!before.targets.length) return { ok: false, error: 'Confirm a Company seat chat before granting approvals' };
        const consent = await dialog.showMessageBox(window, {
          type: 'warning', title: mainText('Authorize Company workers'),
          message: mainText('Approve everything for the Company (4h)?'),
          detail: `Cadeiras confirmadas pelo CEO (${before.targets.length}):\n${before.targets.map(row =>
            `${row.seat} · sessão ${row.sessionId.slice(0, 8)} · conversa ${row.conversationId.slice(0, 8)}`).join('\n')}\n\n`+
            'A concessão expira em 4 horas e pode atravessar reinícios. Cada cartão é revalidado. ' +
            'Segredos, perda de dados, comandos desconhecidos e ações desastrosas continuam exigindo o CEO. ' +
            'Novas cadeiras sem confirmação não recebem autoridade.',
          buttons: [mainText('Cancel'), mainText('Authorize')], defaultId: 0, cancelId: 0, noLink: true
        });
        if (consent.response !== 1 || window.isDestroyed() || event.sender !== window.webContents ||
            event.senderFrame !== window.webContents.mainFrame)
          return { ok: false, error: 'Explicit CEO confirmation required' };
        requireMarkspanelAccess();
        const grants = await grantCompanyApprovalBlankets(before.targets);
        return { ok: true, data: { grants, confirmedSeats: before.targets.length } };
      }
      if (request.action === 'approvalBlanketProjectGrant') {
        requireMarkspanelAccess();
        const matches = (await listProjects()).filter(project =>
          project.id.toLowerCase().startsWith('436fdcf5') && !project.ungrouped);
        if (matches.length !== 1) return { ok: false, error: 'Projeto da Empresa 436fdcf5 não encontrado de forma única' };
        const project = matches[0]!;
        const sessions = await indexedSessions();
        const count = sessions.filter(session => session.projectId === project.id && session.endedAt === null).length;
        const consent = await dialog.showMessageBox(window, {
          type: 'warning', title: mainText('Authorize Company project'),
          message: mainText('Approve everything in the Company project (4h)?'),
          detail: `Projeto: ${project.name}\nIdentificador: ${project.id}\nChats atuais: ${count}\n\n` +
            'A concessão abrange os chats atuais e novos deste projeto durante quatro horas e sobrevive ao reinício. ' +
            'Cada autorização confere projeto, identidade e cartão atual. Segredos, destruição e cartões cortados exigem o CEO. ' +
            'Você pode revogar esta autorização na área Empresa.',
          buttons: [mainText('Cancel'), mainText('Authorize')],
          defaultId: 0, cancelId: 0, noLink: true
        });
        if (consent.response !== 1 || window.isDestroyed() || event.sender !== window.webContents ||
            event.senderFrame !== window.webContents.mainFrame)
          return { ok: false, error: 'Confirmação explícita do CEO necessária' };
        requireMarkspanelAccess();
        const grant = await grantCompanyProjectBlanket(project.id);
        return { ok: true, data: { grant, projectName: project.name, currentChats: count } };
      }
      if(request.action==='get') {
        const data=await reconcileCompanyChats();
        const sessions=await indexedSessions();
        return {ok:true,data:{...data,suggestedChatBindings:companyChatSuggestions(data,sessions),chatCandidates:companyChatCandidates(data,sessions)}};
      }
      if (request.action === 'localGrants') {
        const ledger = await readLocalCompanyGrants();
        const proof = await resolveLocalAttestation(request.payload?.subject);
        return { ok: true, data: { ...ledger, authority: {
          verified: proof?.local === true && proof.verified === true,
          subject: proof?.local === true && proof.verified === true ? proof.subject : null,
          reason: proof?.local === true && proof.verified === true ? '' :
            'External broker does not provide locally attested Company identity. Local grants are disabled.'
        } } };
      }
      if (request.action === 'localGrantRevoke') {
        // An unknown UUID is not a successful revocation. Concurrent requests
        // for one live grant share the single audited backend transaction.
        const removed = await revokeLocalCompanyGrant(request.payload.id);
        return removed ? { ok: true, data: true } :
          { ok: false, error: 'Unknown local grant ID' };
      }
      if (request.action === 'localGrantRequest') {
        const proof = await resolveLocalAttestation(request.payload.subject);
        if (!proof || proof.local !== true || proof.verified !== true ||
            JSON.stringify(proof.subject) !== JSON.stringify(request.payload.subject) ||
            (request.payload.mode === 'coo' && proof.subject.kind !== 'coo') ||
            (request.payload.mode === 'agent' && proof.subject.kind !== 'worker')) {
          return { ok: false, error: 'No locally attested Company identity; persistent grant refused' };
        }
        if (request.payload.mode !== 'task' && await verifyLocalCompanyGrant(proof, request.payload.scope)) {
          const ledger = await readLocalCompanyGrants();
          const granted = ledger.grants.find(grant => grant.scope === request.payload.scope &&
            JSON.stringify(grant.subject) === JSON.stringify(proof.subject));
          if (granted) return { ok: true, data: { authorized: true, epoch: ledger.epoch, id: granted.id } };
        }
        const copy = companyLocalConsentCopy(request.payload.mode, request.payload.scope);
        const frequency = await recordLocalCompanyRequest(request.payload);
        const decision = await dialog.showMessageBox(window, { type: 'warning', title: copy.title,
          message: copy.title, detail: copy.detail + (frequency.suggestExpansion ?
            ' Quatro solicitações equivalentes: você pode escolher ampliar o escopo em uma autorização futura. Nenhuma ampliação é automática.' : ''),
          buttons: [mainText('Cancel'), mainText('Authorize')], defaultId: 0, cancelId: 0, noLink: true });
        if (decision.response !== 1 || window.isDestroyed() || event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame) return { ok: false, error: 'Explicit consent required' };
        // One trusted local proof is rechecked after the native dialog because a revocation
        // or switch of worker/run while the dialog is open must invalidate the grant.
        const stillVerified = await resolveLocalAttestation(request.payload.subject);
        requireMarkspanelAccess();
        const result = await localGrantDecision({ ...request.payload,
          attestation: stillVerified && JSON.stringify(stillVerified.subject) === JSON.stringify(proof.subject) ? stillVerified : null,
          consent: true, expectedEpoch: frequency.epoch });
        return result.authorized ? { ok: true, data: result } :
          { ok: false, error: result.epoch !== frequency.epoch ?
            'Local Company authorization changed during consent; approval refused' :
            'No locally attested Company identity; persistent grant refused' };
      }
      if (request.action === 'cooHostPolicy') {
        // Any change starts a new epoch, so answers filed under the old one are taken back first,
        // before the native dialog or the store's queue: revocation takes effect at once.
        requireMarkspanelAccess();
        await cooHostApprover().revoke(request.payload.enabled ? 'COO host approval policy changed' : 'COO host approval revoked by the CEO');
        if (request.payload.enabled) {
          const decision = await dialog.showMessageBox(window, { type: 'warning', title: mainText('Authorize Company workers'),
            message: mainText('Let marks-coo press Allow once on tool approval cards in chats the Company provably owns?'),
            detail: request.payload.mode === 'broad' ? mainText('Broad mode: marks-coo approves every command of confirmed seats except deleting, data loss, locking, freezing, secrets, read_file and hidden commands.') : request.payload.categories ? 'Only categories you enabled may be approved by the COO. Irreparable actions and uncertain commands always require the CEO. Every decision is audited and revocable.' : `Cards matching one of the ${request.payload.riskTerms.length} CEO risk terms, cards whose Allow once ChatGPT disabled, and cards in chats whose ownership is not exact stay for you. Every decision is audited. Switch it off at any time to revoke immediately.`,
            buttons: [mainText('Cancel'), mainText('Authorize')], defaultId: 0, cancelId: 0, noLink: true });
          if (decision.response !== 1 || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
            return { ok: false, error: 'Human authorization was not granted' };
        }
        requireMarkspanelAccess();
        const data = await mutateCompany('cooHostPolicy', request.payload);
        if (data.cooHostApproval.enabled) void sweepCooHostApprovals().catch(() => undefined);
        return { ok: true, data };
      }
      if (request.action === 'dispatch' || request.action === 'sendInvitations' || request.action === 'reviewBroker' || request.action === 'delegationGrant' || request.action === 'delegationRevoke' || request.action === 'activateReal' || request.action === 'restoreDemo') {
        const decision = await dialog.showMessageBox(window, {
          type: 'warning', title: mainText('Authorize Company workers'),
          message: request.action === 'activateReal' ? 'Preserve the complete demonstration in a local versioned backup and start an EMPTY real company?' :
            request.action === 'restoreDemo' ? 'Restore the demonstration backup? This is allowed only before any real company changes.' :
            request.action === 'dispatch' ? 'Start an actual ChatGPT worker for this assigned seat?' :
            request.action === 'sendInvitations' ? 'Send real meeting invitations to connected workers? Some sleeping workers may wake.' :
            request.action === 'reviewBroker' ? 'Personally approve this verified completion as CEO?' :
            request.action === 'delegationGrant' ? 'Delegate only the selected internal operations to this verified chief? Other permissions remain mandatory.' :
            'Revoke COO delegation immediately?',
          detail: request.action === 'activateReal' ? 'All demo tickets, meetings and simulated worker states remain in the backup. No real workers will start. The company name and configured seats are preserved.' :
            request.action === 'restoreDemo' ? 'Backup integrity and the unchanged empty real state will be checked before restoring. The backup file is retained.' :
            'This uses the local worker broker with its existing permissions and budget guidance. It cannot guarantee hard token/time caps.',
          buttons: [mainText('Cancel'), mainText('Authorize')], defaultId: 0, cancelId: 0, noLink: true
        });
        if (decision.response !== 1 || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
          return { ok: false, error: 'Human authorization was not granted' };
      }
      requireMarkspanelAccess();
      const data = request.action === 'startCompanyWork' ? await createCompanyOrchestrator().start(request.payload.id) :
        request.action === 'advanceCompanyWork' ? await createCompanyOrchestrator().advance(request.payload.id) :
        request.action === 'activateReal' ? await activateRealCompany(requireMarkspanelAccess) :
        request.action === 'restoreDemo' ? await restoreDemoCompany(requireMarkspanelAccess) :
        request.action === 'observe' ? await observer.snapshot() :
        request.action === 'delegationGrant' ? await broker.grantDelegation(request.payload.delegate,request.payload.scope,request.payload.chiefTitle) :
        request.action === 'syncDelegatedTriage' ? await broker.applyDelegatedTriage() :
        request.action === 'dispatch' ? await broker.dispatch(request.payload.id) :
        request.action === 'refreshBroker' ? await broker.refresh(request.payload.id) :
        request.action === 'reviewBroker' ? await broker.review(request.payload.id,request.payload.evidence) :
        request.action === 'sendInvitations' ? await broker.sendInvitations(request.payload.id) :
        request.action === 'reconcileMeeting' ? await broker.reconcileMeeting(request.payload.id) :
        await mutateCompany(request.action, 'payload' in request ? request.payload : undefined);
      return { ok: true, data };
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message.slice(0,240) : 'Unable to update company' }; }
  });
}
