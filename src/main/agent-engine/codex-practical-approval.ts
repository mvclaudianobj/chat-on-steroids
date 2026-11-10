/** A deliberately narrow first phase of CLI auto-parity: every request is bound
 * to the original engine payload and an already authorized workspace. This is
 * a per-request acceptance, never a new persistent Codex exec policy. */
import path from 'node:path';
import { practicalRisk } from '../approval-practical-risk.js';
import { approvalCommandPrefix, literalApprovalCommand } from '../approval-command-prefix.js';
import type { CodexApprovalBinding } from './codex-protocol.js';

export function codexRoutineApproval(binding: CodexApprovalBinding, writableRoots: readonly string[]): boolean {
  if (binding.method !== 'item/commandExecution/requestApproval') return false;
  const { command, cwd } = binding.action;
  if (!literalApprovalCommand(command) || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return false;
  if (!writableRoots.some(root => {
    if (!path.isAbsolute(root) || !root.trim()) return false;
    const relative = path.relative(path.resolve(root), path.resolve(cwd));
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  })) return false;
  const raw = JSON.stringify({ ...binding.action, command: literalApprovalCommand(command) });
  if (raw.length > 16_000 || practicalRisk(raw, true) || practicalRisk(binding.summary, true)) return false;
  // Anything with a shell operator, variable interpolation or an unknown
  // executable remains CEO-reviewed until its full effects can be proved.
  return approvalCommandPrefix(command) !== null;
}

/**
 * A human may remember only one narrowly recognised command family for this app
 * session. Never use a free-form shell prefix: every later request must itself
 * pass the full native-action and maximum-risk checks before the grant applies.
 */
export function codexSessionCommandPrefix(binding: CodexApprovalBinding, writableRoots: readonly string[]): string | null {
  if (!codexRoutineApproval(binding, writableRoots)) return null;
  return approvalCommandPrefix(binding.action.command);
}

/** State only reasons evidenced by this exact native request. */
export function codexApprovalWhy(binding: CodexApprovalBinding, writableRoots: readonly string[], allowNetwork: boolean): string {
  if (binding.method === 'item/commandExecution/requestApproval') {
    const cwd = binding.action.cwd;
    if (typeof cwd === 'string' && path.isAbsolute(cwd) && !writableRoots.some(root => {
      const relative = path.relative(path.resolve(root), path.resolve(cwd));
      return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    })) return 'Pediu porque: execução fora das pastas graváveis autorizadas';
    const command = binding.action.command;
    if (!allowNetwork && typeof command === 'string' &&
        /\b(?:curl|wget|ssh|scp|git\s+(?:fetch|pull|push)|npm\s+(?:ci|install))\b/i.test(command))
      return 'Pediu porque: rede desativada neste chat';
  }
  return 'Pediu porque: o Codex exigiu aprovação para esta ação';
}
