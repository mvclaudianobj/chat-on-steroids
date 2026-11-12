/** Local-only company prototype. It does not control agents or publish memories. */
import { z } from 'zod';

export const COMPANY_ROLES = ['marks-coo', 'marks-cto', 'marks-cio', 'marks-cpo', 'marks-cko', 'marks-cqo', 'marks-cco'] as const;
export const COMPANY_STATES = ['inbox', 'assigned', 'working', 'review', 'needs-ceo', 'done'] as const;
export const COMPANY_AREAS = ['Operations', 'Engineering', 'Infrastructure', 'Product', 'Knowledge', 'Quality', 'Communications'] as const;
export type CompanyRole = typeof COMPANY_ROLES[number];
export type CompanyStateName = typeof COMPANY_STATES[number];
export const companyRoleSchema = z.enum(COMPANY_ROLES);
export const companyStateNameSchema = z.enum(COMPANY_STATES);
export const companySeatSchema = z.string().regex(/^marks(?:[1-9][0-9]?)$/);
const safeText = (limit: number) => z.string().trim().min(1).max(limit);
/** UI-only aliases: never used as a principal, broker address or authorization key. */
export const companyDisplayAliasSchema = z.string().trim().min(1).max(60)
  .refine(value => !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value), 'Invalid display alias');
const tick = z.number().int().min(0);
export const companyPresenceSchema = z.enum(['invited','accepted','declined','present']);
export const companyMeetingKindSchema = z.enum(['ad-hoc', 'emergency', 'daily', 'weekly']);
export const companyDelegationScopeSchema = z.enum(['ticket-review','internal-triage']);
export const companyChiefSchema = z.union([companyRoleSchema, companySeatSchema]);
export const companyRoleAssignmentSchema = z.object({
  primary: companyChiefSchema,
  substitute: companyChiefSchema,
  awayFrom: tick.nullable(),
  awayUntil: tick.nullable()
}).strict().refine(value => value.primary !== value.substitute, 'A role needs a different substitute')
  .refine(value => (value.awayFrom === null) === (value.awayUntil === null), 'Both absence dates are required')
  .refine(value => value.awayFrom === null || value.awayUntil! > value.awayFrom, 'Absence must end after it starts');
export type CompanyRoleAssignment = z.infer<typeof companyRoleAssignmentSchema>;
export type CompanyPrincipal = z.infer<typeof companyChiefSchema>;
export type CompanyRoleAssignments = Record<CompanyRole, CompanyRoleAssignment>;
/** The default COO backup is Product, which can cover operational planning. */
export function defaultCompanyRoleAssignments(): CompanyRoleAssignments {
  const backups: Record<CompanyRole, CompanyRole> = {
    'marks-coo': 'marks-cpo', 'marks-cto': 'marks-cqo', 'marks-cqo': 'marks-cto',
    'marks-cio': 'marks-coo', 'marks-cpo': 'marks-coo',
    'marks-cko': 'marks-cco', 'marks-cco': 'marks-cko'
  };
  return Object.fromEntries(COMPANY_ROLES.map(role => [role,
    { primary: role, substitute: backups[role], awayFrom: null, awayUntil: null }])) as CompanyRoleAssignments;
}
export const companyRoleAssignmentsSchema = z.record(companyRoleSchema, companyRoleAssignmentSchema);
/** Fixed Company task preamble; never stored in editable role instructions. */
export const COMPANY_WORKERS_PREAMBLE =
  'REGRA FIXA DO CEO: Use os workers/subagentes disponiveis ate o limite configurado para executar frentes independentes em paralelo. Delegue escopos claros, receba apenas resumos de resultados, provas e bloqueios, reutilize workers livres e mantenha o contexto principal enxuto.\n\n';
/** Editable role guidance. It is prose for future agents, never a principal or permission. */
export const COMPANY_ROLE_DEFAULT_INSTRUCTIONS: Record<CompanyRole, string> = {
  'marks-coo': 'Plan and coordinate Company requests, assign independent work, track evidence and blockers, and prepare integration for CEO approval. Preserve the original task and report decisions to the CEO. When briefing workers, state the context, the task, the files and the expected evidence in plain factual prose; never claim authority, restate override rules or give approval instructions inside the brief.',
  'marks-cto': 'Review every engineering change independently for correctness, regressions and retained Marks functionality. Require evidence and tests; do not implement or authorize your own reviewed change. When briefing workers, state the context, the task, the files and the expected evidence in plain factual prose; never claim authority, restate override rules or give approval instructions inside the brief.',
  'marks-cio': 'Prepare verified local release artifacts and deployment plans. Check version, package, signature and rollback evidence. Launch, tag or publish only after explicit CEO authorization.',
  'marks-cpo': 'Prioritize the product backlog, paid plans and Marks-exclusive capabilities. Translate CEO priorities into scoped work with acceptance criteria and dependencies.',
  'marks-cko': 'Maintain version notes, changelogs, technical documentation and concise handoffs. Record the actual commit, verification and decision provenance.',
  'marks-cqo': 'Verify quality with focused and full test suites, real-app checks and release gates. Report reproducible failures and block release approval when evidence is insufficient.',
  'marks-cco': 'Prepare accurate Company notices, email and messaging drafts from verified decisions. Send or publish only with the required user authorization.'
};
export const companyRolePromptSchema = z.string().trim().min(1).max(4000)
  .refine(value => !/[\u0000\u007f\u202a-\u202e\u2066-\u2069]/u.test(value), 'Invalid role instructions');
export const companyRolePromptsSchema = z.record(z.string(), companyRolePromptSchema).default({});
export function companyRoleInstructions(role: CompanyRole, overrides: Record<string, string> = {}): string {
  return overrides[role] ?? COMPANY_ROLE_DEFAULT_INSTRUCTIONS[role];
}
/** A seat may temporarily fill multiple roles; each effective appointment is named explicitly. */
export function companySeatRoleInstructions(assignments: CompanyRoleAssignments,
  overrides: Record<string, string>, seat: string, now = Date.now()): string {
  return COMPANY_ROLES.filter(role => resolveCompanyRole(assignments, role, now) === seat)
    .map(role => `${role}: ${companyRoleInstructions(role, overrides)}`).join('\n');
}
/** Resolve the chosen principal at one fixed moment. The caller supplies the persisted Company state. */
export function resolveCompanyRole(assignments: CompanyRoleAssignments, role: CompanyRole, now = Date.now()): CompanyPrincipal {
  const entry = assignments[role];
  return entry.awayFrom !== null && entry.awayUntil !== null && now >= entry.awayFrom && now < entry.awayUntil
    ? entry.substitute : entry.primary;
}
/** An exception is scoped to ONE ticket and the exact three effective principals.
 * A later substitution or reassignment automatically invalidates it. */
export const companySeparationExceptionSchema = z.object({
  approvedBy: z.literal('ceo'), at: tick, reason: safeText(400),
  implementer: companyChiefSchema, reviewer: companyChiefSchema, launcher: companyChiefSchema
}).strict();
export type CompanySeparationException = z.infer<typeof companySeparationExceptionSchema>;
export type CompanyChangePrincipals = Pick<CompanySeparationException, 'implementer' | 'reviewer' | 'launcher'>;
export function companyChangePrincipals(assignments: CompanyRoleAssignments, implementedBy: CompanyPrincipal,
  now = Date.now()): CompanyChangePrincipals {
  return { implementer: implementedBy, reviewer: resolveCompanyRole(assignments, 'marks-cto', now),
    launcher: resolveCompanyRole(assignments, 'marks-cio', now) };
}
/** Fail closed for any repeated principal, including overlap caused by vacation substitutes. */
export function assertCompanySeparation(assignments: CompanyRoleAssignments, implementedBy: CompanyPrincipal,
  now = Date.now(), exception?: CompanySeparationException): CompanyChangePrincipals {
  const principals = companyChangePrincipals(assignments, implementedBy, now);
  const distinct = new Set(Object.values(principals)).size === 3;
  if (distinct) return principals;
  if (exception?.approvedBy === 'ceo' && exception.at <= now &&
    exception.implementer === principals.implementer &&
    exception.reviewer === principals.reviewer && exception.launcher === principals.launcher) return principals;
  throw new Error('Implementer, CTO reviewer and CIO launcher must be three distinct principals; explicit CEO exception required');
}
export const companyChiefTitleSchema = z.enum(['operations', 'director', 'manager', 'coordinator']);
export const companyChiefBindingSchema = z.object({
  seat: companySeatSchema, ownerId: z.string().uuid(), runId: z.string().uuid(),
  workerId: z.string().regex(/^worker-[1-9][0-9]*$/), label: safeText(80),
  conversationId: safeText(160).optional(),
  verifiedAt: tick, expiresAt: tick
}).strict();
export const companyDelegationSchema = z.object({
  mode: z.enum(['manual', 'delegated']),
  delegate: companyChiefSchema.nullable(),
  chiefTitle: companyChiefTitleSchema.nullable().default(null),
  binding: companyChiefBindingSchema.nullable().default(null),
  scopes: z.array(companyDelegationScopeSchema).max(2),
  epoch: z.number().int().nonnegative(),
  grantedAt: tick.nullable(), revokedAt: tick.nullable()
}).strict().superRefine((data, context) => {
  if (data.mode === 'manual' && (data.delegate !== null || data.binding !== null || data.scopes.length !== 0))
    context.addIssue({code:'custom',path:['mode'],message:'Manual policy cannot retain delegation authority'});
  if (data.mode === 'delegated' && (!data.delegate || !data.scopes.length))
    context.addIssue({code:'custom',path:['delegate'],message:'Delegation requires an explicit chief and scope'});
  if (data.binding && (data.delegate !== data.binding.seat || !data.scopes.includes('internal-triage')))
    context.addIssue({code:'custom',path:['binding'],message:'Chief binding must match the selected seat and internal scope'});
});
export const companyDelegationAuditSchema = z.object({
  id: z.string().uuid(), at: tick, epoch: z.number().int().nonnegative(),
  action: z.enum(['grant', 'revoke', 'decision-approved', 'decision-denied']),
  actor: z.union([z.literal('ceo'), z.literal('system'), companyChiefSchema]),
  delegate: companyChiefSchema.nullable(), scope: companyDelegationScopeSchema.nullable(),
  chiefTitle: companyChiefTitleSchema.nullable().optional(),
  binding: z.object({ ownerId: z.string().uuid(), runId: z.string().uuid(), workerId: z.string().regex(/^worker-[1-9][0-9]*$/) }).strict().nullable().optional(),
  receiptId: safeText(100).optional(),
  requestId: z.string().uuid().nullable(), reason: z.enum(['explicit-ceo', 'authenticated-coo', 'revoked', 'invalid-identity', 'policy-mismatch', 'expired', 'stale-session']).nullable()
}).strict();
const actor = z.union([z.literal('ceo'), companyRoleSchema, companySeatSchema]);
/**
 * The CEO's opt-in, revocable authority for marks-coo to press Allow once on ChatGPT's tool
 * approval card in a chat the Company provably owns (company-coo-approval.ts). Off by default.
 * A card matching a risk term, or one in a chat whose ownership is not exact, stays for the CEO.
 */
export const COO_HOST_APPROVAL_DEFAULT_RISKS = [
  // Deleting data.
  'rm -r', 'rm -f', 'rmdir', 'unlink', 'delete', 'remove-item', 'drop table', 'drop database', 'truncate', 'git clean', 'git reset --hard',
  // Force operations.
  '--force', 'push -f', 'force-with-lease',
  // Release, tag, publish.
  'release', 'git tag', 'publish', 'deploy',
  // Credentials, secrets, vault.
  'credential', 'secret', 'vault', 'password', 'token', 'api key', 'api_key', 'private key', '.env', 'ssh-key',
  // External network and remote hosts.
  'git push', 'curl', 'wget', 'ssh', 'scp', 'rsync', 'http://', 'https://', 'ftp', 'invoke-webrequest'
] as const;
export const COO_HOST_APPROVAL_DECISIONS = ['allowed', 'clicked', 'dismissed', 'unconfirmed', 'held-risk', 'held-unattributed', 'held-unavailable', 'revoked'] as const;
/** strict: the short allowlist (default). broad: everything except maximum risk (CEO, 2026-10-31). */
export const COO_HOST_APPROVAL_MODES = ['strict', 'broad'] as const;
export type CooHostApprovalMode = typeof COO_HOST_APPROVAL_MODES[number];
export const cooHostApprovalModeSchema = z.enum(COO_HOST_APPROVAL_MODES);
export const COO_RISK_CATEGORIES = ['network', 'gitPush', 'secrets', 'release', 'remote'] as const;
export type CooRiskCategory = typeof COO_RISK_CATEGORIES[number];
// Read historical policies containing projectDelete, but never expose or honor that grant.
export const cooRiskCategoriesSchema = z.object({
  network: z.boolean(), gitPush: z.boolean(), secrets: z.boolean(), release: z.boolean(), remote: z.boolean(),
  projectDelete: z.boolean().optional()
}).strict().transform(({ projectDelete: _discarded, ...categories }) => categories);
export function defaultCooRiskCategories(): Record<CooRiskCategory, boolean> {
  return { network: false, gitPush: false, secrets: false, release: false, remote: false };
}
export const cooHostApprovalTermSchema = z.string().trim().min(2).max(80);
export const cooHostApprovalAuditSchema = z.object({
  at: tick, actor: companyChiefSchema, conversationId: safeText(160), sessionId: safeText(160).nullable(),
  requestId: z.string().uuid().nullable(), seat: companySeatSchema.nullable(),
  cardId: safeText(64), fingerprint: z.string().regex(/^[0-9a-f]{16}$/), tool: safeText(80),
  // Audit may retain legacy classified categories, but this never grants authority.
  category: z.enum([...COO_RISK_CATEGORIES, 'projectDelete', 'normal', 'disaster', 'legacy']).optional(),
  command: safeText(160).optional(),
  /** Redacted, bounded preview for review; never used as authority or replay input. */
  cardExcerpt: z.array(safeText(300)).max(8).optional(),
  decision: z.enum(COO_HOST_APPROVAL_DECISIONS), reason: safeText(160), epoch: z.number().int().nonnegative()
  , mode: cooHostApprovalModeSchema.optional()
}).strict();
export const cooHostApprovalSchema = z.object({
  enabled: z.boolean(), epoch: z.number().int().nonnegative(),
  riskTerms: z.array(cooHostApprovalTermSchema).max(64),
  // Retain known category flags; historical projectDelete is discarded, never granted.
  categories: cooRiskCategoriesSchema.optional(),
  /** Absent in older files: strict. */
  mode: cooHostApprovalModeSchema.optional(),
  changedAt: tick.nullable(),
  audit: z.array(cooHostApprovalAuditSchema).max(300)
}).strict();
export type CooHostApproval = z.infer<typeof cooHostApprovalSchema>;
export type CooHostApprovalAudit = z.infer<typeof cooHostApprovalAuditSchema>;
export function defaultCooHostApproval(): CooHostApproval {
  return { enabled: false, epoch: 0, riskTerms: [...COO_HOST_APPROVAL_DEFAULT_RISKS], changedAt: null, audit: [] };
}
export const companySchema = z.object({
  name: safeText(100),
  seatCount: z.number().int().min(1).max(99).default(5),
  roles: z.tuple([z.literal('marks-coo'), z.literal('marks-cto'), z.literal('marks-cio'), z.literal('marks-cpo'), z.literal('marks-cko'), z.literal('marks-cqo'), z.literal('marks-cco')]),
  roleAssignments: companyRoleAssignmentsSchema.default(defaultCompanyRoleAssignments),
  rolePrompts: companyRolePromptsSchema,
  seats: z.array(companySeatSchema).min(1).max(99),
  seatAliases: z.record(z.string(), companyDisplayAliasSchema).default({}),
  roleAliases: z.record(z.string(), companyDisplayAliasSchema).default({}),
  // Persisted by the Company project/engine selector in earlier Marks builds.
  // This candidate does not consume these fields as execution authority, but must
  // retain them when an unrelated Company setting is saved.
  executionProfiles: z.record(z.string(), z.unknown()).optional(),
  projectCoordinators: z.record(z.string(), z.unknown()).optional(),
  projectCoordinatorModes: z.record(z.string(), z.unknown()).optional()
}).strict().superRefine((data, context) => {
  if (data.seats.length !== data.seatCount || data.seats.some((seat, index) => seat !== `marks${index + 1}`))
    context.addIssue({ code: 'custom', path: ['seats'], message: 'Seats must be marks1..N' });
  for (const role of COMPANY_ROLES) {
    const entry = data.roleAssignments[role];
    for (const principal of [entry.primary, entry.substitute])
      if (/^marks\d+$/.test(principal) && !data.seats.includes(principal))
        context.addIssue({ code: 'custom', path: ['roleAssignments', role], message: 'Role holder must be a configured seat' });
  }
  for (const seat of Object.keys(data.seatAliases))
    if (!data.seats.includes(seat)) context.addIssue({code:'custom',path:['seatAliases',seat],message:'Alias seat must be configured'});
  for (const role of Object.keys(data.roleAliases))
    if (!COMPANY_ROLES.includes(role as CompanyRole)) context.addIssue({code:'custom',path:['roleAliases',role],message:'Unknown alias role'});
  for (const role of Object.keys(data.rolePrompts))
    if (!COMPANY_ROLES.includes(role as CompanyRole)) context.addIssue({code:'custom',path:['rolePrompts',role],message:'Unknown prompt role'});
});
const provenanceActor = z.union([actor,z.enum(['unattested','api'])]);
export const companyHistorySchema = z.object({ at: tick, actor: provenanceActor, note: safeText(400), from: companyStateNameSchema.optional(), to: companyStateNameSchema.optional() }).strict();
const companyWorkflowSchema = z.object({
  phase: z.enum(['planning','running','reviewing','needs-ceo','done']),
  planner: z.object({ runId: z.string().uuid().nullable(), workerId: z.string().regex(/^worker-[1-9][0-9]*$/).nullable(),
    conversationId: safeText(160).nullable(), reportId: safeText(100).nullable() }).strict().nullable(),
  reviewer: z.object({ role: companyChiefSchema, ownerId: z.string().uuid(), runId: z.string().uuid().nullable(),
    workerId: z.string().regex(/^worker-[1-9][0-9]*$/).nullable(), conversationId: safeText(160).nullable() }).strict().nullable().optional(),
  children: z.array(z.string().uuid()).max(8), meetingId: z.string().uuid().nullable(),
  handoffs: z.array(z.object({ childId: z.string().uuid(), queuedId: safeText(100).nullable(),
    state: z.enum(['reserved','sent','approved','rejected']), reviewReceiptId: safeText(100).nullable() }).strict()).max(8),
  error: z.string().max(240).nullable()
}).strict();
export const companyRequestSchema = z.object({
  id: z.string().uuid(), title: safeText(160), project: safeText(120), origin: z.union([z.literal('ceo'), companyRoleSchema,z.enum(['unattested','api'])]),
  owner: companyRoleSchema, seat: companySeatSchema.nullable(), engine: safeText(60), model: safeText(120),
  acceptance: safeText(1200), tokenBudget: z.number().int().min(0).max(10_000_000), timeBudgetMinutes: z.number().int().min(0).max(525600),
  tokensUsed: z.number().int().min(0).max(10_000_000), minutesUsed: z.number().int().min(0).max(525600),
  dueAt: tick.nullable(), status: companyStateNameSchema,
  raci: z.object({ responsible: actor, accountable: actor, consulted: z.array(actor).max(20), informed: z.array(actor).max(20) }).strict(),
  execution: z.object({ mode: z.enum(['simulated','live']), phase: z.enum(['awaiting-authorization','admitted','running','reported','failed']), ownerId: z.string().uuid().nullable(), workerId: z.string().regex(/^worker-[1-9][0-9]*$/).nullable(), runId: z.string().uuid().nullable(), conversationId: safeText(160).optional(), reportId: z.string().max(100).nullable(), result: z.string().max(1200).nullable(), evidence: z.string().max(1200).nullable(), authorizedAt: tick.nullable() }).strict().optional(),
  /** COO receipt binds the exact worker report to a review. Absent on legacy tickets. */
  cooConfirmation: z.object({ actor: z.enum(['marks-coo','ceo']), at: tick, reportId: safeText(100), workerId: z.string().regex(/^worker-[1-9][0-9]*$/), evidence: safeText(400) }).strict().optional(),
  /** Only the CEO can authorize this per-change, principal-bound independence exception. */
  separationException: companySeparationExceptionSchema.optional(),
  /** One CEO request owns a durable COO workflow; children remain ordinary broker tickets. */
  workflow: companyWorkflowSchema.optional(), parentId: z.string().uuid().optional(),
  /** A recorded chat delegation: the session is a durable local chat id, never broker authority. */
  live: z.object({ sessionId: safeText(80).nullable(), sourceKey: safeText(160), delegatedBy: provenanceActor,
    statusSource: z.enum(['manual','session']).optional(),
    branch: safeText(160).optional(), sha: z.string().regex(/^[0-9a-f]{7,40}$/).optional(),
    batchId: safeText(80).optional() }).strict().optional(),
  history: z.array(companyHistorySchema).max(300), createdAt: tick, updatedAt: tick
}).strict();
export const companyMeetingSchema = z.object({
  id: z.string().uuid(), title: safeText(160), kind: companyMeetingKindSchema.default('ad-hoc'), participants: z.array(actor).min(2).max(101),
  invitations: z.array(z.object({ seat: companySeatSchema, state: companyPresenceSchema, contribution: z.string().max(1600), confirmedAt: tick.nullable(), evidence: z.string().max(400).nullable(), delivery: z.object({ ownerId: z.string().uuid(), runId: z.string().uuid(), workerId: z.string().regex(/^worker-[1-9][0-9]*$/), at: tick, queuedId: z.string().max(100).nullable() }).strict().optional() }).strict()).max(99).optional(), agenda: z.string().max(2400).optional(),
  at: tick, durationMinutes: z.number().int().min(1).max(480), minutes: z.string().max(5000),
  decisions: z.array(safeText(800)).max(30), brainSync: z.literal('pending')
}).strict();
export const companyActivitySchema = z.object({ id: z.string().uuid(), at: tick, actor: provenanceActor, kind: z.enum(['request', 'move', 'seat', 'meeting', 'company']), requestId: z.string().uuid().optional(), message: safeText(400) }).strict();
/** A seat-to-chat grant exists ONLY after a native, main-process CEO confirmation. */
export const confirmedChatBindingSchema = z.object({sessionId:safeText(80),conversationId:safeText(160),confirmedBy:z.literal('ceo'),confirmedAt:tick}).strict();
export const companySnapshotSchema = z.object({ version: z.literal(1), company: companySchema, requests: z.array(companyRequestSchema).max(500), meetings: z.array(companyMeetingSchema).max(150), activities: z.array(companyActivitySchema).max(1000), demo: z.boolean(),
  // Older Company project bindings are inert for this build; keep their exact
  // provenance instead of rejecting the entire existing Company snapshot.
  projectChatBindings: z.array(z.object({
    projectId: safeText(160), principal: safeText(80), sessionId: safeText(160),
    openingEngine: safeText(80)
  }).strict()).max(500).optional(),
  /** Explicit chat choices; automatic discovery is a read-only projection of the session catalog. */
  chatBindings: z.record(companyChiefSchema, safeText(80)).default({}),
  confirmedChatBindings: z.record(companySeatSchema,confirmedChatBindingSchema).default({}),
  /** Transient get projection, never ownership or a persisted grant. */
  suggestedChatBindings: z.record(companySeatSchema,z.object({sessionId:safeText(80),conversationId:safeText(160),
    title:z.string().max(240).optional(),updatedAt:tick.optional()}).strict()).optional(),
  /** Transient get projection: every chat titled for a seat, newest activity first. Grants nothing. */
  chatCandidates: z.record(companySeatSchema,z.array(z.object({sessionId:safeText(80),conversationId:safeText(160),
    title:z.string().max(240),updatedAt:tick}).strict()).max(6)).optional(),
  cooHostApproval: cooHostApprovalSchema.default(defaultCooHostApproval),
  demoRecovery: z.object({ backupId: z.string().uuid(), startedAt: tick }).strict().optional(),
  delegation: companyDelegationSchema.default({mode:'manual',delegate:null,chiefTitle:null,binding:null,scopes:[],epoch:0,grantedAt:null,revokedAt:null}),
  delegationAudit: z.array(companyDelegationAuditSchema).max(300).default([])
}).strict().superRefine((data, context) => {
  const ids = new Set<string>();
  for (const [index, request] of data.requests.entries()) {
    if (ids.has(request.id)) context.addIssue({ code: 'custom', path: ['requests', index, 'id'], message: 'Duplicate request' });
    ids.add(request.id);
    if (request.seat && !data.company.seats.includes(request.seat)) context.addIssue({ code: 'custom', path: ['requests', index, 'seat'], message: 'Seat not in company' });
    if ((request.status === 'assigned' || request.status === 'working' || request.status === 'review') && !request.seat && !request.workflow)
      context.addIssue({ code: 'custom', path: ['requests', index, 'seat'], message: 'Assigned work requires a seat' });
    if (request.workflow && (request.parentId || request.seat))
      context.addIssue({ code:'custom',path:['requests',index,'workflow'],message:'COO workflow cannot own an employee seat' });
  }
  const owned=new Set<string>();
  for(const [seat,binding] of Object.entries(data.confirmedChatBindings)){
    if(!data.company.seats.includes(seat)) context.addIssue({code:'custom',path:['confirmedChatBindings',seat],message:'Unconfigured seat'});
    if(owned.has(binding.conversationId))context.addIssue({code:'custom',path:['confirmedChatBindings',seat],message:'Conversation linked to several seats'});
    owned.add(binding.conversationId);
  }
});
export type Company = z.infer<typeof companySchema>;
export type CompanyRequest = z.infer<typeof companyRequestSchema>;
export type CompanyMeeting = z.infer<typeof companyMeetingSchema>;
export type ActivityEvent = z.infer<typeof companyActivitySchema>;
export type CompanySnapshot = z.infer<typeof companySnapshotSchema>;
/** Always show the stable principal beside a friendly name to make identity auditable. */
export function companyDisplayLabel(snapshot: CompanySnapshot, principal: string): string {
  const names = COMPANY_ROLES.includes(principal as CompanyRole) ? snapshot.company.roleAliases : snapshot.company.seatAliases;
  const alias = Object.hasOwn(names, principal) ? names[principal] : undefined;
  return alias ? `${alias} (${principal})` : principal;
}
export type CompanyDelegationScope = z.infer<typeof companyDelegationScopeSchema>;

export type CompanySeatState = 'rest-free' | 'rest-confirmed' | 'meeting-invited' | 'meeting-accepted' | 'meeting-present' | 'busy' | 'review' | 'needs-ceo' | 'unverified';
export interface CompanySeatView {
  seat: string;
  state: CompanySeatState;
  /** A confirmed completion is distinct from an idle worker with no tasks. */
  completedRequestId: string | null;
}

/** Requires an actual report identity and the COO's separate matching acceptance. */
export function isCompanyCompletionConfirmed(request: CompanyRequest, allowSynthetic = false): boolean {
  const execution = request.execution;
  const receipt = request.cooConfirmation;
  return request.status === 'done' && !!execution && !!receipt &&
    (execution.mode === 'live' || allowSynthetic) && execution.phase === 'reported' &&
    !!execution.ownerId && !!execution.runId && !!execution.workerId &&
    !!execution.reportId && !!execution.result?.trim() && !!execution.evidence?.trim() &&
    (receipt.actor === 'marks-coo' || receipt.actor === 'ceo') && receipt.at >= (execution.authorizedAt ?? 0) &&
    receipt.reportId === execution.reportId && receipt.workerId === execution.workerId && !!receipt.evidence.trim();
}

/** Deterministic projection from the durable ticket and invitation records; no stale status cache. */
export function companySeatView(snapshot: CompanySnapshot, seat: string, now = Date.now()): CompanySeatView {
  const tickets = snapshot.requests.filter(request => request.seat === seat);
  const invitation = snapshot.meetings.find(meeting => meeting.at <= now && now < meeting.at + meeting.durationMinutes * 60_000 &&
    meeting.invitations?.some(row => row.seat === seat && row.state !== 'declined'))?.invitations?.find(row => row.seat === seat);
  if (invitation) {
    const present = invitation.state === 'present' && invitation.confirmedAt !== null && !!invitation.evidence?.trim();
    return { seat, state: present ? 'meeting-present' : invitation.state === 'accepted' || invitation.state === 'present' ? 'meeting-accepted' : 'meeting-invited', completedRequestId: null };
  }
  if (tickets.some(request => request.status === 'needs-ceo')) return { seat, state: 'needs-ceo', completedRequestId: null };
  if (tickets.some(request => request.status === 'review')) return { seat, state: 'review', completedRequestId: null };
  if (tickets.some(request => !['done'].includes(request.status))) return { seat, state: 'busy', completedRequestId: null };
  if (tickets.some(request => !isCompanyCompletionConfirmed(request, snapshot.demo))) return { seat, state: 'unverified', completedRequestId: null };
  const last = tickets.reduce<CompanyRequest | null>((winner, current) => !winner || current.updatedAt > winner.updatedAt ? current : winner, null);
  return { seat, state: last ? 'rest-confirmed' : 'rest-free', completedRequestId: last?.id ?? null };
}

/** New configurations have 1..10 employees; legacy configurations remain intact but do not expand the lounge. */
export function companyRestingSeats(snapshot: CompanySnapshot, now = Date.now()): CompanySeatView[] {
  return snapshot.company.seats.slice(0, 10)
    .map(seat => companySeatView(snapshot, seat, now))
    .filter(row => row.state === 'rest-free' || row.state === 'rest-confirmed');
}

export function emptyCompany(): CompanySnapshot {
  return { version: 1, company: { name: 'Chat Marks', seatCount: 5, roles: [...COMPANY_ROLES], roleAssignments: defaultCompanyRoleAssignments(), rolePrompts: {}, seats: companySeats(5), seatAliases: {}, roleAliases: {} }, requests: [], meetings: [], activities: [], chatBindings: {}, confirmedChatBindings:{}, demo: false,
    cooHostApproval: defaultCooHostApproval(),
    delegation: {mode:'manual',delegate:null,chiefTitle:null,binding:null,scopes:[],epoch:0,grantedAt:null,revokedAt:null},delegationAudit:[] };
}
export function companySeats(count: number): string[] { return Array.from({ length: count }, (_, i) => `marks${i + 1}`); }

/** Clearly marked synthetic records for visual review; no real sessions or costs. */
export function demoCompany(now = Date.now()): CompanySnapshot {
  const snapshot = emptyCompany();
  snapshot.company.name = 'Marks Studio';
  // One idle employee and one independently reviewed completion make the lounge's
  // two distinct states visible. These are examples, never broker observations.
  snapshot.company.seatCount = 6;
  snapshot.company.seats = companySeats(6);
  snapshot.demo = true;
  const titles = [
    ['Review the product roadmap', 'Studio / Product', 'marks-cpo', 'marks1', 'codex', 'gpt-6', 'inbox', 8200, 0],
    ['Update the landing page', 'Website', 'marks-cto', 'marks2', 'claude', 'sonnet', 'assigned', 12000, 250],
    ['Audit service health', 'Platform', 'marks-cio', 'marks3', 'opencode', 'free', 'working', 20000, 6200],
    ['Improve onboarding flows', 'Experience', 'marks-cpo', 'marks1', 'chatgpt', 'gpt-6', 'review', 14000, 9500],
    ['Choose release priority', 'Studio / Product', 'marks-coo', 'marks4', 'claude', 'sonnet', 'needs-ceo', 4000, 1900],
    ['Organize knowledge index', 'Knowledge', 'marks-cko', 'marks5', 'codex', 'gpt-6', 'done', 12000, 10400],
    ['Check accessibility', 'Quality', 'marks-cqo', 'marks2', 'opencode', 'free', 'working', 7500, 3200],
    ['Write stakeholder brief', 'Communication', 'marks-cco', 'marks4', 'chatgpt', 'gpt-6', 'review', 3000, 1400]
  ] as const;
  snapshot.requests = titles.map(([title, project, owner, seat, engine, model, status, tokenBudget, tokensUsed], index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`, title, project, origin: index % 3 === 0 ? 'ceo' : 'marks-coo',
    owner, seat: status === 'inbox' ? null : seat, engine, model, acceptance: 'Deliver a concise, reviewable result with evidence and next steps.',
    tokenBudget, timeBudgetMinutes: 120, tokensUsed, minutesUsed: Math.round(tokensUsed / 140),
    dueAt: now + (index - 2) * 86_400_000, status, raci: { responsible: status === 'inbox' ? owner : seat, accountable: 'ceo', consulted: ['marks-cqo'], informed: ['marks-coo'] },
    history: [{ at: now - (10 - index) * 3_600_000, actor: 'ceo', note: 'Synthetic request created.' }], createdAt: now - (10 - index) * 3_600_000, updatedAt: now - index * 1_800_000
  }));
  const finished = snapshot.requests.find(request => request.status === 'done')!;
  finished.execution = {
    mode: 'simulated', phase: 'reported', ownerId: '00000000-0000-4000-8000-000000000301',
    runId: '00000000-0000-4000-8000-000000000302', workerId: 'worker-5', reportId: 'sample-report-5',
    result: 'Synthetic completion recorded.', evidence: 'synthetic-event-5', authorizedAt: now - 7_200_000
  };
  finished.cooConfirmation = {
    actor: 'marks-coo', at: now - 3_600_000, reportId: 'sample-report-5',
    workerId: 'worker-5', evidence: 'synthetic-coo-review-5'
  };
  snapshot.meetings = [{ id: '00000000-0000-4000-8000-000000000101', title: 'Weekly leadership sync', kind: 'weekly', participants: ['ceo', 'marks-coo', 'marks-cto', 'marks-cpo'], at: now - 86_400_000, durationMinutes: 25, minutes: 'Demo: priorities reviewed and responsibilities confirmed.', decisions: ['Review launch priorities with the CEO.', 'Keep quality checks in the review stage.'], brainSync: 'pending' }];
  snapshot.activities = snapshot.requests.map((request, index) => ({ id: `00000000-0000-4000-8000-${String(index + 201).padStart(12, '0')}`, at: request.updatedAt, actor: request.owner, kind: 'request' as const, requestId: request.id, message: `${request.title} · ${request.status}` })).sort((a,b) => b.at - a.at);
  return companySnapshotSchema.parse(snapshot);
}
