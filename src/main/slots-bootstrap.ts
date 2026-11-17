/** Install the durable session owner and live browser observer before bridge recovery. */
import { getConfig } from './config.js';
import { installBridgeSlotRouting, observedExternalSlotConnection } from './bridge.js';
import { createSession, getSession, slotOfSession } from './session/store.js';

export function installProductionSlotRouting(): void {
  installBridgeSlotRouting({
    getSlotConfig: slot => getConfig().ui.slots?.[slot] ?? null,
    slotOfSession,
    // Bridge substitutes its native-worker proof for built-in browser slots.
    // Only the original external browser (slot 1) has a compatible observer.
    connection: observedExternalSlotConnection,
    async prepareRescueDestinationSlot(sourceId, destinationId, slot) {
      const source = await getSession(sourceId);
      if (!source || (source.slot ?? 1) !== slot || source.archivedAt) return false;
      const existing = await getSession(destinationId);
      if (existing) return (existing.slot ?? 1) === slot &&
        existing.origin?.kind === 'desktop' && existing.origin.fromSessionId === sourceId &&
        !existing.conversationId;
      const created = await createSession({
        reservedId: destinationId, slot,
        origin: { kind: 'desktop', fromSessionId: sourceId, agentId: null, task: '' }
      });
      return (created.slot ?? 1) === slot && created.origin?.fromSessionId === sourceId;
    }
  });
}
