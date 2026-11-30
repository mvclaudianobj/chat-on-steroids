/** Fixed account/browser slots for a local Chat Marks session. */
export const CHAT_SLOTS = [1, 2, 3] as const;
export type ChatSlot = (typeof CHAT_SLOTS)[number];

/** Slot 1 retains today's browser choices; each other slot owns its own choice. */
export type SlotBrowser = import('./types.js').ChatBrowser;

/** Durable user choices. Live extension connection state is published separately. */
export interface SlotConfig {
  slot: ChatSlot;
  /** The owner explicitly enables optional browser partitions; slot 1 stays on. */
  enabled?: boolean;
  label: string;
  browser: SlotBrowser;
  /** Allow a separately paired external extension profile alongside the built-in COS browser. */
  externalBrowserEnabled?: boolean;
  /** Opaque main-owned browser profile/partition identifier; never a credential. */
  profileId?: string;
  /** Existing Setup profile identity, independent of browser profileId and encrypted key storage. */
  setupProfileId?: string;
  /** Durable loopback bridge port used only by this embedded browser slot. */
  bridgePort?: number;
  /** Durable MCP listener port used only by this slot's OpenAI tunnels. */
  mcpPort?: number;
  /** Explicit plugin install IDs allowed on this slot. Missing means legacy Slot 1 only. */
  allowedPlugins?: string[];
  /** Bumped whenever the per-slot plugin permission changes; never a native browser proof. */
  pluginPolicyEpoch?: number;
  /** Persisted denial while retiring this slot's encrypted credentials. */
  vaultResetPending?: boolean;
  /** Maximum live chat pages retained for this slot; null keeps the existing automatic policy. */
  tabsToKeepOpen: number | null;
  /** Close verified idle pages after this many minutes; null disables idle closure. */
  closeIdleTabsMinutes: number | null;
  /** Allowed history-triggering reads per rolling minute for this slot. */
  historyReadBudgetPerMinute: number;
}

export type SlotConnectionState = 'connected' | 'disconnected';

/** A read-only observation from the bridge, not durable configuration or account proof. */
export interface SlotConnection {
  slot: ChatSlot;
  state: SlotConnectionState;
  browserId: string | null;
  seenAt: number | null;
}

/** Browser-host lifecycle and cookie-name-only sign-in observation; never tunnel health. */
export interface SlotBrowserStatus {
  state: 'open' | 'closed';
  visible: boolean;
  signIn: 'signed-in' | 'signed-out' | 'unknown';
  account: 'verified' | 'unverified';
}

export const SLOT_SETUP_STEPS = ['browser', 'folder', 'access', 'tunnel', 'key', 'connect', 'chatgpt', 'ready'] as const;
export type SlotSetupStep = (typeof SLOT_SETUP_STEPS)[number];
export interface SlotSetupStepStatus {
  ok: boolean;
  /** Translated by main using renderer-published MAIN_TEXTS; null means this step needs no action. */
  missing: string | null;
}

/** Main-owned IPC surface shared by Settings, the chat menu and the main process. */
export const SLOTS_IPC = {
  get: 'slots:get',
  update: 'slots:update',
  setupUpdate: 'slots:setupUpdate',
  setupProfileEdit: 'slots:setupProfileEdit',
  diagnostics: 'slots:diagnostics',
  moveSession: 'slots:moveSession',
  connection: 'slots:connection',
  runtimeState: 'slots:runtimeState',
  connect: 'slots:connect',
  disconnect: 'slots:disconnect',
  test: 'slots:test',
  externalRevoke: 'slots:externalRevoke'
} as const;

/** Deliberately limited read-only observations; never a connector/account proof. */
export interface SlotSetupDiagnostics {
  slot: Extract<ChatSlot, 2 | 3>;
  profileId: string;
  browserConnected: boolean;
  tunnelConfigured: boolean;
  pluginPolicyConfigured: boolean;
  connectorVerified: boolean;
  accountVerified: boolean;
  keyState: 'saved' | 'missing' | 'unavailable';
  steps: Record<SlotSetupStep, SlotSetupStepStatus>;
}

export interface SlotsSnapshot {
  slots: Record<ChatSlot, SlotConfig>;
  connections: Record<ChatSlot, SlotConnection>;
  /** External extension connection, separate from the slot's configured primary browser. */
  externalConnections?: Partial<Record<2 | 3, SlotConnection>>;
  /** Read-only non-secret Setup/Plugins projection, provided only to the owner window. */
  setup?: {
    profiles: Array<{
      id: string;
      name: string;
      tunnelId: string;
      desktopTunnelId: string;
      pluginsTunnelId: string;
      /** SHA-256 prefix over each complete tunnel ID, for comparing native consent with Setup. */
      tunnelFingerprints?: { tunnelId: string; desktopTunnelId: string; pluginsTunnelId: string };
      /** null means the vault cannot attest presence; never infer absence. */
      hasApiKey: boolean | null;
    }>;
    plugins: Array<{ id: string; name: string; enabled: boolean;
      /** Read-only kind flag; never send the global endpoint or its path to the Setup UI. */
      remote?: boolean;
      secretFields?: Array<{ key: string; label: string;
        savedBySlot: Partial<Record<2 | 3, boolean | null>> }> }>;
  };
}

/** External profiles are the primary browser unless the built-in COS owns the slot. */
export function slotAllowsExternalBrowser(config: SlotConfig | null | undefined): boolean {
  // Slot 1 is the default every install and update starts the person's browser on: it always
  // accepts the extension, beside the built-in browser when that is its chat browser.
  return !!config && (config.slot === 1 || config.browser !== 'cos' || config.externalBrowserEnabled === true);
}

export interface MoveSessionToSlotRequest {
  sessionId: string;
  slot: ChatSlot;
}
