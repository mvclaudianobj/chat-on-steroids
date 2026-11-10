/**
 * CEO-owned maximum-risk vocabulary over the original card words. The page
 * provides a separate completeness bit before clipping its visual excerpt.
 * This is a veto for both the COO and Blanket paths, never an execution grant.
 */
export type PracticalRiskReason = 'card_truncated' | 'secrets' | 'disaster' | null;

const SECRETS = /(?:\b(?:password|passwd|passphrase|credential|credentials|token|secret|api[_ -]?key|private[_ -]?key)\b|(?:^|[\s/"'\\])(?:\.env(?:\.[\w-]+)?|\.ssh|\.aws|\.npmrc|\.netrc|id_rsa|id_ed25519)(?=$|[\s/"'\\]))/i;
const DESTRUCTIVE = /(?:\b(?:rm|rmdir|shred|mkfs|wipefs|pkill|killall|systemctl|shutdown|reboot|poweroff)\b|\bdd\s+(?:if|of)=|\bsudo\b|\bsu\s+-|\bchmod\s+-R\b|\bchown\s+-R\b|\bgit\s+(?:reset\s+--hard|clean\s+-|push\b[^\n]*--force)|\bdocker\s+(?:(?:container\s+)?rm|(?:system\s+)?prune)\b|\b(?:apt|apt-get|dnf|yum|pacman)\s+(?:remove|purge|autoremove)\b|\b(?:curl|wget)\b[^\n]*\|\s*(?:sh|bash)\b|\b(?:ssh|scp|rsync)\b|\b(?:eval|exec)\s*\(|\$\(|\b(?:bash|sh)\s+-c\b)/i;

export function practicalRisk(raw: string, complete: boolean): PracticalRiskReason {
  if (!complete || !raw || raw.length > 16_000) return 'card_truncated';
  const normalized = raw.normalize('NFKC').replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, '');
  if (SECRETS.test(normalized)) return 'secrets';
  if (DESTRUCTIVE.test(normalized)) return 'disaster';
  return null;
}
