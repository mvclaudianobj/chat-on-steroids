import type { AppApi } from '../preload/index.js';
import { COMPANY_AREAS, COMPANY_ROLES, COMPANY_STATES, companyDisplayLabel, companyRoleInstructions, defaultCompanyRoleAssignments, resolveCompanyRole, companyChangePrincipals, type CompanyRequest, type CompanySeatState, type CompanySnapshot } from '../shared/company.js';
import type { CompanyObservabilityView } from '../main/company-observability.js';
import type { ResumeSeatTransferOffer, StaleUnprovenRescueOffer } from '../main/resume-newchat-fallback.js';
import type { MigratedArchiveOffer } from '../main/migrated-archive.js';
import type { AgentInfo, SwarmState } from '../shared/session.js';
import { t, tn, onLanguageChange } from './i18n.js';
import { mountCompanyLocalGrants } from './company-local-grants-ui.js';
import { mountCooHostApproval } from './company-coo-approval-ui.js';
import { createCompanyRpgWorld } from './company-rpg-world.js';
import { companyLiveSeatState, companyPendingChatBindings, companySeatBindingStatus } from './company-live-presentation.js';
import { companyOfficeEmployees } from './company-office-model.js';
import { reconcileCompanyOffice } from './company-office-dom.js';
import { createCompanyRefreshCycle } from './company-refresh-cycle.js';
import { nativeCompanySeatSession } from './company-native-agents.js';

const names: Record<string, string> = { inbox: 'Inbox', assigned: 'Assigned', working: 'Working', review: 'Review', 'needs-ceo': 'Needs CEO', done: 'Done' };
const roleNames = ['Operations', 'Engineering', 'Infrastructure', 'Product', 'Knowledge', 'Quality', 'Communications'];
const $ = (id: string): HTMLElement => document.getElementById(id)!;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', content = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = className; node.textContent = content; return node;
}
function button(text: string, fn: () => void, className = 'btn'): HTMLButtonElement {
  const node = el('button', className, t(text)); node.type = 'button'; node.addEventListener('click', fn); return node;
}
const fmt = (n: number) => new Intl.NumberFormat().format(n);
function date(value: number | null): string { return value ? new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(value) : '—'; }
function roleLabel(role: string): string { return t(roleNames[COMPANY_ROLES.indexOf(role as typeof COMPANY_ROLES[number])] ?? role); }
const seatStateLabels: Record<CompanySeatState, string> = {
  'rest-free': 'Free · no tasks', 'rest-confirmed': 'Completed · COO confirmed',
  'meeting-invited': 'Meeting invitation pending', 'meeting-accepted': 'Meeting accepted',
  'meeting-present': 'In meeting · confirmed', busy: 'Working', review: 'Awaiting review',
  'needs-ceo': 'Waiting for CEO', unverified: 'Completion not verified'
};

export function initCompanyUi(api: AppApi, openWorkerChat: (sessionId:string)=>void = () => undefined,
  openNativeAgents: (sessionId:string)=>void = () => undefined): { refresh: () => Promise<void> } {
  let snapshot: CompanySnapshot | null = null;
  let observed: CompanyObservabilityView | null = null;
  let nativeHelpers:AgentInfo[]=[];
  let rescueSeatOffers: ResumeSeatTransferOffer[] = [];
  let staleRescueOffers: StaleUnprovenRescueOffer[] = [];
  let migratedArchiveOffers: MigratedArchiveOffer[] = [];
  let workerLoopDiagnostics:SwarmState['workerLoopDiagnostics'];
  const helpersFor=(seat:string)=>{
    const confirmed=snapshot?.confirmedChatBindings?.[seat];
    if(!confirmed||snapshot?.demo)return [];
    return nativeHelpers.filter(agent=>agent.role==='worker'&&agent.primeConversationId===confirmed.conversationId&&
      agent.id.startsWith('worker-')&&!!agent.runId&&agent.state!=='finished'&&agent.state!=='failed');
  };
  const helperTier=(agent:AgentInfo):'intern'|'junior'|'mid'|'helper'=>{
    const name=(agent.jobTitle??agent.label??'').toLowerCase();
    if(/estagi|intern/.test(name)||/mini|nano|flash/.test(agent.model??''))return 'intern';
    if(/junior|júnior/.test(name)||agent.reasoningEffort==='medium')return 'junior';
    if(/pleno|mid/.test(name)||agent.reasoningEffort==='high'||agent.reasoningEffort==='xhigh')return 'mid';
    return 'helper';
  };
  let view: 'board' | 'office' | 'rpg' = (() => { try { const stored=localStorage.getItem('company:view'); return stored==='rpg'||stored==='office'?stored:'board'; } catch { return 'board'; } })();
  let loading = false;
  let livePolling = false;
  const allowedIntervals=[10,30,60] as const;
  let refreshSeconds=(()=>{try{const n=Number(localStorage.getItem('company:refresh-seconds'));return allowedIntervals.includes(n as 10|30|60)?n:30;}catch{return 30;}})();
  let renderedSignature='';
  let snapshotGeneration = 0;
  let observationGeneration = 0;
  let rpgWorld: ReturnType<typeof createCompanyRpgWorld> | null = null;
  const dialog = $('companyDialog') as HTMLDialogElement;
  const content = $('companyDialogContent');
  const actions = $('companyDialogActions');
  const title = $('companyDialogTitle');
  let settingsOpener: HTMLElement | null = null;
  const settingsTabs = ['Team', 'Links', 'Approvals', 'Operations', 'Audit'] as const;
  type SettingsTab = typeof settingsTabs[number];
  const savedSettingsTab = (): SettingsTab => {
    try { const value = localStorage.getItem('company:settings-tab'); return settingsTabs.find(tab => tab === value) ?? 'Team'; }
    catch { return 'Team'; }
  };
  let selectedSettingsTab: SettingsTab = savedSettingsTab();
  function close(): void { dialog.close(); }
  dialog.addEventListener('close', () => {
    // A settings shortcut can immediately open another mode of this same dialog.
    if (dialog.open) return;
    if (settingsOpener?.isConnected) settingsOpener.focus();
    settingsOpener = null;
  });
  $('companyClose').addEventListener('click', close);
  function open(heading: string): void {
    $('companyClose').setAttribute('aria-label', t('Close'));
    title.textContent = t(heading);
    dialog.classList.toggle('company-dialog-settings', heading === 'Company settings');
    content.replaceChildren(); actions.replaceChildren(); dialog.showModal();
  }
  /**
   * Only `get` and the link confirmations project the chat catalog; other replies are the stored
   * Company alone. Keep the last projection for them, or every seat card read "No chat" until the
   * next refresh. Display only: the main process decides ownership from its own catalog read.
   */
  function withChatProjection(next: CompanySnapshot): CompanySnapshot {
    if (next.suggestedChatBindings || !snapshot) return next;
    return { ...next, suggestedChatBindings: snapshot.suggestedChatBindings, chatCandidates: snapshot.chatCandidates };
  }
  async function send(request: Parameters<AppApi['company']>[0]): Promise<void> {
    // Pending read-only refreshes must not restore a snapshot from before a mutation.
    ++snapshotGeneration;
    ++observationGeneration;
    const reply = await api.company(request);
    if (!reply.ok) throw new Error(reply.error);
    snapshot = withChatProjection(reply.data); observed = null; paint();
    if(request.action==='create') {
      const created=snapshot.requests.find(row=>row.workflow?.phase==='planning'&&!row.workflow.planner);
      if(created){const next=await api.company({action:'startCompanyWork',payload:{id:created.id}});
        if(next.ok){snapshot=withChatProjection(next.data);paint();}else throw Error(next.error);}
    }
  }
  async function change(request: Parameters<AppApi['company']>[0]): Promise<void> {
    if (loading) return;
    loading = true;
    try { await send(request); close(); if (request.action === 'activateReal' || request.action === 'restoreDemo') { observed=null; await loadObservation(); } }
    catch (error) { const notice = el('p', 'company-error', (error as Error).message); notice.setAttribute('role','alert'); content.append(notice); }
    finally { loading = false; }
  }
  function field(label: string, node: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): HTMLElement {
    const wrapper = el('label', 'company-field'); wrapper.append(el('span', '', t(label)), node); return wrapper;
  }
  function input(value = '', type = 'text'): HTMLInputElement { const node = el('input'); node.type = type; node.value = value; return node; }
  function select(options: readonly string[], value: string, format: (name: string) => string = name => name): HTMLSelectElement {
    const node = el('select'); for (const name of options) { const option = el('option', '', format(name)); option.value = name; node.append(option); } node.value = value; return node;
  }
  function newRequest(): void {
    if (snapshot?.demo) { startRealDialog(); return; }
    open('New request');
    const requestTitle = input(); requestTitle.required = true;
    const project = input('General');
    const owner = select(COMPANY_ROLES, 'marks-coo', roleLabel);
    const automated=el('input');automated.type='checkbox';automated.checked=true;
    const engine = select(['chatgpt', 'codex', 'claude', 'opencode', 'cliproxy', 'zeroclaw'], 'chatgpt');
    engine.addEventListener('change',()=>{automated.disabled=engine.value!=='chatgpt';automated.checked=engine.value==='chatgpt';});
    const model = input('gpt-6');
    const acceptance = el('textarea'); acceptance.value = 'Deliver a reviewable result with acceptance evidence.';
    const tokens = input('10000', 'number'); tokens.min = '0'; tokens.max = '10000000';
    const minutes = input('120', 'number'); minutes.min = '0'; minutes.max = '525600';
    content.append(field('Request title', requestTitle), field('Project', project), field('Responsible role', owner), field('Engine', engine), field('Model', model), field('Acceptance criteria', acceptance), field('Token budget', tokens), field('Time budget (minutes)', minutes),field('COO coordinates two workers',automated));
    content.append(el('p','company-dialog-hint',t('Only ChatGPT tickets can currently dispatch workers through the broker. Other engines remain manual.')));
    const save = button('Create request', () => {
      if (!requestTitle.value.trim() || !project.value.trim() || !acceptance.value.trim()) { requestTitle.reportValidity(); return; }
      void change({ action: 'create', payload: { title: requestTitle.value.trim(), project: project.value.trim(), owner: owner.value as typeof COMPANY_ROLES[number], origin: 'ceo', engine: engine.value, model: model.value.trim(), acceptance: acceptance.value.trim(), tokenBudget: Number(tokens.value), timeBudgetMinutes: Number(minutes.value), dueAt: null,autoRun:automated.checked } });
    }, 'btn btn-solid'); actions.append(save);
    requestTitle.focus();
  }
  function startRealDialog(): void {
    if (!snapshot?.demo) return;
    open('Preserve demo and start real company');
    content.append(el('p','company-dialog-hint',t('The demo will be backed up locally before a real empty company is created. Your configured company name and seats stay unchanged.')),
      el('p','company-dialog-hint',`${snapshot.requests.length} ${t('sample tickets')} · ${snapshot.meetings.length} ${t('sample meetings')} · ${snapshot.company.seatCount} ${t('configured seats')}`),
      el('p','company-dialog-hint',t('No worker will be started by this operation. Broker authorization is still required for each real ticket.')));
    actions.append(button('Preserve demo and start real company',()=>void change({action:'activateReal',consent:true}),'btn btn-solid'));
  }
  function restoreDemoDialog(): void {
    if (!snapshot?.demoRecovery || snapshot.demo) return;
    open('Restore saved demonstration');
    content.append(el('p','company-dialog-hint',t('A restore is available only before editing or creating real work. The original backup remains stored.')),
      el('p','company-dialog-hint',`${t('Demo backup ID')}: ${snapshot.demoRecovery.backupId}`));
    actions.append(button('Restore saved demonstration',()=>void change({action:'restoreDemo',consent:true}),'btn btn-solid'));
  }
  const display = (principal:string) => snapshot ? companyDisplayLabel(snapshot,principal) : principal;
  function settings(): void {
    if (!snapshot) return;
    open('Company settings');
    const name = input(snapshot.company.name);
    const count = input(String(snapshot.company.seatCount), 'number'); count.min = '1'; count.max = String(Math.max(10, snapshot.company.seatCount));
    content.append(field('Company name', name), field('Employee seats', count), el('p', 'company-dialog-hint', t('Management roles stay fixed. Employee seats are named marks1 through marksN.')));
    actions.append(button('Save settings', () => void change({ action: 'configure', payload: { name: name.value.trim(), seatCount: Number(count.value) } }), 'btn btn-solid'));
    const aliases = el('section', 'company-roles');
    aliases.id='companyDisplayAliases';
    aliases.append(el('h3','',t('Employee aliases')),el('p','company-dialog-hint',t('Aliases affect display only. Technical IDs and permissions never change.')));
    for(const [heading,principals] of [['Employee aliases',snapshot.company.seats],['Role aliases',COMPANY_ROLES]] as const){
      // The section already has an Employee aliases heading; keep only the distinct role heading.
      if (heading !== 'Employee aliases') aliases.append(el('h4','',t(heading)));
      for(const principal of principals){
        const line=el('div','company-role-row');line.dataset.principal=principal;
        const value=input((snapshot.company.seatAliases[principal]??snapshot.company.roleAliases[principal])??'');value.maxLength=60;
        line.append(el('strong','',principal),field('Display alias',value),
          button('Save alias',()=>void change({action:'displayAlias',payload:{principal,alias:value.value.trim()||null}})),
          button('Clear alias',()=>void change({action:'displayAlias',payload:{principal,alias:null}})));
        aliases.append(line);
      }
    }
    content.append(aliases);
    const roles = el('section', 'company-roles');
    roles.id = 'companyRoleSettings';
    roles.append(el('h3', '', t('Role assignments')), el('p', 'company-dialog-hint', t('During an absence, the substitute takes over automatically. End date is exclusive.')));
    const holders = [...COMPANY_ROLES, ...snapshot.company.seats];
    for (const role of COMPANY_ROLES) {
      const assignments = snapshot.company.roleAssignments ?? defaultCompanyRoleAssignments();
      const assignment = assignments[role];
      const item = el('section', 'company-role-row');
      item.dataset.role = role;
      item.append(el('h4', '', display(role)));
      const primary = select(holders, assignment.primary, display);
      const substitute = select(holders, assignment.substitute, display);
      const day = (value: number | null) => value === null ? '' : new Date(value).toISOString().slice(0, 10);
      const from = input(day(assignment.awayFrom), 'date');
      const until = input(day(assignment.awayUntil), 'date');
      item.append(field('Role holder', primary), field('Substitute', substitute),
        field('Away from', from), field('Away until (exclusive)', until));
      const effective = el('p', 'company-dialog-hint');
      const refreshEffective = () => {
        const selected = { primary: primary.value as typeof assignment.primary, substitute: substitute.value as typeof assignment.substitute,
          awayFrom: from.value ? Date.parse(from.value + 'T00:00:00') : null,
          awayUntil: until.value ? Date.parse(until.value + 'T00:00:00') : null };
        effective.textContent = `${t('Effective holder')}: ${resolveCompanyRole({ ...assignments, [role]: selected }, role)}`;
      };
      for (const control of [primary, substitute, from, until]) control.addEventListener('change', refreshEffective);
      refreshEffective();
      item.append(effective, button('Save role', () => {
        const awayFrom = from.value ? Date.parse(from.value + 'T00:00:00') : null;
        const awayUntil = until.value ? Date.parse(until.value + 'T00:00:00') : null;
        if (primary.value === substitute.value || (awayFrom === null) !== (awayUntil === null) ||
          (awayFrom !== null && awayUntil! <= awayFrom)) {
          const notice = el('p', 'company-error', t('Choose different holders and a valid absence period.'));
          notice.setAttribute('role', 'alert'); item.append(notice); return;
        }
        void change({ action: 'roleAssignment', payload: { role, assignment: {
          primary: primary.value as typeof COMPANY_ROLES[number], substitute: substitute.value as typeof COMPANY_ROLES[number],
          awayFrom, awayUntil } } });
      }, 'btn'));
      roles.append(item);
    }
    content.append(roles);
    const guidance = el('section', 'company-roles');
    guidance.id = 'companyRolePrompts';
    guidance.append(el('h3', '', t('Role instructions')),
      el('p', 'company-dialog-hint', t('Instructions guide newly created Company agents. Technical role IDs, chat links and approval permissions remain unchanged.')));
    for (const role of COMPANY_ROLES) {
      const item = el('section', 'company-role-row');
      item.dataset.role = role;
      const prompt = el('textarea');
      prompt.value = companyRoleInstructions(role, snapshot.company.rolePrompts);
      prompt.maxLength = 4000;
      prompt.rows = 5;
      const changed = Object.hasOwn(snapshot.company.rolePrompts, role);
      const source = el('p', 'company-dialog-hint', t(changed ? 'Custom instructions' : 'Default instructions'));
      const reset = button('Restore default', () => void change({
        action: 'rolePrompt', payload: { role, prompt: null }
      }));
      reset.disabled = !changed;
      item.append(el('h4', '', display(role) === role ? role : display(role)),
        field('Behavior and instructions', prompt), source,
        button('Save instructions', () => {
          const value = prompt.value.trim();
          if (!value || value.length > 4000) {
            prompt.reportValidity();
            const notice = el('p', 'company-error', t('Enter instructions between 1 and 4000 characters.'));
            notice.setAttribute('role', 'alert');
            item.append(notice);
            return;
          }
          void change({ action: 'rolePrompt', payload: { role, prompt: value } });
        }), reset);
      prompt.required = true;
      guidance.append(item);
    }
    content.append(guidance);
    const bindings=el('section','company-roles');bindings.id='companyChatBindings';
    bindings.append(el('h3','',t('Linked work chats')));
    content.append(bindings);
    if(!snapshot.demo)content.append(chatBindingConfirmation(snapshot));
    content.append(el('h3','',t('Operational approvals')),el('p','company-dialog-hint',
      snapshot.delegation?.mode !== 'delegated' ? t('Manual approval is active by default.') :
      `${t('Selected operations chief')}: ${snapshot.delegation.delegate} · ${snapshot.delegation.chiefTitle ?? 'operations'} · ${snapshot.delegation.scopes.join(', ')}${snapshot.delegation.binding ? ` · ${t('Expires at')}: ${new Date(snapshot.delegation.binding.expiresAt).toLocaleTimeString()}` : ''}`));
    content.append(el('p','company-dialog-hint',t('Only internal triage for active verified workers can run automatically. Other system and service permissions still apply.')));
    const chiefs = ['marks-coo',...snapshot.company.seats.slice(0,10)];
    const chief=select(chiefs,'marks-coo');
    const chiefTitle=select(['director','manager','coordinator'],'director',value=>t(({director:'Director',manager:'Manager',coordinator:'Coordinator'} as Record<string,string>)[value]!));
    content.append(field('Selected operations chief',chief),field('Chief designation',chiefTitle));
    content.append(el('p','company-dialog-hint',t('Select an active broker-bound seat for internal triage. A named management role without its own authenticated worker remains restricted.')));
    actions.append(snapshot.delegation?.mode !== 'delegated' ?
      button('Enable COO delegation',()=>void change({action:'delegationGrant',payload:{delegate:chief.value as typeof COMPANY_ROLES[number],scope:chief.value==='marks-coo'?'ticket-review':'internal-triage',chiefTitle:chief.value==='marks-coo'?'operations':chiefTitle.value as 'director'|'manager'|'coordinator'}})) :
      button('Revoke COO delegation',()=>void change({action:'delegationRevoke'})));
    if (snapshot.delegation?.mode === 'delegated' && snapshot.delegation.binding)
      actions.append(button('Sync verified internal decisions',()=>void change({action:'syncDelegatedTriage'})));
    content.append(el('h4','',t('Delegation audit')));
    for (const event of (snapshot.delegationAudit ?? []).slice(0,10)) content.append(el('p','company-dialog-hint',
      `${date(event.at)} · ${event.actor} · ${event.action} · ${event.scope ?? '—'} · ${event.requestId ?? ''}`));
    const coo = el('section', 'company-coo-host');
    coo.id = 'companyCooHost';
    content.append(coo);
    mountCooHostApproval(coo, snapshot, request => void change(request));
    if (!snapshot.demo) coo.append(button('Authorize COO FULL for safe Company tool prompts', () => void change({
      action:'cooHostPolicy',payload:{ enabled:true,mode:'broad',riskTerms:[...(snapshot?.cooHostApproval.riskTerms ?? [])] }
    })));
    coo.append(el('p','company-dialog-hint',t('COO FULL covers only confirmed Company chats and safe tool prompts. Suspicious actions stay for the CEO in the original chat.')));
    if (!snapshot.demo) {
      const blanket = el('section', 'company-coo-host');
      blanket.id = 'companyBlanket';
      blanket.append(el('h4', '', 'Aprovações temporárias da Empresa'),
        el('p', 'company-dialog-hint', 'Apenas cadeiras com chat confirmado pelo CEO. Validade de 4 horas, com verificação de cada cartão; riscos máximos continuam manuais.'));
      const status = el('p', 'company-dialog-hint', 'Conferindo concessões…');
      const grantList = el('div', 'company-blanket-list');
      blanket.append(status, grantList);
      const load = async (): Promise<void> => {
        const reply = await api.companyBlanketStatus();
        if (!blanket.isConnected) return;
        if (!reply.ok) { status.textContent = reply.error; return; }
        const targetNames = new Set(reply.data.targets.map(row => row.seat));
        const active = reply.data.grants.filter(row => row.scope === 'project' ||
          (!!row.seat && targetNames.has(row.seat)));
        status.textContent = `${reply.data.targets.length} cadeiras confirmadas · ${active.length} concessões ativas de 4h · `+
          `${reply.data.waitingWithGrant} cartões ainda pedindo apesar de concessão ativa`;
        const details = Object.entries(reply.data.reasons).filter(([, count]) => count > 0)
          .map(([reason, count]) => `${reason}: ${count}`).join(' · ');
        if (details) status.textContent += ` (${details})`;
        grantList.replaceChildren();
        for (const row of reply.data.grants) {
          const item = el('div', 'company-role-row');
          item.append(el('span', 'company-dialog-hint',
            `${row.scope === 'project' ? `Projeto ${row.projectId?.slice(0, 8)}` : row.seat ?? '?'} · vence ${new Date(row.expiresAt ?? 0).toLocaleString()}${row.seat && !targetNames.has(row.seat) ? ' · cadeira sem confirmação atual' : ''}`),
          button('Revogar', () => void (async () => {
            const revoked = await api.companyBlanketRevoke(row.id);
            if (!revoked.ok || !revoked.data) status.textContent = revoked.ok ? 'Concessão já revogada' : revoked.error;
            await load();
          })()));
          grantList.append(item);
        }
      };
      blanket.append(button('Aprovar tudo da Empresa (4h)', () => void (async () => {
        const granted = await api.companyBlanketGrant();
        if (!granted.ok) status.textContent = granted.error;
        await load();
      })(), 'btn btn-solid'));
      blanket.append(button('Aprovar tudo no projeto da Empresa (4h)', () => void (async () => {
        const granted = await api.companyProjectBlanketGrant();
        if (!granted.ok) status.textContent = granted.error;
        await load();
      })(), 'btn btn-solid'));
      blanket.append(button('Copiar últimos cartões', () => void (async () => {
        const reply = await api.companyApprovalCardsCopy();
        if (!reply.ok) { status.textContent = reply.error; return; }
        const copied = await api.writeClipboard(reply.data);
        status.textContent = copied.ok && copied.data
          ? 'Últimos cartões redigidos copiados.' : copied.ok ? 'Não foi possível copiar.' : copied.error;
      })()));
      const noticeStatus = el('p', 'company-dialog-hint', 'Consultando avisos...');
      blanket.append(noticeStatus);
      const updateNoticeStatus = async (): Promise<void> => {
        const result = await api.companyApprovalNoticeStatus();
        if (!result.ok) { noticeStatus.textContent = result.error; return; }
        const { quietUntil, distinctDuringCooldown } = result.data;
        noticeStatus.textContent = `Avisos: ${quietUntil > Date.now() ? 'silenciados até ' + new Date(quietUntil).toLocaleString() : 'ativos'} · ${distinctDuringCooldown} cartões adicionais no resumo`;
      };
      const decisionLine = el('p', 'company-dialog-hint', '');
      const decisionList = el('ul', 'company-dialog-hint company-decision-list');
      blanket.append(decisionLine, el('h5', '', t('Latest decisions')), decisionList);
      const routeLabel = (route: string, decision: string): string => route === 'blanket-project' ? t('Project grant') :
        route === 'blanket-seat' ? t('Seat grant') : route === 'blanket-chat' ? t('Chat grant') : route === 'coo' ? t('COO approval') :
        route === 'retry' ? t('Re-applied approval') : route === 'ceo-click' ? (decision === 'declined' ? t('Your click (declined)') : t('Your click')) : t('Held for you');
      const reasonLabel = (reason: string): string => ({ routine: t('routine intent'), secrets: t('secrets'), disaster: t('dangerous or destructive action'),
        card_truncated: t('card cut off'), unrecognized_command: t('unrecognized action'), ceo_policy: t('Company policy'),
        outside_workspace: t('outside the approved folder'), classifier_influence: t('attempt to influence the reviewer'),
        interpreter: t('interpreter or shell wrapper'), no_session: t('no chat session'), unverified_read: t('unverified file read'),
        allow_disabled: t('approval not allowed'), awaiting_host: t('waiting for the host'), ceo: t('your decision') } as Record<string, string>)[reason] ?? reason;
      const updateDecisions = async (): Promise<void> => {
        const result = await api.companyApprovalDecisionSummary();
        if (!result.ok) { decisionLine.textContent = result.error; return; }
        const { auto, ceo, held, recent } = result.data;
        decisionLine.textContent = t('Approved automatically {0} / by you {1} / held {2} (last hour)', [auto, ceo, held]);
        decisionList.replaceChildren();
        if (!recent.length) decisionList.append(el('li', '', t('No decisions recorded yet')));
        for (const row of recent) decisionList.append(el('li', '',
          `${new Date(row.at).toLocaleTimeString()} · ${routeLabel(row.route, row.decision)} · ${reasonLabel(row.reason)}`));
      };
      void updateDecisions();
      blanket.append(button('Reativar avisos agora', () => void (async () => {
        const result = await api.companyApprovalNoticeUnsilence();
        if (!result.ok) { noticeStatus.textContent = result.error; return; }
        await updateNoticeStatus(); await updateDecisions();
      })()));
      void updateNoticeStatus();
      content.append(blanket);
      void load();
    }
    const local = el('section', 'company-local-grants');
    local.id = 'companyLocalGrants';
    content.append(local);
    mountCompanyLocalGrants(local, api, snapshot);

    // Reparent the existing settings controls after their handlers have been installed.
    // The dialog's other modes and each Company mutation retain their original owners.
    const children = Array.from(content.children);
    const at = (node: Element | undefined): number => node ? children.indexOf(node) : -1;
    const bindingsAt = at(bindings);
    const approvalsAt = at(children.find(node => node.tagName === 'H3' && node.textContent === t('Operational approvals')));
    const auditAt = at(children.find(node => node.tagName === 'H4' && node.textContent === t('Delegation audit')));
    const cooAt = at(coo);
    if (bindingsAt < 0 || approvalsAt < 0 || auditAt < 0 || cooAt < 0) throw new Error('Company settings sections unavailable');
    const sections: Record<SettingsTab, Element[]> = {
      Team: children.slice(0, bindingsAt),
      Links: children.slice(bindingsAt, approvalsAt),
      Approvals: [...children.slice(approvalsAt, auditAt), ...children.slice(cooAt)],
      Operations: [],
      Audit: children.slice(auditAt, cooAt)
    };
    const exactRules=el('section','company-exact-approval-rules');
    exactRules.id='companyExactApprovalRules';
    exactRules.append(el('h3','',t('Always allow — exact rules')),
      el('p','company-dialog-hint',t('Only the CEO can create rules by native confirmation. Suspicious requests are excluded.')));
    const ruleList=el('div','company-exact-rules-list');exactRules.append(ruleList);
    const listRules=async()=>{
      const response=typeof api.approvalExactRules==='function' ? await api.approvalExactRules().catch(()=>null) : null;
      if(!ruleList.isConnected)return;
      ruleList.replaceChildren();
      if(!response?.ok){ruleList.append(el('p','company-dialog-hint',t('Approval rules unavailable')));return;}
      if(response.data.length===0)ruleList.append(el('p','company-dialog-hint',t('No exact rules saved')));
      for(const rule of response.data){
        const row=el('div','company-role-row');
        const text=el('span','company-dialog-hint',`${rule.tool} · ${rule.command} · ${rule.scope}: ${rule.workdir}`);
        const revoke=button('Revoke exact rule',()=>void(async()=>{
          const result=await api.revokeExactApprovalRule(rule.id);
          if(result.ok&&result.data)await listRules();
        })());
        row.append(text,revoke);ruleList.append(row);
      }
    };
    sections.Approvals.push(exactRules);
    void listRules();
    const operations = el('div', 'company-settings-operations');
    operations.append(el('h3', '', t('Worker observability')));
    const states = observed?.seats ?? [];
    if (!states.length) operations.append(el('p', 'company-dialog-hint', t('Observation unavailable')));
    for (const worker of states) {
      operations.append(button(`${display(worker.seat)} · ${t(worker.state)}`, () => workerInspector(worker.seat)));
    }
    operations.append(el('h3', '', t('Worker timeline')));
    const timeline = el('ol', 'company-observe-events');
    timeline.setAttribute('aria-label', t('Worker timeline'));
    for (const event of (observed?.events ?? []).slice(-8).reverse())
      timeline.append(el('li', '', `${new Date(event.at).toLocaleString()} · ${display(event.seat)} · ${t(event.kind)}`));
    if (!timeline.childElementCount) timeline.append(el('li', '', t('Observation unavailable')));
    operations.append(timeline, el('h3', '', t('Last report')));
    const reports = snapshot.requests.filter(request => !!request.execution?.result).slice(-5).reverse();
    for (const report of reports) operations.append(button(report.title, () => detail(report.id)));
    if (!reports.length) operations.append(el('p', 'company-dialog-hint', t('Unavailable')));
    operations.append(el('h3', '', t('Meeting room')));
    for (const meeting of snapshot.meetings.slice(-5).reverse())
      operations.append(button(meeting.title, () => meetingDetail(meeting.id)));
    operations.append(button('Convene all workers', () => { close(); newMeeting(); }));
    sections.Operations.push(operations);

    const tablist = el('div', 'company-settings-tabs');
    tablist.setAttribute('role', 'tablist');
    tablist.setAttribute('aria-label', t('Company settings'));
    const tabs = new Map<SettingsTab, HTMLButtonElement>();
    const panels = new Map<SettingsTab, HTMLElement>();
    const existingActions = Array.from(actions.children) as HTMLElement[];
    const choose = (tab: SettingsTab, focus = false): void => {
      selectedSettingsTab = tab;
      for (const [index, action] of existingActions.entries()) action.hidden = index === 0 ? tab !== 'Team' : tab !== 'Approvals';
      try { localStorage.setItem('company:settings-tab', tab); } catch { /* Visual preference only. */ }
      for (const name of settingsTabs) {
        const active = name === tab;
        tabs.get(name)!.setAttribute('aria-selected', String(active));
        tabs.get(name)!.tabIndex = active ? 0 : -1;
        panels.get(name)!.hidden = !active;
      }
      if (focus) tabs.get(tab)!.focus();
      if (typeof tabs.get(tab)!.scrollIntoView === 'function') tabs.get(tab)!.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    for (const [index, tab] of settingsTabs.entries()) {
      const id = `company-settings-${tab.toLowerCase()}`;
      const control = el('button', 'company-settings-tab', t(tab === 'Operations' ? 'Operation' : tab));
      control.type = 'button';
      control.id = `${id}-tab`;
      control.setAttribute('role', 'tab');
      control.setAttribute('aria-controls', `${id}-panel`);
      control.addEventListener('click', () => choose(tab));
      control.addEventListener('keydown', event => {
        let next = index;
        if (event.key === 'ArrowRight') next = (index + 1) % settingsTabs.length;
        else if (event.key === 'ArrowLeft') next = (index + settingsTabs.length - 1) % settingsTabs.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = settingsTabs.length - 1;
        else return; // Escape retains the native dialog close behavior.
        event.preventDefault();
        choose(settingsTabs[next]!, true);
      });
      tabs.set(tab, control);
      tablist.append(control);
      const panel = el('section', 'company-settings-panel');
      panel.id = `${id}-panel`;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', control.id);
      panel.tabIndex = 0;
      panel.append(...sections[tab]);
      panels.set(tab, panel);
    }
    content.replaceChildren(tablist, ...settingsTabs.map(tab => panels.get(tab)!));
    choose(selectedSettingsTab, true);
  }
  function detail(id: string): void {
    const request = snapshot?.requests.find(row => row.id === id); if (!request || !snapshot) return;
    open('Request details');
    content.append(el('h3', 'company-detail-title', request.title), el('p', 'company-dialog-hint', `${request.project} · ${roleLabel(request.owner)} · ${request.engine}/${request.model}`));
    const state = select(COMPANY_STATES, request.status, state => t(names[state]!));
    const seat = select(['', ...snapshot.company.seats], request.seat ?? '', name => name || t('Unassigned'));
    // Older/synthetic snapshots may omit assignments. Never invent principals
    // or offer a separation exception without the persisted authorization map.
    if(request.seat && !snapshot.demo && snapshot.company.roleAssignments) {
      const three=companyChangePrincipals(snapshot.company.roleAssignments,request.seat);
      const colliding=new Set(Object.values(three)).size!==3;
      content.append(el('p','company-dialog-hint',
        `Implementer: ${three.implementer} · CTO: ${three.reviewer} · CIO: ${three.launcher}`));
      if(request.separationException){
        content.append(el('p','company-dialog-hint',
          `CEO exception: ${request.separationException.reason} · ${new Date(request.separationException.at).toLocaleString()}`));
        actions.append(button('Revoke CEO exception',()=>void change({action:'separationExceptionRevoke',
          payload:{id,consent:true}})));
      } else if(colliding && request.status!=='done'){
        const reason=input();reason.placeholder='CEO reason for this specific change';
        content.append(field('CEO exception reason',reason));
        actions.append(button('Authorize CEO exception',()=>{
          if(reason.value.trim().length<3){reason.reportValidity();return;}
          void change({action:'separationException',payload:{id,reason:reason.value.trim(),consent:true}});
        }));
      }
    }
    content.append(field('Status', state), field('Employee seat', seat));
    content.append(el('h4', '', t('Acceptance criteria')), el('p', '', request.acceptance));
    content.append(el('p', 'company-dialog-hint', `${t('Token budget')}: ${fmt(request.tokensUsed)} / ${fmt(request.tokenBudget)} · ${t('Time budget (minutes)')}: ${request.minutesUsed} / ${request.timeBudgetMinutes}`));
    content.append(el('h4', '', 'RACI'), el('p', 'company-dialog-hint', `R: ${request.raci.responsible} · A: ${request.raci.accountable} · C: ${request.raci.consulted.join(', ')} · I: ${request.raci.informed.join(', ')}`));
    if (request.execution) content.append(el('p','company-dialog-hint',`Execution: ${request.execution.phase} · ${request.execution.workerId ?? 'unbound'} · ${request.execution.evidence ?? 'No verified report'}`));
    if(request.live){
      const provenance=request.live.delegatedBy==='unattested'?'Unattested chat message':request.live.delegatedBy==='api'?'Generic control API':request.live.delegatedBy;
      content.append(el('p','company-dialog-hint',`${t('Delegated by')}: ${provenance} · ${new Date(request.createdAt).toLocaleString()}`));
      if(request.live.statusSource==='manual')content.append(el('p','company-dialog-hint',
        `Manual API status: ${request.status}. ${request.status==='done'?'Completion not verified by broker.':'No broker receipt supplied.'}`));
      if(request.live.branch||request.live.sha)content.append(el('p','company-dialog-hint',
        `${request.live.branch??''} ${request.live.sha??''}`.trim()));
      if(request.live.sessionId)actions.append(button('Open full chat',()=>{close();openWorkerChat(request.live!.sessionId!);}));
    }
    if (request.cooConfirmation) content.append(el('p', 'company-dialog-hint', `${t('COO confirmation')}: ${request.cooConfirmation.reportId} · ${date(request.cooConfirmation.at)}`));
    if(request.workflow){
      content.append(el('p','company-dialog-hint',`COO workflow: ${request.workflow.phase} · ${request.workflow.children.length} delegated tasks`));
      for(const childId of request.workflow.children){const child=snapshot.requests.find(item=>item.id===childId);if(child)content.append(el('p','company-dialog-hint',`${child.seat}: ${child.title} · ${child.status}`));}
      if(!request.workflow.planner)actions.append(button('Start COO workflow',()=>void change({action:'startCompanyWork',payload:{id}}),'btn btn-solid'));
      actions.append(button('Check COO and worker reports',()=>void change({action:'advanceCompanyWork',payload:{id}})));
    }
    content.append(el('h4', '', t('History')));
    const history = el('div', 'company-history'); for (const item of request.history.slice(-10).reverse()) history.append(el('p', '', `${date(item.at)} · ${item.actor}: ${item.note}`)); content.append(history);
    actions.append(button('Save assignment', () => void change({ action: 'seat', payload: { id, seat: seat.value || null } })));
    if (!snapshot.demo && request.status==='inbox' && !request.execution && !request.seat) {
      actions.append(button('Assign seat for real work',()=>{
        if(!seat.value){seat.reportValidity();content.append(el('p','company-error',t('Select a configured seat before authorizing a worker.')));return;}
        void change({action:'prepare',payload:{id,seat:seat.value}});
      },'btn btn-solid'));
    }
    if (!snapshot.demo && request.status === 'assigned' && request.seat && !request.execution) {
      actions.append(button('Authorize real worker', () => void change({action:'dispatch',payload:{id,consent:true}}),'btn btn-solid'));
      content.append(el('p','company-dialog-hint',t('The seat is configured but no worker is running. The broker checks permissions before admission.')));
    }
    if (!snapshot.demo && request.execution && ['admitted','running','awaiting-authorization'].includes(request.execution.phase)) {
      actions.append(button('Check broker progress', () => void change({action:'refreshBroker',payload:{id}})));
    }
    if (!snapshot.demo && request.status === 'review' && request.execution?.reportId) {
      const evidence = input('Review accepted by COO');
      content.append(field('COO review evidence',evidence));
      actions.append(button('Approve verified completion', () => void change({action:'reviewBroker',payload:{id,evidence:evidence.value.trim(),consent:true}}),'btn btn-solid'));
    }
    actions.append(button('Move request', () => void change({ action: 'move', payload: { id, status: state.value as CompanyRequest['status'] } }), 'btn btn-solid'));
  }
  function chip(text: string, className = ''): HTMLElement { return el('span', `company-chip ${className}`, text); }
  function card(request: CompanyRequest): HTMLElement {
    const node = el('button', 'company-ticket'); node.type = 'button'; node.draggable = true; node.dataset.requestId = request.id;
    node.append(el('span', 'company-ticket-project', request.project), el('strong', '', request.title));
    const meta = el('div', 'company-ticket-meta'); meta.append(chip(request.origin.toUpperCase()), chip(request.seat ?? t('Queue'))); node.append(meta);
    if(request.live?.branch || request.live?.sha) meta.append(chip(`${request.live.branch??''} ${request.live.sha??''}`.trim()));
    if (request.seat && !snapshot?.demo) {
      const live = companyLiveSeatState(observed, request.seat, false);
      if (live.state === 'working' && live.source === 'broker' && observed?.seats.some(row => row.seat === request.seat && row.ticketId === request.id)) {
        meta.append(chip(`${t('Working')} · ${t('Source')}: broker`));
      } else if (request.status === 'working') {
        meta.append(chip(t('Unverified / disconnected')));
      }
    }
    const foot = el('div', 'company-ticket-foot'); foot.append(el('span', '', `${request.engine} · ${request.model}`), el('span', '', date(request.dueAt))); node.append(foot);
    const bar = el('div', 'company-progress'); const fill = el('span'); fill.style.width = `${Math.min(100, request.tokenBudget ? request.tokensUsed / request.tokenBudget * 100 : 0)}%`; bar.append(fill); node.append(bar);
    const cost = el('div', 'company-ticket-cost', `${fmt(request.tokensUsed)} / ${fmt(request.tokenBudget)} ${t('tokens')}`); node.append(cost);
    node.addEventListener('click', () => detail(request.id));
    node.addEventListener('dragstart', event => { event.dataTransfer?.setData('text/plain', request.id); if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'; });
    return node;
  }
  function paintBoard(): void {
    const board = $('companyBoard'); board.replaceChildren(); if (!snapshot) return;
    for (const status of COMPANY_STATES) {
      const column = el('section', 'company-column'); column.dataset.status = status;
      const rows = snapshot.requests.filter(row => row.status === status);
      const head = el('div', 'company-column-head'); head.append(el('span', `company-state-dot state-${status}`), el('h2', '', t(names[status]!)), chip(String(rows.length))); column.append(head);
      const list = el('div', 'company-column-list'); for (const request of rows) list.append(card(request)); if (!rows.length) list.append(el('p', 'company-column-empty', t('Drop a request here'))); column.append(list);
      column.addEventListener('dragover', event => { event.preventDefault(); column.classList.add('is-over'); });
      column.addEventListener('dragleave', () => column.classList.remove('is-over'));
      column.addEventListener('drop', event => { event.preventDefault(); column.classList.remove('is-over'); const id = event.dataTransfer?.getData('text/plain'); if (id && snapshot?.requests.some(r => r.id === id)) void change({ action: 'move', payload: { id, status } }); });
      board.append(column);
    }
  }
  function newMeeting(): void {
    if (!snapshot) return;
    open('Convene all workers');
    const meetingTitle = input('Coordination meeting');
    const kind = select(['ad-hoc','emergency','daily','weekly'],'ad-hoc', value => t(({ 'ad-hoc':'Coordination meeting', emergency:'Emergency meeting',daily:'Daily alignment',weekly:'Weekly alignment' } as Record<string,string>)[value]!));
    kind.addEventListener('change',()=>{meetingTitle.value=({ 'ad-hoc':'Coordination meeting',emergency:'Emergency meeting',daily:'Daily alignment',weekly:'Weekly alignment' } as Record<string,string>)[kind.value]!;});
    const agenda = el('textarea'); agenda.value = 'Review priorities, dependencies and next actions.';
    const minutes = input('30','number'); minutes.min='1'; minutes.max='480';
    content.append(field('Meeting type',kind),field('Meeting title',meetingTitle),field('Agenda',agenda),field('Duration (minutes)',minutes),el('p','company-dialog-hint',`${snapshot.company.seats.length} seats will be invited. Invitation does not imply attendance.`));
    actions.append(button('Send invitations',()=>void change({action:'meeting',payload:{title:meetingTitle.value.trim(),agenda:agenda.value.trim(),durationMinutes:Number(minutes.value),kind:kind.value as 'ad-hoc'|'emergency'|'daily'|'weekly'}}),'btn btn-solid'));
  }
  function meetingDetail(id:string):void {
    const meeting = snapshot?.meetings.find(item=>item.id===id); if(!meeting) return;
    open('Meeting room');
    content.append(el('h3','',meeting.title),el('p','company-dialog-hint',meeting.agenda ?? '' ));
    for (const invite of meeting.invitations ?? []) content.append(el('p','company-dialog-hint',`${invite.seat} · ${invite.state} ${invite.confirmedAt ? '✓' : ''} ${invite.contribution}`));
    content.append(el('p','company-dialog-hint','Presence requires independent worker acknowledgement; no invitation is attendance.'));
    const notes=el('textarea');notes.value=meeting.minutes;notes.rows=4; content.append(field('Minutes',notes));
    const decisions=el('textarea'); decisions.value=meeting.decisions.join('\n');content.append(field('Decisions (one per line)',decisions));
    if (!snapshot?.demo) {
      actions.append(button('Send authorized invitations',()=>void change({action:'sendInvitations',payload:{id,consent:true}})));
      actions.append(button('Check verified attendance',()=>void change({action:'reconcileMeeting',payload:{id}})));
    }
    actions.append(button('Save minutes',()=>void change({action:'minutes',payload:{id,minutes:notes.value,decisions:decisions.value.split('\n').map(x=>x.trim()).filter(Boolean)}}),'btn btn-solid'));
  }
  function paintOffice(): void {
    if(!snapshot)return;
    const current = Date.now();
    const employees=companyOfficeEmployees(snapshot,observed,current);
    const nextOffice=el('div');
    // A delayed local completion must never put a broker-observed active worker
    // in the lounge while the same seat appears at the RPG work desks.
    const resting = employees.filter(entry=>entry.location==='rest').map(entry=>({seat:entry.seat,state:entry.restKind!,completedRequestId:entry.ticket?.status==='done'?entry.ticket.id:null}));
    COMPANY_ROLES.forEach((role, index) => {
      const room = el('section', 'company-room');
      const heading = el('div', 'company-room-head'); heading.append(el('span', 'company-room-icon', String.fromCharCode(65 + index)), el('div'));
      heading.lastElementChild!.append(el('h2', '', t(COMPANY_AREAS[index]!)), el('p', '', `${display(role)} · ${t('Manager')}`)); room.append(heading);
      const desks = el('div', 'company-desks');
      const managed = snapshot!.requests.filter(r => r.owner === role && r.status !== 'done');
      const manager = button(display(role), () => roleInspector(role), 'company-desk manager');
      manager.prepend(el('span', 'company-desk-avatar', role.slice(-3).toUpperCase()));
      if(observed?.roles?.[role])manager.dataset.state=observed.roles[role]!.state;
      manager.append(chip(managed.some(r => r.status === 'needs-ceo') ? t('Waiting for CEO') : `${t('Open requests')}: ${managed.length}`));
      desks.append(manager);
      for (const employee of employees.filter(item=>item.location==='desk'&&item.role===role)) {
        const {seat}=employee;
        const desk = button(display(seat), () => openSeatAgents(seat), 'company-desk');
        const projection = employee;
        const label = snapshot!.demo ? t('Synthetic example · not live worker status') :
          projection.state === 'unverified' ? t('Configured seat · no authenticated worker') :
          `${t(projection.state)} · ${t('Source')}: ${projection.source}`;
        desk.dataset.seat = seat; desk.dataset.state = projection.state; desk.dataset.source = projection.source;
        desk.setAttribute('aria-label', `${display(seat)}: ${label}`);
        desk.prepend(el('span', 'company-desk-avatar', seat.slice(5)));desk.append(el('span','company-desk-task',employee.ticket?.title??t('Unassigned')),chip(label));
        if(!snapshot!.demo){desk.append(bindingChip(seat));desk.dataset.binding=companySeatBindingStatus(snapshot!,seat);}
        desk.addEventListener('dragover', event => event.preventDefault());
        desk.addEventListener('drop', event => { event.preventDefault(); const id = event.dataTransfer?.getData('text/plain'); if (id) void change({ action: 'seat', payload: { id, seat } }); });
        desks.append(desk);
      }
      room.dataset.roomKey=`role:${role}`;
      room.append(desks); nextOffice.append(room);
    });
    const lounge = el('section', 'company-room company-rest-room');
    lounge.dataset.roomKey='rest';
    lounge.id = 'companyRestRoom';
    lounge.setAttribute('role', 'region');
    lounge.setAttribute('aria-labelledby', 'companyRestTitle');
    const restHeader = el('div', 'company-room-head');
    const restSymbol = el('span', 'company-room-icon', '☕'); restSymbol.setAttribute('aria-hidden', 'true');
    const restHeadText = el('div');
    const restTitle = el('h2', '', t('Rest room')); restTitle.id = 'companyRestTitle';
    restHeadText.append(restTitle, el('p', '', t('Configured seats do not prove a connected worker.')));
    restHeader.append(restSymbol, restHeadText); lounge.append(restHeader);
    const restList = el('ul', 'company-rest-list'); restList.setAttribute('aria-label', t('Resting employees'));
    for (const entry of resting) {
      const label = !snapshot.demo && observed?.seats.find(row=>row.seat===entry.seat)?.state==='unverified' ? t('Configured seat · no authenticated worker') : t(seatStateLabels[entry.state]);
      const li = el('li', 'company-rest-worker'); li.dataset.seat = entry.seat; li.dataset.restKind = entry.state;
      li.setAttribute('aria-label', `${display(entry.seat)}: ${label}`);
      const avatar = el('span', 'company-desk-avatar', entry.seat.slice(5)); avatar.setAttribute('aria-hidden','true');
      const details = el('div', 'company-rest-worker-body'); details.append(el('strong', '', display(entry.seat)), el('span', 'company-rest-worker-state', label));
      if (!snapshot.demo) { details.append(bindingChip(entry.seat)); li.dataset.binding = companySeatBindingStatus(snapshot, entry.seat); }
      const inspect=button(display(entry.seat),()=>openSeatAgents(entry.seat),'company-rest-worker-open');
      inspect.replaceChildren(avatar,details);
      li.append(inspect);
      if (entry.completedRequestId) {
        li.append(button('View report', () => detail(entry.completedRequestId!), 'company-rest-review'));
      }
      restList.append(li);
    }
    lounge.append(restList);
    if (!resting.length) lounge.append(el('p', 'company-rest-empty', t('No employees are eligible for rest right now.')));
    if (!snapshot.demo) lounge.append(el('p','company-rest-demo',t('Configured seats do not prove a connected worker.')));
    if (snapshot.demo) lounge.append(el('p', 'company-rest-demo', t('Synthetic example · not live worker status')));
    nextOffice.append(lounge);
    if (snapshot.meetings.length || employees.some(e=>e.location==='meeting')) {const meeting=el('section','company-room company-meeting');meeting.dataset.roomKey='meeting';meeting.append(el('h2','',t('Meeting room')));
      for(const employee of employees.filter(e=>e.location==='meeting')){
        const seatButton=button(display(employee.seat),()=>openSeatAgents(employee.seat),'company-desk');
        seatButton.dataset.seat=employee.seat;
        meeting.append(seatButton);
      }
      for(const row of snapshot.meetings){meeting.append(button(row.title,()=>meetingDetail(row.id),'company-ceo-action'),el('p','',`${row.participants.join(' · ')} · ${row.durationMinutes} min`),el('p','',row.minutes));for(const decision of row.decisions)meeting.append(el('p','company-dialog-hint',`• ${decision}`));}
      nextOffice.append(meeting);}
    reconcileCompanyOffice($('companyOffice'),nextOffice);
  }
  function roleInspector(role:typeof COMPANY_ROLES[number]):void {
    if(!snapshot)return;open('Worker inspector');content.append(el('h3','',display(role)));
    const items=snapshot.requests.filter(row=>row.owner===role&&row.status!=='done');
    content.append(el('p','company-dialog-hint',`${t('Open requests')}: ${items.length}`));
    for(const item of items)actions.append(button(item.title,()=>detail(item.id)));
    const linked=observed?.roles?.[role];
    if(linked){
      content.append(el('p','company-dialog-hint',`${t('Observed state')}: ${t(linked.state)} · ${linked.observedAt===null?t('Unavailable'):new Date(linked.observedAt).toLocaleTimeString()}`));
      actions.append(button('Open full chat',()=>{close();openWorkerChat(linked.sessionId);},'btn btn-solid'));
    }
  }
  function openSeatAgents(seat:string):void {
    // Suggestions and titles can never select a privileged worker's chat.
    const nativeSession=nativeCompanySeatSession(snapshot,seat);
    if(nativeSession) { openNativeAgents(nativeSession); return; }
    workerInspector(seat);
  }
  function workerInspector(seat:string):void {
    if(!snapshot)return;
    const employee=companyOfficeEmployees(snapshot,observed).find(item=>item.seat===seat);
    const data=observed?.seats.find(row=>row.seat===seat);
    if(!employee)return;
    open('Worker inspector');
    const task=employee.ticket;
    content.append(el('p','company-dialog-hint',`${t('Current task')}: ${task?.title??t('Unassigned')}`));
    if(task?.execution?.result)content.append(el('h4','',t('Last report')),el('p','company-dialog-hint',task.execution.result));
    const approvals=snapshot.cooHostApproval?.audit.filter(entry=>entry.seat===seat).slice(-8).reverse()??[];
    content.append(el('h4','',t('COO approvals')));
    for(const item of approvals)content.append(el('p','company-dialog-hint',`${new Date(item.at).toLocaleString()} · ${item.decision} · ${item.tool}`));
    if(!approvals.length)content.append(el('p','company-dialog-hint',t('No approvals recorded')));
    if(!data){content.append(el('p','company-dialog-hint',t('Observation unavailable')));if(task)actions.append(button('Request details',()=>detail(task.id)));return;}
    content.append(el('h3','',display(seat)),el('p','company-dialog-hint',`${t('Observed state')}: ${t(data.state)} · ${t('Source')}: ${data.source}`),
      el('p','company-dialog-hint',`${t('Status since')}: ${new Date(data.statusSince).toLocaleString()}`),
      el('p','company-dialog-hint',`${t('Last verified')}: ${data.observedAt?new Date(data.observedAt).toLocaleString():t('Unavailable')}`),
      el('p','company-dialog-hint',`${t('Provenance')}: ${data.provenance}`),
      el('p','company-dialog-hint',`${t('Tokens reported')}: ${data.tokensUsed??t('Unavailable')} · ${t('Minutes reported')}: ${data.minutesUsed??t('Unavailable')}`));
    const timeline=el('ol','company-observe-events');timeline.setAttribute('aria-label',t('Worker timeline'));
    for(const event of observed?.events.filter(e=>e.seat===seat).slice(0,30)??[]){timeline.append(el('li','',`${new Date(event.at).toLocaleString()} · ${t(event.kind)} (${event.source})`));}
    content.append(el('h4','',t('Worker timeline')),timeline);
    if(data.ticketId)actions.append(button('Request details',()=>detail(data.ticketId!)));
    if(employee.sessionId)actions.append(button('Open full chat',()=>{close();openWorkerChat(employee.sessionId!);},'btn btn-solid'));
  }
  function paintObservation():void {
    const panel=$('companyObservePanel');panel.replaceChildren();
    const head=el('div','company-observe-head');head.append(el('h2','',t('Worker observability')),
      button('Refresh observations',()=>void loadObservation()));panel.append(head);
    if(!observed){panel.append(el('p','company-muted',t('Observation unavailable')));return;}
    panel.append(el('p','company-muted',observed.demo?t('Synthetic example · not live worker status'):
      `${observed.seats.length} ${t('Configured seats')} · ${observed.attention} ${t('Needs CEO')}`));
    const list=el('ul','company-observe-list');list.setAttribute('aria-label',t('Observed worker states'));
    for(const row of observed.seats){const item=el('li');const label=t(row.state);item.append(button(`${display(row.seat)} · ${label} · ${row.source}`,()=>workerInspector(row.seat),'company-observe-worker'));list.append(item);}
    panel.append(list);
    // Same read-only observation feed drives the other views and this relationship
    // graph. No arrow implies a delegation or that an external worker is attested.
    const graph=el('div','company-live-graph');
    graph.setAttribute('role','list'); graph.setAttribute('aria-label',t('Worker observability'));
    for(const row of observed.seats){
      const safe=companyLiveSeatState(observed,row.seat,observed.demo);
      const request=snapshot?.requests.find(item=>item.id===row.ticketId);
      const edge=el('div','company-live-edge');
      edge.setAttribute('role','listitem'); edge.dataset.seat=row.seat;edge.dataset.state=safe.state;
      edge.append(el('strong','',display(row.seat)),el('span','', '→'),el('span','',request?.title??t('Unassigned')),
        chip(`${t(safe.state)} · ${t('Source')}: ${safe.source}`));
      graph.append(edge);
    }
    panel.append(graph);
    const feed=el('ol','company-observe-events');feed.setAttribute('aria-label',t('Worker timeline'));
    for(const event of observed.events.slice(0,8))feed.append(el('li','',`${event.seat} · ${t(event.kind)} · ${new Date(event.at).toLocaleString()}`));
    panel.append(feed);
  }
  function paintRpg():void {
    if(!snapshot||view!=='rpg'){rpgWorld?.setVisible(false);return;}
    rpgWorld??=createCompanyRpgWorld($('companyRpg'),t,undefined,undefined,openSeatAgents,
      role=>roleInspector(role as typeof COMPANY_ROLES[number]));
    const employees=companyOfficeEmployees(snapshot,observed);
    const locations=new Map(employees.map(employee=>[employee.seat,employee.location]));
    const safeRows=(observed?.seats??[]).map(row=>{
      const safe=companyLiveSeatState(observed,row.seat,snapshot!.demo);
      const ticket=snapshot!.requests.find(item=>item.id===row.ticketId && item.seat===row.seat &&
        item.execution?.runId===row.runId && item.execution?.workerId===row.workerId);
      return {...row,state:safe.state,source:safe.source,error:safe.state==='unverified',
        visualRoom:(locations.get(row.seat)==='rest'?'rest':locations.get(row.seat)==='meeting'?'meeting':undefined) as 'rest'|'meeting'|undefined,
        taskTitle:safe.state==='working'&&safe.source==='broker'?ticket?.title:null};
    });
    const active=snapshot.requests.filter(item=>item.status!=='done');
    const projects=[...new Set(active.map(row=>row.project))].map(title=>({id:title,title}));
    const assignments:Record<string,string>={};
    const seatRoles:Record<string,string>={};
    const helpersBySeat:Record<string,Array<{id:string;name:string;level:'intern'|'junior'|'mid'|'helper';state:string}>>={};
    for(const employee of employees){
      seatRoles[employee.seat]=employee.role;
      helpersBySeat[employee.seat]=helpersFor(employee.seat).map(agent=>({id:`${agent.runId}:${agent.id}`,
        name:agent.jobTitle||agent.label||agent.id,level:helperTier(agent),state:agent.state}));
      if(employee.ticket && active.some(item=>item.id===employee.ticket!.id))
        assignments[employee.seat]=employee.ticket.project;
    }
    rpgWorld.update(snapshot.company.seats,safeRows,snapshot.demo || observed?.demo===true,{
      projects,assignments,seatRoles,helpersBySeat,seatNames:Object.fromEntries(snapshot.company.seats.map(seat=>[seat,display(seat)])),
      areas:COMPANY_ROLES.map((role,index)=>({role,name:t(COMPANY_AREAS[index]!),displayName:display(role)}))
    });
    rpgWorld.setVisible(view==='rpg' && document.visibilityState!=='hidden');
  }
  async function loadObservation():Promise<void>{
    const generation=++observationGeneration;
    try{
      const result=await api.companyObserve();if(!result.ok)throw Error(result.error);
      if(generation!==observationGeneration)return;
      observed=result.data;
    }catch{if(generation!==observationGeneration)return;observed=null;}
    // Do not update only RPG; all three views must reflect the same observation.
    if(snapshot)paint();
  }
  /**
   * The CEO's review of every seat's suggested chat with its exact pair, shared by Settings and the
   * main-screen notice. Confirming still goes through the native dialog in the main process.
   */
  function chatBindingConfirmation(current:CompanySnapshot):HTMLElement{
    const confirmation=el('section','company-roles');confirmation.id='companyConfirmChatBindings';
    confirmation.append(el('h3','',t('Confirm chat links')),el('p','company-dialog-hint',
      t("Chats suggested by their title do not authorize the COO. Only the CEO's explicit confirmation establishes ownership for low-risk approvals.")));
    for(const seat of current.company.seats){
      const suggested=current.suggestedChatBindings?.[seat];
      const confirmed=current.confirmedChatBindings?.[seat];
      const status=companySeatBindingStatus(current,seat);
      const line=el('div','company-role-row');line.dataset.seat=seat;line.dataset.binding=status;
      const compacted=status==='confirmed' && suggested!.conversationId!==confirmed!.conversationId;
      line.append(el('strong','',seat),el('p','company-dialog-hint',status==='confirmed'?
        t(compacted?'Confirmed by the CEO · same compacted session':'Confirmed by the CEO'):
        t(suggested?(confirmed?'Earlier confirmation suspended; the current chat differs':'Suggestion without authorization'):
          (confirmed?'Earlier confirmation; no current chat detected':'No chat detected'))));
      if(suggested)line.append(el('p','company-dialog-hint',describeChat(suggested)));
      if(suggested&&status==='pending'){
        const row={seat,sessionId:suggested.sessionId,conversationId:suggested.conversationId};
        line.append(button('Confirm link',()=>void change({action:'confirmChatBindings',payload:{entries:[row]}})));
      }
      if(confirmed)line.append(button('Revoke link',()=>void change({action:'revokeConfirmedChatBinding',payload:{seat:seat as `marks${number}`}})));
      // Another chat titled for this seat: the CEO can link the seat to it instead, with the same native confirmation.
      const others=(current.chatCandidates?.[seat]??[]).filter(row=>row.sessionId!==suggested?.sessionId);
      if(others.length){
        const list=el('ul','company-binding-candidates');list.setAttribute('aria-label',t('Other chats for this seat'));
        for(const other of others){
          const item=el('li');item.dataset.sessionId=other.sessionId;
          item.append(el('span','company-dialog-hint',describeChat(other)),
            button('Link this chat instead',()=>void change({action:'confirmChatBindings',
              payload:{entries:[{seat,sessionId:other.sessionId,conversationId:other.conversationId}]}})));
          list.append(item);
        }
        line.append(el('p','company-dialog-hint',t('Other chats for this seat')),list);
      }
      confirmation.append(line);
    }
    const pending=companyPendingChatBindings(current);
    if(pending.length)confirmation.append(button('Confirm chat links',()=>void change({action:'confirmChatBindings',payload:{entries:pending}}),'btn btn-solid'));
    return confirmation;
  }
  function describeChat(chat:{title?:string;updatedAt?:number;sessionId:string;conversationId:string}):string{
    return t('{0} · last activity: {1} · session {2} · conversation {3}',[chat.title||t('(untitled)'),
      chat.updatedAt?new Date(chat.updatedAt).toLocaleString():t('unknown'),chat.sessionId.slice(0,8),chat.conversationId.slice(0,8)]);
  }
  function confirmChatBindings():void{
    if(!snapshot||snapshot.demo)return;
    open('Confirm chat links');
    content.append(chatBindingConfirmation(snapshot));
  }
  function bindingChip(seat:string):HTMLElement{
    const status=companySeatBindingStatus(snapshot!,seat);
    const node=chip(t(status==='confirmed'?'Link confirmed':status==='pending'?'Link to confirm':'No chat'));
    node.classList.add('company-binding-chip');node.dataset.binding=status;
    return node;
  }
  function switchView(next:'board'|'office'|'rpg'):void{view=next;try{localStorage.setItem('company:view',view);}catch{}paint();}
  function paint(): void {
    if (!snapshot) return;
    const signature=JSON.stringify([view,snapshot,observed,nativeHelpers,workerLoopDiagnostics,rescueSeatOffers,staleRescueOffers,migratedArchiveOffers]);
    if(signature===renderedSignature)return;
    renderedSignature=signature;
    $('companyTitle').textContent = snapshot.company.name;
    const mode = $('companyModeBanner'), explanation=$('companyModeExplanation'), modeActions=$('companyModeActions');
    mode.dataset.mode=snapshot.demo?'demo':'real'; explanation.replaceChildren(); modeActions.replaceChildren();
    const modeTitle=snapshot.demo?'Demonstration · sample data':'Real company · workers require broker authorization';
    const modeHelp=snapshot.demo?'Your demonstration contains sample tickets and a meeting. These are examples, never live workers.':
      'A real company has configured seats, not authenticated workers. Create a ticket and choose a seat before requesting broker authorization.';
    explanation.append(el('strong','',t(modeTitle)),el('p','',t(modeHelp)));
    const present=observed?.seats.filter(row=>row.source==='broker' && row.state==='working' && !row.error).length??0;
    if (!snapshot.demo) explanation.append(el('p','company-mode-proof',`${snapshot.company.seatCount} ${t('configured seats')} · ${present} ${t('broker-observed active workers')}`),
      el('p','company-mode-proof',t('Broker availability and worker identity must be verified on each dispatch. No worker starts merely from a seat.')));
    if(snapshot.demo) modeActions.append(button('Preserve demo and start real company',startRealDialog,'btn btn-solid'));
    else {
      modeActions.append(button('Create real ticket',newRequest,'btn btn-solid'),button('Refresh observations',()=>void loadObservation()));
      if(snapshot.demoRecovery) modeActions.append(button('Restore saved demonstration',restoreDemoDialog));
    }
    const notice=$('companyBindingNotice');notice.replaceChildren();
    const unconfirmed=companyPendingChatBindings(snapshot).length;
    notice.hidden=!unconfirmed;
    if(unconfirmed){
      const text=el('div');
      text.append(el('strong','',tn('{0} seat without a confirmed chat link — the COO does not approve its requests',
        '{0} seats without a confirmed chat link — the COO does not approve their requests',unconfirmed)),
        el('p','',t('Review each seat with its suggested chat, last activity and id, then confirm it as CEO.')));
      notice.append(text,button('Confirm chat links',confirmChatBindings,'btn btn-solid'));
    }
    const preview=document.querySelector('.company-preview');
    if(preview)preview.textContent=t(modeTitle);
    const modeIndicator=document.querySelector('.company-mode');
    if(modeIndicator)modeIndicator.textContent=t(modeTitle);
    $('companyNewRequest').textContent=t(snapshot.demo?'Preserve demo and start real company':'Create real ticket');
    $('companyBoard').hidden = view !== 'board'; $('companyOffice').hidden = view !== 'office'; $('companyRpg').hidden=view!=='rpg';
    $('companyBoardTab').classList.toggle('is-sel', view === 'board'); $('companyOfficeTab').classList.toggle('is-sel', view === 'office'); $('companyRpgTab').classList.toggle('is-sel',view==='rpg');
    $('companyBoardTab').setAttribute('aria-pressed', String(view === 'board')); $('companyOfficeTab').setAttribute('aria-pressed', String(view === 'office')); $('companyRpgTab').setAttribute('aria-pressed',String(view==='rpg'));
    const empty = snapshot.requests.length === 0; $('companyEmpty').hidden = !empty || view === 'office'; $('companyBoard').hidden ||= empty;
    const working = snapshot.requests.filter(r => r.status === 'working').length;
    const attention = snapshot.requests.filter(r => r.status === 'needs-ceo').length;
    const metrics = $('companyMetrics'); metrics.replaceChildren();
    for (const [label, number, description] of [[t('Open requests'), snapshot.requests.filter(r => r.status !== 'done').length, t('Across all projects')], [t('In progress'), working, t('Assigned to employees')], [t('Needs your decision'), attention, t('CEO attention required')], [t('Tokens recorded'), snapshot.requests.reduce((sum, r) => sum + r.tokensUsed, 0), t('Synthetic estimates in demo')]] as const) {
      const metric = el('div', 'company-metric'); metric.append(el('span', '', label), el('strong', '', fmt(number)), el('small', '', description)); metrics.append(metric);
    }
    paintBoard(); paintOffice(); paintRpg(); paintObservation();
    const ceo = $('companyCeo'); ceo.replaceChildren();
    if (!snapshot.demo && rescueSeatOffers.length) {
      const transfers = el('section', 'company-roles'); transfers.id = 'companyRescueSeatTransfers';
      transfers.append(el('h3', '', 'Resgates de Compact & Resume aguardando cadeira'),
        el('p', 'company-dialog-hint', 'Somente um clique humano e o diálogo nativo do CEO autorizam a transferência. Nenhuma permissão nova é concedida.'));
      for (const offer of rescueSeatOffers) {
        const row = el('div', 'company-role-row');
        row.append(el('strong', '', offer.principal),
          el('p', 'company-dialog-hint', offer.title),
          el('p', 'company-dialog-hint', 'A: ' + offer.sourceSessionId + ' / ' + offer.sourceConversationId),
          el('p', 'company-dialog-hint', 'B: ' + offer.destinationSessionId + ' / ' + offer.destinationConversationId),
          el('p', 'company-dialog-hint', 'Primeira resposta confirmada: ' + offer.answerMessageId));
        if (offer.action === 'pending') {
          row.append(el('p', 'company-dialog-hint', 'Restauração de A aguardando confirmação do provedor.'));
        } else {
          const title = offer.action === 'transfer' ? 'Transferir cadeira A → B' :
            offer.action === 'restore' ? 'Reabrir A para desfazer' : 'Desfazer transferência B → A';
          const action = el('button', 'btn', title);
          action.type = 'button';
          action.dataset.rescueSeatAction = offer.action;
          action.dataset.rescueToken = offer.token;
          action.dataset.rescueInput = offer.inputId;
          // No renderer handler: isolated preload accepts only event.isTrusted.
          row.append(action);
        }
        transfers.append(row);
      }
      ceo.append(transfers);
    }
    if (!snapshot.demo && staleRescueOffers.length) {
      const section = el('section', 'company-roles'); section.id = 'companyStaleRescues';
      section.append(el('h3', '', t('Unproven Compact & Resume rescues')),
        el('p', 'company-dialog-hint', t('Only your real click and native CEO confirmation can release an old rescue. B may already have received the briefing.')));
      for (const offer of staleRescueOffers) {
        const row = el('div', 'company-role-row');
        row.append(el('strong', '', offer.sourceTitle),
          el('p', 'company-dialog-hint', 'A: ' + offer.sourceSessionId + ' / ' + offer.sourceConversationId),
          el('p', 'company-dialog-hint', 'B: ' + offer.destinationTitle + ' / ' + offer.destinationSessionId +
            ' / ' + (offer.destinationConversationId ?? '—')),
          el('p', 'company-dialog-hint', t('Original outbox is unproven; the current Company binding stays on A.')),
          el('p', 'company-dialog-hint', t('Review possible duplicate work before releasing the old Compact fence.')));
        const action = el('button', 'btn', t('Close old rescue (CEO confirmation)'));
        action.type = 'button';
        action.dataset.staleRescueToken = offer.token;
        action.dataset.staleRescueInput = offer.inputId;
        action.addEventListener('stale-rescue-result', () => void refresh());
        // No renderer click handler: only the isolated preload witnesses isTrusted.
        row.append(action);
        section.append(row);
      }
      ceo.append(section);
    }

    if (!snapshot.demo && migratedArchiveOffers.length) {
      const section = el('section', 'company-roles'); section.id = 'companyMigratedArchives';
      section.append(el('h3', '', t('Archive migrated sources (CEO)')),
        el('p', 'company-dialog-hint', t('Select old chats and choose how to handle each pending source outbox message.')));
      for (const offer of migratedArchiveOffers) {
        const row = el('div', 'company-role-row'); row.dataset.migratedRow = offer.sourceSessionId;
        const heading = el('label', 'company-dialog-hint');
        const selection = document.createElement('input'); selection.type = 'checkbox';
        selection.dataset.migratedSource = offer.sourceSessionId;
        selection.disabled = offer.blockers.length > 0;
        heading.append(selection, document.createTextNode(' ' + offer.sourceTitle +
          ' · ' + fmt(offer.contextTokens) + '/' + fmt(offer.autoTokens)));
        row.append(heading,
          el('p', 'company-dialog-hint', 'A: ' + offer.sourceSessionId + ' / ' + offer.sourceConversationId),
          el('p', 'company-dialog-hint', 'B: ' + (offer.destinationTitle ?? '—') +
            ' / ' + (offer.destinationSessionId ?? '—') +
            ' · ' + (offer.firstAnswerMessageId ? t('First answer proven') : t('Migration not proven'))),
          el('p', 'company-dialog-hint', t('Workers to archive') + ': ' + offer.workers.length +
            ' · ' + offer.workers.map(worker => worker.id + ' (' + worker.state + ')').join(', ')));
        for (const problem of offer.blockers) {
          const explanation = problem.kind === 'worker'
            ? t('Worker {0} must finish and have its report acknowledged before the family can be archived.').replace('{0}', problem.workerId ?? '—')
            : problem.kind === 'outbox-uncertain'
              ? t('The source outbox has a send with an uncertain result. It cannot be moved or discarded safely.')
              : problem.kind === 'destination-missing'
                ? t('The rescued destination B is missing or belongs to another project.')
                : problem.kind === 'proof-mismatch'
                  ? t('The first-answer proof no longer matches destination B.')
                  : t('This source belongs to a worker, not to the original prime.');
          row.append(el('p', 'company-error', explanation));
        }
        for (const pending of offer.outbox) {
          const label = el('label', 'company-dialog-hint');
          label.append(document.createTextNode(t('Pending source outbox') + ': ' + pending.id +
            ' (' + pending.state + ') · ' + pending.preview + ' '));
          const choice = document.createElement('select'); choice.dataset.migratedInput = pending.id;
          for (const [name, value, permitted] of [
            [t('Keep pending'), 'keep', true],
            [t('Discard this pending message'), 'discard', pending.canDiscard],
            [t('Move this unsent message to B'), 'move', pending.canMove]
          ] as const) {
            const option = document.createElement('option'); option.textContent = name;
            option.value = value; option.disabled = !permitted; choice.append(option);
          }
          label.append(choice);
          row.append(label);
        }
        section.append(row);
      }
      const archive = el('button', 'btn', t('Archive selected chats (I confirm)'));
      archive.type = 'button'; archive.dataset.archiveMigrated = 'true';
      archive.addEventListener('migrated-archive-result', event => {
        const result = (event as CustomEvent<{ ok: boolean; error: string | null }>).detail;
        if (result?.error) window.alert(result.error === 'archive_selection_incomplete'
          ? t('Select at least one chat and choose Discard or Move for every pending message.')
          : result.error);
        void refresh();
      });
      section.append(archive);
      ceo.append(section);
    }

    if (!snapshot.demo && workerLoopDiagnostics && workerLoopDiagnostics.total > 0) {
      const alert = el('section', 'company-error');
      alert.setAttribute('role', workerLoopDiagnostics.tripped ? 'alert' : 'status');
      alert.append(el('strong', '', `${workerLoopDiagnostics.tripped} ${t('worker loop breaker(s) tripped')}`),
        el('p', '', `${workerLoopDiagnostics.total} ${t('WORKER_ENDED/tool_rejected calls recorded this app session')}`));
      for (const row of workerLoopDiagnostics.workers.filter(item => item.tripped))
        alert.append(el('p', '', `${row.workerId} · ${row.consecutive} ${t('consecutive rejected calls')} (${row.total} ${t('total')}) · ${row.conversationId}`));
      ceo.append(alert);
    }
    ceo.append(el('p','company-muted',snapshot.delegation?.mode !== 'delegated' ? t('Manual approval is active by default.') :
      `${t('Selected operations chief')}: ${snapshot.delegation.delegate} · ${snapshot.delegation.scopes.join(', ')}`));
    ceo.append(button('Operational approvals',settings,'company-ceo-action'));
    if (!snapshot.demo) ceo.append(button('Arquivar workers terminados', () => {
      if (!window.confirm('Arquivar somente workers concluídos e ociosos? Workers ativos permanecerão intactos.')) return;
      void api.archiveFinishedWorkers().then(reply => {
        if (!reply.ok) throw new Error(reply.error);
        window.alert(`${reply.data.archived} workers arquivados; ${reply.data.pending} pendentes.`);
      }).catch(error => window.alert(String(error)));
    }, 'company-ceo-action'));
    if(!snapshot.demo)ceo.append(button('Convene all workers',newMeeting,'company-ceo-action'));
    const requests = snapshot.requests.filter(r => r.status === 'needs-ceo');
    if (!requests.length) ceo.append(el('p', 'company-muted', t('All clear. Nothing needs your decision.')));
    for (const item of requests) ceo.append(button(`◉ ${item.title}  →`, () => detail(item.id), 'company-ceo-action'));
    const spent = snapshot.requests.reduce((n,r) => n+r.tokensUsed,0); ceo.append(el('p', 'company-ceo-foot', `${fmt(spent)} ${t('tokens')} · ${snapshot.company.seatCount} ${t('employee seats')}`));
    const activity = $('companyActivity'); activity.replaceChildren();
    if(observed && !observed.demo){
      const timeline=el('ol','company-observe-events');
      timeline.setAttribute('aria-label',t('Worker timeline'));
      for(const event of observed.events.slice(0,10)){
        const entry=el('li','');
        entry.textContent=`${event.seat} · ${t(event.kind)} · ${t('Source')}: ${event.source} · ${new Date(event.at).toLocaleString()}`;
        timeline.append(entry);
      }
      if(timeline.children.length)activity.append(timeline);
    }
    for (const item of snapshot.activities.slice(0, 6)) { const row = el('div', 'company-event'); row.append(el('span', 'company-event-icon', '↗'), el('div')); row.lastElementChild!.append(el('strong', '', item.actor), el('p', '', item.message)); activity.append(row); }
    if (!snapshot.activities.length) activity.append(el('p', 'company-muted', t('No activity yet.')));
  }
  async function refresh(): Promise<void> {
    const generation=++snapshotGeneration;
    try {
      const reply = await api.company({ action: 'get' }); if (!reply.ok) throw new Error(reply.error);
      if(generation!==snapshotGeneration)return;
      snapshot = reply.data;
      try { const offers=await api.companyResumeSeatOffers?.(); rescueSeatOffers=offers?.ok?offers.data:[]; }
      catch { rescueSeatOffers=[]; }
      try { const offers=await api.companyStaleRescueOffers?.(); staleRescueOffers=offers?.ok?offers.data:[]; }
      catch { staleRescueOffers=[]; }
      try { const offers=await api.companyMigratedArchiveOffers?.(); migratedArchiveOffers=offers?.ok?offers.data:[]; }
      catch { migratedArchiveOffers=[]; }
      if(generation!==snapshotGeneration)return;
      try { const swarm=await api.getSwarm();nativeHelpers=swarm.ok?swarm.data.agents:[];workerLoopDiagnostics=swarm.ok?swarm.data.workerLoopDiagnostics:undefined; }
      catch {nativeHelpers=[];workerLoopDiagnostics=undefined;}
      if(generation!==snapshotGeneration)return;
      // After an explicit CEO grant, consume trusted internal triage receipts at a normal
      // UI refresh boundary. No independent polling timer or service permission bypass.
      if (snapshot.delegation?.mode === 'delegated' && snapshot.delegation.binding &&
          snapshot.delegation.binding.expiresAt > Date.now()) {
        const synced = await api.company({ action: 'syncDelegatedTriage' });
        if(generation!==snapshotGeneration)return;
        if (synced.ok) snapshot = withChatProjection(synced.data);
      }
      ++observationGeneration;observed=null;
      paint(); await loadObservation();
    }
    catch (error) { if(generation!==snapshotGeneration)return;$('companyEmpty').hidden = false; $('companyEmpty').append(el('p', 'company-error', (error as Error).message)); }
  }
  // Habblaud-style live view, backed only by authenticated READ-ONLY main IPC.
  // A UI animation must never submit a ticket, claim completion or grant authority.
  // Hidden panels, dialogs and concurrent requests have no background polling.
  const liveTick=async():Promise<void>=>{
    const panel=document.querySelector<HTMLElement>('.company-panel');
    if(livePolling||loading||dialog.open||document.visibilityState==='hidden'||!panel?.classList.contains('is-active'))return;
    livePolling=true;
    const generation=++snapshotGeneration;
    try{
      const result=await api.company({action:'get'});
      if(!result.ok)throw Error(result.error);
      if(generation!==snapshotGeneration||!panel.classList.contains('is-active'))return;
      snapshot=result.data;
      try { const offers=await api.companyResumeSeatOffers?.(); rescueSeatOffers=offers?.ok?offers.data:[]; }
      catch { rescueSeatOffers=[]; }
      try { const offers=await api.companyStaleRescueOffers?.(); staleRescueOffers=offers?.ok?offers.data:[]; }
      catch { staleRescueOffers=[]; }
      try { const offers=await api.companyMigratedArchiveOffers?.(); migratedArchiveOffers=offers?.ok?offers.data:[]; }
      catch { migratedArchiveOffers=[]; }
      if(generation!==snapshotGeneration)return;
      try { const swarm=await api.getSwarm(); if(generation!==snapshotGeneration)return;
        nativeHelpers=swarm.ok?swarm.data.agents:[];workerLoopDiagnostics=swarm.ok?swarm.data.workerLoopDiagnostics:undefined;
      }catch{nativeHelpers=[];workerLoopDiagnostics=undefined;}
      for(const workflow of snapshot.requests.filter(row=>row.workflow &&
        row.workflow.phase!=='done'&&row.workflow.phase!=='needs-ceo').slice(0,2)){
        const next=await api.company({action:'advanceCompanyWork',payload:{id:workflow.id}});
        if(next.ok)snapshot=withChatProjection(next.data);
      }
      await loadObservation();
    }catch{
      if(generation!==snapshotGeneration)return;
      // Unknown transport or stale broker state cannot become a fictional worker.
      ++observationGeneration;observed=null;paint();
    }finally{livePolling=false;}
  };
  const companyPanel=document.querySelector<HTMLElement>('.company-panel')!;
  const visibleCompany=()=>document.visibilityState==='visible'&&companyPanel.classList.contains('is-active');
  const refreshCycle=createCompanyRefreshCycle(visibleCompany,liveTick,refreshSeconds as 10|30|60);
  const scheduleCompanyRefresh=()=>refreshCycle.arm();
  const cadence=el('div','company-refresh-cadence');
  const cadenceLabel=el('label','', 'Atualizar a cada ');
  const cadenceSelect=el('select','company-refresh-select');
  cadenceSelect.setAttribute('aria-label','Intervalo de atualização da Empresa');
  for(const seconds of allowedIntervals){const option=el('option','',`${seconds} s`);option.value=String(seconds);cadenceSelect.append(option);}
  cadenceSelect.value=String(refreshSeconds);
  cadenceSelect.addEventListener('change',()=>{
    const next=Number(cadenceSelect.value);
    if(!allowedIntervals.includes(next as 10|30|60))return;
    refreshSeconds=next;try{localStorage.setItem('company:refresh-seconds',String(next));}catch{}
    refreshCycle.configure(next as 10|30|60);
  });
  cadenceLabel.append(cadenceSelect);cadence.append(cadenceLabel,
    button('Atualizar agora',()=>refreshCycle.immediately(),'btn'));
  document.querySelector('.company-toolbar')?.append(cadence);
  api.onCompanyChanged(scheduleCompanyRefresh);
  api.onSwarmChanged(scheduleCompanyRefresh);
  api.onSessionChanged(scheduleCompanyRefresh);
  const updateVisibility=()=>{
    if(visibleCompany())scheduleCompanyRefresh();
    else refreshCycle.stop();
    rpgWorld?.setVisible(view==='rpg'&&visibleCompany());
  };
  document.addEventListener('visibilitychange',updateVisibility);
  // showTab() changes the panel's class without a document visibilitychange.
  const Observer = companyPanel.ownerDocument.defaultView?.MutationObserver;
  if (Observer) new Observer(updateVisibility).observe(companyPanel,{attributes:true,attributeFilter:['class']});
  $('companyNewRequest').addEventListener('click', newRequest);
  $('companyMeetingCreate').addEventListener('click', newMeeting);
  $('companySettings').addEventListener('click', () => { settingsOpener = $('companySettings'); settings(); });
  $('companyLoadDemo').addEventListener('click', () => void change({ action: 'demo' }));
  $('companyBoardTab').addEventListener('click', () => switchView('board'));
  $('companyOfficeTab').addEventListener('click', () => switchView('office'));
  $('companyRpgTab').addEventListener('click', () => switchView('rpg'));
  onLanguageChange(() => { renderedSignature='';if (snapshot) paint(); });
  updateVisibility();
  return { refresh };
}
