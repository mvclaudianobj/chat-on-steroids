/** Independent proof that a native approval names the actual MCP tool request.
 * Only admitted HTTP tools/call ingress and its matching top-level MCP dispatch
 * can populate this process-local ledger. Neither React props nor card text can.
 * A single request id with multiple/different calls is ambiguous forever. */
import type { ChatSlot } from '../shared/slots.js';
import type { SurfaceId } from './mcp/surfaces.js';
import { literalApprovalCommand } from './approval-command-prefix.js';
import { createHash } from 'node:crypto';
import { suspiciousApprovalActionReasons, type SuspiciousApprovalReason } from './approval-suspicious.js';
import { requestCorrelation } from './session/correlation.js';
import type { ApprovalCardFacts } from './approval-wait.js';
import type { ProjectApprovalScope } from './approval-project-grants.js';

type Surface = Extract<SurfaceId, 'core' | 'plugins'>;
interface Receipt {
  requestId: string;
  surface: Surface; slot: ChatSlot; profileId: string | null;
  tool: string; action: string; argumentsHash: string; commandHash: string; risks: string[]; at: number; dispatched: boolean; handlerRan: boolean; completed: boolean;
}
const receipts = new Map<string, Receipt | null>();
const workflowCalls = new Map<string, Set<string>>();
const MAX = 2048;
const TTL = 5 * 60_000;
const REQUEST = /^[a-zA-Z0-9:_-]{8,100}$/;
const NAME = /^[a-z][a-z0-9_.-]{0,79}$/;

/** Stable digest of ALL execution-relevant arguments. Reject exotic values,
 * prototype tricks, cycles and oversized payloads instead of dropping fields.
 * No plaintext argv or secret is retained by this ledger. */
function completeArgumentsHash(args: unknown): string | null {
  try {
    const visited = new Set<object>();
    const canonical = (value: unknown, depth: number): unknown => {
      if (depth > 20) throw Error('depth');
      if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (!value || typeof value !== 'object' || visited.has(value)) throw Error('non-json');
      visited.add(value);
      if (Array.isArray(value)) return value.map(item => canonical(item,depth+1));
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
        throw Error('prototype');
      const record = value as Record<string,unknown>;
      const sorted: Record<string,unknown> = Object.create(null);
      for (const key of Object.keys(record).sort()) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw Error('key');
        sorted[key] = canonical(record[key],depth+1);
      }
      return sorted;
    };
    const serialized=JSON.stringify(canonical(args,0));
    if (!serialized || serialized.length > 32_000) return null;
    return createHash('sha256').update(serialized).digest('hex');
  } catch { return null; }
}

/** Derivation from actual MCP arguments, not the descriptive approval card. */
function actualAction(tool: string, args: unknown): string | null {
  if (!['exec_command', 'command_exec', 'remote_exec'].includes(tool) ||
      !args || typeof args !== 'object' || Array.isArray(args)) return null;
  const fields = args as Record<string, unknown>;
  // The scope has no trusted workdir/host/target identifier. Those arguments
  // materially change the operation and cannot be silently generalized by a
  // command-prefix grant. Wait for a more specific native identity instead.
  if (Object.keys(fields).some(key => !['cmd','command','yield_time_ms','max_output_tokens'].includes(key)))
    return null;
  const commands = [fields.cmd, fields.command].filter(value => value !== undefined);
  if (commands.length !== 1) return null;
  const command = literalApprovalCommand(commands[0]);
  if (!command) return null;
  const words = /^([a-z][a-z0-9_.-]{0,38})(?:\s+([a-z][a-z0-9_.-]{0,38}))?/i.exec(command);
  const action = words ? `${words[1]}${words[2] ? `-${words[2]}` : ''}`.toLowerCase() : '';
  return NAME.test(action) ? action : null;
}
function clean(now = Date.now()): void {
  for (const [key, value] of receipts) if (value && now - value.at > TTL) receipts.delete(key);
  while (receipts.size > MAX) receipts.delete(receipts.keys().next().value!);
  // Keep ambiguous workflows tombstoned while live; bounded eviction means a
  // missing tombstone cannot authorize anything without a fresh native join.
  while (workflowCalls.size > MAX) workflowCalls.delete(workflowCalls.keys().next().value!);
}
/** Called only from validated, admitted HTTP `tools/call` ingress. */
export function noteApprovalMcpIngress(requestId: string | null, invocationId: unknown,
  surface: SurfaceId, slot: ChatSlot, profileId: string | null, tool: unknown, args: unknown): void {
  if (!requestId || !REQUEST.test(requestId) || typeof invocationId !== 'string' ||
      !REQUEST.test(invocationId) || (surface !== 'core' && surface !== 'plugins')) return;
  clean();
  // x-request-id is a workflow key, NOT a unique tool invocation. Refuse
  // every call in a workflow as soon as a second invocation is observed.
  const associated = workflowCalls.get(requestId) ?? new Set<string>();
  associated.add(invocationId);
  workflowCalls.set(requestId,associated);
  if (associated.size !== 1) {
    for (const key of associated) receipts.set(key,null);
    return;
  }
  if (receipts.has(invocationId)) { receipts.set(invocationId, null); return; }
  const name = typeof tool === 'string' && NAME.test(tool) ? tool : '';
  const action = actualAction(name, args);
  const argumentsHash = completeArgumentsHash(args);
  if (!action || !argumentsHash) { receipts.set(invocationId, null); return; }
  const original = args && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>).cmd ?? (args as Record<string, unknown>).command : null;
  const command = literalApprovalCommand(original);
  if (!command) { receipts.set(invocationId,null); return; }
  const commandHash = createHash('sha256').update(command).digest('hex');
  const risks = command ? suspiciousApprovalActionReasons(command) : [];
  receipts.set(invocationId, {requestId,surface,slot,profileId,tool:name,action,argumentsHash,commandHash,risks,
    at:Date.now(),dispatched:false,handlerRan:false,completed:false});
}
/** Called only inside the real MCP registrar/kernel, never from page arguments. */
export function noteApprovalMcpDispatch(requestId: string | null, surface: SurfaceId,
  tool: string, args: unknown, profileId: string | null): void {
  if (!requestId) return;
  const ids = workflowCalls.get(requestId);
  if (!ids || ids.size !== 1) return;
  const id = [...ids][0]!;
  const held = receipts.get(id);
  if (!held || held.completed) return;
  if (held.dispatched || held.surface !== surface || held.tool !== tool ||
      held.action !== actualAction(tool,args) || held.profileId !== profileId ||
      held.argumentsHash !== completeArgumentsHash(args)) {
    receipts.set(id,null); return;
  }
  held.dispatched = true;
}
/** Mark eligible only at actual handler entry, AFTER the last authorization
 * and native slot checks (no await may intervene). */
export function noteApprovalMcpHandlerRan(requestId: string | null): void {
  if (!requestId) return;
  const ids = workflowCalls.get(requestId);
  if (!ids || ids.size !== 1) return;
  const held = receipts.get([...ids][0]!);
  if (held?.dispatched && !held.completed) held.handlerRan = true;
}
/** A refused/revoked invocation is never grant evidence. */
export function invalidateApprovalMcpDispatch(requestId: string | null): void {
  if (!requestId) return;
  for (const id of workflowCalls.get(requestId) ?? []) receipts.set(id,null);
}
/** Once dispatch completes, a later card cannot claim its old evidence. */
export function finishApprovalMcpDispatch(requestId: string | null): void {
  if (!requestId) return;
  for (const id of workflowCalls.get(requestId) ?? []) {
    const held = receipts.get(id);
    if (held) held.completed = true;
  }
}

export type ApprovalMcpProofReason = 'matched' | 'native-proof-missing' | 'native-tool-mismatch';
/** Exact native approval id must equal the distinct MCP JSON-RPC invocation
 * identifier. A workflow HTTP x-request-id by itself is never sufficient. */
export interface ApprovalMcpProof { reason: ApprovalMcpProofReason; risks: SuspiciousApprovalReason[] }
export function approvalMcpProof(scope: ProjectApprovalScope, card: ApprovalCardFacts,
  sessionId: string, conversationId: string, slot: ChatSlot): ApprovalMcpProof {
  const denied = (reason: Exclude<ApprovalMcpProofReason, 'matched'>): ApprovalMcpProof => ({reason,risks:[]});
  const id = card.nativeRequestId;
  if (!id || !REQUEST.test(id)) return denied('native-proof-missing');
  const held = receipts.get(id);
  if (!held || !held.dispatched || !held.handlerRan || held.completed || Date.now() - held.at > TTL ||
      held.slot !== slot || workflowCalls.get(held.requestId)?.size !== 1)
    return denied('native-proof-missing');
  const owner = requestCorrelation(held.requestId);
  if (!owner || owner.requestId !== held.requestId || owner.sessionId !== sessionId ||
      owner.conversationId !== conversationId || owner.providerSessionAnchor)
    return denied('native-proof-missing');
  const permittedFamily = held.surface === 'core' ? /^chat-marks-core(?:-[a-z0-9_.-]+)?$/
    : /^chat-marks-plugins(?:-[a-z0-9_.-]+)?$/;
  if ((scope.setupProfileId !== undefined && held.profileId !== scope.setupProfileId) ||
      !permittedFamily.test(scope.connector) || scope.tool !== held.tool ||
      scope.action !== held.action) return denied('native-tool-mismatch');
  const allegedCommand = literalApprovalCommand(card.structuredTool?.command);
  if (!allegedCommand || createHash('sha256').update(allegedCommand).digest('hex') !== held.commandHash)
    return denied('native-tool-mismatch');
  // The full arguments are authenticated by the admitted MCP request, even if
  // the provider clipped its display card. Saved grants must cover these risks.
  return {reason:'matched',risks:[...held.risks] as SuspiciousApprovalReason[]};
}
export function approvalMcpProofReason(scope: ProjectApprovalScope, card: ApprovalCardFacts,
  sessionId: string, conversationId: string, slot: ChatSlot): ApprovalMcpProofReason {
  return approvalMcpProof(scope,card,sessionId,conversationId,slot).reason;
}

/** Server lifecycle fence. No receipt survives endpoint restart or drain. */
/** Revoke only one MCP owner when a dedicated secondary listener is restarted.
 * Slot 1's live approval evidence must survive a Slot 2/3 transport lifecycle. */
export function revokeApprovalMcpProofs(slot?: ChatSlot): void {
  if (slot === undefined) { receipts.clear(); workflowCalls.clear(); return; }
  const removed = new Set<string>();
  for (const [invocationId, receipt] of receipts) {
    if (receipt?.slot !== slot) continue;
    receipts.delete(invocationId);
    removed.add(invocationId);
  }
  if (!removed.size) return;
  for (const [requestId, invocations] of workflowCalls) {
    for (const invocationId of removed) invocations.delete(invocationId);
    if (!invocations.size) workflowCalls.delete(requestId);
  }
}
export function resetApprovalMcpProofForTests(): void { revokeApprovalMcpProofs(); }
