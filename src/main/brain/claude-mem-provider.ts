/** Explicit claude-mem observer routing. Secrets are read from the main-process vault only. */
import { useVault, putVault } from '../marks-vault.js';
import type { ClaudeMemObserverProvider, ClaudeMemObserverSettings } from '../../shared/brain.js';

const EXTERNAL = ['gemini', 'openrouter', 'anthropic'] as const satisfies readonly ClaudeMemObserverProvider[];
const ORIGIN: Record<(typeof EXTERNAL)[number], string> = {
  gemini: 'https://generativelanguage.googleapis.com',
  openrouter: 'https://openrouter.ai',
  anthropic: 'https://api.anthropic.com'
};
const SECRET: Record<(typeof EXTERNAL)[number], string> = {
  gemini: 'brain.claude-mem.gemini',
  openrouter: 'brain.claude-mem.openrouter',
  anthropic: 'brain.claude-mem.anthropic'
};
const HEADER: Record<(typeof EXTERNAL)[number], string> = {
  gemini: 'x-goog-api-key', openrouter: 'Authorization', anthropic: 'x-api-key'
};
const TOKEN = /^[^\s\u0000-\u001f\u007f]{8,16384}$/;

export function isExternalClaudeMemObserver(provider: ClaudeMemObserverProvider): provider is (typeof EXTERNAL)[number] {
  return (EXTERNAL as readonly string[]).includes(provider);
}

export function assertClaudeMemObserverAllowed(settings: ClaudeMemObserverSettings): void {
  if (settings.provider === 'chatmarks') return;
  if (!isExternalClaudeMemObserver(settings.provider) || settings.consentFor !== settings.provider)
    throw new Error('Explicit consent for the selected external observer is required');
}

export async function storeClaudeMemObserverKey(provider: ClaudeMemObserverProvider, raw: string, password: string): Promise<void> {
  if (!isExternalClaudeMemObserver(provider)) throw new Error('Chat Marks observer does not use an external key');
  const value = raw.trim().replace(/^Bearer\s+/i, '');
  if (!TOKEN.test(value)) throw new Error('Invalid provider key');
  await putVault({ name: SECRET[provider], value, origin: ORIGIN[provider], header: HEADER[provider] }, password);
}

/** Returns a key only to the worker launcher, and only while provider consent is exact. */
export async function claudeMemObserverKey(settings: ClaudeMemObserverSettings): Promise<string | null> {
  assertClaudeMemObserverAllowed(settings);
  const provider = settings.provider;
  if (provider === 'chatmarks') return null;
  let key: string | null = null;
  try {
    await useVault(SECRET[provider], async entry => {
      if (entry.origin === ORIGIN[provider] && entry.header === HEADER[provider]) key = entry.value;
      return '';
    });
  } catch { return null; }
  return key && TOKEN.test(key) ? key : null;
}

export async function claudeMemObserverHasKey(settings: ClaudeMemObserverSettings): Promise<boolean> {
  const provider = settings.provider;
  if (provider === 'chatmarks' || !isExternalClaudeMemObserver(provider) || settings.consentFor !== provider) return false;
  try {
    return (await useVault(SECRET[provider], async entry => entry.origin === ORIGIN[provider] &&
      entry.header === HEADER[provider] && TOKEN.test(entry.value) ? 'yes' : '')) === 'yes';
  } catch { return false; }
}

/** Strict child environment contract for the pinned claude-mem 16.1.3 worker. */
export function claudeMemObserverEnvironment(settings: ClaudeMemObserverSettings, key: string | null): NodeJS.ProcessEnv {
  assertClaudeMemObserverAllowed(settings);
  if (settings.provider === 'chatmarks' ? key !== null : !key || !TOKEN.test(key))
    throw new Error(settings.provider === 'chatmarks' ? 'Chat Marks observer cannot receive an external key' : 'The selected observer key is not available in the protected vault');
  // The pinned worker never receives third-party credentials. Every provider call goes through
  // the app-owned loopback adapter, which filters data and bounds transport/response handling.
  return { CLAUDE_MEM_PROVIDER: 'openai-compatible', CLAUDE_MEM_OPENAI_COMPAT_MODEL: 'chatmarks' };
}
