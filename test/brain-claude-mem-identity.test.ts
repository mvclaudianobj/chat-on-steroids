import { describe, expect, it } from 'vitest';
import { isChatGptBrowserConversationId, sameClaudeMemSessionIdentity } from '../src/main/brain/claude-mem-identity.js';

describe('claude-mem session identity fence', () => {
  const before = { id: 'session-a', conversationId: 'conversation-a', slot: 1 as const, slotAuthorityEpoch: 'epoch-a' };
  it('accepts the same session, conversation, slot and authority epoch', () => {
    expect(sameClaudeMemSessionIdentity(before, { ...before })).toBe(true);
  });
  it.each([
    { ...before, id: 'session-b' },
    { ...before, conversationId: 'conversation-b' },
    { ...before, slot: 2 as const },
    { ...before, slotAuthorityEpoch: 'epoch-b' },
    null
  ])('rejects a changed recall owner', changed => {
    expect(sameClaudeMemSessionIdentity(before, changed)).toBe(false);
  });

  it('accepts ChatGPT web conversation UUIDs and rejects API chat ids', () => {
    expect(isChatGptBrowserConversationId('6ad6ccc7-ac28-83e9-a19c-e5c8a45c8bac')).toBe(true);
    expect(isChatGptBrowserConversationId('cosapi-0f8b3c1e-1111-4222-8333-444455556666')).toBe(false);
    expect(isChatGptBrowserConversationId('not-a-conversation')).toBe(false);
  });
});
