/**
 * CEO-only consent veto. This module never approves an operation: it classifies
 * untrusted, page-observed tool requests before any app-owned Allow is minted.
 * Built-in rules cannot be disabled by discretionary Company policy.
 */
import { companyAuthoritySnapshot } from './company-store.js';

export type SuspiciousApprovalReason = 'destructive' | 'remote_execution' | 'external_host' |
  'secrets' | 'permissions' | 'publication' | 'outside_workspace' | 'ceo_term';

const FIXED: readonly [SuspiciousApprovalReason, RegExp][] = [
  // Include JSON/string boundaries: API and CLI actions are often serialized
  // as {"cmd":"rm -rf ..."}, where a whitespace-only boundary misses rm.
  ['destructive', /(?:^|[\s;|&"'=:\[({])(?:rm\s+(?:(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive)|(?:--force\s+--recursive|--recursive\s+--force))|shred\b|mkfs\b|wipefs\b|git\b[^\r\n]{0,240}\b(?:reset\s+--hard|clean\s+-[a-z]*f)|docker\s+(?:system\s+prune|rm\b))/i],
  ['remote_execution', /(?:\b(?:curl|wget)\b[^\n]{0,500}\|\s*(?:(?:\/usr)?\/bin\/)?(?:sh|bash|zsh)\b|\b(?:curl|wget)\b[^\n]{0,500}\|\s*sudo\b|\b(?:bash|sh)\s+-c\s+.{0,60}\b(?:curl|wget)\b)/i],
  // Separate -r and -f flags are just as destructive as -rf, in either order.
  ['destructive', /(?:^|[\s;|&"'=:\[({])rm\s+(?:(?:-[a-z]*r[a-z]*|--recursive)\s+(?:-[a-z]*f[a-z]*|--force)|(?:-[a-z]*f[a-z]*|--force)\s+(?:-[a-z]*r[a-z]*|--recursive))(?:\s|$)/i],
  ['external_host', /(?:\b(?:ssh|scp|sftp|rsync)\b\s+(?!-{1,2}(?:help|version)\b)|\b(?:ssh|scp|sftp|rsync)\b.{0,100}\b(?:outside|externo|external|remote host)\b)/i],
  // A local file uploaded to an HTTP endpoint requires the CEO's own review.
  ['external_host', /(?:\bcurl\b[^\n]{0,500}(?:--data(?:-binary)?\s+@|--upload-file\s+|-T\s+)[^\n]{0,500}https?:\/\/|\bwget\b[^\n]{0,500}--post-file(?:=|\s+)[^\n]{0,500}https?:\/\/)/i],
  ['secrets', /(?:\b(?:vault|cofre|secrets?|segredos?|tokens?|passwords?|senhas?|credentials?|credenciais|private[_ -]?keys?|api[_ -]?keys?)\b|(?:^|[\s/"'=:([{])(?:\.env(?:\.[\w-]+)?|\.ssh|\.aws|\.npmrc|\.netrc|id_rsa|id_ed25519)(?=$|[\s/"'}\],]))/i],
  ['permissions', /\b(?:chmod|chown|setfacl|sudo|doas|pkexec|disable\s+(?:sandbox|permissions?|security)|desativar\s+(?:sandbox|permiss(?:a|ã)o)|sandbox\s+(?:off|disable)|--dangerously-skip-permissions|--sandbox\s+danger-full-access)\b/i],
  ['publication', /\b(?:git\b[^\r\n]{0,240}\b(?:push\b|tag\b|remote\s+set-url\b)|--force(?:-with-lease)?\b|force\s+push\b|publish\b|deploy\b)/i],
  ['outside_workspace', /(?:\b(?:outside|fora\s+d[oa]|outside\s+(?:the\s+)?(?:project|workspace|worktree)|external\s+(?:project|directory|folder))\s+(?:approved\s+)?(?:project|workspace|worktree|directory|folder|pasta)?\b|(?:^|\s)(?:\.\.\/|\.\.\\)[^\s]+)/i]
];

/** Collect every distinct risk, in the stable order of the existing rules. */
export function suspiciousApprovalReasons(text: string, extraTerms: readonly string[] = []): SuspiciousApprovalReason[] {
  const safe = text.normalize('NFKC').replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, '');
  // Oversized requests cannot be classified reliably and must not be auto-approved.
  if (safe.length > 16_000) return ['outside_workspace'];
  const found = new Set<SuspiciousApprovalReason>();
  for (const [reason, rule] of FIXED) if (rule.test(safe)) found.add(reason);
  const folded = safe.toLocaleLowerCase('en-US');
  for (const term of extraTerms) {
    const needle = term.trim().toLocaleLowerCase('en-US');
    if (needle.length >= 2 && needle.length <= 80 && folded.includes(needle)) found.add('ceo_term');
  }
  return [...found];
}

/** Keep the historic first-reason API for existing consent veto consumers. */
export function suspiciousApprovalReason(text: string, extraTerms: readonly string[] = []): SuspiciousApprovalReason | null {
  return suspiciousApprovalReasons(text, extraTerms)[0] ?? null;
}

/** Shared authority for native cards and CLI/API actions, including the CEO's current risk terms. */
export function suspiciousApprovalAction(text: string): SuspiciousApprovalReason | null {
  const terms = companyAuthoritySnapshot()?.snapshot.cooHostApproval.riskTerms ?? [];
  return suspiciousApprovalReason(text, terms);
}

export function suspiciousApprovalActionReasons(text: string): SuspiciousApprovalReason[] {
  const terms = companyAuthoritySnapshot()?.snapshot.cooHostApproval.riskTerms ?? [];
  return suspiciousApprovalReasons(text, terms);
}

export interface SuspiciousCardInput { lines: readonly string[]; raw?: string; complete?: boolean }
export function suspiciousApprovalCardReasons(card: SuspiciousCardInput): SuspiciousApprovalReason[] {
  // Neither the visible nor the raw representation may hide a second category.
  return [...new Set([
    ...suspiciousApprovalActionReasons(card.lines.join('\n')),
    ...suspiciousApprovalActionReasons(card.raw ?? '')
  ])];
}
export function suspiciousApprovalCard(card: SuspiciousCardInput): SuspiciousApprovalReason | null {
  return suspiciousApprovalCardReasons(card)[0] ?? null;
}
