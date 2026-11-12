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
import { RESUME_SEAT_NATIVE_PROOF } from './resume-seat-transfer-proof.js';
import { logInfo, logWarn } from './logger.js';
import { mainText } from './main-texts.js';
import {
  verifiedResumeSeatTransfer, requestResumeSeatTransferRestore, prepareResumeSeatTransferUndo, finishResumeSeatTransferUndo,
  reconcileResumeNewChatFallback, type ResumeSeatTransferOffer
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

export function registerResumeSeatTransferIpc(getWindow: () => BrowserWindow | null): void {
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
