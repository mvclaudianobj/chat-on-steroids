import { MAX_CHAT_STYLE_CHARS } from '../shared/chat-style.js';
import { DEFAULT_PHONE_PUSH } from '../shared/phone-push.js';
import { CHAT_SLOTS, type ChatSlot, type SlotConfig } from '../shared/slots.js';
import {
  SLOT_SETUP_MIGRATION_VERSION, migrateSlotSetupProfile, migrateSecondarySetupOwners, activeSlotSetupProblem,
  type SlotSetupMigrationJournal
} from './slot-setup-profiles.js';
import { DEFAULT_HELPER_CHAT_MODEL, SUPERSEDED_HELPER_CHAT_MODELS } from '../shared/chat-models.js';
import { UI_LANGUAGES } from '../shared/ui-language.js';
import { DEFAULT_RECORDING_STORAGE_GIB, REASONING_EFFORTS, RECORDING_STORAGE_LIMITS_GIB, type RecordingStorageLimitGiB } from '../shared/session.js';
import { appearanceSchema } from './appearance-schema.js';
import { BROWSER_BRIDGE_PORTS } from '../shared/browser-bridge.js';
import { CONNECTOR_SUFFIX_MAX, CONNECTOR_SUFFIX_PATTERN } from '../shared/connector-names.js';
import { CUSTOM_CONTINUE_MAX_CHARS } from '../shared/recovery.js';
/**
 * Non-secret settings, stored as one small JSON file in the app's userData folder.
 * No database: there are at most a handful of roots and a dozen booleans.
 *
 * Everything read from disk is re-validated, because a hand-edited or corrupted file
 * must not be able to widen permissions or smuggle in a root that was never approved.
 */

import { promises as fs, renameSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import {
  CAPABILITIES,
  CHAT_BROWSERS,
  DEFAULT_CAPABILITIES,
  GOAL_MODES,
  GOAL_PROVIDERS,
  GOAL_REASONING_LEVELS,
  WRITE_CAPABILITIES,
  type Capabilities,
  DESKTOP_CAPABILITIES,
  type CompactionSettings,
  type Config,
  type GoalSettings,
  type MultiAgentSettings,
  type Root,
  type SessionSettings
} from '../shared/types.js';
import {
  DEFAULT_GOAL_MODEL,
  DEFAULT_GOAL_LOOP_SYSTEM_PROMPT,
  DEFAULT_GOAL_OBJECTIVE_SYSTEM_PROMPT,
  DEFAULT_GOAL_SYSTEM_PROMPT,
  MAX_GOAL_SYSTEM_PROMPT_CHARS,
  SUPERSEDED_GOAL_LOOP_SYSTEM_PROMPTS,
  SUPERSEDED_GOAL_OBJECTIVE_SYSTEM_PROMPTS,
  SUPERSEDED_GOAL_SYSTEM_PROMPTS
} from '../shared/goal.js';
import { DEFAULT_HANDOFF_LENGTH, DEFAULT_HANDOFF_PROMPT, HANDOFF_LENGTHS, MAX_HANDOFF_PROMPT_CHARS } from '../shared/handoff.js';
import { logError, logInfo, logWarn } from './logger.js';
import { APP_VERSION } from './version.js';
import { RESERVED_ROOT_NAMES } from './sandbox.js';
import { defaultSecondarySlotPorts } from './slot-ports.js';
import { capabilitiesForPlatform } from './platform.js';
import {
  MAX_COMMAND_ALLOWLIST_RULES,
  MAX_COMMAND_ALLOWLIST_RULE_CHARS,
  validateCommandAllowlistRule
} from '../shared/command-allowlist.js';

export const browserBridgePortSchema = z.union([z.literal('auto'), z.literal(BROWSER_BRIDGE_PORTS)]);

const slotConfigSchema = z.object({
  slot: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  enabled: z.boolean().optional(),
  label: z.string().trim().min(1).max(60),
  browser: z.enum(CHAT_BROWSERS),
  externalBrowserEnabled: z.boolean().optional(),
  profileId: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9._:-]+$/).optional(),
  setupProfileId: z.string().min(1).max(64).optional(),
  bridgePort: z.number().int().min(1024).max(65535).optional(),
  mcpPort: z.number().int().min(1024).max(65535).optional(),
  allowedPlugins: z.array(z.string().min(1).max(80)).max(24).optional(),
  pluginPolicyEpoch: z.number().int().nonnegative().optional(),
  vaultResetPending: z.boolean().optional(),
  tabsToKeepOpen: z.number().int().min(1).max(50).nullable(),
  closeIdleTabsMinutes: z.number().int().min(1).max(1440).nullable(),
  historyReadBudgetPerMinute: z.number().int().min(1).max(120)
}).strict();

const slotsSchema = z.object({
  1: slotConfigSchema.extend({ slot: z.literal(1) }),
  2: slotConfigSchema.extend({ slot: z.literal(2) }),
  3: slotConfigSchema.extend({ slot: z.literal(3) })
}).strict();

/** Only non-secret slot preferences go into the crash journal; never API keys. */
const slotSetupJournalSchema = z.discriminatedUnion('state', [
  z.object({ version: z.literal(SLOT_SETUP_MIGRATION_VERSION), state: z.literal('prepared'), previousSlots: slotsSchema }).strict(),
  z.object({ version: z.literal(SLOT_SETUP_MIGRATION_VERSION), state: z.literal('committed') }).strict()
]);

const SECONDARY_SLOT_BRIDGE_PORT_MIGRATION_VERSION = 1;

/** No credential, cookie or browser profile ever travels from slot 1 to other slots. */
function defaultSlots(legacy: Pick<Config['ui'], 'chatBrowser' | 'tabsToKeepOpen' | 'closeIdleTabsMinutes'>):
  Record<ChatSlot, SlotConfig> {
  return {
    1: { slot: 1, enabled: true, label: 'Slot 1', browser: legacy.chatBrowser ?? 'chrome',
      tabsToKeepOpen: legacy.tabsToKeepOpen ?? null,
      closeIdleTabsMinutes: legacy.closeIdleTabsMinutes === undefined ? 5 : legacy.closeIdleTabsMinutes,
      historyReadBudgetPerMinute: 6 },
    2: { slot: 2, enabled: false, label: 'Slot 2', browser: 'chrome', ...defaultSecondarySlotPorts(2), tabsToKeepOpen: null,
      closeIdleTabsMinutes: 5, historyReadBudgetPerMinute: 6 },
    3: { slot: 3, enabled: false, label: 'Slot 3', browser: 'chrome', ...defaultSecondarySlotPorts(3), tabsToKeepOpen: null,
      closeIdleTabsMinutes: 5, historyReadBudgetPerMinute: 6 }
  };
}

/** Salvage individual damaged slot fields without losing the pre-slots slot-1 choices. */
function migrateSlotsOnLoad(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const draft = structuredClone(value) as Record<string, unknown>;
  if (!draft.ui || typeof draft.ui !== 'object' || Array.isArray(draft.ui)) return draft;
  const ui = draft.ui as Record<string, unknown>;
  const legacyBrowser = z.enum(CHAT_BROWSERS).safeParse(ui.chatBrowser);
  const legacyTabs = z.number().int().min(1).max(50).safeParse(ui.tabsToKeepOpen);
  const legacyIdle = z.number().int().min(1).max(1440).nullable().safeParse(ui.closeIdleTabsMinutes);
  const defaults = defaultSlots({
    chatBrowser: legacyBrowser.success ? legacyBrowser.data : 'chrome',
    tabsToKeepOpen: legacyTabs.success ? legacyTabs.data : undefined,
    closeIdleTabsMinutes: legacyIdle.success ? legacyIdle.data : 5
  });
  const stored = ui.slots && typeof ui.slots === 'object' && !Array.isArray(ui.slots)
    ? ui.slots as Record<string, unknown> : null;
  const bridgePortMigrationVersion = ui.secondarySlotBridgePortMigrationVersion;
  const migrateLegacyBridgePorts = bridgePortMigrationVersion === undefined;
  const validBridgePortMigrationMarker = z.number().int().min(1).safeParse(bridgePortMigrationVersion).success;
  if (!migrateLegacyBridgePorts && !validBridgePortMigrationMarker) {
    // Damaged migration metadata is not permission to rewrite a saved port.
    // Treat it as adopted so a valid custom/runtime fallback survives startup.
    logWarn('Secondary Slot bridge-port migration marker is malformed; preserving saved ports and treating migration as already adopted');
    ui.secondarySlotBridgePortMigrationVersion = SECONDARY_SLOT_BRIDGE_PORT_MIGRATION_VERSION;
  }
  const repaired = { ...defaults };
  for (const slot of CHAT_SLOTS) {
    const source = stored?.[String(slot)];
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    const item = source as Record<string, unknown>;
    const fallback = defaults[slot];
    const fields = slotConfigSchema.shape;
    const valid = Object.fromEntries(Object.entries(fields).flatMap(([key, schema]) => {
      if (key === 'slot') return [];
      const result = schema.safeParse(item[key]);
      return result.success ? [[key, result.data]] : [];
    }));
    if (migrateLegacyBridgePorts) {
      // Before this versioned migration, these exact values were generated defaults.
      // The same range is still used for runtime fallback, so never reinterpret them
      // after adoption: a later startup must preserve the effective persisted port.
      const previousBridgeDefault = slot === 2 ? 48_760 : slot === 3 ? 48_761 : null;
      if (previousBridgeDefault !== null && valid.bridgePort === previousBridgeDefault)
        valid.bridgePort = fallback.bridgePort;
    }
    repaired[slot] = { ...fallback, ...valid, slot };
  }
  ui.slots = repaired;
  if (migrateLegacyBridgePorts)
    ui.secondarySlotBridgePortMigrationVersion = SECONDARY_SLOT_BRIDGE_PORT_MIGRATION_VERSION;
  // Slot 1 remains the single authority; these keys are compatibility projections.
  // Preserve malformed legacy values until the existing unreadable-preference
  // recovery has copied the original settings file for inspection.
  if (legacyBrowser.success || ui.chatBrowser === undefined) ui.chatBrowser = repaired[1].browser;
  if (legacyTabs.success || ui.tabsToKeepOpen === undefined) {
    if (repaired[1].tabsToKeepOpen === null) delete ui.tabsToKeepOpen;
    else ui.tabsToKeepOpen = repaired[1].tabsToKeepOpen;
  }
  if (legacyIdle.success || ui.closeIdleTabsMinutes === undefined)
    ui.closeIdleTabsMinutes = repaired[1].closeIdleTabsMinutes;
  return draft;
}

/**
 * Defaults for the newer sections, in one place so the schema and defaultConfig()
 * cannot drift apart.
 *
 * Recording is always ON and retained without an age limit. Everything the app is actually
 * for — the readable timeline, Compact & resume, and agent attribution — reads that durable
 * history. It writes only to this app's own data folder and uploads nothing. The separate
 * bounded image store keeps its own quota and explicit cleanup controls.
 *
 * Existing configs still keep every explicit permission choice. Fresh installs are different:
 * the Home screen is meant to start fully usable, so every tool permission and the agents
 * surface begin enabled. The migration defaults below remain conservative so an upgrade never
 * widens an older config merely because a field did not exist when that config was written.
 */
/**
 * Where the pressure meter turns amber and red.
 *
 * These are measured in *this app's* units — `estimateTokens`, four characters to a token,
 * over the events it kept — and not in whatever ChatGPT counts. The two are not the same
 * number and never will be: the app cannot see the system prompt, the memory, the file
 * attachments or the model's own reasoning, and ChatGPT's counter is private.
 *
 * So the thresholds are local policy, not a claim about a published context window. For an
 * unknown model window, use the conservative 400k fallback: warn at 62.5%, start proactive
 * recreation at 75%, and mark 83% as the local urgent line. These are fallback fractions,
 * never a claim about the provider's private context counter.
 *
 * 250k/300k leave room for a compaction brief before the local urgent line. The provider ceiling
 * varies by account/model, so these remain local estimates rather than claims about capacity.
 *
 * All of it remains a setting, because the real ceiling moves with the account, the model
 * and the size of what is attached.
 */
const DEFAULT_CONTEXT_WINDOW = 400_000;
const DEFAULT_CONTEXT_THRESHOLD = Math.round(DEFAULT_CONTEXT_WINDOW * 0.625);
const DEFAULT_COMPACTION_THRESHOLD = Math.round(DEFAULT_CONTEXT_WINDOW * 0.75);
/** Only the sizes Settings offers; anything else in a hand-edited file falls back to the default. */
const recordingStorageLimit = z.number()
  .refine(size => (RECORDING_STORAGE_LIMITS_GIB as readonly number[]).includes(size))
  .transform(size => size as RecordingStorageLimitGiB);

const DEFAULT_SESSIONS: SessionSettings = {
  record: true,
  retainDays: 0,
  advisoryTokens: DEFAULT_CONTEXT_THRESHOLD,
  // Derived, never typed. The Chat panel writes `limit = threshold × 4/3` on every save,
  // so a default that did not already satisfy that relation would be a state the UI cannot
  // produce: the red line would move the first time anyone opened the panel and saved.
  limitTokens: Math.round((DEFAULT_CONTEXT_THRESHOLD * 4) / 3),
  storageLimitGiB: DEFAULT_RECORDING_STORAGE_GIB,
  checkWebChatTitles: false,
  renameWebChatTitles: false
};

/**
 * The 1.7.1 recalibration, applied once to configs that never chose their own numbers.
 *
 * Raising a default only helps a fresh install: every existing config was written with the
 * old figures spelled out, so it would keep the too-early warning forever. A stored pair
 * that is *exactly* the old defaults was never a decision — it is what the app wrote for
 * itself — so it moves. Anything else the user typed, and it stays put.
 */
const OLD_TOKEN_DEFAULTS = [
  { advisoryTokens: 180_000, limitTokens: 200_000 },
  { advisoryTokens: 300_000, limitTokens: 400_000 },
  { advisoryTokens: 400_000, limitTokens: 533_333 }
];
const DEFAULT_COMPACTION: CompactionSettings = {
  // On, at the advisory line.
  //
  // Automatic compaction is edge-triggered since 1.8: an old chat that merely opens above
  // this number does nothing. That is what makes the advisory line usable as the trigger —
  // the crossing turn still finishes and still writes its handoff, rather than the app
  // waiting for a chat that is already over the line and compacting it on sight.
  auto: true,
  autoTokens: DEFAULT_COMPACTION_THRESHOLD,
  handoffPrompt: DEFAULT_HANDOFF_PROMPT,
  handoffLength: DEFAULT_HANDOFF_LENGTH
};
/**
 * The goal loop's defaults.
 *
 * Off until explicitly enabled, with ChatGPT as the default response source.
 * API provider/model settings apply only when API is selected; saved choices remain exact.
 */
/**
 * The shipped Goal baseline. Keep the exact OpenRouter model id here rather than a provider
 * fallback or a local alias: changing providers after one failed request would also change the
 * protocol behaviour the Goal loop is validating. Existing user-selected models remain stored
 * verbatim; this value is only the fresh/repair default.
 */
export { DEFAULT_GOAL_MODEL } from '../shared/goal.js';
const DEFAULT_GOAL: GoalSettings = {
  backend: 'chatgpt',
  loopBackend: 'chatgpt',
  impulseMinutes: 0,
  loopIntervalMinutes: 0,
  idleReactivationMinutes: 720,
  includeToolCalls: false,
  helperModel: DEFAULT_HELPER_CHAT_MODEL,
  helperReasoning: 'high',
  reviewerModel: '',
  enabled: false,
  // The mode a fresh install runs the moment somebody flips the switch. Goal, because it is
  // the one that can end by itself: a loop that never stops is a deliberate choice, not a
  // default anybody should discover by turning something on.
  mode: 'goal',
  // Default for the optional API backend only; ChatGPT does not read this block.
  provider: { kind: 'openrouter', baseUrl: '' },
  model: DEFAULT_GOAL_MODEL,
  reasoning: 'default',
  prompt: DEFAULT_GOAL_SYSTEM_PROMPT,
  objectivePrompt: DEFAULT_GOAL_OBJECTIVE_SYSTEM_PROMPT,
  loopPrompt: DEFAULT_GOAL_LOOP_SYSTEM_PROMPT
};
// Two workers, not three: three concurrent workers reproducibly trips ChatGPT's rate limit
// ("too many requests"), which strands the run rather than making it faster.
const DEFAULT_MULTI_AGENT: MultiAgentSettings = {
  enabled: false,
  maxWorkers: 2,
  // Keep the company-wide worker pool bounded on a fresh install. Users can raise or lower
  // this value explicitly; each prime family's maxWorkers remains an additional limit.
  globalMaxWorkers: 3,
  chatsAtOnce: 0,
  allowUnattributedCalls: false,
  strictChatAllowlist: false,
  // Off: Goal/Loop chats are always recovered, and reopening anything else — a worker, a prime,
  // a plain chat that once called a tool — is the user's choice to make.
  recoverAgentTabs: false,
  // Off: waiting for a run's own workers before its next automatic step is a deliberate choice.
  // A chat that delegated nothing, and a chat with no run, never wait either way.
  waitForSubAgents: false,
  // Off by default on both fresh and migrated installs: Git workspace creation is opt-in.
  autoWorktrees: false,
  // Off: ending an OS process is a real side effect even though the worker identity survives.
  // The user must opt in before sleeping-worker runtime maintenance can terminate anything.
  endSleepingWorkerProcesses: false,
  // Off: archiving changes the user's ChatGPT chat list, so it is opt-in (#1460).
  archiveWorkerChats: false,
  archiveWorkerDelayMinutes: 2
};
/** Fresh-install exposure. Kept separate from migration defaults on purpose. */
const ALL_FIRST_LAUNCH_CAPABILITIES: Capabilities = Object.fromEntries(
  CAPABILITIES.map((capability) => [capability, true])
) as Capabilities;
// Unattributed calls start permitted on a fresh install for the same reason recording does:
// the ambiguity fences refuse work when the extension cannot *prove* the caller, and a new
// install is exactly where that evidence path is least likely to be healthy yet. Off, the
// first thing a user sees is CALLER_IDENTITY_REQUIRED; on, the work runs and its activity is
// still labelled Unattributed rather than guessed onto a chat. This relaxes only the fences —
// a positively known dormant/retired/ended worker is refused either way. `DEFAULT_MULTI_AGENT`
// keeps `false` so an upgrade never relaxes an older config merely because the field was
// absent when that config was written.
const FIRST_LAUNCH_MULTI_AGENT: MultiAgentSettings = {
  ...DEFAULT_MULTI_AGENT,
  enabled: true,
  allowUnattributedCalls: true
};

const rootSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(32)
    .regex(/^[a-z0-9][a-z0-9._-]*$/, 'Root names are lowercase letters, digits, dot, dash, underscore'),
  path: z.string().min(2).max(4096),
  // A folder on a server (#1469): the same address rules as parseRemote, and an absolute path.
  remote: z.object({
    host: z.string().min(1).max(255).regex(/^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?(?:[A-Za-z0-9_][A-Za-z0-9._-]*|[0-9A-Fa-f:.]+)$/),
    port: z.number().int().min(1).max(65535).optional(),
    path: z.string().min(1).max(4096).regex(/^\//),
    profileId: z.string().uuid().optional()
  }).optional()
});

/**
 * Repairs root names from older/hand-edited configs without ever publishing an ambiguous
 * virtual namespace. Reserved names and duplicates are renamed deterministically in input
 * order, preserving the first usable spelling and suffixing later collisions.
 */
function uniqueStoredRoots(roots: Root[]): Root[] {
  const used = new Set<string>();
  const nextFree = (wanted: string): string => {
    const reserved = RESERVED_ROOT_NAMES.has(wanted);
    const base = reserved ? `${wanted}-folder` : wanted;
    let candidate = base.slice(0, 32);
    for (let suffix = 2; RESERVED_ROOT_NAMES.has(candidate) || used.has(candidate); suffix++) {
      const tail = `-${suffix}`;
      candidate = `${base.slice(0, Math.max(1, 32 - tail.length))}${tail}`;
    }
    return candidate;
  };
  return roots.map((root) => {
    const name = nextFree(root.name);
    used.add(name);
    return name === root.name ? root : { ...root, name };
  });
}

/**
 * Migrates configs written before the tools were consolidated.
 *
 * `powershell` and `command` used to be one tool each and are now the single
 * `exec_command`, so a user who had granted only PowerShell keeps the ability they
 * chose. `deleteFolder` is dropped rather than folded into `deleteFile`: they were never
 * the same permission, and quietly turning one into the other would widen what the user
 * approved. Both keys are removed afterwards so the file stops carrying dead permissions.
 */
function migrateCapabilities(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const caps = { ...(value as Record<string, unknown>) };
  if (caps['powershell'] === true) caps['command'] = true;
  delete caps['powershell'];
  delete caps['deleteFolder'];
  return caps;
}

// Missing capability keys are filled from safe defaults so adding a new optional
// permission in an update never resets an existing user's folders/tunnel settings.
const capabilitiesSchema = z
  .preprocess(
    migrateCapabilities,
    z.object(
      Object.fromEntries(CAPABILITIES.map((c) => [c, z.boolean().optional()])) as Record<
        (typeof CAPABILITIES)[number],
        z.ZodOptional<z.ZodBoolean>
      >
    )
  )
  .transform((caps) => ({ ...DEFAULT_CAPABILITIES, ...caps }) as Capabilities);

/**
 * The user's own MCP instructions.
 *
 * Empty by default, and deliberately so: the connector instructions are how the app explains
 * its own tools, and inventing text on the user's behalf there would put words the app cannot
 * honour in front of the model.
 */
export const MAX_MCP_INSTRUCTIONS_CHARS = 4000;
const DEFAULT_MCP = { instructions: '', persistentUrls: false, suppressUnattributedNotices: false, browserToolsEnabled: true } as const;
/** Off for fresh installs and for every config written before the switches existed. */
const DEFAULT_CONTROL_API = { enabled: false, bind: { kind: 'loopback' }, allowActions: false, coreTools: false, companyChatApproval: 'auto' } as const;
/** Off for fresh installs and for every config written before the switch existed. */
const DEFAULT_PROJECTS = { codeCheckpoints: false } as const;
const DEFAULT_COMMAND_ALLOWLIST = { enabled: false, mode: 'allow', rules: [] } as const;
const commandAllowlistRuleSchema = z.string().max(MAX_COMMAND_ALLOWLIST_RULE_CHARS).superRefine((rule, ctx) => {
  const message = validateCommandAllowlistRule(rule);
  if (message) ctx.addIssue({ code: 'custom', message });
});

/** The damaged phone server is said once per start: the schema runs on every config read. */
/** #1856: a damaged saved chat style falls back to the built-in text, said once per load and never with its content. */
function chatStyleField(field: 'chatPersonality' | 'chatWritingStyle') {
  return z.string().max(MAX_CHAT_STYLE_CHARS).optional().catch(({ input }) => {
    logWarn(`config: the saved ui.${field} was damaged (${typeof input === 'string' ? 'too long' : 'not text'}); new chats use the built-in text`);
    return undefined;
  });
}

let damagedPhoneServerLogged = false;

const configSchema = z.object({
  // A config written by hand — or by a build before `/skills` was reserved — must not be
  // able to claim a reserved virtual root. Renamed rather than rejected: a single bad root
  // name is not a reason to throw away the whole config and every other approved folder.
  roots: z
    .array(rootSchema)
    .max(32)
    .transform(uniqueStoredRoots),
  capabilities: capabilitiesSchema,
  readOnly: z.boolean(),
  commandAllowlist: z.object({
    enabled: z.boolean(),
    mode: z.enum(['allow', 'deny']).optional().default('allow'),
    rules: z.array(commandAllowlistRuleSchema).max(MAX_COMMAND_ALLOWLIST_RULES)
  }).optional().default({ ...DEFAULT_COMMAND_ALLOWLIST, rules: [] }),
  tunnel: z.object({
    profileId: z.string().min(1).max(64).optional(),
    profileName: z.string().trim().min(1).max(80).optional(),
    profileEpoch: z.number().int().nonnegative().optional(),
    kind: z.enum(['openai', 'cloudflared', 'manual']),
    tunnelId: z.string().max(128),
    // Optional with an empty default, so a config written before the connector split
    // loads unchanged and simply has no Desktop tunnel yet — which is also the correct
    // state for it, since the user has not created that connector in ChatGPT either.
    desktopTunnelId: z.string().max(128).optional().default(''),
    pluginsTunnelId: z.string().max(128).optional().default(''),
    binaryPath: z.string().max(4096)
  }),
  // A damaged value falls back to the plain names instead of failing the whole file.
  connectorSuffix: z.string().trim().max(CONNECTOR_SUFFIX_MAX).regex(CONNECTOR_SUFFIX_PATTERN).optional().catch(undefined),
  setupProfiles: z.array(z.object({
    id: z.string().min(1).max(64), name: z.string().trim().min(1).max(80),
    tunnelId: z.string().max(128), desktopTunnelId: z.string().max(128), pluginsTunnelId: z.string().max(128)
  })).max(11).refine(rows => new Set(rows.map(row => row.id)).size === rows.length, 'Duplicate setup profile').optional(),
  ui: z.object({
    slots: slotsSchema.optional(),
    marksSystemPromptEnabled: z.boolean().optional().default(true).catch(true),
    marksPreferredName: z.string().trim().max(80).optional().catch(undefined),
    appearance: appearanceSchema.optional().catch(undefined),
    autoContinue: z.boolean().optional().default(true),
    defaultChatModel: z.string().trim().min(1).max(80).optional().catch(undefined),
    defaultChatReasoning: z.enum(REASONING_EFFORTS).optional().catch(undefined),
    chatBrowser: z.enum(CHAT_BROWSERS).optional().default('chrome'),
    /** Where a minimized built-in browser window goes. */
    cosBrowserMinimize: z.enum(['taskbar', 'tray']).optional().default('taskbar'),
    /**
     * #1804: ask before a desktop step takes the real mouse or keyboard. Off unless chosen. A damaged
     * value keeps asking (always), so a hand edit or a downgrade never turns the question off silently.
     */
    desktopAsk: z.enum(['off', 'active', 'always']).optional().catch(() => {
      logWarn('config: the saved ui.desktopAsk was damaged; the app asks before every desktop step until it is chosen again');
      return 'always' as const;
    }),
    /**
     * Desktop control for a call the app cannot tie to a chat (see mcp/desktop-caller.ts). Off unless
     * chosen, and separate from multiAgent.allowUnattributedCalls on purpose.
     */
    desktopUnattributed: z.boolean().optional().catch(() => {
      logWarn('config: the saved ui.desktopUnattributed was damaged; desktop control is used only for chats the app can name until it is chosen again');
      return undefined;
    }),
    linuxDesktopEnabled: z.boolean().optional().default(false).catch(false),
    linuxAllowedMonitors: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)).max(16).optional().catch(undefined),
    developerMode: z.boolean().optional(),
    playfulStatus: z.boolean().optional(),
    playfulContinue: z.boolean().optional(),
    announceTurns: z.boolean().optional(),
    // Empty, too long or damaged falls back to the built-in Continue phrases.
    customContinue: z.string().trim().min(1).max(CUSTOM_CONTINUE_MAX_CHARS).optional().catch(undefined),
    /** #1856: the person's Personality and Writing style for new chats; absent = default, '' = left out. */
    chatPersonality: chatStyleField('chatPersonality'),
    chatWritingStyle: chatStyleField('chatWritingStyle'),
    /**
     * #1794: the local program asked before each send the app makes by itself; absent or empty is off.
     * A damaged value stays set as one that is not on this computer, so the gate holds instead of opening.
     * The app never saves null (an empty field is left out), so a saved null is damage too.
     */
    sendCheckUrl: z.unknown().transform(value => value === undefined ? undefined
      : typeof value === 'string' ? value.trim().slice(0, 300) || undefined : 'damaged').optional(),
    /** Keep the chat at its end while it grows, in the app and on ChatGPT, until the reader scrolls up. */
    followOutput: z.boolean().optional().default(true),
    /** Each chat message's time above it. Off unless chosen; a damaged value reads as off. */
    showMessageTimes: z.boolean().optional().catch(() => {
      logWarn('config: the saved ui.showMessageTimes was damaged; message times stay hidden until the switch is set again');
      return undefined;
    }),
    mentionCore: z.boolean().optional().default(true),
    mentionPlugins: z.boolean().optional().default(false),
    language: z.enum(UI_LANGUAGES).optional(),
    // The version this install last started as; What's New shows once per real update (#1172).
    lastSeenVersion: z.string().trim().min(1).max(40).optional().catch(undefined),
    /** #1833: the first-run tour was taken, skipped or declined; it is not offered again. */
    tourDone: z.boolean().optional().catch(undefined),
    browserPreferences: z.object({ overwrite: z.boolean(), durations: z.boolean() }).strict().optional(),
    cosBrowserTrayHint: z.boolean().optional(),
    finishTool: z.boolean().optional(),
    planBackend: z.enum(['chatgpt', 'api']).optional(),
    finishAction: z.enum(['notify', 'goal']).optional(),
    finishHoldOnStop: z.boolean().optional(),
    finishLeadMinutes: z.number().int().min(3).max(5).optional(),
    backgroundChats: z.boolean().optional().default(true),
    backgroundPlacement: z.enum(['window', 'group']).optional().default('window').catch('window'),
    followUp: z.enum(['steer', 'queue']).optional().default('steer').catch('steer'),
    enterSends: z.boolean().optional().default(true),
    browserBridgePort: browserBridgePortSchema.optional().default('auto'),
    browserOnly: z.boolean().optional().default(false),
    autoRefreshPlugins: z.boolean().optional().default(false),
    autoRefreshPluginsAsked: z.boolean().optional().default(false),
    autoSelectSkills: z.boolean().optional().default(false),
    tabsToKeepOpen: z.number().int().min(1).max(50).optional(),
    closeIdleTabsMinutes: z.number().int().min(1).max(1440).nullable().optional().default(5),
    cosBrowserCacheCleanupEnabled: z.boolean().optional().default(true).catch(true),
    cosBrowserCacheCleanupIntervalDays: z.number().int().min(1).max(30).optional().default(1).catch(1),
    cosBrowserCacheIdleMinutes: z.number().int().min(5).max(240).optional().default(10).catch(10),
    cosBrowserCacheLastClearedAt: z.object({ 1: z.number().int().nonnegative().optional(), 2: z.number().int().nonnegative().optional(), 3: z.number().int().nonnegative().optional() }).optional().catch(undefined),
    minimizeToTray: z.boolean(),
    showTrayIcon: z.boolean().optional().default(true).catch(true),
    autoConnect: z.boolean(),
    startAtLogin: z.boolean().optional().default(false),
    turnNotifications: z.boolean().optional().default(true),
    archiveRetentionDays: z.number().int().min(0).max(3650).optional().default(30).catch(30),
    archiveRetentionPins: z.array(z.string().uuid()).max(500).optional().default([]).catch([]),
    archiveRetentionPinsReady: z.boolean().optional().default(false).catch(false),
    // #1802: a short sound when a chat needs you, fails or finishes. Missing means off.
    sounds: z.boolean().optional().default(false),
    approvalNoticeStyle: z.enum(['discreet', 'highlighted']).optional().default('discreet').catch('discreet'),
    // #1402: a fresh turn after this many minutes of one (0 = off). A malformed value keeps the default.
    rotateTurnMinutes: z.number().int().min(0).max(120).optional().default(30).catch(30),
    // On by default since 2.1.49 (user decision 2026-10-31); see adoptStopFallback for earlier configs.
    rotateStopFallback: z.boolean().optional().default(true).catch(true),
    /** Set once the default-on stop fallback was applied to this config (adoptStopFallback). */
    // A damaged marker reads as adopted: a person's saved off is kept (CodeRabbit on #1954).
    rotateStopFallbackAdopted: z.boolean().optional().catch(true),
    // Migration is one-shot. Missing is an older file; malformed means adopted,
    // so damaged metadata cannot overwrite a person's saved context thresholds.
    contextThresholdMigrationAdopted: z.boolean().optional().catch(true),
    // A malformed one-shot marker must not reset valid slot bindings or
    // trigger a migration again. Keep the saved slots and record a safe
    // diagnostic without logging the damaged value.
    secondarySetupOwnershipMigrationAdopted: z.boolean().optional().catch(() => {
      logWarn('Slot Setup ownership migration marker is malformed; preserving saved slot bindings and treating migration as already adopted');
      return true;
    }),
    // Missing means pre-migration; malformed means adopted to preserve saved fallback/custom ports.
    secondarySlotBridgePortMigrationVersion: z.number().int().min(1).optional().catch(1),
    // Reading Codex's and Claude Code's own logs for the Usage page (#482). Missing means on.
    localAppUsage: z.boolean().optional().default(true),
    claudeNativeLoopDefault: z.boolean().optional().default(false).catch(false),
    // Sleeping is the operating-system default. Keep Awake is an explicit opt-in while work runs;
    // preserve an existing saved choice, but do not infer consent from an omitted legacy field.
    keepAwake: z.boolean().optional().default(false),
    keepScreenAwake: z.boolean().optional().default(false),
    privacyScreenshots: z.boolean().optional().default(false),
    // Phone notifications through ntfy. Each field repairs on its own, so a damaged one never
    // turns the rest off. A damaged server is the exception: it switches them off with no server,
    // because falling back to ntfy.sh would send to a server nobody chose (a missing one is the default).
    phonePush: z.preprocess(raw => {
      if (!raw || typeof raw !== 'object' || !('server' in raw)) return raw;
      const server = (raw as { server: unknown }).server;
      if (typeof server === 'string' && server.length <= 2048) return raw;
      // Said once per start, never with the value: it may be anything a hand edit left there.
      if (!damagedPhoneServerLogged) { damagedPhoneServerLogged = true; logWarn('phone notifications: the saved server setting was damaged, so they are off until a server is chosen again'); }
      return { ...raw, enabled: false, server: '' };
    }, z.object({
      enabled: z.boolean().catch(false),
      ntfy: z.boolean().optional().default(true).catch(true),
      server: z.string().max(2048).optional().default(DEFAULT_PHONE_PUSH.server).catch(''),
      topic: z.string().max(64).catch(''),
      needsYou: z.boolean().catch(true),
      failures: z.boolean().catch(true),
      finishedAfterMinutes: z.number().int().min(0).max(240).nullable().catch(DEFAULT_PHONE_PUSH.finishedAfterMinutes),
      onlyWhenAway: z.boolean().catch(true),
      quietHours: z.object({ from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), to: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }).nullable().catch(null),
      includeDetails: z.boolean().catch(false),
      telegramSteer: z.boolean().optional().catch(undefined)
    })).optional().catch(undefined),
    // Masking credentials in tool output before ChatGPT sees them (#1797). On unless turned off.
    secretsShield: z.boolean().optional().default(true),
    // How far Commit in Review goes (#1824 follow-up): commit only, then ask to push, or push and
    // open a pull request. Remembered from the Commit dialog; missing or damaged means ask-push.
    commitFlow: z.enum(['commit', 'ask-push', 'pr']).optional().catch(undefined),
    // Dark is the design the app is drawn for, and a config written before the theme
    // existed has no stored answer to override — so it is the default rather than the
    // fallback. An explicit `light` is somebody's own choice and is never touched.
    theme: z.enum(['light', 'dark', 'system']).optional().default('dark')
  }),
  // Whole sections are optional, so a config written by an older build keeps working
  // and simply gains the new features switched off. The default object is spelled out
  // rather than left as {} because zod 4 returns a default as-is instead of parsing it.
  sessions: z
    .object({
      record: z.boolean().optional().default(DEFAULT_SESSIONS.record),
      retainDays: z.number().int().min(0).max(3650).optional().default(DEFAULT_SESSIONS.retainDays),
      advisoryTokens: z
        .number()
        .int()
        .min(10_000)
        .max(4_000_000)
        .optional()
        .default(DEFAULT_SESSIONS.advisoryTokens),
      limitTokens: z.number().int().min(10_000).max(4_000_000).optional().default(DEFAULT_SESSIONS.limitTokens),
      checkWebChatTitles: z.boolean().optional().catch(() => {
        logWarn('config: repaired invalid Web title check setting (defaulted to off)');
        return false;
      }).default(false),
      storageLimitGiB: recordingStorageLimit.catch(DEFAULT_RECORDING_STORAGE_GIB),
      renameWebChatTitles: z.boolean().default(false).catch(false)
    })
    // `record` and `retainDays` remain readable for old configs and wire compatibility, but
    // they are no longer user choices. Normalizing here covers disk load, renderer saves,
    // extension/config writers and direct updateConfig callers at one boundary.
    .transform((sessions) => ({ ...sessions, record: true, retainDays: 0 }))
    .optional()
    .default(() => ({ ...DEFAULT_SESSIONS, checkWebChatTitles: DEFAULT_SESSIONS.checkWebChatTitles ?? false, storageLimitGiB: DEFAULT_RECORDING_STORAGE_GIB, renameWebChatTitles: false })),
  compaction: z
    .object({
      auto: z.boolean().optional().default(DEFAULT_COMPACTION.auto),
      // The floor is high enough that the threshold cannot be set somewhere a fresh chat
      // is already past, which would compact every conversation the moment it started.
      autoTokens: z
        .number()
        .int()
        .min(10_000)
        .max(4_000_000)
        .optional()
        .default(DEFAULT_COMPACTION.autoTokens),
      // Existing configs predate this editor. Blank/oversized hand edits recover to the
      // shipped content policy; protocol framing remains outside this user-authored field.
      handoffPrompt: z
        .string()
        .max(MAX_HANDOFF_PROMPT_CHARS)
        .optional()
        .default(DEFAULT_COMPACTION.handoffPrompt)
        .transform((prompt) => prompt.trim() === '' ? DEFAULT_COMPACTION.handoffPrompt : prompt.trim())
        .catch(DEFAULT_COMPACTION.handoffPrompt),
      // Absent in every config before 2.1.27: those keep the shipped 10k–30k brief.
      handoffLength: z.enum(HANDOFF_LENGTHS).optional().default(DEFAULT_HANDOFF_LENGTH).catch(DEFAULT_HANDOFF_LENGTH)
    })
    .optional()
    .default({ ...DEFAULT_COMPACTION, handoffLength: DEFAULT_HANDOFF_LENGTH }),
  multiAgent: z
    .object({
      enabled: z.boolean().optional().default(DEFAULT_MULTI_AGENT.enabled),
    defaultModel: z.string().max(80).optional(),
    defaultReasoning: z.enum(['', ...REASONING_EFFORTS]).optional(),
      maxWorkers: z.number().int().min(1).max(8).optional().default(DEFAULT_MULTI_AGENT.maxWorkers),
      globalMaxWorkers: z.number().int().min(0).max(64).optional().default(DEFAULT_MULTI_AGENT.globalMaxWorkers ?? 3),
      chatsAtOnce: z.number().int().min(0).max(10).optional().default(0).catch(0),
      allowUnattributedCalls: z.boolean().optional().default(DEFAULT_MULTI_AGENT.allowUnattributedCalls),
      strictChatAllowlist: z.boolean().optional().default(DEFAULT_MULTI_AGENT.strictChatAllowlist ?? false),
      recoverAgentTabs: z.boolean().optional().default(DEFAULT_MULTI_AGENT.recoverAgentTabs),
      waitForSubAgents: z.boolean().optional().default(DEFAULT_MULTI_AGENT.waitForSubAgents ?? false),
      autoWorktrees: z.boolean().optional().default(DEFAULT_MULTI_AGENT.autoWorktrees ?? false),
      endSleepingWorkerProcesses: z.boolean().optional().default(DEFAULT_MULTI_AGENT.endSleepingWorkerProcesses ?? false),
      archiveWorkerChats: z.boolean().optional().default(DEFAULT_MULTI_AGENT.archiveWorkerChats ?? false),
      archiveWorkerDelayMinutes: z.number().int().min(1).max(1440).optional().default(2)
    })
    .optional()
    .default({
      enabled: DEFAULT_MULTI_AGENT.enabled,
      maxWorkers: DEFAULT_MULTI_AGENT.maxWorkers,
      globalMaxWorkers: DEFAULT_MULTI_AGENT.globalMaxWorkers ?? 3,
      chatsAtOnce: DEFAULT_MULTI_AGENT.chatsAtOnce ?? 0,
      allowUnattributedCalls: DEFAULT_MULTI_AGENT.allowUnattributedCalls,
      strictChatAllowlist: DEFAULT_MULTI_AGENT.strictChatAllowlist ?? false,
      recoverAgentTabs: DEFAULT_MULTI_AGENT.recoverAgentTabs,
      waitForSubAgents: DEFAULT_MULTI_AGENT.waitForSubAgents ?? false,
      autoWorktrees: DEFAULT_MULTI_AGENT.autoWorktrees ?? false,
      endSleepingWorkerProcesses: DEFAULT_MULTI_AGENT.endSleepingWorkerProcesses ?? false,
      archiveWorkerChats: DEFAULT_MULTI_AGENT.archiveWorkerChats ?? false,
      archiveWorkerDelayMinutes: 2
    }),
  // An empty model id is repaired rather than rejected: the id is free text from a
  // provider listing that changes weekly, and a config that lost it must still load with
  // every root and permission in it intact.
  goal: z
    .object({
      impulseMinutes: z.number().int().min(0).max(60).optional().default(0).catch(0),
      // Older custom values above an hour migrate to the new supported ceiling.
      loopIntervalMinutes: z.number().int().min(0).max(1440).transform(value => Math.min(value, 60)).optional().default(0).catch(0),
      idleReactivationMinutes: z.number().int().min(60).max(10_080).optional().default(720).catch(720),
      includeToolCalls: z.boolean().optional().default(false),
      enabled: z.boolean().optional().default(DEFAULT_GOAL.enabled),
      backend: z.enum(['api', 'chatgpt', 'templates']).optional().default('chatgpt'),
      loopBackend: z.enum(['api', 'chatgpt']).optional().default('chatgpt'),
      helperModel: z.string().trim().min(1).max(80).optional().default(DEFAULT_HELPER_CHAT_MODEL).catch(DEFAULT_HELPER_CHAT_MODEL),
      helperReasoning: z.enum(REASONING_EFFORTS).optional().default('high').catch('high'),
      // Off when damaged: a reviewer costs a second model pass per step, so nothing turns it on by guess.
      reviewerModel: z.string().trim().max(80).optional().default('').catch(''),
      // Repaired rather than rejected for the same reason `reasoning` below is: a config
      // written by a version that knows one more mode than this one must not send every root
      // and permission in the file through conservative recovery over a single word.
      mode: z.enum(GOAL_MODES).optional().default(DEFAULT_GOAL.mode).catch(DEFAULT_GOAL.mode),
      provider: z
        .object({
          // Repaired rather than rejected like `mode` above: a config written by a version
          // that knows one more provider than this one must not invalidate every root and
          // permission in the file over a single word.
          kind: z.enum(GOAL_PROVIDERS).optional().default('openrouter').catch('openrouter'),
          // Stored verbatim and validated at draft time: a URL cannot be repaired the way an
          // enum can, and silently rewriting it would point a key at a host nobody chose.
          baseUrl: z.string().max(2048).optional().default('')
        })
        .optional()
        .default({ ...DEFAULT_GOAL.provider }),
      model: z
        .string()
        .max(160)
        .optional()
        .default(DEFAULT_GOAL.model)
        .transform((model) => (model.trim() === '' ? DEFAULT_GOAL.model : model.trim())),
      // Repaired for the same reason, and one this section is specifically exposed to: the
      // set of levels is a provider's vocabulary, so a config written by a version that
      // knows one more of them than this one does is a config this app will meet. Rejecting
      // it would send the whole file — every root, every permission — through conservative
      // recovery over a word in one field nobody would miss.
      reasoning: z
        .enum(GOAL_REASONING_LEVELS)
        .optional()
        .default(DEFAULT_GOAL.reasoning)
        .catch(DEFAULT_GOAL.reasoning),
      // Existing configs predate the editor, and a hand-edited blank prompt must not turn
      // Goal Mode into an unconstrained continuation model. Both adopt the strong default.
      prompt: z
        .string()
        .max(MAX_GOAL_SYSTEM_PROMPT_CHARS)
        .optional()
        .default(DEFAULT_GOAL.prompt)
        .transform((prompt) => (prompt.trim() === '' ? DEFAULT_GOAL.prompt : prompt.trim()))
        .catch(DEFAULT_GOAL.prompt),
      // Repaired exactly like `prompt` above, and for the same reason: a config predating the
      // second editor, or hand-edited to blank, must not leave the goal driver running with no
      // instruction at all. Both fall back to the shipped default rather than to emptiness.
      objectivePrompt: z
        .string()
        .max(MAX_GOAL_SYSTEM_PROMPT_CHARS)
        .optional()
        .default(DEFAULT_GOAL.objectivePrompt)
        .transform((prompt) =>
          prompt.trim() === '' ? DEFAULT_GOAL.objectivePrompt : prompt.trim()
        )
        .catch(DEFAULT_GOAL.objectivePrompt),
      // The third editor, repaired exactly like the two above. Loop is the mode that cannot
      // stop on its own, so an empty instruction here would be an unconstrained model typing
      // into somebody's chat forever — the one shape this section must never load in.
      loopPrompt: z
        .string()
        .max(MAX_GOAL_SYSTEM_PROMPT_CHARS)
        .optional()
        .default(DEFAULT_GOAL.loopPrompt)
        .transform((prompt) => (prompt.trim() === '' ? DEFAULT_GOAL.loopPrompt : prompt.trim()))
        .catch(DEFAULT_GOAL.loopPrompt)
    })
    .optional()
    .default({ ...DEFAULT_GOAL, backend: 'chatgpt', loopBackend: 'chatgpt', impulseMinutes: 0, loopIntervalMinutes: 0,
      idleReactivationMinutes: 720, includeToolCalls: false, helperModel: DEFAULT_HELPER_CHAT_MODEL, helperReasoning: 'high', reviewerModel: '' }),
  mcp: z
    .object({
      // Repaired rather than rejected, like the Goal prompts above: this is free text a person
      // typed, and one over-long or malformed field must not send the whole config — every
      // root, every permission — through conservative recovery.
      instructions: z
        .string()
        .optional()
        .default(DEFAULT_MCP.instructions)
        .transform((value) => value.slice(0, MAX_MCP_INSTRUCTIONS_CHARS).trim())
        .catch(DEFAULT_MCP.instructions),
      // Opt-in only: a malformed value repairs to off, the rotating default.
      persistentUrls: z.boolean().optional().default(false).catch(false),
      suppressUnattributedNotices: z.boolean().optional().default(false).catch(false),
      browserToolsEnabled: z.boolean().optional().default(true).catch(true)
    })
    .optional()
    .default({ ...DEFAULT_MCP })
    .catch({ ...DEFAULT_MCP }),
  // A malformed value falls back to off rather than to conservative recovery: the switches can
  // only ever widen access, so "off" is the safe repair and the rest of the file stays valid.
  // Each field repairs on its own, so a bad `allowActions` cannot switch the API itself off, and
  // actions never outlive the API: a hand-edited `{ enabled: false, allowActions: true }` loads as off.
  controlApi: z
    .object({
      enabled: z.boolean().optional().default(DEFAULT_CONTROL_API.enabled).catch(DEFAULT_CONTROL_API.enabled),
      bind: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('loopback') }).strict(),
        z.object({ kind: z.literal('overlay'),
          interfaceName: z.string().regex(/^(?:wg_zt(?:\d+)?|tailscale.*)$/),
          address: z.string().refine(isIPv4, 'Expected an IPv4 address')
        }).strict()
      ]).optional().default({ kind: 'loopback' }).catch({ kind: 'overlay', interfaceName: '__invalid__', address: '0.0.0.0' }),
      allowActions: z.boolean().optional().default(DEFAULT_CONTROL_API.allowActions).catch(DEFAULT_CONTROL_API.allowActions),
      coreTools: z.boolean().optional().default(DEFAULT_CONTROL_API.coreTools).catch(DEFAULT_CONTROL_API.coreTools),
      // Approval a Codex chat created in the Empresa project through the control API/Core tools starts with.
      companyChatApproval: z.enum(['ask', 'auto']).optional().default(DEFAULT_CONTROL_API.companyChatApproval).catch(DEFAULT_CONTROL_API.companyChatApproval)
    })
    .transform((value) => ({ enabled: value.enabled, bind: value.bind, allowActions: value.enabled && value.allowActions,
      coreTools: value.enabled && value.allowActions && value.coreTools, companyChatApproval: value.companyChatApproval }))
    .optional()
    .default({ ...DEFAULT_CONTROL_API })
    .catch({ ...DEFAULT_CONTROL_API }),
  // Opt-in, so a malformed value repairs to off without touching the rest of the file.
  projects: z
    .object({
      codeCheckpoints: z.boolean().optional().default(DEFAULT_PROJECTS.codeCheckpoints).catch(DEFAULT_PROJECTS.codeCheckpoints)
    })
    .optional()
    .default({ ...DEFAULT_PROJECTS })
    .catch({ ...DEFAULT_PROJECTS })
});

/**
 * Fresh-install Desktop exposure differs by host. Windows starts the Desktop group on. macOS has
 * a native backend too, but it starts **off** and is switched on by the user: every Desktop
 * action there also needs Screen Recording / Accessibility consent from System Settings, and a
 * fresh install must not publish a second connector nobody can use yet. Unsupported hosts mask
 * the group at the platform boundary while preserving stored choices for a moved config.
 */
function firstLaunchCapabilities(platform: NodeJS.Platform, release?: string): Capabilities {
  const capabilities = capabilitiesForPlatform({ ...ALL_FIRST_LAUNCH_CAPABILITIES }, platform, release);
  if (platform === 'darwin') for (const capability of DESKTOP_CAPABILITIES) capabilities[capability] = false;
  return capabilities;
}

export function defaultConfig(platform: NodeJS.Platform = process.platform, release?: string): Config {
  return {
    roots: [],
    capabilities: firstLaunchCapabilities(platform, release),
    readOnly: false,
    commandAllowlist: { ...DEFAULT_COMMAND_ALLOWLIST, rules: [] },
    tunnel: { kind: 'openai', tunnelId: '', desktopTunnelId: '', binaryPath: '' },
    // Fresh installs refresh changed connector tools on their own: a permission chosen in Setup
    // changes the tool list, and nothing else tells a new user to refresh the plugin in ChatGPT.
    // Older configs keep the schema default (off).
      ui: { slots: defaultSlots({ chatBrowser: 'chrome', tabsToKeepOpen: undefined, closeIdleTabsMinutes: 5 }), closeIdleTabsMinutes: 5, cosBrowserCacheCleanupEnabled: true, cosBrowserCacheCleanupIntervalDays: 1, cosBrowserCacheIdleMinutes: 10, cosBrowserCacheLastClearedAt: {}, marksSystemPromptEnabled: true, minimizeToTray: true, showTrayIcon: true, autoConnect: false, startAtLogin: false, keepAwake: true, keepScreenAwake: false, cosBrowserMinimize: 'taskbar', turnNotifications: true, archiveRetentionDays: 30, archiveRetentionPins: [], archiveRetentionPinsReady: false, sounds: false, rotateTurnMinutes: 30, rotateStopFallback: true, rotateStopFallbackAdopted: true, contextThresholdMigrationAdopted: true, secondarySetupOwnershipMigrationAdopted: true, secondarySlotBridgePortMigrationVersion: SECONDARY_SLOT_BRIDGE_PORT_MIGRATION_VERSION, localAppUsage: true, claudeNativeLoopDefault: false, privacyScreenshots: false, secretsShield: true, theme: 'dark', autoRefreshPlugins: true, autoSelectSkills: false, backgroundChats: true, backgroundPlacement: 'window', autoContinue: true, followUp: 'steer', enterSends: true, browserBridgePort: 'auto', followOutput: true, mentionCore: true, mentionPlugins: false, linuxDesktopEnabled: false,
      // The built-in browser is opt-in: Chrome with the companion stays the default for new and
      // existing installs alike, and the built-in one runs only once someone chooses it.
      chatBrowser: 'chrome' },
    sessions: { ...DEFAULT_SESSIONS },
    compaction: { ...DEFAULT_COMPACTION },
    multiAgent: { ...FIRST_LAUNCH_MULTI_AGENT },
    goal: { ...DEFAULT_GOAL },
    mcp: { ...DEFAULT_MCP },
    controlApi: { ...DEFAULT_CONTROL_API },
    projects: { ...DEFAULT_PROJECTS }
  };
}

/**
 * Recovery for a config file that exists but cannot be trusted.
 *
 * A missing file is a real first launch and intentionally gets the fully-enabled defaults
 * above. A malformed/corrupt existing file is different: treating damage as consent would
 * widen filesystem/desktop/process access merely because parsing failed. Keep that path on
 * the historical narrow capability set and read-only mode until the user saves settings again.
 */
function conservativeRecoveryConfig(): Config {
  return {
    ...defaultConfig(),
    capabilities: { ...DEFAULT_CAPABILITIES },
    readOnly: true,
    multiAgent: { ...DEFAULT_MULTI_AGENT },
    // Damage is not a choice of browser either: keep the one every older config reads as.
    ui: { ...defaultConfig().ui, autoContinue: false, autoRefreshPlugins: false, chatBrowser: 'chrome' },
    // A config file that could not be trusted is not consent to have a second model typing
    // into the user's chat, whatever the unreadable file said.
    goal: { ...DEFAULT_GOAL }
  };
}

/**
 * Moves any exactly-as-shipped Goal prompt, from any past version, onto the current default.
 *
 * All three prompts — the gate, the driver and the loop — are editable and persisted, so
 * changing a source constant alone would leave an existing untouched install on the old
 * behaviour forever. Exact equality is the fence: any user customization, even a one-character
 * change, is preserved verbatim. Each list is walked rather than compared against one
 * predecessor, so an install that skipped a release still migrates instead of being stranded on
 * a default two generations old.
 */
function adoptCurrentGoalPrompt(config: Config): Config {
  const goal = { ...config.goal };
  if (SUPERSEDED_GOAL_SYSTEM_PROMPTS.includes(goal.prompt)) goal.prompt = DEFAULT_GOAL_SYSTEM_PROMPT;
  if (SUPERSEDED_GOAL_OBJECTIVE_SYSTEM_PROMPTS.includes(goal.objectivePrompt)) {
    goal.objectivePrompt = DEFAULT_GOAL_OBJECTIVE_SYSTEM_PROMPT;
  }
  if (SUPERSEDED_GOAL_LOOP_SYSTEM_PROMPTS.includes(goal.loopPrompt)) {
    goal.loopPrompt = DEFAULT_GOAL_LOOP_SYSTEM_PROMPT;
  }
  // The same fence for the helper model: only the exact shipped value moves. GPT-5.6 Sol is no longer
  // in ChatGPT's catalog, so a config still holding it fell back to ChatGPT's selection on every decision.
  if (goal.helperModel && SUPERSEDED_HELPER_CHAT_MODELS.includes(goal.helperModel)) goal.helperModel = DEFAULT_HELPER_CHAT_MODEL;
  return { ...config, goal };
}

let configPath = '';
let current: Config = defaultConfig();
// This run started from conservativeRecoveryConfig. Setup says so beside its access choice, because
// read-only with no reason given reads as a broken app. Lasts until read-only is switched off.
let recovered = false;

export function settingsRecovered(): boolean {
  return recovered;
}
// Every UI mutation ultimately lands in the same tiny JSON file. Keep those
// read-modify-write transactions strictly ordered so two fast checkbox/root changes
// cannot race on config.json.tmp or overwrite each other's newer state.
let mutationQueue: Promise<void> = Promise.resolve();

export function initConfigPath(userDataDir: string): void {
  configPath = path.join(userDataDir, 'config.json');
}

function slotSetupJournalPath(): string {
  return path.join(path.dirname(configPath), 'slots-setup-migration.json');
}

type SlotSetupJournalRead =
  | { state: 'missing' | 'invalid' }
  | { state: 'valid'; journal: SlotSetupMigrationJournal };

async function readSlotSetupJournal(): Promise<SlotSetupJournalRead> {
  try {
    const parsed = slotSetupJournalSchema.safeParse(JSON.parse(await fs.readFile(slotSetupJournalPath(), 'utf8')));
    return parsed.success ? { state: 'valid', journal: parsed.data } : { state: 'invalid' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    // Malformed, unreadable, or version-unknown journals are never evidence that
    // config.json is damaged. Do not propagate them to settings recovery.
    return { state: 'invalid' };
  }
}

async function writeSlotSetupJournal(journal: SlotSetupMigrationJournal): Promise<void> {
  const target = slotSetupJournalPath();
  const tmp = `${target}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(journal, null, 2), 'utf8');
  await fs.rename(tmp, target);
}

/**
 * Keeps an unusable settings file before recovery defaults can replace it.
 *
 * The next save after a failed read writes the recovery settings over the file. Found on the
 * Windows test VM (2026-10-06): a settings file with a byte-order mark lost its folders and tunnel
 * that way within a second. The copy keeps the original bytes next to the file; failing to write it
 * is logged and never blocks starting.
 */
async function keepUnreadable(raw: string): Promise<void> {
  const copy = `${configPath}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    await fs.writeFile(copy, raw, 'utf8');
    logError(`The settings file could not be used; its original was kept as ${path.basename(copy)}`);
  } catch (error) {
    logError(`Could not keep a copy of the unusable settings file: ${(error as Error).message}`);
  }
}

/**
 * Drops the preferences this version cannot read and parses again (2.1.39). A newer app may save a
 * value an older one does not know — 2.1.38's Firefox as the ChatGPT browser made 2.1.37 throw the
 * whole file away, folders and tunnel included (VM, 2026-10-15). Only keys under `ui` are dropped,
 * each falling back to its default; anything about folders, permissions or the tunnel still sends
 * the file to the conservative recovery below.
 */
function withoutUnreadablePreferences(value: unknown): { config: Config; dropped: string[] } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const draft = structuredClone(value) as Record<string, unknown>;
  const dropped: string[] = [];
  for (let pass = 0; pass < 8; pass++) {
    const parsed = configSchema.safeParse(draft);
    if (parsed.success) return dropped.length ? { config: parsed.data, dropped } : null;
    let progressed = false;
    for (const issue of parsed.error.issues) {
      const [section, key] = issue.path;
      const ui = draft.ui;
      if (section !== 'ui' || typeof key !== 'string' || !ui || typeof ui !== 'object' || Array.isArray(ui) || !(key in ui)) return null;
      delete (ui as Record<string, unknown>)[key];
      dropped.push(`ui.${key}`);
      progressed = true;
    }
    if (!progressed) return null;
  }
  return null;
}

export async function loadConfig(): Promise<Config> {
  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      // A fresh install is not damaged settings.
      const first = defaultConfig();
      current = { ...first, ui: { ...first.ui, slots: {
        ...first.ui.slots!, 1: { ...first.ui.slots![1], setupProfileId: 'default' }
      }, lastSeenVersion: APP_VERSION } };
    } else {
      logError(`Could not read settings: ${(error as Error).message}`);
      current = conservativeRecoveryConfig();
      recovered = true;
    }
    return current;
  }

  let value: unknown;
  try {
    // Windows PowerShell 5.1 and older Notepad start UTF-8 files with a byte-order mark; it is not JSON.
    value = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    logError(`Could not parse settings: ${(error as Error).message}`);
    await keepUnreadable(raw);
    current = conservativeRecoveryConfig();
    recovered = true;
    return current;
  }

  const migrated = migrateSlotsOnLoad(value);
  const slotsMigrationNeeded = JSON.stringify(migrated) !== JSON.stringify(value);
  let parsed = configSchema.safeParse(migrated);
  const salvaged = parsed.success ? null : withoutUnreadablePreferences(value);
  if (salvaged) {
    logWarn(`Settings kept; these preferences held values this version does not know and use their defaults: ${salvaged.dropped.join(', ')}`);
    await keepUnreadable(raw);
    parsed = configSchema.safeParse(migrateSlotsOnLoad(salvaged.config));
  }
  if (!parsed.success) {
    logError('Settings file was invalid and has been reset to defaults');
    await keepUnreadable(raw);
    current = conservativeRecoveryConfig();
    recovered = true;
  } else {
    current = adoptStopFallback(adoptCurrentGoalPrompt(adoptContextThresholdsOnce(parsed.data)));
    if (current.sessions.advisoryTokens !== parsed.data.sessions.advisoryTokens ||
        current.sessions.limitTokens !== parsed.data.sessions.limitTokens ||
        current.compaction.autoTokens !== parsed.data.compaction.autoTokens) {
      logInfo(`context threshold changed ${parsed.data.sessions.advisoryTokens}/${parsed.data.sessions.limitTokens}/${parsed.data.compaction.autoTokens} -> ${current.sessions.advisoryTokens}/${current.sessions.limitTokens}/${current.compaction.autoTokens}`);
    }
    // Duplicate root names would make a virtual path ambiguous.
    const seen = new Set<string>();
    current.roots = current.roots.filter((r) => {
      const key = r.name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // An interrupted prepared transaction is rolled back before any new migration.
    // Its journal has only the former slot preferences, never a secret value.
    const journalRead = await readSlotSetupJournal();
    const invalidJournal = journalRead.state === 'invalid';
    if (invalidJournal) {
      // Preserve both files for inspection. Rewriting either on an unknown
      // journal state risks discarding a valid configuration or recovery proof.
      logWarn('Slot Setup migration journal is invalid or unreadable; valid settings retained, migration deferred');
    }
    const journal = journalRead.state === 'valid' ? journalRead.journal : null;
    const recoveredPrepared = journal?.state === 'prepared';
    let preparedRollbackCompleted = false;
    if (journal?.state === 'prepared') {
      const restored = { ...current, ui: { ...current.ui, slots: journal.previousSlots,
        secondarySetupOwnershipMigrationAdopted: false } };
      try {
        await persistConfig(restored);
        await fs.rm(slotSetupJournalPath(), { force: true });
        preparedRollbackCompleted = true;
        logWarn('Slot Setup migration was interrupted; previous slot bindings restored');
      } catch {
        // Do not reset valid config.json if rollback write or journal removal
        // fails. Keep the prepared journal so the next startup can retry.
        logWarn('Slot Setup migration rollback failed; keeping valid settings and prepared journal for retry');
      }
    }
    // One-time durable migration: further startups do not depend on the old
    // fields or have to repeat partial-value recovery.
    if (slotsMigrationNeeded && !recoveredPrepared && !invalidJournal) {
      try { await persistConfig(current); }
      catch (error) {
        logWarn(`Slot migration could not be persisted; it will retry on next load: ${(error as Error).message}`);
      }
    }
    if (parsed.data.ui.contextThresholdMigrationAdopted !== true && !recoveredPrepared && !invalidJournal) {
      try { await persistConfig(current); }
      catch (error) {
        logWarn(`Context threshold migration could not be persisted; it will retry on next load: ${(error as Error).message}`);
      }
    }
    // New F0 journal is separate from browser partitions. Never copy a key or
    // switch the legacy global Setup as part of this migration.
    if (!recoveredPrepared && !invalidJournal) {
      const migratedSetup = migrateSlotSetupProfile(current);
      if (migratedSetup !== current) {
        const previous = current;
        try {
          await writeSlotSetupJournal({
            version: SLOT_SETUP_MIGRATION_VERSION, state: 'prepared',
            previousSlots: structuredClone(previous.ui.slots!)
          });
          await persistConfig(migratedSetup);
          await writeSlotSetupJournal({ version: SLOT_SETUP_MIGRATION_VERSION, state: 'committed' });
        } catch (error) {
          // If the committed marker cannot be written, do not leave an
          // uncommitted binding active. The prepared marker also handles reboot.
          try {
            await persistConfig(previous);
          } catch {
            // A prepared journal still describes the valid on-disk state.
            // Never route a migration I/O failure to conservative recovery.
            logWarn('Slot Setup migration rollback write failed; prepared journal retained');
          }
          logWarn(`Slot Setup migration deferred: ${(error as Error).message}`);
        }
      }
    }
    // Later builds accidentally bound Slot 2/3 to Slot 1's active profile.
    // Do not silently assign an orphan: only the CEO can select its owner.
    if ((!recoveredPrepared || preparedRollbackCompleted) && !invalidJournal &&
        current.ui.secondarySetupOwnershipMigrationAdopted !== true) {
      const original = current;
      const repaired = migrateSecondarySetupOwners(original);
      try { await persistConfig(repaired); }
      catch (error) {
        current = original;
        logWarn(`Secondary Setup ownership migration deferred: ${(error as Error).message}`);
      }
    }
  }
  return current;
}

/** One-time recalibration for shipped pairs; it never lowers a saved warning or limit. */
function recalibrateTokens(config: Config): Config {
  const { advisoryTokens, limitTokens } = config.sessions;
  const untouched = OLD_TOKEN_DEFAULTS.some(
    (old) => advisoryTokens === old.advisoryTokens && limitTokens === old.limitTokens
  );
  if (!untouched) {
    return config;
  }
  return {
    ...config,
    sessions: {
      ...config.sessions,
      advisoryTokens: Math.max(advisoryTokens, DEFAULT_SESSIONS.advisoryTokens),
      limitTokens: Math.max(limitTokens, DEFAULT_SESSIONS.limitTokens)
    }
  };
}

/**
 * What automatic compaction used to default to, for the same one-time move as above.
 *
 * A config written before 1.7.5 spells the old answer out, so raising the default alone
 * would only ever reach a fresh install. A stored pair that is *exactly* the old default
 * was never a decision — it is what the app wrote for itself — so it moves. Anything the
 * user actually chose is left alone, including switching it off on purpose, which is why
 * `auto: true` with the old threshold is not touched: that is somebody's own setting.
 */
const OLD_AUTO_DEFAULTS = { auto: false, autoTokens: 300_000 };

function adoptAutoCompaction(config: Config): Config {
  const { auto, autoTokens } = config.compaction;
  if (auto !== OLD_AUTO_DEFAULTS.auto || autoTokens !== OLD_AUTO_DEFAULTS.autoTokens) return config;
  return {
    ...config,
    compaction: { ...config.compaction, auto: DEFAULT_COMPACTION.auto, autoTokens: Math.max(autoTokens, DEFAULT_COMPACTION.autoTokens) }
  };
}

/**
 * Exact app-shipped automatic thresholds, moved with the advisory default.
 *
 * The app shipped `auto: true` first at 300k and later at 400k. Their exact values are not
 * distinguishable from a manually chosen identical value. A one-time adoption is therefore
 * strictly non-decreasing: neither 300k nor a person's 400k may be downgraded to 300k.
 * Any unrelated/custom number remains untouched, and the durable migration marker prevents
 * this legacy default detection from running again after a settings save.
 *
 */
const SUPERSEDED_AUTO_DEFAULTS = [
  { auto: true, autoTokens: 300_000 },
  { auto: true, autoTokens: 400_000 }
];

/**
 * The stop-and-continue fallback for fresh turns became the default in 2.1.49: in long chats
 * ChatGPT often shows only Stop at a tool result, so the fresh turn's Continue had no Send and
 * rotation gave up (user decision 2026-10-31). Until then every save wrote the old default, off,
 * so a saved false is not a choice: such a config is turned on once and marked; a later off stays.
 */
function adoptStopFallback(config: Config): Config {
  if (config.ui.rotateStopFallbackAdopted === true) return config;
  return { ...config, ui: { ...config.ui, rotateStopFallback: true, rotateStopFallbackAdopted: true } };
}

function adoptWiderWindow(config: Config): Config {
  const { auto, autoTokens } = config.compaction;
  if (!SUPERSEDED_AUTO_DEFAULTS.some(old => auto === old.auto && autoTokens === old.autoTokens)) return config;
  return {
    ...config,
    compaction: { ...config.compaction, autoTokens: Math.max(autoTokens, DEFAULT_COMPACTION.autoTokens) }
  };
}

function adoptContextThresholdsOnce(config: Config): Config {
  if (config.ui.contextThresholdMigrationAdopted === true) return config;
  const migrated = adoptWiderWindow(adoptAutoCompaction(recalibrateTokens(config)));
  return { ...migrated, ui: { ...migrated.ui, contextThresholdMigrationAdopted: true } };
}

export function getConfig(): Config {
  return current;
}

/** Stable slot read API for the browser bridge and its per-slot policy owners. */
export function getSlotConfig(slot: ChatSlot): SlotConfig {
  if (!CHAT_SLOTS.includes(slot)) throw new Error('Invalid slot');
  const selected = current.ui.slots?.[slot] ?? defaultSlots(current.ui)[slot];
  return { ...selected };
}

/**
 * Read-only mode is enforced here as well as at the tool layer, so the effective
 * capability set can never disagree with what the UI shows.
 */
export function effectiveCapabilities(
  config: Config,
  platform: NodeJS.Platform = process.platform,
  release?: string
): Capabilities {
  const live = capabilitiesForPlatform(config.capabilities, platform, release);
  if (!config.readOnly) return live;
  // Derived from WRITE_CAPABILITIES rather than listed again here, so adding a new
  // writing capability cannot accidentally leave it enabled in read-only mode.
  const capped = { ...live };
  for (const capability of WRITE_CAPABILITIES) capped[capability] = false;
  return capped;
}

async function persistConfig(parsed: Config, beforeCommit?: () => void): Promise<Config> {
  const tmp = `${configPath}.tmp`;
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(tmp, JSON.stringify(parsed, null, 2), 'utf8');
  // An authenticated settings transaction may lose its admission during either
  // disk await. The last fence and atomic replacement must share one JS turn.
  // Otherwise revocation during rename could still publish an unauthorized write.
  if (beforeCommit) {
    beforeCommit();
    renameSync(tmp, configPath);
  } else {
    await fs.rename(tmp, configPath);
  }
  // Only publish the new in-memory state after the durable write succeeded. A disk
  // error must not leave the UI believing settings were saved when they were not.
  current = parsed;
  if (!parsed.readOnly) recovered = false;
  return current;
}

/**
 * Atomically updates settings from the latest committed state.
 *
 * The callback itself runs inside the queue. This matters more than merely queuing the
 * final file write: a root change and a permission change that start at the same time
 * must each see the result of the one ahead of it instead of composing two stale full
 * Config objects and letting the later write silently erase the earlier change.
 */
export function updateConfig(
  update: (latest: Config) => Config | Promise<Config>,
  afterPublish?: (next: Config, previous: Config) => void | Promise<void>,
  publish?: (next: Config, previous: Config, persist: () => Promise<Config>) => Promise<Config>,
  beforeCommit?: () => void
): Promise<Config> {
  const operation = mutationQueue.then(async () => {
    const previous = current;
    // Validate before reserving external resources. The optional publisher owns their rollback.
    const candidate = await update(previous);
    const originalSlot1 = previous.ui.slots?.[1] ?? defaultSlots(previous.ui)[1];
    const givenSlot1 = candidate.ui.slots?.[1] ?? defaultSlots(candidate.ui)[1];
    // During the transition old Settings controls still write the legacy fields.
    // A legacy edit changes slot 1 only if this transaction did not edit that
    // slot's corresponding canonical field; simultaneous new UI writes win.
    // Until the per-slot Setup picker ships in F4, the legacy global selector
    // is the one authority for Slot 1. Internal config writers and the old
    // renderer still change it directly; do not let a stale Slot 1 projection
    // block unrelated saves or retarget any other slot.
    const selectedSetup = candidate.tunnel.profileId ?? 'default';
    const previousSetup = originalSlot1.setupProfileId ?? previous.tunnel.profileId ?? 'default';
    const slot1 = { ...givenSlot1, setupProfileId: selectedSetup };
    // The legacy Setup picker also changes Slot 1 authority. Revoke calls that
    // entered before the switch, including A -> B -> A during an async acquire.
    // A stale full-config Settings write must not roll back this revocation.
    const epoch = Math.max(originalSlot1.pluginPolicyEpoch ?? 0, givenSlot1.pluginPolicyEpoch ?? 0);
    const setupChanged = selectedSetup !== previousSetup;
    if (!Number.isSafeInteger(epoch) || (setupChanged && epoch >= Number.MAX_SAFE_INTEGER))
      throw new Error('Slot 1 plugin permission epoch exhausted');
    slot1.pluginPolicyEpoch = epoch + (setupChanged ? 1 : 0);
    if (candidate.ui.chatBrowser !== previous.ui.chatBrowser && slot1.browser === originalSlot1.browser)
      slot1.browser = candidate.ui.chatBrowser ?? 'chrome';
    if (candidate.ui.tabsToKeepOpen !== previous.ui.tabsToKeepOpen &&
        slot1.tabsToKeepOpen === originalSlot1.tabsToKeepOpen)
      slot1.tabsToKeepOpen = candidate.ui.tabsToKeepOpen ?? null;
    if (candidate.ui.closeIdleTabsMinutes !== previous.ui.closeIdleTabsMinutes &&
        slot1.closeIdleTabsMinutes === originalSlot1.closeIdleTabsMinutes)
      slot1.closeIdleTabsMinutes = candidate.ui.closeIdleTabsMinutes ?? null;
    const slots = { ...candidate.ui.slots ?? defaultSlots(candidate.ui), 1: slot1 };
    const proposed = configSchema.parse({
      ...candidate,
      ui: {
        ...candidate.ui,
        slots,
        chatBrowser: slot1.browser,
        tabsToKeepOpen: slot1.tabsToKeepOpen ?? undefined,
        closeIdleTabsMinutes: slot1.closeIdleTabsMinutes
      }
    });
    const setupProblem = activeSlotSetupProblem(proposed);
    if (setupProblem) throw new Error(setupProblem);
    const persist = () => persistConfig(proposed, beforeCommit);
    const next = await (publish ? publish(proposed, previous, persist) : persist());
    // Keep dependent durable retirement inside the same settings transaction;
    // the next On cannot overtake a published Off's cancellation work.
    await afterPublish?.(next, previous);
    return next;
  });
  mutationQueue = operation.then(
    () => undefined,
    () => undefined
  );
  return operation;
}

/** Replaces the complete config. Prefer updateConfig for read-modify-write changes. */
export function saveConfig(next: Config): Promise<Config> {
  return updateConfig(() => next);
}
