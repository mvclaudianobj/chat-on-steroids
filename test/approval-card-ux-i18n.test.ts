import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const keys = [
  'Deny', 'Allow once', 'Allow (I confirm)', 'Open original ChatGPT chat', 'Open in ChatGPT',
  'Try reading again',
  'Reading again…',
  'This ChatGPT tab is not open. Open in ChatGPT to read the request.',
  'The approval card changed while reading. Nothing was authorized. Last attempt: {0}.',
  'The ChatGPT tab did not respond to the new reading. Last attempt: {0}.',
  'ChatGPT disabled Allow',
  'Native approval identity is unavailable',
  'Request text remains incomplete',
  'Part of this request could not be read. Open ChatGPT to inspect the full request before allowing.',
  'Part of the request could not be read. Open ChatGPT to inspect everything; Allow requires your native CEO confirmation.',
  'Still unable to read the complete request: {0}. Last attempt: {1}.',
  'Approval request content could not be read completely. Allow is disabled; open ChatGPT or try reading again.',
  'Native approval identity is unavailable. Allow is disabled; open ChatGPT or try reading again.',
  'ChatGPT disabled Allow for this request. Open ChatGPT to review the reason.',
  'ChatGPT disabled Allow for this plugin request, and its content could not be read completely. Open ChatGPT to review the reason or try reading again.',
  'Approve all in this chat', 'Until this task ends', 'For 4 hours',
  'For the confirmed Company seat (4 hours)',
  '4 hours, including after restart (confirm)',
  'Always allow this exact command in this repository',
  'Approval confirmation expired. Nothing was authorized; review the card and try again.',
  'Confirmation cancelled. No card was authorized.',
  'This approval is already being confirmed.',
  'Could not confirm this approval. Nothing was authorized.',
  'Unrecognized approval format',
  'Unrecognized approval format. No authorization was sent.',
  'Unrecognized raw text (read-only): {0}',
  'The extension reported an approval but did not send the card details.',
  'Open ChatGPT and try reading again.',
  'No approval was authorized. Open the originating ChatGPT conversation to inspect it.',
  'ChatGPT data-sharing request',
  'Second confirmation required',
  'ChatGPT approval request',
  'Automatic approval and remembered grants are disabled.',
  'Review every field in the shared-data section. This request cannot be approved automatically.',
  'Review this request in its originating chat.',
  'Unattributed ChatGPT conversation',
  'No pending ChatGPT approvals.',
  'Could not load pending ChatGPT approvals.'
];
const languages=['de','es','fr','ja','ko','pt-BR','pt-PT','ru','tr','vi','zh-CN','zh-TW'];

it('covers every approval action and fail-closed reason in all twelve UI locales', () => {
  for (const lang of languages) {
    const catalog=JSON.parse(readFileSync(new URL(`../src/renderer/locales/${lang}.json`,import.meta.url),'utf8')) as Record<string,string>;
    for (const key of keys) {
      expect(catalog[key], `${lang}: ${key}`).toBeTruthy();
      expect(catalog[key], `${lang}: ${key}`).not.toBe(key);
    }
  }
});

it('uses informal German with du and Plugin, not connector, for the combined approval refusal', () => {
  const german = JSON.parse(readFileSync(new URL('../src/renderer/locales/de.json', import.meta.url), 'utf8')) as Record<string, string>;
  const message = german['ChatGPT disabled Allow for this plugin request, and its content could not be read completely. Open ChatGPT to review the reason or try reading again.'];
  expect(message).toMatch(/\bdu\b/);
  expect(message).toMatch(/Plugin/);
  expect(message).not.toMatch(/connector|Konnektor|Connector/i);
});

it('uses informal German with du for the unreadable approval placeholder', () => {
  const german = JSON.parse(readFileSync(new URL('../src/renderer/locales/de.json', import.meta.url), 'utf8')) as Record<string, string>;
  expect(german['Open ChatGPT and try reading again.']).toContain('Öffne');
  expect(german['The extension reported an approval but did not send the card details.']).toMatch(/\bhat\b/);
});

it('approval actions are styled as controls with keyboard focus and theme tokens', () => {
  const css=readFileSync(new URL('../src/renderer/styles.css',import.meta.url),'utf8');
  expect(css).toContain('.approval-card .approval-option-caution');
  expect(css).toContain('.approval-card .approval-deny');
  expect(css).toMatch(/\.approval-card :is\(\.approval-card-actions, \.approval-card-blanket\) button:focus-visible/);
  expect(css).toMatch(/\.approval-card :is\(\.approval-card-actions, \.approval-card-blanket\) \.btn/);
  expect(css).toContain('background: var(--sunk)');
  expect(css).toContain('outline: 3px solid var(--accent)');
});
