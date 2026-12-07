import nodePath from 'node:path';
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { getConfig } from './config.js';
import { agentInfoForOwnedConversation, noteAgentContextTokens, persistCriticalSwarmNow, stageSpawn, stageMessages, stageQueuedWorkerRevivals, requestWorkerRevivals, markStagedWorkerWorktree, swarmStateForCaller, statusForCaller, type Caller, type SpawnInput } from './agents.js';
import { logWarn } from './logger.js';
import { parseMemAvailable } from './local-llm.js';
import { setWorkspaceFor } from './workspace.js';
import { createSession, currentSessionOwnersForConversation, findSessionByConversation, setSessionTabAutoClosed } from './session/store.js';
import { noteChatOrigin, sessionForConversation } from './session/recorder.js';
import { isGitRepository } from './toolchain.js';
import { allocWorkerWorkspace, validateWorkerWorkspaceLease, WorkerWorktreeError, type WorkerWorktreeLease, type WorkerWorkspace } from './worktrees/index.js';

export const MIN_WORKER_MEMORY_BYTES = 8 * 1024 ** 3;

async function readWorkerMemoryAvailableBytes(): Promise<number | null> {
  if (process.platform !== 'linux') return os.freemem();
  try { return parseMemAvailable(await readFile('/proc/meminfo', 'utf8')); }
  catch { return null; }
}

let workerMemoryProbe: () => Promise<number | null> = readWorkerMemoryAvailableBytes;

/** Test seam for exercising admission policy without depending on the host's current RAM. */
export function setWorkerMemoryProbeForTests(probe?: () => Promise<number | null>): void {
  workerMemoryProbe = probe ?? readWorkerMemoryAvailableBytes;
}

async function requireWorkerMemory(): Promise<void> {
  const available = await workerMemoryProbe();
  if (available !== null && available >= MIN_WORKER_MEMORY_BYTES) return;
  const availableGiB = available === null ? 'unavailable' : `${(available / 1024 ** 3).toFixed(1)} GiB`;
  const message = `WORKER_MEMORY_LOW: worker creation paused; MemAvailable is ${availableGiB}, and at least 8 GiB is required. Free memory and try again.`;
  logWarn(`agents: ${message}`);
  throw new Error(message);
}

/**
 * Re-measures how full each sleeping worker's chat is before status or a possible wake.
 *
 * The context ceiling is what makes a stop final, and it is measured from the app's own
 * durable session for that conversation rather than from anything a model reported. The
 * broker keeps the figure in memory and in its snapshot, but a chat that grew while this app
 * was not running, or one whose snapshot predates the measurement entirely, would otherwise
 * be woken into a conversation with no room left in it. Reading it again before a wake makes
 * the ceiling survive a crash rather than a restart quietly handing back a worker the prime
 * was already told was finished.
 */
export async function measureSleepingWorkers(caller: Caller): Promise<void> {
  const state = swarmStateForCaller(caller);
  if (state.agents.length === 0) return;
  for (const info of state.agents) {
    if (info.role !== 'worker' || info.state !== 'sleeping' || !info.conversationId) continue;
    const summary = await findSessionByConversation(info.conversationId, { requireUnique: true }).catch(() => null);
    if (summary) noteAgentContextTokens(info.conversationId, summary.contextTokens);
  }
  // Measurement is usually telemetry, but crossing the worker ceiling revokes durable revival
  // authority and can terminalize a parked worker. `status` also calls this helper, so there is
  // no later message/spawn acceptance barrier we can rely on: make every critical revision seen
  // through the end of measurement durable before publishing the resulting state to the model.
  try {
    if (!(await persistCriticalSwarmNow())) {
      throw new Error('the broker has no immediate durable persistence sink');
    }
  } catch (error) {
    throw new Error(
      `Worker context/revival state could not cross its durable barrier. Retry the agents call. (${error instanceof Error ? error.message : String(error)})`
    );
  }
}

/** Persist one reopen fence per exact worker chat before the broker can accept its wake. */
const workerWakeFences = new Map<string, Promise<void>>();

async function withWorkerWakeFence<T>(conversationId: string, work: () => Promise<T>): Promise<T> {
  const previous = workerWakeFences.get(conversationId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => current);
  workerWakeFences.set(conversationId, tail);
  await previous;
  try { return await work(); }
  finally {
    release();
    if (workerWakeFences.get(conversationId) === tail) workerWakeFences.delete(conversationId);
  }
}

async function ensureWorkerWakeSession(conversationId: string) {
  const owners = await currentSessionOwnersForConversation(conversationId);
  if (!owners.complete) throw new Error('The durable session catalog is incomplete; worker wake fencing was not attempted. Retry the wake.');
  if (owners.sessions.length > 1)
    throw new Error(`Worker wake has ${owners.sessions.length} durable sessions for its conversation; refusing to fence an ambiguous owner.`);
  if (owners.sessions.length === 1) return owners.sessions[0]!;

  // No current durable session exists. Do not create a shadow if this conversation is already
  // retained as historical lineage: that would resurrect a superseded worker chat.
  if (owners.historicalSessions.length)
    throw new Error('Worker conversation is historical in an existing session lineage; refusing to create a competing session.');

  const worker = agentInfoForOwnedConversation(conversationId);
  if (!worker || worker.role !== 'worker' || worker.conversationId !== conversationId)
    throw new Error('Worker ownership is unavailable; refusing to create an unowned wake session.');
  const parent = worker.primeConversationId
    ? await findSessionByConversation(worker.primeConversationId, { requireUnique: true }).catch(() => null)
    : null;
  const origin = { kind: 'worker' as const, fromSessionId: parent?.id ?? null,
    agentId: worker.id, task: worker.task, ...(worker.temporaryChat ? { temporaryChat: true } : {}) };
  let sessionId: string | null = null;
  if (getConfig().sessions.record) {
    await noteChatOrigin(conversationId, origin);
    sessionId = await sessionForConversation(conversationId, 'Worker session');
  } else {
    // Recording can be disabled while the worker still needs a durable close-epoch identity.
    // This clean metadata-only session contains no copied transcript or inferred events.
    sessionId = (await createSession({ conversationId, title: 'Worker session', origin })).id;
  }
  if (!sessionId) throw new Error('A clean durable session could not be created for the worker wake.');
  const created = await currentSessionOwnersForConversation(conversationId);
  if (!created.complete || created.sessions.length !== 1 || created.sessions[0]!.id !== sessionId ||
      created.historicalSessions.some(summary => summary.id !== sessionId))
    throw new Error('The new worker session did not become the unique durable owner; refusing to fence an ambiguous chat.');
  return created.sessions[0]!;
}

export async function persistWorkerWakeEpochs(conversationIds: readonly string[]): Promise<void> {
  for (const conversationId of new Set(conversationIds.filter(Boolean))) {
    await withWorkerWakeFence(conversationId, async () => {
      const session = await ensureWorkerWakeSession(conversationId);
      // This write is intentionally not rolled back if broker admission later fails: any old
      // removal receipt must stay stale across both accepted wakes and rejected/rolled-back ones.
      await setSessionTabAutoClosed(session.id, null);
    });
  }
}

/** Publish a staged broker mutation only after its exact revision is durable. */
export async function acceptAgentMutation(
  staged: { commit(): void | boolean; rollback(): void; wakeConversations?: readonly string[] },
  failure: string,
  commitFailure: string = failure,
  admission?: { validate(): Promise<void>; assertCurrent(): void }
): Promise<void> {
  const rollbackNeedsBarrier = !!admission || (staged.wakeConversations?.length ?? 0) > 0;
  try {
    await persistWorkerWakeEpochs(staged.wakeConversations ?? []);
    let durable: boolean;
    try {
      durable = await persistCriticalSwarmNow();
    } catch (error) {
      throw new Error(`${failure} (${error instanceof Error ? error.message : String(error)})`);
    }
    if (!durable) throw new Error(failure);
    // The durable write itself awaits filesystem IO. Recheck live ownership after it,
    // then check the current policy synchronously beside the broker's commit.
    if (admission) {
      await admission.validate();
      admission.assertCurrent();
    }
    if (staged.commit() === false) throw new Error(commitFailure);
  } catch (error) {
    staged.rollback();
    // A rejected admission can happen after the persistence sink wrote its staged topology.
    // Always publish the compensating rollback, not only when optional admission validation
    // was supplied. The independently advanced tab epoch remains monotonic either way.
    if (rollbackNeedsBarrier) {
      try {
        if (!(await persistCriticalSwarmNow())) {
          throw new Error('the broker has no immediate durable persistence sink');
        }
      } catch (rollbackError) {
        throw new Error(`Worker admission rollback could not be made durable (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`);
      }
    }
    throw error;
  }
}

/** Durable-before-publish counterpart for broker-created deferred worker revivals. */
export async function acceptWorkerRevival(
  staged: { wakeConversations: readonly string[]; commit(): void | boolean; rollback(): void },
  failure: string
): Promise<void> {
  try {
    await persistWorkerWakeEpochs(staged.wakeConversations);
    if (!(await persistCriticalSwarmNow())) throw new Error(failure);
    if (staged.commit() === false) throw new Error(failure);
  } catch (error) {
    staged.rollback();
    try {
      if (!(await persistCriticalSwarmNow())) throw new Error('the broker has no immediate durable persistence sink');
    } catch (rollbackError) {
      throw new Error(`Worker revival rollback could not be made durable (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`);
    }
    throw error;
  }
}

/**
 * Reserve the next worker turn durably before handing it to the browser. The existing
 * revival protocol waits for the previous ChatGPT turn to settle before redeeming the brief.
 */
export async function wakeQueuedStoppedWorkers(ids: readonly string[], runId: string): Promise<void> {
  try {
    const staged = stageQueuedWorkerRevivals(ids, runId);
    if (staged.waking.length === 0) return;
    await acceptWorkerRevival(staged, 'queued work could not reserve a durable revival after its worker stopped');
    requestWorkerRevivals(staged.waking, runId);
  } catch (error) {
    logWarn(`multi-agent: queued work could not reserve a durable revival after its worker stopped — ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Allocate and accept new workers before publishing their workspaces or opening chats. */
export async function spawnAgentWorkers(
  input: SpawnInput,
  workspace: () => Promise<WorkerWorkspace | null>,
  canIsolate: () => boolean,
  admission?: { validate(): Promise<void>; assertCurrent(): void; workspace?: WorkerWorkspace | null }
) {
  admission?.assertCurrent();
  // An explicitly named, reusable sleeping worker retains its actual ChatGPT chat and
  // managed checkout. A fresh spawn would lose both while filling the chat list.
  // Only fold a complete request with unique exact labels; mixed/new requests keep the
  // normal atomic spawn path and its quota checks.
  const existing = statusForCaller(input.caller);
  const chosen = input.workers.map(worker => worker.label?.trim()
    ? existing.state.agents.filter(agent => agent.role === 'worker' && agent.label === worker.label!.trim() &&
        agent.state === 'sleeping' && agent.revivable === true && !!agent.conversationId &&
        (worker.model === undefined || worker.model === agent.model) &&
        (worker.reasoning_effort === undefined || worker.reasoning_effort === agent.reasoningEffort) &&
        (worker.temporary_chat === undefined || worker.temporary_chat === (agent.temporaryChat === true)))
    : []);
  // Once a family has accumulated its configured worker count, prefer the oldest idle
  // member for one new task. Only an exact owner may recycle it. Company ticket workers
  // carry a broker-bound label and must never be reassigned outside Company admission.
  if (existing.self?.role === 'prime' && input.workers.length === 1 &&
      chosen[0]?.length === 0 && existing.state.agents.filter(a => a.role === 'worker').length >= getConfig().multiAgent.maxWorkers) {
    const worker = input.workers[0]!;
    const idle = existing.state.agents.filter(agent => agent.role === 'worker' && agent.state === 'sleeping' &&
      agent.revivable === true && !!agent.conversationId && agent.pending === 0 && agent.awaitingAck === 0 &&
      !/^marks(?:\d+|-[a-z]+):/i.test(agent.label) &&
      (worker.model === undefined || worker.model === agent.model) &&
      (worker.reasoning_effort === undefined || worker.reasoning_effort === agent.reasoningEffort) &&
      (worker.temporary_chat === undefined || worker.temporary_chat === (agent.temporaryChat === true)))
      .sort((a, b) => (a.sleptAt ?? a.createdAt) - (b.sleptAt ?? b.createdAt));
    if (idle.length) chosen[0] = [idle[0]!];
  }
  if (existing.self?.role === 'prime' && chosen.length > 0 && chosen.every(matches => matches.length === 1) &&
    new Set(chosen.map(matches => matches[0]!.id)).size === chosen.length) {
    const messages = input.workers.map((worker, i) => ({
      to: chosen[i]![0]!.id,
      text: [input.context?.trim(), worker.task.trim()].filter(Boolean).join('\n\n'),
      ...(worker.label?.trim() && worker.label.trim() !== chosen[i]![0]!.label ? { label: worker.label.trim() } : {})
    }));
    // Do not create hidden empty assignments or drop the shared context.
    if (messages.every(item => item.text.trim())) {
      const stagedReuse = stageMessages(input.caller, messages);
      await acceptAgentMutation(stagedReuse, 'Worker reuse could not cross its durable acceptance barrier');
      requestWorkerRevivals(stagedReuse.waking, stagedReuse.runId);
      return { created: chosen.map((matches, index) => ({ ...matches[0]!,
        label: input.workers[index]!.label?.trim() || matches[0]!.label, state: 'waking' as const })),
        becamePrime: false, runId: stagedReuse.runId, defaultNotes: [],
        isolationNotes: [`Reused ${chosen.length} sleeping worker chat(s) with their existing identities and worktrees.`] };
    }
  }
  await requireWorkerMemory();
  const staged = stageSpawn(input);
  // Newly staged admissions alone may own Git branches. A repeated spawn may show
  // existing workers in `created`, but must never reallocate their checkouts.
  const allocated: WorkerWorktreeLease[] = [];
  const admittedLeases: WorkerWorktreeLease[] = [];
  const isolationNotes: string[] = [];
  let sourceDirty = false;
  let allocationAttempted = false;
  try {
    // The Goal step reviewer (#1832) reads the step's uncommitted changes, so it never gets a checkout of its own.
    if (staged.newlyStaged && input.workers.every(worker => worker.reviewer === true)) {
      isolationNotes.push('The reviewer works in the Goal chat\'s own folder, so it sees the step\'s uncommitted changes.');
    } else if (staged.newlyStaged && getConfig().multiAgent.autoWorktrees === true) {
      // A selected Local Project is durable even before this prime has made its first
      // file call. Fetch that binding explicitly instead of relying on the cwd cache.
      const source = await workspace();
      // Unfiled chats without any selected/learned folder can still delegate ordinary
      // work. Once a source exists, a Git checkout must pass strict isolation checks.
      // A server folder (#1469) has no checkout on this computer to branch from; its path may even
      // name an unrelated local folder, so it is never inspected here.
      const onServer = !!source && getConfig().roots.some(root => root.remote &&
        (source.virtual === `/${root.name}` || source.virtual.startsWith(`/${root.name}/`)));
      if (!source) {
        isolationNotes.push('No workspace is selected; workers were spawned without isolated Git worktrees.');
      } else if (onServer) {
        isolationNotes.push('Workers in a project on a server share its folder; separate worktrees are only made for projects on this computer.');
      } else if (isGitRepository(source.real)) {
        if (!canIsolate()) {
          throw new Error('WORKTREE_PERMISSION_REQUIRED: worker isolation requires Command, Create and Edit, with Read-only disabled.');
        }
        for (const agentId of staged.newlyStagedWorkerIds) {
          allocationAttempted = true;
          const lease = await allocWorkerWorkspace({
            runId: staged.runId,
            agentId,
            primeWorkspace: source,
            approvedRoots: getConfig().roots
          });
          if (lease.newlyCreated) allocated.push(lease);
          // Allocation awaited Git with the then-current approved roots. Revocation,
          // rename or replacement during that wait must prevent worker admission.
          await validateWorkerWorkspaceLease(lease, getConfig().roots);
          admittedLeases.push(lease);
          sourceDirty ||= lease.sourceDirty;
          markStagedWorkerWorktree(staged.runId, agentId);
        }
        if (getConfig().multiAgent.autoWorktrees !== true) {
          throw new Error('WORKTREE_POLICY_CHANGED: automatic worker isolation was disabled during the spawn.');
        }
        isolationNotes.push(`${staged.newlyStagedWorkerIds.length} newly staged worker(s) received isolated Git worktrees.`);
        if (sourceDirty) {
          isolationNotes.push('Warning: the source checkout has uncommitted changes. Workers start from the committed Git base revision, so those uncommitted changes were not copied into their worktrees.');
        }
      } else {
        isolationNotes.push('The selected workspace is not a Git repository; no worktrees were allocated.');
      }
    }
    staged.prepareDurability();
    await acceptAgentMutation(staged,
      'The worker run could not cross its durable acceptance barrier. The spawn was rolled back; retry this same request.',
      undefined,
      admittedLeases.length || admission ? {
        validate: async () => {
          await admission?.validate();
          for (const lease of admittedLeases) {
            await validateWorkerWorkspaceLease(lease, getConfig().roots);
          }
        },
        assertCurrent: () => {
          admission?.assertCurrent();
          if (!admittedLeases.length) return;
          const liveConfig = getConfig();
          if (liveConfig.multiAgent.autoWorktrees !== true) {
            throw new Error('WORKTREE_POLICY_CHANGED: automatic worker isolation was disabled during the spawn.');
          }
          for (const lease of admittedLeases) {
            if (!liveConfig.roots.some(root => root.name === lease.approvedRoot.name &&
              nodePath.resolve(root.path) === nodePath.resolve(lease.approvedRoot.path))) {
              throw new WorkerWorktreeError('WORKTREE_ROOT_CHANGED', 'the owning approved root was revoked during worker admission');
            }
          }
        }
      } : undefined);
  } catch (error) {
    staged.rollback();
    // An unaccepted spawn never opened a worker chat, but user files can appear in a
    // checkout between a Git status check and `git worktree remove`. Even non-force
    // removal may erase ignored files. Retain these newly created leases on failure;
    // they are not broker-admitted and can be inspected/disposed of explicitly later.
    // In particular, a retry must not take another user's branch or remove its files.
    if (allocated.length) {
      const retained = allocated.map(lease => lease.worktreePath).join(', ');
      logWarn(`multi-agent: spawn failed (${error instanceof Error ? error.message : String(error)}); ${allocated.length} unaccepted managed worktree(s) retained for safe inspection: ${retained}`);
      throw new Error(`WORKTREE_ROLLBACK_RETAINED: ${allocated.length} unaccepted Git checkout(s) were kept to protect user files. Inspect the local app logs for their locations and the allocation error.`);
    }
    if (allocationAttempted) {
      // Even the first failed allocation can include a native path in a Git or
      // filesystem error (for example an unsafe managed parent directory).
      // Only a trusted worktree error code crosses the model-facing boundary.
      logWarn(`multi-agent: worker allocation failed: ${error instanceof Error ? error.message : String(error)}`);
      const code = error instanceof WorkerWorktreeError ? error.code : 'WORKTREE_ALLOCATION_FAILED';
      // A fixed, path-free reason the user can act on may cross; any other stays in the log.
      const hint = code === 'WORKTREE_STORAGE_UNAVAILABLE'
        ? 'Worker checkouts are kept next to the repository, inside an approved folder, so the approved folder must contain the repository rather than be it. Ask the user to approve the folder that contains this repository, or to turn off "Isolate new workers in Git worktrees" in Settings.'
        : 'See local app logs for details.';
      throw new Error(`${code}: isolated Git checkout allocation failed. ${hint} The worker spawn was rolled back.`);
    }
    throw error;
  }
  // Keep provisional workspaces out of the cwd cache until the broker has accepted
  // their owners. A failed stage retains its checkout but exposes no orphan cwd.
  for (const lease of admittedLeases) {
    setWorkspaceFor(`agent:${lease.runId}:${lease.agentId}`, lease.workspace);
  }
  if (admission?.workspace) {
    for (const agentId of staged.newlyStagedWorkerIds) {
      if (!admittedLeases.some(lease => lease.agentId === agentId)) setWorkspaceFor(`agent:${staged.runId}:${agentId}`, admission.workspace);
    }
  }
  const { created, becamePrime, runId, defaultNotes } = staged;
  return { created, becamePrime, runId, defaultNotes, isolationNotes };
}
