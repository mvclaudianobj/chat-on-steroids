import { afterEach, describe, expect, it } from 'vitest';
import { observedSlotForTabPolicy, visibleConversationsForSlot
} from '../src/main/slot-browser-custody.js';
import { installSlotRoutingBackend, resetSlotRoutingForTests } from '../src/main/slot-routing.js';
import type { ChatSlot } from '../src/shared/slots.js';

describe('slot browser tab custody', () => {
  afterEach(() => resetSlotRoutingForTests());

  it('never lets a slot use another slot browser to retire an app-owned chat', () => {
    installSlotRoutingBackend({
      getSlotConfig: slot => ({ slot, enabled: true, label: 'Slot ' + slot, browser: 'chrome',
        tabsToKeepOpen: 6, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 6 }),
      slotOfSession: async () => null,
      connection: (slot: ChatSlot) => slot < 3 ? {
        slot, state: 'connected', browserId: slot === 1 ? 'browser-for-one' : 'browser-for-two',
        seenAt: Date.now()
      } : { slot, state: 'disconnected', browserId: null, seenAt: null }
    });
    const rows = [
      { conversationId: 'chat-one', slot: 1 as const },
      { conversationId: 'chat-two', slot: 2 as const },
      { conversationId: 'chat-three', slot: 3 as const },
      { conversationId: 'ceo-personal', slot: null },
    ];
    const visible = new Set(['chat-one', 'chat-two', 'chat-three', 'ceo-personal']);
    expect(visibleConversationsForSlot(rows, visible, observedSlotForTabPolicy('browser-for-one')))
      .toEqual(new Set(['chat-one']));
    expect(visibleConversationsForSlot(rows, visible, observedSlotForTabPolicy('browser-for-two')))
      .toEqual(new Set(['chat-two']));
    expect(visibleConversationsForSlot(rows, visible, observedSlotForTabPolicy('unproven')))
      .toEqual(new Set());
  });

  it('refuses conflicting ownership of the same chat rather than using row order', () => {
    const visible = new Set(['shared']);
    const rows = [{ conversationId: 'shared', slot: 1 as const },
      { conversationId: 'shared', slot: 2 as const }];
    expect(visibleConversationsForSlot(rows, visible, 1)).toEqual(new Set());
    expect(visibleConversationsForSlot([...rows].reverse(), visible, 2)).toEqual(new Set());
  });

  it('keeps sessions without a durable slot in the legacy slot 1 only', () => {
    const rows = [{ conversationId: 'legacy' }];
    expect(visibleConversationsForSlot(rows, new Set(['legacy']), 1)).toEqual(new Set(['legacy']));
    expect(visibleConversationsForSlot(rows, new Set(['legacy']), 2)).toEqual(new Set());
  });

  it('keeps a committed Compact & Resume source under its session slot for tab retirement', () => {
    const retiredSource = 'source-chat';
    const destination = 'resumed-chat';
    const rows = [{ conversationId: destination, slot: 2 as const,
      committedResumeHandoffBySource: { [retiredSource]: { to: destination, handoffId: 'handoff-1' } } }];
    const visible = new Set([retiredSource, destination]);
    const retired = new Set([retiredSource]);

    expect(visibleConversationsForSlot(rows, visible, 2, retired)).toEqual(new Set([retiredSource, destination]));
    expect(visibleConversationsForSlot(rows, visible, 1, retired)).toEqual(new Set());
    expect(visibleConversationsForSlot(rows, visible, 2)).toEqual(new Set([destination]));
  });

  it('fails closed when a historical source has conflicting slot owners', () => {
    const source = 'source-chat';
    const retired = new Set([source]);
    const rows = [
      { conversationId: 'resumed-one', slot: 1 as const, committedResumeHandoffBySource: { [source]: {} } },
      { conversationId: 'resumed-two', slot: 2 as const, committedResumeHandoffBySource: { [source]: {} } },
    ];
    expect(visibleConversationsForSlot(rows, new Set([source]), 1, retired)).toEqual(new Set());
    expect(visibleConversationsForSlot(rows, new Set([source]), 2, retired)).toEqual(new Set());
  });
});
