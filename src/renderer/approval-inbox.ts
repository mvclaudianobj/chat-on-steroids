import type { AppApi } from '../preload/index.js';
import type { ApprovalInboxEntry } from '../shared/approval-wait.js';
import { el, toast } from './dom.js';
import { t } from './i18n.js';

/** Central projection of the same exact approval cards used in each chat timeline. */
export function initApprovalInbox(api: AppApi, openChat: (entry: ApprovalInboxEntry) => void,
  renderSharedCard?: (sessionId: string, cardId: string) => HTMLElement,
  onCount?: (count: number) => void): () => void {
  const host = document.getElementById('approvalInboxList');
  if (!host) return () => undefined;
  let generation = 0;

  const refresh = (): void => {
    const own = ++generation;
    void (async () => {
      const reply = await api.approvalInbox();
      if (!reply.ok) { toast(t(reply.error)); throw new Error('approval-inbox-unavailable'); }
      const rows = reply.data;
      if (own !== generation || !host.isConnected) return;
      onCount?.(rows.length);
      const cards = rows.map(entry => {
        const decisionAlreadySent = entry.card.answer !== null && (entry.card.answer.outcome === null ||
          ['clicked','waiting-second-step','needs-ceo','allowed','dismissed','already_pressed']
            .includes(entry.card.answer.outcome));
        const card = el('article', 'approval-inbox-card settings-surface pane');
        const heading = el('header', 'approval-inbox-card-head');
        const title = el('h3', '', entry.card.recognized === false
          ? t('Unrecognized approval format')
          : entry.card.surfaceKind === 'data-sharing' ? t('ChatGPT data-sharing request')
            : entry.card.surfaceKind === 'second-step' ? t('Second confirmation required')
              : entry.card.suspicious ? t('Suspicious requests require a new CEO confirmation.') : t('ChatGPT approval request'));
        const state = el('p', 'approval-inbox-card-state', entry.card.actionable === false
          ? t('This chat has ended. Open it in ChatGPT to resume before deciding.')
          : entry.card.recognized === false
          ? t('Automatic approval and remembered grants are disabled.')
          : entry.card.suspicious ? t('Suspicious requests require a new CEO confirmation.')
          : entry.card.answer?.outcome === 'clicked'
            ? t('Your decision was recorded; waiting for ChatGPT confirmation. The same card will not be approved again.')
          : entry.card.answer?.outcome === 'waiting-second-step' || entry.card.answer?.outcome === 'needs-ceo'
              ? t('ChatGPT did not confirm the answer in the app. Open this chat in the browser to finish approval.')
              : entry.card.complete !== true ? t('Part of the request could not be read. Review the text shown on this card before choosing an action.')
                : t('Review this request in its originating chat.'));
        heading.append(title, state);
        const identity = el('p', 'approval-inbox-card-identity', entry.sessionId
          ? `${t('Session')}: ${entry.sessionId.slice(0, 8)} · ${t('Card')}: ${entry.card.id.slice(0, 8)}`
          : `${t('Unattributed ChatGPT conversation')} · ${t('Card')}: ${entry.card.id.slice(0, 8)}`);
        if (entry.sessionId && renderSharedCard) {
          const sessionId = entry.sessionId;
          const actions = el('div', 'approval-inbox-card-actions');
          const revealEligible = entry.card.actionable !== false && entry.card.recognized === true &&
            entry.card.complete === true && entry.card.surfaceKind === 'tool-approval' &&
            !['waiting-second-step', 'needs-ceo', 'card_changed', 'expired', 'unavailable']
              .includes(entry.card.answer?.outcome ?? '');
          if (revealEligible) {
          const openApproval = el('button', 'btn btn-quiet', () => t('Approve in browser')) as HTMLButtonElement;
          openApproval.type = 'button';
          openApproval.dataset.sessionId = sessionId;
          openApproval.dataset.cardId = entry.card.id;
          let opening = false;
          openApproval.addEventListener('click', () => void (async () => {
            if (opening) return;
            opening = true;
            openApproval.disabled = true;
            state.textContent = t('Opening in browser…');
            const reply = await api.openApprovalInBrowser({ sessionId, cardId: entry.card.id }).catch(() => null);
            if (!card.isConnected) return;
            opening = false;
            openApproval.disabled = false;
            if (reply?.ok && reply.data) state.textContent = t('Opened in browser. No approval was made.');
            else {
              const message = reply && !reply.ok
                ? reply.error
                : t('The owning browser did not confirm that it opened the conversation. No approval was made.');
              state.textContent = message;
              toast(message);
            }
          })());
          actions.append(openApproval);
          }
          card.append(heading,identity,renderSharedCard(sessionId,entry.card.id),actions);
          return card;
        }
        const words = el('div', 'approval-inbox-card-words');
        for (const [index, line] of entry.card.lines.entries())
          words.append(el(index === 1 ? 'strong' : 'div', 'approval-inbox-card-line', line));
        if (entry.card.surfaceKind === 'second-step')
          state.textContent = 'Confirmação independente: abra o ChatGPT e clique fisicamente no diálogo do provedor. Nenhuma autorização anterior será reutilizada.';
        const actions = el('div', 'approval-inbox-card-actions');
        const open = el('button', 'btn btn-quiet', () => t('Open in ChatGPT')) as HTMLButtonElement;
        open.type = 'button';
        open.addEventListener('click', () => openChat(entry));
        const choices:[string,string,string][]=[
          ['deny','Deny','approval-deny'],['allow-once','Allow once','is-primary'],
          ['chat','Approve all in this chat','approval-option'],
          ['project','Remember in this project','approval-option'],
          ['four-hours','For 4 hours','approval-option'],
          ['until-restart','Approve this action until app restart','approval-option'],
          ['global-until-restart','Approve all requests until app restart','approval-option approval-option-caution']
        ];
        for(const [choice,label,className] of choices){
          const button=el('button',`btn btn-solid ${className}`,()=>t(label)) as HTMLButtonElement;
          button.type='button';button.dataset.approvalChoice=choice;button.dataset.cardId=entry.card.id;
          if(entry.sessionId)button.dataset.sessionId=entry.sessionId;
          else button.dataset.conversationId=entry.conversationId;
          button.disabled=entry.card.actionable===false||decisionAlreadySent||
            choice!=='deny'&&(!entry.card.allow||entry.card.allowEnabled===false||entry.card.surfaceKind==='second-step');
          actions.append(button);
        }
        card.addEventListener('ceo-held-pending',event=>{
          const detail=(event as CustomEvent<{cardId:string}>).detail;
          if(detail?.cardId===entry.card.id)state.textContent=t('Sending your answer to ChatGPT…');
        });
        card.addEventListener('ceo-held-result',event=>{
          const result=(event as CustomEvent<{ok:boolean;cardId:string;error?:string|null}>).detail;
          if(result?.cardId!==entry.card.id)return;
          state.textContent=result.ok?t('Your decision was recorded; waiting for ChatGPT confirmation.'):
            t('Could not confirm this approval. Nothing was authorized.');
          refresh();
        });
        actions.append(open);
        if (entry.card.recognized === false) {
          const reread = el('button', 'btn btn-quiet', () => t('Try reading again')) as HTMLButtonElement;
          reread.type = 'button';
          reread.disabled = entry.card.actionable === false;
          reread.addEventListener('click', () => void (async () => {
            reread.disabled = true;
            state.textContent = t('Reading again…');
            const result = entry.sessionId
              ? await api.rereadApprovalCard(entry.sessionId, entry.card.id).catch(() => null)
              : await api.rereadUnattributedApprovalCard(entry.conversationId, entry.card.id).catch(() => null);
            if (!result?.ok || result.data.state !== 'updated')
              state.textContent = t('Still unable to read the complete request: {0}. Last attempt: {1}.', [
                t('Request text remains incomplete'), new Date(result?.ok ? result.data.attemptedAt : Date.now()).toLocaleTimeString()
              ]);
            refresh();
          })());
          actions.append(reread);
        }
        card.append(heading, identity, words, actions);
        return card;
      });
      host.replaceChildren(...cards);
      if (!cards.length) host.append(el('p', 'empty', () => t('No pending ChatGPT approvals.')));
    })().catch(() => {
      if (own === generation && host.isConnected)
        host.replaceChildren(el('p', 'empty', () => t('Could not load pending ChatGPT approvals.')));
    });
  };

  api.onSessionChanged(refresh);
  window.addEventListener('focus', refresh);
  refresh();
  return refresh;
}
