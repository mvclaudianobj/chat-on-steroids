/**
 * CEO-only rescue seat movement. This is deliberately NOT an AppApi action:
 * the isolated preload witnesses a real click, main displays a native confirmation
 * with the exact A/B pair, and the Company store requires a private proof.
 */
import { dialog, type BrowserWindow } from 'electron';
import { z } from 'zod';
import { registerMarkspanelProtectedIpc, requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { getCompany, mutateCompany } from './company-store.js';
import { getSession } from './session/store.js';
import { cooHostApprover } from './company-coo-approval.js';
import { RESUME_SEAT_NATIVE_PROOF, STALE_RESCUE_NATIVE_PROOF, ANSWERED_RESCUE_DISCARD_NATIVE_PROOF, MIGRATED_ARCHIVE_NATIVE_PROOF } from './resume-seat-transfer-proof.js';
import { logInfo, logWarn } from './logger.js';
import { mainText } from './main-texts.js';
import { authorizeMigratedArchiveSelection, archiveMigratedSources, type MigratedArchiveSelection } from './migrated-archive.js';
import {
  verifiedResumeSeatTransfer, requestResumeSeatTransferRestore, prepareResumeSeatTransferUndo, finishResumeSeatTransferUndo,
  reconcileResumeNewChatFallback, listStaleUnprovenRescueOffers,
  closeStaleUnprovenRescue, discardAnsweredResumeNewChatRescue,
  resumeNewChatRescueInfo, type ResumeNewChatRescueInfo, type ResumeSeatTransferOffer
} from './resume-newchat-fallback.js';

const requestSchema = z.object({
  token: z.string().min(8).max(128),
  inputId: z.string().uuid(),
  action: z.enum(['transfer', 'restore', 'undo'])
}).strict();

const bindings = (company: Awaited<ReturnType<typeof getCompany>>) => JSON.stringify({
  chatBindings: company.chatBindings, confirmedChatBindings: company.confirmedChatBindings
});

const sameOffer = (a: ResumeSeatTransferOffer, b: ResumeSeatTransferOffer) =>
  a.token === b.token && a.inputId === b.inputId && a.principal === b.principal &&
  JSON.stringify(a.principals) === JSON.stringify(b.principals) &&
  a.sourceSessionId === b.sourceSessionId && a.sourceConversationId === b.sourceConversationId &&
  a.destinationSessionId === b.destinationSessionId &&
  a.destinationConversationId === b.destinationConversationId &&
  a.answerMessageId === b.answerMessageId && a.action === b.action &&
  a.stage === b.stage;

/** Identical firstAnswer/Company CAS contract as the standalone CEO transfer;
 * a migrated archive may reuse it only after its own trusted click/dialog. */
export async function transferRescueSeatForMigratedArchive(token: string, inputId: string,
  assertAuthorized: () => void, proof: symbol): Promise<void> {
  if (proof !== MIGRATED_ARCHIVE_NATIVE_PROOF) throw new Error('Apenas o CEO pode transferir esta cadeira');
  assertAuthorized();
  const before = await verifiedResumeSeatTransfer(token, inputId);
  if (!before || before.action !== 'transfer')
    throw new Error('Prova ou estado da cadeira A→B não autoriza a transferência');
  const company = await getCompany();
  const originalBindings = bindings(company);
  if (company.demo) throw new Error('Empresa demonstrativa não pode transferir cadeira');
  const after = await verifiedResumeSeatTransfer(token, inputId);
  assertAuthorized();
  if (!after || !sameOffer(before, after) || bindings(await getCompany()) !== originalBindings)
    throw new Error('Par A/B, primeira resposta ou vínculo mudou');
  await cooHostApprover().revoke('CEO archived migrated chat and transferred existing seat');
  assertAuthorized();
  await mutateCompany('resumeFallbackSeatTransfer', {
    nativeProof: RESUME_SEAT_NATIVE_PROOF, operation: 'transfer',
    token: before.token, inputId: before.inputId, principal: before.principal,
    principals: before.principals,
    sourceSessionId: before.sourceSessionId, sourceConversationId: before.sourceConversationId,
    destinationSessionId: before.destinationSessionId,
    destinationConversationId: before.destinationConversationId,
    answerMessageId: before.answerMessageId, expectedCompany: originalBindings
  }, assertAuthorized);
  logInfo('CEO transferiu cadeira no arquivo migrado: ' + before.sourceSessionId + ' -> ' +
    before.destinationSessionId + ', primeira resposta ' + before.answerMessageId);
}

export function registerResumeSeatTransferIpc(getWindow: () => BrowserWindow | null): void {
  /** Independent real-click channel. A single native dialog confirms the
   * complete checked batch, including every outbox disposition and the exact
   * firstAnswer/Company-seat transfer. The ordinary AppApi cannot call it. */
  registerMarkspanelProtectedIpc('marksCompany:archiveMigratedTrustedClick', async (event, raw: unknown) => {
    const window = getWindow();
    const authorized = () => {
      requireMarkspanelAccess();
      if (!window || window.isDestroyed() || getWindow() !== window ||
          event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
        throw new Error('Somente a janela principal do CEO pode solicitar este arquivo');
    };
    try {
      authorized();
      const request = z.object({ items: z.array(z.object({
        sourceSessionId: z.string().uuid(),
        outbox: z.array(z.object({
          id: z.string().uuid(), action: z.enum(['discard', 'move'])
        }).strict()).max(64)
      }).strict()).min(1).max(16) }).strict().parse(raw);
      const selected: MigratedArchiveSelection[] = request.items;
      const before = await authorizeMigratedArchiveSelection(selected, MIGRATED_ARCHIVE_NATIVE_PROOF);
      authorized();
      const company = await getCompany();
      const companyBindings = bindings(company);
      if (company.demo) throw new Error('Empresa demonstrativa não pode arquivar');
      const summary = before.offers.map(offer => {
        const choice = selected.find(row => row.sourceSessionId === offer.sourceSessionId)!;
        const inputs = offer.outbox.map(row => {
          const decision = choice.outbox.find(entry => entry.id === row.id);
          return '  ' + row.id + ' (' + row.state + '): ' +
            (decision?.action === 'move' ? mainText('Move this unsent message to B') :
              mainText('Discard this pending message')) + ' · ' + row.preview;
        });
        return [
          `${mainText('Source chat A')}: ${offer.sourceTitle} · ${offer.sourceSessionId} · ${offer.sourceConversationId}`,
          `${mainText('Estimated context')}: ${offer.contextTokens} / ${offer.autoTokens}`,
          `${mainText('Rescue chat B')}: ${offer.destinationTitle ?? '—'} · ${offer.destinationSessionId ?? '—'} · ${offer.destinationConversationId ?? '—'}`,
          `${mainText('First answer proof')}: ${offer.firstAnswerMessageId ?? mainText('Unproven migration: B may already have the briefing')}`,
          `${mainText('Existing Company bindings')}: ${offer.principals.join(', ') || '—'}`,
          `${mainText('Workers to archive')}: ${offer.workers.length} — ${offer.workers.map(worker =>
            worker.id + '=' + worker.state + (worker.completedReportAckedAt ? '/ACK' : '/sem ACK')).join(', ') || '—'}`,
          `${mainText('Pending source outbox')}: ${inputs.length}`,
          ...inputs
        ].join('\n');
      }).join('\n\n');
      const dialogResult = await dialog.showMessageBox(window!, {
        type: 'warning', title: mainText('Archive migrated sources (CEO)'),
        message: mainText('Archive only the selected completed source chats and idle workers?'),
        detail: summary + '\n\n' +
          mainText('Archive uses the normal worker-family transaction, preserves history and 30-day retention. B is never resent. Unproven migrations risk duplicate work.'),
        buttons: [mainText('Keep rescue blocked'), mainText('Archive selected chats (I confirm)')],
        defaultId: 0, cancelId: 0, noLink: true
      });
      authorized();
      if (dialogResult.response !== 1) return { ok: false, error: 'CEO cancelou o arquivo' };
      const after = await authorizeMigratedArchiveSelection(selected, MIGRATED_ARCHIVE_NATIVE_PROOF);
      authorized();
      if (JSON.stringify(after.offers) !== JSON.stringify(before.offers) ||
          bindings(await getCompany()) !== companyBindings)
        throw new Error('Origem/destino, workers, fila ou vínculo mudaram durante a confirmação');
      const results = await archiveMigratedSources(before.offers, selected,
        MIGRATED_ARCHIVE_NATIVE_PROOF, authorized);
      return { ok: results.every(item => item.archived), data: results,
        error: results.filter(item => !item.archived).map(item =>
          item.sourceSessionId + ': ' + item.error).join('; ') || undefined };
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 400) : 'Arquivo bloqueado';
      logWarn('CEO archive migrated recusado: ' + detail);
      return { ok: false, error: detail };
    }
  });
  // Independent preload isTrusted listener + exact main-window identity +
  // native CEO consent. Never present in AppApi, MCP or company mutations.
  registerMarkspanelProtectedIpc('marksCompany:staleRescueTrustedClick', async (event, raw: unknown) => {
    const window = getWindow();
    const authorized = () => {
      requireMarkspanelAccess();
      if (!window || window.isDestroyed() || getWindow() !== window ||
          event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
        throw new Error('Janela do CEO não confirmada');
    };
    try {
      authorized();
      const request = z.object({
        token: z.string().min(8).max(128), inputId: z.string().uuid()
      }).strict().parse(raw);
      const before = (await listStaleUnprovenRescueOffers()).find(row =>
        row.token === request.token && row.inputId === request.inputId);
      authorized();
      if (!before) throw new Error('Este resgate mudou, foi respondido ou ainda não é elegível');
      const company = await getCompany();
      const bindingSnapshot = bindings(company);
      authorized();
      const decision = await dialog.showMessageBox(window!, {
        type: 'warning', title: mainText('Chat Marks — close unproven rescue (CEO)'),
        message: mainText('Close this old rescue without proof that B answered?'),
        detail: [
          `${mainText('Source chat A')}: ${before.sourceTitle} / ${before.sourceSessionId} / ${before.sourceConversationId}`,
          `${mainText('Rescue chat B')}: ${before.destinationTitle} / ${before.destinationSessionId} / ${before.destinationConversationId ?? mainText('unknown')}`,
          `${mainText('Ticket')}: ${before.token}`,
          `${mainText('Rescue state')}: ${before.stage}; ${mainText('Outbox state')}: ${before.outboxState}`,
          `${mainText('Company binding remains on A')}: ${before.principals.join(', ') || '—'}`,
          mainText('B may have received the briefing even without a recorded answer. Closing this rescue can cause duplicate work after a new Compact & Resume.'),
          mainText('B and its history remain; the old rescue will not send again. No seat is moved or permission granted.')
        ].join('\n'),
        buttons: [mainText('Keep rescue blocked'), mainText('Close unproven rescue (I accept the risk)')],
        defaultId: 0, cancelId: 0, noLink: true
      });
      authorized();
      if (decision.response !== 1) return { ok: false, error: 'CEO cancelou' };
      const after = (await listStaleUnprovenRescueOffers()).find(row =>
        row.token === request.token && row.inputId === request.inputId);
      authorized();
      if (!after || JSON.stringify(after) !== JSON.stringify(before) ||
          bindings(await getCompany()) !== bindingSnapshot)
        throw new Error('O par A/B, a resposta ou o vínculo mudou durante a confirmação');
      const closed = await closeStaleUnprovenRescue(request.token, request.inputId,
        before, STALE_RESCUE_NATIVE_PROOF);
      authorized();
      if (!closed) throw new Error('Resgate sem prova não foi encerrado; revise o estado de A e B');
      logInfo('CEO confirmou término sem prova do resgate ' + before.token.slice(0, 12) +
        ' com cadeira preservada em ' + before.sourceSessionId);
      return { ok: true, data: { closed: true } };
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 250) : 'Falha não identificada';
      logWarn('CEO stale rescue recusado: ' + detail);
      return { ok: false, error: detail };
    }
  });
  // A distinct trusted-click channel for an answered fallback whose B was
  // archived and whose original A conversation is durably retired. This does
  // not touch either chat, the outbox, or Company bindings.
  registerMarkspanelProtectedIpc('marksCompany:answeredRescueDiscardTrustedClick', async (event, raw: unknown) => {
    const window = getWindow();
    const authorized = () => {
      requireMarkspanelAccess();
      if (!window || window.isDestroyed() || getWindow() !== window ||
          event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
        throw new Error('Janela do CEO não confirmada');
    };
    try {
      authorized();
      const request = z.object({ sourceSessionId: z.string().min(8).max(64) }).strict().parse(raw);
      const before = await resumeNewChatRescueInfo(request.sourceSessionId);
      authorized();
      if (!before?.canDiscard) throw new Error('O resgate respondido mudou ou não está elegível para descarte');
      const decision = await dialog.showMessageBox(window!, {
        type: 'warning', title: mainText('Chat Marks — discard answered rescue (CEO)'),
        message: mainText('Stop blocking Compact & Resume for this source chat?'),
        detail: [
          `${mainText('Source chat A')}: ${request.sourceSessionId} / ${before.sourceConversationId}`,
          `${mainText('Answered rescue chat B')}: ${before.title} / ${before.destinationSessionId} / ${before.destinationConversationId}`,
          mainText('B already has a durable first-answer receipt and is archived. A\'s original conversation is durably retired.'),
          mainText('This only closes the old rescue fence. B and its complete history remain archived; no message is sent, no chat is deleted, and no Company seat or permission is moved.'),
          mainText('A later Compact & Resume may create a new continuation from A\'s current conversation.')
        ].join('\n'),
        buttons: [mainText('Keep pending'), mainText('Discard rescue (CEO confirms)')],
        defaultId: 0, cancelId: 0, noLink: true
      });
      authorized();
      if (decision.response !== 1) return { ok: false, error: 'CEO cancelou' };
      const after = await resumeNewChatRescueInfo(request.sourceSessionId);
      authorized();
      if (!after?.canDiscard || JSON.stringify(after) !== JSON.stringify(before))
        throw new Error('O estado A/B mudou durante a confirmação');
      const discarded = await discardAnsweredResumeNewChatRescue(request.sourceSessionId,
        before as ResumeNewChatRescueInfo, ANSWERED_RESCUE_DISCARD_NATIVE_PROOF);
      authorized();
      if (!discarded) throw new Error('O resgate não foi descartado; atualize o estado e tente novamente');
      logInfo(`CEO descartou fence do rescue respondido: A ${request.sourceSessionId}, B ${before.destinationSessionId}; histórico e vínculos preservados`);
      return { ok: true, data: { discarded: true } };
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 250) : 'Falha não identificada';
      logWarn('CEO answered rescue discard recusado: ' + detail);
      if (window && !window.isDestroyed() && getWindow() === window) {
        await dialog.showMessageBox(window, { type: 'warning',
          title: mainText('Chat Marks — rescue discard declined'),
          message: mainText('Could not discard the answered rescue.'), detail,
          buttons: [mainText('OK')], defaultId: 0, cancelId: 0, noLink: true }).catch(() => undefined);
      }
      return { ok: false, error: detail };
    }
  });
  // No ordinary IPC/API/MCP/agent route to this channel; only preload's trusted-click
  // listener invokes it. The native dialog verifies the human decision independently.
  registerMarkspanelProtectedIpc('marksCompany:rescueSeatTrustedClick', async (event, raw: unknown) => {
    const window = getWindow();
    const assertAuthorized = () => {
      requireMarkspanelAccess();
      if (!window || window.isDestroyed() || getWindow() !== window ||
          event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
        throw new Error('Janela autorizada foi alterada; transferência recusada');
    };
    try {
      assertAuthorized();
      const request = requestSchema.parse(raw);
      const before = await verifiedResumeSeatTransfer(request.token, request.inputId);
      assertAuthorized();
      if (!before || before.action !== request.action)
        throw new Error('Resgate ou prova da primeira resposta alterados; atualize a Empresa');
      const company = await getCompany();
      assertAuthorized();
      const originalBindings = bindings(company);
      const originalSource = await getSession(before.sourceSessionId);
      const originalDestination = await getSession(before.destinationSessionId);
      assertAuthorized();
      if (company.demo || !originalSource || !originalDestination ||
          originalSource.conversationId !== before.sourceConversationId ||
          originalDestination.conversationId !== before.destinationConversationId)
        throw new Error('Par A/B não está mais íntegro');
      const verb = request.action === 'transfer' ? 'Transferir cadeira para B' :
        request.action === 'restore' ? 'Reabrir A para desfazer a transferência' : 'Desfazer transferência para A';
      const result = await dialog.showMessageBox(window!, {
        type: 'warning', title: mainText('Chat Marks — CEO confirmation'),
        message: verb + ' para ' + before.principal + '?',
        detail: 'Cadeira/papel: ' + before.principal +
          '\nChat A: ' + originalSource.title + '\nSessão A: ' + before.sourceSessionId +
          '\nConversa A: ' + before.sourceConversationId +
          '\nChat B: ' + originalDestination.title + '\nSessão B: ' + before.destinationSessionId +
          '\nConversa B: ' + before.destinationConversationId +
          '\nPrimeira resposta provada: ' + before.answerMessageId +
          '\nTicket: ' + before.token +
          '\n\nA autorização mantém os grants existentes; nenhuma permissão nova será concedida.',
        buttons: [mainText('Cancel'), mainText('Confirm as CEO')], defaultId: 0, cancelId: 0, noLink: true
      });
      assertAuthorized();
      if (result.response !== 1) return { ok: false, error: 'Operação cancelada pelo CEO' };
      const after = await verifiedResumeSeatTransfer(request.token, request.inputId);
      assertAuthorized();
      if (!after || !sameOffer(before, after) || bindings(await getCompany()) !== originalBindings)
        throw new Error('Par A/B, resposta ou vínculo mudaram durante a confirmação');
      assertAuthorized();

      if (request.action === 'restore') {
        if (!await requestResumeSeatTransferRestore(request.token, request.inputId))
          throw new Error('A restauração do chat A já não está disponível');
        logInfo('CEO solicitou reversão do arquivo antes de desfazer vínculo do resgate ' + before.token);
        return { ok: true, data: { pendingRestore: true } };
      }
      await cooHostApprover().revoke('CEO changed Company rescue seat binding');
      assertAuthorized();
      if (request.action === 'undo' &&
          !await prepareResumeSeatTransferUndo(request.token, request.inputId, RESUME_SEAT_NATIVE_PROOF))
        throw new Error('Desfazer transferência já não está disponível');
      assertAuthorized();
      await mutateCompany('resumeFallbackSeatTransfer', {
        nativeProof: RESUME_SEAT_NATIVE_PROOF, operation: request.action,
        token: before.token, inputId: before.inputId, principal: before.principal,
        principals: before.principals,
        sourceSessionId: before.sourceSessionId, sourceConversationId: before.sourceConversationId,
        destinationSessionId: before.destinationSessionId,
        destinationConversationId: before.destinationConversationId,
        answerMessageId: before.answerMessageId, expectedCompany: originalBindings
      }, assertAuthorized);
      logInfo('CEO transferiu vínculo do resgate ' + before.token + ' (' + before.principal + '): ' +
        (request.action === 'transfer' ? before.sourceSessionId + ' -> ' + before.destinationSessionId :
          before.destinationSessionId + ' -> ' + before.sourceSessionId) + ', primeira resposta ' + before.answerMessageId);
      // The Company binding already committed. A failed after-commit observer
      // must not tell the CEO nothing happened or offer a second transfer.
      let reconciliationPending = false;
      try {
        if (request.action === 'undo')
          reconciliationPending = !await finishResumeSeatTransferUndo(request.token, request.inputId);
        else await reconcileResumeNewChatFallback(before.destinationSessionId, before.destinationConversationId);
      } catch (error) {
        reconciliationPending = true;
        logWarn('CEO rescue seat transfer committed; recovery reconciliation pending: ' + String(error));
      }
      return { ok: true, data: { pendingRestore: false, reconciliationPending } };
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 240) : 'Falha não identificada';
      logWarn('CEO rescue seat transfer recusada: ' + detail);
      if (window && !window.isDestroyed() && getWindow() === window) {
        await dialog.showMessageBox(window, {
          type: 'warning', title: mainText('Chat Marks — transfer declined'),
          message: mainText('Could not transfer the seat.'),
          detail, buttons: [mainText('OK')], defaultId: 0, cancelId: 0, noLink: true
        }).catch(() => undefined);
      }
      return { ok: false, error: detail };
    }
  });
}
