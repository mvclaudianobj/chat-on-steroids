import { describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ session: { id: 'session-a', conversationId: 'chat-a' },
  company: { demo: false, confirmedChatBindings: {} as Record<string, unknown>,
    chatBindings: {} as Record<string, string>, company: { roles: ['marks-cto','marks-coo'] } } }));
vi.mock('../src/main/session/store.js', () => ({ getSession: async () => ({...state.session}) }));
vi.mock('../src/main/company-store.js', () => ({ getCompany: async () => state.company,
  companyAuthoritySnapshot: () => ({ snapshot: state.company, revision: 1 }) }));
import { brainAgentForChat, brainAgentKind, assertBrainAgentOwner } from '../src/main/brain/agent-identity.js';

describe('Brain agent identity', () => {
  it('refuses titles and unmatched or revoked bindings, including changed provider chat ids', async () => {
    state.company.confirmedChatBindings = {};
    state.company.chatBindings = {};
    expect(await brainAgentForChat('session-a','chat-a')).toBeNull();
    state.company.confirmedChatBindings = { marks1: { sessionId: 'session-a', conversationId: 'chat-old', confirmedBy: 'ceo' } };
    expect(await brainAgentForChat('session-a','chat-a')).toBeNull();
    state.company.confirmedChatBindings = { marks1: { sessionId: 'session-a', conversationId: 'chat-a', confirmedBy: 'ceo' } };
    expect(await brainAgentForChat('session-a','chat-a')).toBe('marks1');
    expect(() => assertBrainAgentOwner('marks1','session-a','chat-a')).not.toThrow();
    state.company.chatBindings = { 'marks-cto': 'session-a' };
    expect(await brainAgentForChat('session-a','chat-a')).toBeNull();
    expect(() => assertBrainAgentOwner('marks1','session-a','chat-a')).toThrow(/ownership/);
    state.company.chatBindings = {};
    expect(await brainAgentForChat('session-a','chat-other')).toBeNull();
    state.company.confirmedChatBindings = {};
    expect(() => assertBrainAgentOwner('marks1','session-a','chat-a')).toThrow(/ownership/);
    state.company.demo = true;
    expect(await brainAgentForChat('session-a','chat-a')).toBeNull();
    state.company.demo = false;
  });
  it('recognizes only the CEO-selected role session and bounded category tags', async () => {
    state.company.confirmedChatBindings = {};
    state.company.chatBindings = { 'marks-cto': 'session-a' };
    expect(await brainAgentForChat('session-a','chat-a')).toBe('marks-cto');
    expect(brainAgentKind(['sha'])).toBe('sha');
    expect(brainAgentKind(['other'])).toBe('decision');
  });
});
