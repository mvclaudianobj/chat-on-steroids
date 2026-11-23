import type { AppApi } from '../preload/index.js';
import type { ProjectApprovalView } from '../main/approval-project-grants.js';
import type { GlobalUntilRestartApproval } from '../main/approval-project-grants.js';
import { onLanguageChange, t } from './i18n.js';

/** Revocation-only Settings surface. It cannot create or widen a grant. */
type GrantUiApi = Pick<AppApi,'projectApprovalGrants'|'revokeProjectApproval'> &
  Partial<Pick<AppApi,'globalUntilRestartApproval'|'revokeGlobalUntilRestartApproval'>>;
export function initProjectApprovalGrantsUi(api: GrantUiApi):
  {refresh: () => Promise<void>} {
  const host = document.getElementById('projectApprovalGrantsList')!;
  let last: ProjectApprovalView[] = [];
  let global: GlobalUntilRestartApproval | null = null;
  let generation = 0;
  // Keep a failed revocation visible across redraws/language changes. It is
  // not success until the main process confirms both durable writes.
  const revokeErrors = new Set<string>();
  const revoking = new Set<string>();
  // A successful revocation must never be resurrected by a stale list reply.
  const confirmedRevoked = new Set<string>();
  const confirmedGlobalRevoked = new Set<string>();
  const make = (tag: string, className = '', value = ''): HTMLElement => {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = value;
    return node;
  };
  function render(): void {
    if (!last.length && !global) {
      host.replaceChildren(make('p','empty',t('No saved project approvals.')));
      return;
    }
    const entries = last.map(grant => {
      const card = make('section','settings-surface approval-grant-row');
      const title = make('strong','',`${grant.connector} · ${grant.tool} / ${grant.action}`);
      const scope = make('p','hint',grant.scopeType === 'until-restart'
        ? t('Until app restart · exact action · slot/profile scoped')
        : `${t('Project')}: ${grant.projectId.slice(0,8)} · ${t('Agent / seat')}: ${grant.agent}`);
      const risk = make('p','hint',grant.suspiciousCategories.length
        ? `${t('Suspicious categories included')}: ${grant.suspiciousCategories.join(', ')}`
        : t('Suspicious requests require a new CEO confirmation.'));
      const lastUsed = grant.lastUsedAt === null ? t('Never used')
        : new Date(grant.lastUsedAt).toLocaleString();
      const stats = make('p','hint',`${t('Last use')}: ${lastUsed} · ${t('Use count')}: ${grant.uses}`);
      const revoke = make('button','btn',t(revokeErrors.has(grant.id) ? 'Try again' : 'Revoke')) as HTMLButtonElement;
      revoke.type = 'button';
      revoke.disabled = revoking.has(grant.id);
      const error = make('p','approval-grant-error',t('Could not save this revocation. Check storage and try again; it may not survive a restart.'));
      error.setAttribute('role','alert');
      error.hidden = !revokeErrors.has(grant.id);
      revoke.addEventListener('click', () => {
        if (revoking.has(grant.id) || confirmedRevoked.has(grant.id)) return;
        revoking.add(grant.id);
        // Invalidate list requests started before this action. A late response
        // must not replace the native CEO's revocation result.
        generation++;
        revoke.disabled = true;
        const failed = (): void => {
          revoking.delete(grant.id);
          generation++;
          revokeErrors.add(grant.id);
          render();
        };
        void api.revokeProjectApproval(grant.id).then(reply => {
          if (!reply.ok || reply.data !== true) {
            failed();
            return;
          }
          revoking.delete(grant.id);
          confirmedRevoked.add(grant.id);
          generation++;
          revokeErrors.delete(grant.id);
          last = last.filter(row => row.id !== grant.id);
          render();
        }).catch(failed);
      });
      card.append(title,scope,risk,stats,revoke,error);
      return card;
    });
    if(global){
      const grant=global;
      const card=make('section','settings-surface approval-grant-row');
      const title=make('strong','',t('Global approval until app restart'));
      const scope=make('p','hint',t('All chats and actions, including suspicious and critical requests. Cleared when the app restarts.'));
      const stats=make('p','hint',`${t('Last use')}: ${grant.lastUsedAt===null?t('Never used'):new Date(grant.lastUsedAt).toLocaleString()} · ${t('Use count')}: ${grant.uses}`);
      const revoke=make('button','btn',t(revokeErrors.has(grant.id)?'Try again':'Revoke')) as HTMLButtonElement;
      revoke.type='button';revoke.disabled=revoking.has(grant.id);
      const error=make('p','approval-grant-error',t('Could not revoke global approval.'));
      error.setAttribute('role','alert');error.hidden=!revokeErrors.has(grant.id);
      revoke.addEventListener('click',()=>{
        if(revoking.has(grant.id)||confirmedGlobalRevoked.has(grant.id))return;
        revoking.add(grant.id);generation++;revoke.disabled=true;
        const failed=():void=>{revoking.delete(grant.id);generation++;revokeErrors.add(grant.id);render();};
        if(!api.revokeGlobalUntilRestartApproval){failed();return;}
        void api.revokeGlobalUntilRestartApproval(grant.id).then(reply=>{
          if(!reply.ok||reply.data!==true){failed();return;}
          revoking.delete(grant.id);confirmedGlobalRevoked.add(grant.id);generation++;
          revokeErrors.delete(grant.id);global=null;render();
        }).catch(failed);
      });
      card.append(title,scope,stats,revoke,error);entries.unshift(card);
    }
    host.replaceChildren(...entries);
  }
  async function refresh(): Promise<void> {
    const now = ++generation;
    const [response,globalResponse] = await Promise.all([
      api.projectApprovalGrants().catch(() => null),
      (api.globalUntilRestartApproval?.() ?? Promise.resolve({ok:true as const,data:null})).catch(() => null)
    ]);
    if (now !== generation) return;
    if (!response?.ok || !Array.isArray(response.data) || !globalResponse?.ok) {
      if (last.length && revokeErrors.size) { render(); return; }
      host.replaceChildren(make('p','empty',t('Could not load saved project approvals.')));
      return;
    }
    last = response.data.filter(row => !confirmedRevoked.has(row.id));
    global = globalResponse.data && !confirmedGlobalRevoked.has(globalResponse.data.id) ? globalResponse.data : null;
    for (const id of revokeErrors) if (!last.some(grant => grant.id === id)) revokeErrors.delete(id);
    render();
  }
  document.addEventListener('chatmarks:tab-shown',event => {
    if ((event as CustomEvent<string>).detail === 'approvals') void refresh();
  });
  document.addEventListener('chatmarks:approval-grant-changed',() => void refresh());
  onLanguageChange(render);
  return {refresh};
}
