import './dev-profile.js';
import { LEGACY_PROFILE_NAMES, migrateLegacyData } from './legacy-data-migration.js';
import { migrationCopy } from './legacy-data-migration-copy.js';
import { abortPublishedCliInstallations } from './cli-source-install.js';
import { appBrand, refreshNativeBrand } from './app-brand.js';
import { closeRemoteSessions } from './remote/ssh.js';
import { browserExtensionRequired, isNewer } from '../shared/types.js';
import { sendDesktopInput, stopInputStartup } from './session/start-input.js';
import { steerFromTelegram } from './telegram-steer.js';
import { requestSessionFinishGoal, setFinishNotifier } from './session/finish.js';
/**
 * Main process entry: window, tray, and the security posture for the renderer.
 */

import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { app, Notification, BrowserWindow, dialog, ipcMain, Menu, Tray, nativeImage, nativeTheme, net, powerMonitor, powerSaveBlocker, screen, session } from 'electron';
import { createKeepAwake, disposeKeepAwake, installKeepAwake } from './keep-awake.js';
import { getConfig, initConfigPath, loadConfig } from './config.js';
import { initConnectorProofPath, loadConnectorProof, notePluginInstalled } from './connector-proof.js';
import { initWorkerArchivePath, loadWorkerArchive, queueWorkerArchives, workerArchiveFinishDelayMs } from './worker-archive.js';
import { runCompletedWorkerArchiveSweep } from './worker-auto-archive.js';
import { archiveRetiredWorkerAfterEnd, reconcileCommittedWorkerTurnStart, reconcileRetiredWorkerArchives } from './worker-cleanup.js';
import { initBrowserProofPath, loadBrowserProof } from './browser-proof.js';
import { enrolledPluginSurfaces } from './plugin-refresh.js';
import {
  connect,
  connectSlot,
  disconnect,
  disconnectSlot,
  getSlotConnectionState,
  getStatus,
  onSlotRuntimeChanged,
  refreshSecondarySlotSettings,
  onStatusChange,
  resumeConnectionLossNotices,
  setConnectionLossNotifier,
  shutdownConnection,
  suspendConnectionLossNotices
} from './connection.js';
import { setSystemProxyResolver } from './tunnel/index.js';
import { configureAppProxy, refreshAppProxy } from './app-proxy.js';
import { openSessionChat, registerIpc } from './ipc.js';
import { loadLocalArchiveFamilyState, reconcileArchivedFamilyProviderJobs } from './session/local-archive.js';
import { getChatModels, restoreChatModels, startChatModelDiscovery } from './chat-models.js';
import { flushLogBeforeExit, initLogFile, logError, logInfo, logWarn, onLog, snapshotLogOnCrash } from './logger.js';
import { initApprovalBlanket } from './approval-blanket.js';
import { installApprovalBlanketLifecycle } from './approval-blanket-lifecycle.js';
import { noteRuntimeEvent, tallyLogEntry } from './diagnostics-facts.js';
import { unifiedExecManager } from './codex/manager.js';
import { workspaceTerminalsExited } from './workspace-terminal.js';
import { getSecret, initSecretsPath, keychainReadPending } from './secrets.js';
import { installPhonePush, pushToPhone } from './phone-push.js';
import { noteAutomationChanged, startTelegram, stopTelegram, telegramDestination } from './telegram-app.js';
import { statusChatsFrom } from './telegram-status.js';
import { createSoundReadiness, installSoundCues, soundCue, soundQuietHours } from './sound-cues.js';
import { DEFAULT_PHONE_PUSH } from '../shared/phone-push.js';
import { abortRemoteHostCommands, initRemoteHosts } from './remote/hosts.js';
import { initMarksVault, warmVaultRedaction } from './marks-vault.js';
import { initDataBackup, startDataBackupScheduler, stopDataBackupScheduler } from './data-backup-ipc.js';
import { applyPendingDataRestoreAtStartup } from './data-backup-pending.js';
import { initBrain } from './brain/store.js';
import { getBrainSettings, initBrainSettings, loadBrainSettings, onBrainSettingsChanged } from './brain/settings.js';
import { reconfigureClaudeMemRuntime, startClaudeMemRuntime, stopClaudeMemRuntime } from './brain/claude-mem-runtime.js';
import { startBrainAutoCapture, drainBrainAutoCaptures } from './brain/auto-capture.js';
import { initBrainEngineMcp, stopBrainEngineMcp } from './brain/engine-mcp.js';
import { mainText, mainTextTranslations, onMainTextsChange, restoreMainTextTranslations } from './main-texts.js';
import { isMainText } from '../shared/main-texts.js';
import { executableFingerprint, initKeychainNotice } from './keychain-notice.js';
import { pluginManager } from './plugins/manager.js';
import { reconcilePendingSlotVaultRetirements } from './slot-vault-retirement.js';
import { installAccountMigration } from './account-migration-wiring.js';
import { installProductionSlotRouting } from './slots-bootstrap.js';
import { installResumeRecreationLifecycle, reconcileResumeRecreationLifecycle } from './resume-recreation-lifecycle.js';
import { installRecovery, stopRecovery } from './recovery-coordinator.js';
import { reserveApprovalNotice, silenceApprovalNoticesForHour } from './approval-notice-cooldown.js';
import { cliApprovalPending, setCliApprovalNotifier } from './agent-engine/approval-notifications.js';
import { recordApprovalDecision } from './approval-card-diagnostics.js';
import { installMixedRuntime } from './mixed-mode/runtime-host.js';
import { onSessionAutomationChange, sessionActiveTurnFor, sessionActivityExpiresAt, sessionControlsFor, sessionHoldsTurn, setBrowserOpener, setBrowserWorkArea, setSessionAutomation, shutdownBridge, startBridge, stopSessionTurn } from './bridge.js';
import { setStuckNotifier, setApprovalWaitingNotifier } from './stuck-notice.js';
import { findSessionByConversation, flushSessions, getSession, initSessionStore, listSessions, onCommittedTurnEnd, onCommittedTurnStart, readRecentEvents, setRecordingStorageLimit } from './session/store.js';
import { runDueSchedules, safeFailureReason, type RunnerDeps } from './scheduled-runs.js';
import { startProjectTaskPoolRuntime, stopProjectTaskPoolRuntime } from './project-task-pool-loop.js';
import { deliveryProof, enqueueInput, listInputs } from './session/input.js';
import { createTurnNotifier } from './turn-notifications.js';
import { clickFinishedChatNotification, finishedNoticeRetention } from './finished-notification-click.js';
import { createOutboundTurnWatcher } from './notification-events.js';
import { getWhatsAppWebStatus, getWhatsAppWebDeliveryStatus, resumeWhatsAppWeb, sendWhatsAppWeb, setWhatsAppWebInbound, stopWhatsAppWeb } from './notification-whatsapp-web.js';
import { voiceStudio } from './voice-studio.js';
import { meshLlm } from './mesh-llm.js';
import { initNetworkVnc, startNetworkVncOnAppStart, stopNetworkVnc } from './network-vnc.js';
import { shutdownMarksLlm } from './marksllm-runtime.js';
import { createWhatsAppDuplex, lastRelayableWhatsAppAnswer, completedWhatsAppAnswers } from './whatsapp-duplex.js';
import { redactSecretText } from './redaction.js';
import { watchWhatsAppResumeOnGreen } from './whatsapp-resume-on-green.js';
import { notificationSettings, queueOutboundNotice, restoreApprovalDigest, setApprovalNoticeAppVisible, setApprovalStillPendingProbe, setWhatsAppApprovalCodes } from './notification-center.js';
import { listProjects, migrateRemoteProjectNames } from './projects.js';
import { DEFAULT_RECORDING_STORAGE_GIB } from '../shared/session.js';
import { initSkillsPath } from './skills.js';
import { initUvRuntime } from './plugins/uv-runtime.js';
import { initPetLibrary } from './pet-library.js';
import { refreshPetOverlayAppearance, shutdownPetOverlay, startPetOverlay } from './pet-overlay.js';
import { shownTheme, watchSystemTheme } from './theme.js';
import { usageOverview } from './session/usage.js';
import {
  flushRecorder,
  activeSessionId,
  onSessionChange,
  queueDeterministicAttributionRepair,
  setAgentBinder,
  setAgentConversationLookup
} from './session/recorder.js';
import {
  agentConversation,
  archiveWorkerAssignments,
  bindConversation,
  onRetiredWorkersPersist,
  onRetiredWorkersPersistNow,
  onWorkerChatsRetired,
  onWorkerFinished,
  onSwarmPersist,
  onSwarmPersistNow,
  pauseSwarmForDisable,
  managedWorkerRecoveryIdentities,
  primeFleetIn, repairPrimeConversationAfterRecovery,
  reconcileAgentRequestOwners,
  restoreRetiredWorkers,
  restoreSwarm,
  snapshotRetiredWorkers,
  snapshotSwarm,
  type RetiredWorkersSnapshot,
  type SwarmSnapshot
} from './agents.js';
import { flushDurable, initDurableStore, readDurable, writeDurableNow, writeDurableNowIf, writeDurableSoon } from './durable.js';
import { performance } from 'node:perf_hooks';
import { createStartupTiming, installStartupTiming, markStartup, STARTUP_STATE } from './startup-timing.js';
import { loadConnectorIdentity } from './connector-identity.js';
import { initControlApiPath, shutdownControlApi, startControlApi } from './control-api.js';
import { initCluster } from './cluster.js';
import { bindControlNativeConsent } from './control-native-consent.js';
import { startMobilePanel, type MobilePanelInstance } from './mobile-panel.js';
import { getCompany } from './company-store.js';
import { resolveCompanyRole } from '../shared/company.js';
import { approvalCardView, approvalWaitingChats, requestApprovalAnswer, approvalDecisionStatus, setApprovalRetryObserver } from './approval-wait.js';
import { applyApprovalBatch, batchStillCurrent, eligibleApprovalBatch, type BatchCandidate } from './approval-safe-batch.js';
import { wakeApprovalConversation } from './browser-wake.js';
import { restoreRequestCorrelations } from './session/correlation.js';
import { restoreBlockedChats } from './session/blocked-chats.js';
import { restoreTrustedChats } from './session/trusted-chats.js';
import { restoreRouteHold } from './tunnel/route-settle.js';
import { stopComputerHelper } from './computer/index.js';
import {
  GOAL_OBJECTIVES_STATE,
  GOAL_OUTCOMES_STATE,
  GOAL_REPLIES_STATE,
  GOAL_SWITCHES_STATE,
  GOAL_HELPER_SIZE_STATE,
  restoreGoalHelperSize,
  goalSwitchEnabledFor,
  goalSwitchFor,
  restoreGoalObjectives,
  restoreGoalOutcomes,
  restoreGoalReplies,
  restoreGoalSwitches,
  type GoalObjectivesSnapshot,
  type GoalOutcomesSnapshot,
  type GoalRepliesSnapshot,
  type GoalSwitchesSnapshot
} from './goal.js';
import {
  CONTINUATIONS_STATE,
  restoreContinuations,
  setContinuationRecoveryHooks,
  configureSlotMigrationProofReader,
  type ContinuationSnapshot
} from './session/continuation.js';
import { slotMigrationProofForSlot } from './chatgpt-project-catalog.js';
import { runShutdownSequence, suspendProtectedRuntime } from './shutdown.js';
import { startAgentRuntimeGc, stopAgentRuntimeGc } from './runtime-gc.js';
import { restoreManagedWorktrees } from './worktrees/index.js';
import { applyStagedUpdate, ELEVATION_ANSWER_MS, installingVersion, onInstallerTakeover, onUpdateHandoffStep, startUpdateChecks, onUpdateChange, updateStatus } from './update.js';
import { setUpdateProgressStep, showUpdateProgress, untilInstallerTakesOver } from './update-progress.js';
import { resumeUpdateRefresh } from './update-all.js';
import { UI_BASE_ZOOM, windowLayoutForDisplays, windowPlacementWasMaximized, titleBarOverlayForTheme, windowBackgroundForTheme } from './window-layout.js';
import { openInPreferredBrowser } from './browser.js';
import { loadedCosBrowser, onCosBrowserLoaded, syncCosBrowser, openConfirmedSlotBrowser,
  guardAdditionalSlotNavigations } from './cos-browser/selection.js';
import { getSlotRoutingConfig, slotRoutingReady } from './slot-routing.js';
import {
  applyLoginStartup,
  isBackgroundLaunch,
  closeActionForWindow,
  createTrayRecovery,
  createWindowActivationGate,
  ownsAppRuntime,
  registerNativeWindowActivation,
  trackNormalWindowBounds,
  shouldBeginAppBootstrap,
  shouldQuitOnWindowAllClosed,
  shouldShowTrayIcon,
  reconcileTrayState
} from './window-lifecycle.js';
import { linuxTrayReachable } from './linux-tray.js';
import { trayGuidArgsForPlatform, trayImageSpec } from './tray-image.js';
import { browserWindowIconPath, WINDOWS_APP_USER_MODEL_ID } from './window-icon.js';
import { approvedChatGptImageRequest, RENDERER_CONTENT_SECURITY_POLICY } from './renderer-csp.js';
import { allowJarvisMicrophone } from './jarvis-permissions.js';
import { restoreJarvisMicrophoneConsent, jarvisMicrophoneConsented } from './jarvis-microphone-consent.js';
import { editContextMenuTemplate } from './edit-context-menu.js';
import { connectionLossLine, showConnectionLossNotice } from './connection-loss-notice.js';
import { markspanelAccessBlocked, markspanelRetryDelayMs, markspanelVerifiedIdentity, requireMarkspanelLogin, recheckMarkspanelForRestart, setMarkspanelLogoutRemoteAbort, startMarkspanelSessionMonitor, type MarkspanelAccessLoss } from './markspanel-auth.js';
import { markspanelRecoveryCopy } from './markspanel-recovery-copy.js';
import { drainMarkspanelProtectedIpc } from './markspanel-ipc-guard.js';
import { requireMarkspanelLoginWithRecovery } from './markspanel-startup-login.js';

/** Durable state file holding the multi-agent run. Hashes only, never credentials. */
const SWARM_STATE = 'swarm';
const RETIRED_WORKERS_STATE = 'retired-workers';
const WINDOW_BOUNDS_STATE = 'window-bounds';
/** The tray and notice texts in the last interface language; a launch to the tray opens no window to send them. */
const MAIN_TEXTS_STATE = 'main-texts';
const MARKSPANEL_RECOVERY_HOLD = 'markspanel-recovery-hold';

function marksPanelIdentityHash(identity: Readonly<{ id: string; email: string }>): string {
  return createHash('sha256').update(identity.id).update('\0').update(identity.email.toLowerCase()).digest('hex');
}

function validRecoveryHold(value: unknown): value is { version: 1; identityHash: string; at: number } {
  if (!value || typeof value !== 'object') return false;
  const hold = value as Record<string, unknown>;
  return hold.version === 1 && typeof hold.identityHash === 'string' && /^[a-f0-9]{64}$/.test(hold.identityHash) &&
    typeof hold.at === 'number' && Number.isFinite(hold.at) && hold.at > 0;
}

let window: BrowserWindow | null = null;
let mobilePanel: MobilePanelInstance | null = null;
let savedWindowBounds: unknown = null;
let tray: Tray | null = null;
/** Linux only: whether a StatusNotifier watcher owns its bus name, read once the tray exists; null until then or when unknown. */
let linuxTrayVisible: boolean | null = null;
/** Linux only: the window was hidden before the tray check answered, so a later "no tray" has to bring it back. */
const trayRecovery = createTrayRecovery();
let quitting = false;
let shutdownStarted = false;
let shutdownComplete = false;
const usageWarmup = new AbortController();
let stopMarkspanelMonitor: (() => void) | null = null;
let completingMarkspanelLogin = false;
let protectedRuntimeReady = false;
let marksPanelRecoveryStarted = false;
let mobilePanelStart: Promise<void> | null = null;
let stopBrainAutoCapture: (() => void) | null = null;
/** Tasks accepted before the admission fence must settle before a recovery UI. */
const authDrainTasks = new Set<Promise<unknown>>();
function trackAuthTask<T>(task: Promise<T>): Promise<T> {
  authDrainTasks.add(task);
  void task.then(() => { authDrainTasks.delete(task); }, () => { authDrainTasks.delete(task); });
  return task;
}

/** An Electron quit requested in a Promise continuation may be dropped on Windows. */
function quitAfterAuthSuspension(): void { setImmediate(() => app.quit()); }

/** A network outage must not silently close the UI or leave protected services live. */
async function recoverMarksPanel(reason: MarkspanelAccessLoss): Promise<void> {
  if (marksPanelRecoveryStarted || quitting) return;
  marksPanelRecoveryStarted = true;
  // A direct child receives AbortSignal immediately. Because npm/WSL may
  // launch grandchildren, any active installation makes this suspension
  // uncertain: terminate rather than present an unsafe recovery window.
  const hadCliInstallation = abortPublishedCliInstallations();
  const hadRemoteCommands = abortRemoteHostCommands();
  // During early bootstrap, services may still be starting asynchronously. The
  // normal bounded shutdown is the only safe option until bootstrap has settled.
  if (!protectedRuntimeReady) {
    logWarn('MarksPanel proof lost during startup; stopping incomplete runtime');
    quitAfterAuthSuspension();
    return;
  }
  stopInputStartup();
  usageWarmup.abort();
  stopMarkspanelMonitor?.();
  stopMarkspanelMonitor = null;
  stopBrainAutoCapture?.();
  stopBrainAutoCapture = null;
  // A new process must NOT replay existing workers, schedules or approvals just
  // because the token was revalidated. Persist an owner-bound recovery hold
  // before stopping the services. Only a conscious resume in the next process
  // can clear it; failure to persist is terminal, never fail-open.
  const originalIdentity = markspanelVerifiedIdentity();
  if (!originalIdentity) { quitAfterAuthSuspension(); return; }
  try {
    await writeDurableNow(MARKSPANEL_RECOVERY_HOLD, {
      version: 1, identityHash: marksPanelIdentityHash(originalIdentity), at: Date.now()
    });
  } catch {
    logError('MarksPanel recovery hold persistence failed; stopping runtime');
    quitAfterAuthSuspension();
    return;
  }
  // Access has already been blocked synchronously in the monitor. Drain external
  // listeners AND child processes before allowing the user to retry login.
  const safe = await suspendProtectedRuntime([
    { name: 'auth pending starts', budgetMs: 20_000,
      run: () => [mobilePanelStart ?? Promise.resolve(), Promise.all([...authDrainTasks]), drainMarkspanelProtectedIpc(), drainBrainAutoCaptures()] },
    { name: 'auth admission/drain', budgetMs: 40_000, run: () => [shutdownConnection({ strict: true }), shutdownBridge(), shutdownControlApi(), (async () => {
      // Every pending start must have settled before listeners can be stopped.
      await mobilePanel?.stop();
      mobilePanel = null;
    })(), stopAgentRuntimeGc(), stopBrainEngineMcp()] },
    { name: 'auth process cleanup', budgetMs: 15_000, run: () => [unifiedExecManager.terminateAllProcesses(), workspaceTerminalsExited(), stopComputerHelper(), shutdownPetOverlay(), stopWhatsAppWeb({ strict: true }), voiceStudio.action('stop'), meshLlm.action('stop'), shutdownMarksLlm(), stopClaudeMemRuntime(), pluginManager.close(), Promise.resolve().then(() => closeRemoteSessions()), Promise.resolve().then(() => loadedCosBrowser()?.stop())] },
    { name: 'auth recorder flush', budgetMs: 10_000, run: () => [flushRecorder()] },
    { name: 'auth durable flush', budgetMs: 10_000, run: () => [flushSessions(), flushDurable()] }
  ], { info: logInfo, warn: logWarn, error: logError });
  if (!safe || hadCliInstallation || hadRemoteCommands) {
    // A timed-out shutdown task could still be running. It is NEVER safe to
    // restore authentication within that process, even if a retry succeeds.
    logError('MarksPanel suspension uncertain; exiting through bounded shutdown');
    quitAfterAuthSuspension();
    return;
  }
  // All protected services are stopped. Never start them again in this process;
  // a fresh process and a newly verified session rebuild their ownership.
  shutdownComplete = true;
  while (!quitting) {
    const labels = markspanelRecoveryCopy(getConfig().ui.language);
    const options = {
      type: 'warning' as const,
      title: labels.title,
      message: labels.message,
      detail: `${labels[reason]}${markspanelRetryDelayMs() > 0 ? `\n${labels.wait.replace('{0}', String(Math.ceil(markspanelRetryDelayMs() / 1000)))}` : ''}\n\n${labels.stopped}`,
      buttons: [labels.retry, labels.login, labels.exit],
      defaultId: reason === 'unavailable' ? 0 : 1,
      cancelId: 2,
      noLink: true
    };
    const answer = window && !window.isDestroyed() ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    if (quitting) return;
    if (answer.response === 2) { quitAfterAuthSuspension(); return; }
    if (answer.response === 0) {
      // Revoked, expired and malformed sessions must never be resurrected by
      // retrying an old bearer. They require a new interactive login.
      if (reason !== 'unavailable') { continue; }
      const remaining = markspanelRetryDelayMs();
      if (remaining > 0) await new Promise<void>(resolve => setTimeout(resolve, remaining));
      if (quitting) return;
      // Only a verified recheck may initiate relaunch; unavailable does not.
      const check = await recheckMarkspanelForRestart();
      if (check !== 'valid') { reason = check; continue; }
    } else {
      completingMarkspanelLogin = true;
      let loggedIn = false;
      try {
        loggedIn = await requireMarkspanelLogin({
          loginPage: path.join(__dirname, '../renderer/markspanel-login.html'),
          ...(process.env.ELECTRON_RENDERER_URL ? { loginUrl: new URL('/markspanel-login.html', process.env.ELECTRON_RENDERER_URL).toString() } : {}),
          preload: path.join(__dirname, '../preload/markspanel-login.js'),
          forceLogin: true,
          expectedIdentity: originalIdentity,
          isQuitting: () => quitting
        });
      } finally { completingMarkspanelLogin = false; }
      if (!loggedIn) { reason = 'unavailable'; continue; }
    }
    logInfo('MarksPanel identity revalidated; restarting suspended runtime');
    app.relaunch();
    // Electron on Windows may discard quit from a Promise continuation. The
    // next macrotask exits through the already quiesced native shutdown path.
    quitAfterAuthSuspension();
    return;
  }
}

if (process.platform === 'win32') app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);

// One instance only: two copies would fight over the tunnel and the config file.
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  // `app.quit()` does not make the rest of this module stop executing. Mark this process as a
  // terminal secondary instance immediately, so neither native activation nor the async bootstrap
  // below can touch shared config/durable state while the primary instance is still running.
  quitting = true;
  app.quit();
}

const BENIGN_RENDERER_ERRORS = new Set(['ResizeObserver loop completed with undelivered notifications.']);

function createWindow(): void {
  const primaryWorkArea = screen.getPrimaryDisplay().workArea;
  const { layout, restored } = windowLayoutForDisplays(
    primaryWorkArea,
    screen.getAllDisplays().map(display => display.workArea),
    savedWindowBounds
  );
  const restoreMaximized = windowPlacementWasMaximized(savedWindowBounds);
  const icon = browserWindowIconPath(process.platform, app.isPackaged, process.resourcesPath);
  window = new BrowserWindow({
    ...layout,
    ...(icon ? { icon } : {}),
    // Preserve the native macOS green-button fullscreen action.
    fullscreenable: process.platform === 'darwin',
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'win32' ? {
      titleBarStyle: 'hidden' as const,
      titleBarOverlay: titleBarOverlayForTheme(shownTheme(getConfig().ui.theme), getConfig().ui.appearance)
    } : {}),
    // macOS: the app's own top bar is the title bar, with the traffic lights inside it, instead
    // of a native title row above a second row that only held the sidebar and View buttons.
    // The overlay publishes the traffic-light area as env(titlebar-area-x) to the page.
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden' as const, titleBarOverlay: true } : {}),
    // Painted before the renderer loads, so a dark window never flashes white.
    backgroundColor: windowBackgroundForTheme(shownTheme(getConfig().ui.theme), getConfig().ui.appearance),
    title: mainText(appBrand.displayName),
    webPreferences: {
      zoomFactor: UI_BASE_ZOOM,
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      // The renderer only ever loads our own local files.
      webSecurity: true
    }
  });

  // Some Linux window managers ignore Electron's constructor icon during the first
  // native mapping; Windows taskbar grouping can also fall back to a generic icon.
  // Publish the same Marks artwork explicitly once the native window exists.
  if (icon) window.setIcon?.(icon);
  if (process.platform === 'win32') window.removeMenu();
  const owner = window;

  // First use discovers the account once. A restored catalog is immediately usable;
  // showing the window again may observe an existing page, never open another browser attempt.
  window.on('show', () => {
    setApprovalNoticeAppVisible(true);
    if (!quitting && !markspanelAccessBlocked() && getChatModels().state === 'unknown') void startChatModelDiscovery(false)
      .catch(error => logWarn(`model discovery on window open: ${error.message}`));
  });
  window.on('hide', () => setApprovalNoticeAppVisible(false));
  window.on('closed', () => setApprovalNoticeAppVisible(false));
  window.once('ready-to-show', () => {
    // A renderer can finish loading after Cmd+Q has already entered bounded teardown. Never let
    // that late native event make the app visible again while `will-quit` is draining.
    if (!quitting) {
      // Fresh installs retain the existing maximized first presentation. A saved normal window
      // stays normal; a window last used maximized restores that presentation over its saved
      // normal rectangle so un-maximizing returns to the same user-sized geometry.
      if ((!restored || restoreMaximized) && !window?.isFullScreen()) window?.maximize();
      showWindow();
      setApprovalNoticeAppVisible(window?.isVisible() ?? false);
      // Start observing only after initial native presentation has settled. BrowserWindow
      // construction/maximization can itself emit geometry events; those are not user choices.
      trackNormalWindowBounds(owner, (placement) => {
        savedWindowBounds = placement;
        writeDurableSoon(WINDOW_BOUNDS_STATE, placement);
      });
    }
  });

  // A renderer that fails to load leaves a blank window with no other clue, so
  // record it where the diagnostics panel can show it.
  window.webContents.on('did-finish-load', () => { logInfo('window loaded'); markStartup('window'); });
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'F11' || input.isAutoRepeat) return;
    event.preventDefault();
    window?.setFullScreen(!window.isFullScreen());
  });
  window.webContents.on('context-menu', (_event, params) => {
    const owner = window;
    if (!owner || owner.isDestroyed()) return;
    const template = editContextMenuTemplate(params);
    if (template.length) Menu.buildFromTemplate(template).popup({ window: owner });
  });
  window.webContents.on('did-fail-load', (_event, code, description) =>
    logError(`window failed to load (${code}): ${description}`)
  );
  // Renderer errors are otherwise invisible from here. Only errors, and only the
  // message text — never anything the page was working with.
  window.webContents.on('console-message', (details) => {
    // Chromium's ResizeObserver notice is not a failure: the composer's height animation starts
    // inside its observer by design, and the deferred notification arrives on the next frame.
    // Logged as an error it appeared on every send and read like a renderer fault.
    if (details.level === 'error' && !BENIGN_RENDERER_ERRORS.has(details.message)) logError(`renderer: ${details.message}`);
  });

  // Nothing in this app should ever open a second window or navigate away.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-redirect', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());

  window.on('close', (event) => {
    const action = closeActionForWindow({ platform: process.platform, minimizeToTray: getConfig().ui.minimizeToTray, quitting, trayReachable: linuxTrayVisible });
    if (action !== 'close') {
      event.preventDefault();
      if (action === 'minimize') {
        logInfo('window: minimized instead of hidden, because no system tray is reachable on this desktop');
        window?.minimize();
      } else {
        if (process.platform === 'linux') {
          // Say why it was hidden: a tray was found, or the check had not answered or could not tell.
          logInfo(`window: hidden to the tray (tray ${linuxTrayVisible === null ? 'status unknown' : 'reachable'})`);
          if (linuxTrayVisible === null) trayRecovery.hiddenBeforeAnswer();
        }
        window?.hide();
      }
    }
  });

  // Electron keeps the object after the window is gone, and every member on it throws from
  // then on. Holding that reference made `getWindow()` answer "yes, there is a window" for
  // the rest of the process, so the renderer pushes and the tray's Open both aimed at a
  // corpse. Dropping it is what makes those paths take their existing null branch.
  window.on('closed', () => {
    window = null;
    if (!quitting && process.platform !== 'darwin' && !getConfig().ui.minimizeToTray) void shutdownPetOverlay();
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void window.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
}

/** When a Session-finish or stuck notice last went out per chat, so a turn-done notice does not repeat it. */
const chatNoticeAt = new Map<string, number>();
/** A chat that waits for the person, for the phone: its own rules decide whether it goes out. */
const phoneNeedsYou = (sessionId: string): void => {
  soundCue('needs-you', sessionId);
  void getSession(sessionId).catch(() => null).then(summary => pushToPhone({ kind: 'needs-you', sessionId,
    chatTitle: summary?.title || 'Chat Marks', conversationId: summary?.conversationId ?? null }));
  void getSession(sessionId).catch(() => null).then(summary => {
    // An approval card that waits, unanswered: Telegram offers Deny under the message (#1934).
    const card = summary?.conversationId ? approvalCardView(summary.conversationId) : null;
    return pushToPhone({ kind: 'needs-you', sessionId,
      chatTitle: summary?.title || 'Chat Marks', conversationId: summary?.conversationId ?? null,
      ...(card && !card.answer ? { approval: { sessionId, cardId: card.id } } : {}) });
  });
};

function showWindow(): void {
  // Defense in depth for every current or future native activation source. The explicit gate
  // below additionally protects the long pre-window startup interval, while this invariant makes
  // a direct caller harmless once `before-quit` has started.
  if (quitting) return;
  trayRecovery.shown();
  if (!window) {
    createWindow();
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

setFinishNotifier((title, body, sessionId, turnId) => {
  phoneNeedsYou(sessionId);
  if (window?.isFocused() || !Notification.isSupported()) return false;
  chatNoticeAt.set(sessionId, Date.now());
  const write = (): void => {
    showWindow();
    if (!window) return;
    const target = window.webContents;
    const open = (): void => { if (!target.isDestroyed()) target.send('session:write', sessionId); };
    if (target.isLoadingMainFrame()) target.once('did-finish-load', open); else open();
  };
  const shown = (text: string): string => isMainText(text) ? mainText(text) : text;
  const notice = new Notification({ title: shown(title), body: shown(body), actions: [
    { type: 'button', text: mainText('Send Automatic Goal') }, { type: 'button', text: mainText('Write Directly') }
  ] });
  notice.on('click', () => clickFinishedChatNotification(process.platform, {
    openAppChat: write,
    openBrowserChat: async () => {
      logInfo('finish notice: clicked; requesting the recorded browser chat');
      await openSessionChat(sessionId);
      logInfo('finish notice: browser reveal request dispatched (window focus not confirmed)');
    },
    onBrowserFailure: error => logWarn(`finish notice: browser activation failed (${safeFailureReason(error)})`)
  }));
  notice.on('action', (details) => {
    if (details.actionIndex === 0) void requestSessionFinishGoal(sessionId, turnId).catch(error => logWarn(`Finish goal: ${error.message}`));
    else if (details.actionIndex === 1) write();
  });
  finishedNoticeRetention.retain(notice);
  notice.show();
  return true;
});
setStuckNotifier((title, body, sessionId, opens = 'app') => {
  phoneNeedsYou(sessionId);
  // A person looking at the app already has the timeline note this accompanies; interrupting
  // them with the same sentence is noise, exactly as the finish notice treats a focused window.
  if (window?.isFocused() || !Notification.isSupported()) return false;
  chatNoticeAt.set(sessionId, Date.now());
  const notice = new Notification({ title, body });
  notice.on('click', () => {
    if (opens === 'browser') {
      void openSessionChat(sessionId).catch(error => logWarn(`approval notice: ${error.message}`));
      return;
    }
    showWindow();
    if (!window) return;
    const target = window.webContents;
    const open = (): void => { if (!target.isDestroyed()) target.send('session:write', sessionId); };
    if (target.isLoadingMainFrame()) target.once('did-finish-load', open); else open();
  });
  notice.show();
  return true;
});
setApprovalWaitingNotifier((sessionId, conversationId, lines) => {
  if (window?.isFocused() || !Notification.isSupported()) return;
  void reserveApprovalNotice('desktop', conversationId, lines.join('\n')).then(allowed => {
    if (!allowed || quitting || window?.isFocused()) return;
    chatNoticeAt.set(sessionId, Date.now());
    const notice = new Notification({
      title: 'Aguardando aprovação',
      body: 'Este chat precisa de uma decisão. Clique para abrir ou silencie os avisos por 1h.',
      actions: [{ type: 'button', text: 'Silenciar 1h' }]
    });
    notice.on('click', () => { void openSessionChat(sessionId).catch(error => logWarn(`approval notice: ${error.message}`)); });
    notice.on('action', details => {
      if (details.actionIndex === 0) void silenceApprovalNoticesForHour().catch(error => logWarn(`approval silence: ${error.message}`));
    });
    notice.show();
  }).catch(error => logWarn(`approval notice cooldown: ${error.message}`));
});
setCliApprovalNotifier((sessionId, engine, approval) => {
  const conversationId = `cli:${sessionId}`;
  const kind = /command|shell|exec/i.test(approval.tool) ? 'execução de comando'
    : /file|patch|edit|write/i.test(approval.tool) ? 'alteração de arquivo' : 'ação de ferramenta';
  const engineLabel = engine === 'codex' ? 'Codex CLI' : 'Claude CLI';
  // On every async boundary, an answer can retire the request before it is announced.
  void getSession(sessionId).then(summary => {
    if (!summary || !cliApprovalPending(conversationId, approval.approvalId) || quitting || markspanelAccessBlocked()) return;
    const chatTitle = redactSecretText(summary.title || 'Chat Marks').slice(0, 100);
    // One approval digest across all configured outbound channels; no reply code
    // and no raw command, arguments, file paths, environment or provider text.
    void queueOutboundNotice({
      event: 'approval-pending',
      title: `${engineLabel}: permissão para ${kind}`,
      project: chatTitle,
      excerpt: `Abra o chat ${sessionId.slice(0, 8)} no Chat Marks para decidir.`,
      dedupeKey: `${conversationId}:${approval.approvalId}`,
      approvals: [{ conversationId, cardId: approval.approvalId, allow: false }]
    }).catch(() => undefined);
    void reserveApprovalNotice('desktop', conversationId, approval.approvalId).then(allowed => {
      if (!allowed || !cliApprovalPending(conversationId, approval.approvalId) || quitting || markspanelAccessBlocked()) return;
      soundCue('needs-you', sessionId);
      if (window?.isFocused() || !Notification.isSupported()) return;
      const notice = new Notification({
        title: `${engineLabel}: aprovação necessária`,
        body: `${chatTitle}: ${kind}. Clique para abrir este chat.`
      });
      notice.on('click', () => {
        showWindow();
        if (!window) return;
        const target = window.webContents;
        const open = (): void => { if (!target.isDestroyed()) target.send('session:write', sessionId); };
        if (target.isLoadingMainFrame()) target.once('did-finish-load', open); else open();
      });
      notice.show();
    }).catch(() => undefined);
  }).catch(() => undefined);
});
setConnectionLossNotifier(surface => {
  if (!quitting) { soundCue('failed'); void pushToPhone({ kind: 'failed', detail: connectionLossLine(surface, mainText) }); }
  return showConnectionLossNotice(surface, {
    isQuitting: () => quitting,
    isFocused: () => window?.isFocused() ?? false,
    isSupported: () => Notification.isSupported(),
    text: mainText,
    create: options => new Notification(options),
    showWindow
  });
});

setBrowserWorkArea(() => screen.getPrimaryDisplay().workArea);

// Electron promises `second-instance` only after its own `ready`, not after our async startup.
// Until CSP/permission handlers and IPC are installed below, a re-launch is only a focus request
// for the initial window that startup is already going to show, so do not construct one early.
const windowActivation = createWindowActivationGate(showWindow);

/** Build the native tray image from encoded PNGs, never platform-dependent bitmap bytes. */
function trayIcon(running: boolean): Electron.NativeImage {
  const spec = trayImageSpec(process.platform, running);
  const [base, ...highDpi] = spec.representations;
  const image = nativeImage.createFromBuffer(base.png, { scaleFactor: base.scaleFactor });
  for (const representation of highDpi) {
    image.addRepresentation({
      scaleFactor: representation.scaleFactor,
      dataURL: `data:image/png;base64,${representation.png.toString('base64')}`
    });
  }
  if (spec.template) image.setTemplateImage(true);
  return image;
}

function refreshTray(target?: unknown): void {
  const current = target instanceof Tray ? target : tray;
  if (!current) return;
  const state = getStatus().state;
  const connected = state === 'connected';
  const offline = state === 'offline';
  // Offline keeps the running icon: the bridge is up, the internet is not.
  const running = connected || offline;
  const label = mainText(connected ? 'Connected' : offline ? (getStatus().offlineCause === 'service' ? 'OpenAI outage' : 'No internet') : 'Not connected');
  current.setImage(trayIcon(running));
  // Not lowercased: that would break translated nouns ("Keine Internetverbindung").
  current.setToolTip(`${mainText(appBrand.displayName)} — ${label}`);
  const cosBrowser = loadedCosBrowser();
  current.setContextMenu(
    Menu.buildFromTemplate([
      { label, enabled: false },
      { type: 'separator' },
      { label: mainText('Open'), click: windowActivation.request },
      // Offer browser recovery here only when the built-in browser is selected and loaded.
      // The default extension path keeps the same menu.
      ...(cosBrowser && getConfig().ui.chatBrowser === 'cos' ? [{
        label: mainText(cosBrowser.visible() ? 'Hide browser' : 'Show browser'),
        click: () => {
          if (cosBrowser.visible()) cosBrowser.hide();
          else void cosBrowser.show().catch(error => logWarn(`cos browser: could not show: ${error instanceof Error ? error.message : String(error)}`));
        }
      }] : []),
      // Native tray actions are real user clicks, not renderer/API/worker
      // requests. Additional partitions are never started on app startup.
      ...([2, 3] as const).map(slot => ({
        label: mainText('Open slot {0} browser').replace('{0}', String(slot)),
        click: () => { void (async () => {
          if (quitting || markspanelAccessBlocked()) return;
          if (!slotRoutingReady()) {
            await dialog.showMessageBox({ type: 'warning',
              message: mainText('Slot routing is unavailable; the isolated browser will remain closed.'),
              buttons: [mainText('OK')], noLink: true });
            return;
          }
          const current = getSlotRoutingConfig(slot);
          if (current?.browser !== 'cos') {
            await dialog.showMessageBox({
              type: 'info',
              message: mainText('Configure this slot to use the built-in browser before opening it.'),
              buttons: [mainText('OK')], noLink: true
            });
            return;
          }
          const owner = window && !window.isDestroyed() ? window : undefined;
          const confirmation = {
            type: 'question' as const,
            title: mainText('Open isolated browser for slot {0}?').replace('{0}', String(slot)),
            message: mainText('Open isolated browser for slot {0}?').replace('{0}', String(slot)),
            detail: mainText('This browser has separate ChatGPT storage. Sign in yourself; Chat Marks does not need your password. Each open page may use about 650 MB of memory.'),
            buttons: [mainText('Keep closed'), mainText('Open isolated browser')],
            defaultId: 0, cancelId: 0, noLink: true
          };
          const { response } = owner
            ? await dialog.showMessageBox(owner, confirmation)
            : await dialog.showMessageBox(confirmation);
          if (response !== 1 || quitting || markspanelAccessBlocked() ||
              getSlotRoutingConfig(slot)?.browser !== 'cos') return;
          await openConfirmedSlotBrowser(slot);
        })().catch(error => logWarn(`cos browser: slot ${slot} was not opened: ${error instanceof Error ? error.message : String(error)}`)); }
      })),
      ...([2, 3] as const).filter(slot => getConfig().ui.slots?.[slot]?.enabled === true).map(slot => {
        const running = (['connected', 'starting', 'offline'] as const).includes(
          getSlotConnectionState(slot).tunnels.core.state as 'connected' | 'starting' | 'offline');
        return {
          label: `${mainText(running ? 'Disconnect' : 'Connect')} · Slot ${slot}`,
          click: () => { void (async () => {
            if (quitting || markspanelAccessBlocked()) return;
            const before = getConfig().ui.slots?.[slot];
            const owner = window && !window.isDestroyed() ? window : undefined;
            const question = {
              type: 'question' as const,
              title: mainText('Chat Marks browser — slot {0}').replace('{0}', String(slot)),
              message: mainText('Confirm {0} for browser slot {1}?')
                .replace('{0}', mainText(running ? 'Disconnect' : 'Connect')).replace('{1}', String(slot)),
              detail: mainText('Only this slot is selected. A connected tunnel does not verify its account or plugin.'),
              buttons: [mainText('Cancel'), mainText(running ? 'Disconnect' : 'Connect')],
              defaultId: 0, cancelId: 0, noLink: true
            };
            const choice = owner ? await dialog.showMessageBox(owner, question) : await dialog.showMessageBox(question);
            if (choice.response !== 1 || quitting || markspanelAccessBlocked() ||
                JSON.stringify(before) !== JSON.stringify(getConfig().ui.slots?.[slot])) return;
            if (running) await disconnectSlot(slot);
            else await connectSlot(slot);
          })().catch(() => logWarn(`slot ${slot} tunnel action failed`)); }
        };
      }),
      {
        label: mainText(running ? 'Disconnect' : 'Connect'),
        click: () => void (running ? disconnect() : connect())
      },
      { type: 'separator' },
      {
        label: mainText('Quit'),
        click: () => {
          quitting = true;
          app.quit();
        }
      }
    ])
  );
}

function syncTray(): void {
  if (quitting) {
    logInfo('tray icon: skipping visibility sync during shutdown');
    return;
  }
  const visible = shouldShowTrayIcon(process.platform, getConfig().ui.showTrayIcon);
  tray = reconcileTrayState(
    tray,
    visible,
    () => {
      const created = new Tray(trayIcon(false), ...trayGuidArgsForPlatform());
      created.on('click', windowActivation.request);
      return created;
    },
    target => {
      tray = target;
      refreshTray(target);
    },
    logInfo
  );
}

app.on('second-instance', (_event, argv) => {
  if (!isBackgroundLaunch(argv)) windowActivation.request();
});

void app.whenReady().then(async () => {
  // This guard is intentionally before even app.getPath/init* calls. A secondary instance, or a
  // primary that was told to quit before ready, must never touch the primary's shared userData.
  if (!shouldBeginAppBootstrap(hasSingleInstanceLock, quitting)) return;
  // Startup timing (ms since the process started); saved and compared once the store is open.
  const startupTiming = createStartupTiming({ clock: () => performance.now(), now: Date.now, version: app.getVersion(), log: logInfo,
    save: runs => writeDurableSoon(STARTUP_STATE, runs) });
  installStartupTiming(startupTiming);
  markStartup('ready');
  powerMonitor.on('suspend', suspendConnectionLossNotices);
  powerMonitor.on('resume', resumeConnectionLossNotices);
  // Counted for the diagnostics report: kinds of warnings, ended page and helper processes, sleep.
  onLog(tallyLogEntry);
  powerMonitor.on('suspend', () => noteRuntimeEvent('sleep'));
  app.on('render-process-gone', (_event, _contents, details) => noteRuntimeEvent(`page process gone: ${details.reason}`));
  app.on('child-process-gone', (_event, details) => noteRuntimeEvent(`${details.type} process gone: ${details.reason}`));
  // This is the ONLY migration entrypoint. No IPC, external tool or agent can approve it.
  // Before any config/secret/session store opens, let the human decide whether to copy
  // the legacy profile into ChatMarks. A failed migration stops bootstrap closed.
  if (app.isPackaged && !app.commandLine.hasSwitch('user-data-dir')) {
    try {
      const labels = migrationCopy(app.getLocale());
      let existingProfileHasData = false;
      let migrationSourceName: string | null = null;
      const outcome = await migrateLegacyData({
        appData: app.getPath('appData'),
        confirm: async notice => {
          migrationSourceName = notice.sourceName;
          existingProfileHasData = notice.destinationHasData;
          if (quitting) return false;
          const detail = notice.destinationHasData
            ? labels.conflict : labels.empty;
          const response = await dialog.showMessageBox({
            type: 'warning', title: labels.title, message: labels.question,
            detail: [detail, labels.credentials, labels.recovery, ...(notice.interrupted ? [labels.interrupted] : []), labels.closeOther].join('\n\n'),
            buttons: [labels.keep, labels.import],
            defaultId: 0, cancelId: 0, noLink: true
          });
          return response.response === 1 && !quitting;
        }
      });
      if (outcome === 'declined' && !existingProfileHasData) {
        // The old profile still exists. Never present a new empty Chat Marks
        // identity as though the user's chats had been migrated successfully.
        quitting = true;
        app.quit();
        return;
      }
      if (outcome === 'migrated') logInfo(`Legacy profile migrated from ${path.join(app.getPath('appData'), migrationSourceName ?? 'recognized legacy profile')} to ${app.getPath('userData')}; source and destination preserved, vault recovery may be required`);
    } catch (error) {
      const labels = migrationCopy(app.getLocale());
      await dialog.showMessageBox({
        type: 'error', title: labels.title,
        message: labels.failed,
        detail: `${labels.failedDetail}\n\n${LEGACY_PROFILE_NAMES.map(name => path.join(app.getPath('appData'), name)).join('\n')}\n${error instanceof Error ? error.message.slice(0, 350) : ''}`,
        buttons: [labels.close], noLink: true
      });
      logError(`Legacy data migration blocked: ${error instanceof Error ? error.message : 'unknown error'}`);
      quitting = true;
      app.quit();
      return;
    }
  }
  if (quitting) return;
  const userData = app.getPath('userData');
  try {
    // The previous process has exited and released every userData writer.
    // Do not initialize logging, Brain WAL, sessions or config until the swap
    // is complete. Interrupted/failed attempts fail closed on every restart.
    await applyPendingDataRestoreAtStartup(userData);
  } catch (error) {
    const description = error instanceof Error ? error.message : 'Unknown restore failure';
    await dialog.showMessageBox({
      type: 'error', title: mainText('Backup restore requires recovery'),
      message: mainText('The data restore could not safely complete. The app will not load or overwrite the data.'),
      detail: description,
      buttons: [mainText('Close')], noLink: true
    });
    app.exit(1);
    return;
  }
  initLogFile(path.join(userData, 'app.log'));
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    snapshotLogOnCrash(`${origin}: ${error.stack ?? error.message}`);
  });
  initConfigPath(userData);
  initConnectorProofPath(userData);
  initWorkerArchivePath(userData);
  initBrowserProofPath(userData);
  initSecretsPath(userData);
  initCluster(userData);
  initMarksVault(userData);
  initNetworkVnc(userData);
  // The backup folder is made from the data folder the app really uses; nothing assumes its name.
  initDataBackup({ userData, defaultParent: app.getPath('documents'), appVersion: app.getVersion() });
  // Chat Marks: initialize the local Brain paths without reading any other app's data.
  initBrain(userData);
  initBrainSettings(userData);
  initBrainEngineMcp(userData);
  initRemoteHosts(userData);
  initKeychainNotice(userData, {
    platform: process.platform,
    contents: () => (window && !window.isDestroyed() ? window.webContents : null),
    fingerprint: () => executableFingerprint(app.getVersion())
  });
  initSessionStore(userData);
  installResumeRecreationLifecycle();
  initApprovalBlanket(userData);
  installApprovalBlanketLifecycle();
  // The tunnel program reads proxies only from its environment; the system's setting comes from here (#1255).
  setSystemProxyResolver(url => session.defaultSession.resolveProxy(url));
  try { await initSkillsPath(userData); }
  catch (error) { logWarn(`Skills library unavailable: ${error instanceof Error ? error.message : String(error)}`); }
  initDurableStore(userData);
  // A deferred digest entry is announced only while its exact card still waits; a restarted page re-reports live cards.
  setApprovalStillPendingProbe((conversationId, cardId) => {
    if (conversationId.startsWith('cli:')) return cliApprovalPending(conversationId, cardId);
    const view = approvalCardView(conversationId);
    return !!view && view.id === cardId && (!view.answer || view.answer.outcome === null);
  });
  // Approve-until-confirmed attempts go to the diagnostics ring (bounded words only).
  setApprovalRetryObserver((conversationId, cardId, info) => {
    void recordApprovalDecision(conversationId, cardId, { origin: 'desktop', route: 'retry',
      decision: info.state === 'failed' ? 'held' : 'approved', reason: `retry_${info.state}_${info.attempt}`,
      by: 'none' }).catch(() => undefined);
  });
  void restoreApprovalDigest().catch(error => logWarn(`Approval digest restore failed (${error instanceof Error ? error.message : 'unknown'})`));
  try { await migrateRemoteProjectNames(); }
  catch { logWarn('Legacy remote project names could not be migrated; existing names preserved'); }
  try { await loadBrainSettings(); }
  catch { logWarn('Brain settings unavailable; all model-facing Brain integrations remain disabled'); }
  onBrainSettingsChanged(async (next, previous) => {
    if (next.claudeMemEnabled === previous.claudeMemEnabled &&
        JSON.stringify(next.claudeMemObserver) === JSON.stringify(previous.claudeMemObserver)) return;
    await reconfigureClaudeMemRuntime({ enabled: next.claudeMemEnabled,
      observerSettings: next.claudeMemObserver,
      userData, appPath: app.getAppPath(), resourcesPath: process.resourcesPath, packaged: app.isPackaged });
  });
  startupTiming.restore(await readDurable<unknown>(STARTUP_STATE));
  // Do not activate background Brain capture before authentication/recovery consent.
  savedWindowBounds = await readDurable<unknown>(WINDOW_BOUNDS_STATE);
  restoreMainTextTranslations(await readDurable<unknown>(MAIN_TEXTS_STATE));
  refreshNativeBrand(window);
  onMainTextsChange(() => refreshNativeBrand(window));
  await loadConnectorIdentity();
  if (windowActivation.isDisabled()) return;
  initControlApiPath(userData);
  bindControlNativeConsent(() => window);
  initUvRuntime(userData);
  // Bundled pet packages: the packaged app's resources, or the repository's pets/ folder in dev.
  try { await initPetLibrary(userData, app.isPackaged ? path.join(process.resourcesPath, 'pets') : path.join(app.getAppPath(), 'pets')); }
  catch (error) { logWarn(`Pet library unavailable: ${error instanceof Error ? error.message : String(error)}`); }
  await restoreChatModels();
  if (windowActivation.isDisabled()) return;
  await loadConfig();
  if (process.platform === 'linux') void startNetworkVncOnAppStart().catch(() => logWarn('network-vnc: optional startup was skipped'));
  // Restore/recovery and all bridge sends must see the same durable slot owner.
  // This is earlier than the first startBridge(), including IPC-triggered starts.
  installProductionSlotRouting();
  configureSlotMigrationProofReader(slotMigrationProofForSlot);
  markStartup('config');
  // The login page opens before the ordinary renderer CSP/permissions setup.
  // It never requires OS permissions; deny them before creating that window.
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  // Access to the local workspace and its MCP endpoints begins only after the
  // Markspanel account has been validated by the service. A cancelled login
  // leaves this startup closed rather than continuing in an anonymous session.
  let loginApproved = false;
  completingMarkspanelLogin = true;
  try {
    loginApproved = await requireMarkspanelLoginWithRecovery({
      loginPage: path.join(__dirname, '../renderer/markspanel-login.html'),
      ...(process.env.ELECTRON_RENDERER_URL ? {
        loginUrl: new URL('/markspanel-login.html', process.env.ELECTRON_RENDERER_URL).toString()
      } : {}),
      preload: path.join(__dirname, '../preload/markspanel-login.js'),
      isQuitting: () => quitting || windowActivation.isDisabled()
    });
  } finally {
    completingMarkspanelLogin = false;
  }
  if (!loginApproved) {
    if (!quitting) app.quit();
    return;
  }
  // A reconnect can authenticate an account, but it cannot consent to replaying
  // actions that were pending when the old runtime lost proof. Preserve the
  // hold across crashes/cancellation and require the SAME verified owner.
  let pendingHold: unknown;
  try { pendingHold = await readDurable<unknown>(MARKSPANEL_RECOVERY_HOLD, { strict: true }); }
  catch { logError('MarksPanel recovery hold unavailable; workspace stays blocked'); quitAfterAuthSuspension(); return; }
  if (pendingHold !== null && pendingHold !== undefined) {
    const identity = markspanelVerifiedIdentity();
    if (!validRecoveryHold(pendingHold) || !identity ||
        pendingHold.identityHash !== marksPanelIdentityHash(identity)) {
      logError('MarksPanel recovery owner mismatch or invalid hold; refusing workspace access');
      quitAfterAuthSuspension();
      return;
    }
    const labels = markspanelRecoveryCopy(getConfig().ui.language);
    const choice = await dialog.showMessageBox({
      type: 'warning', title: labels.resumeTitle,
      message: labels.resumeMessage,
      detail: labels.resumeDetail,
      buttons: [labels.resume, labels.keepSuspended], defaultId: 1, cancelId: 1, noLink: true
    });
    if (choice.response !== 0 || quitting) { quitAfterAuthSuspension(); return; }
    try { await writeDurableNow(MARKSPANEL_RECOVERY_HOLD, null); }
    catch { logError('MarksPanel recovery hold could not be cleared'); quitAfterAuthSuspension(); return; }
  }
  markStartup('account');
  const brainSettings = getBrainSettings();
  void startClaudeMemRuntime({ enabled: brainSettings.claudeMemEnabled, userData,
    observerSettings: brainSettings.claudeMemObserver,
    appPath: app.getAppPath(), resourcesPath: process.resourcesPath, packaged: app.isPackaged });
  stopBrainAutoCapture = startBrainAutoCapture();
  if (windowActivation.isDisabled()) return;
  await warmVaultRedaction();
  setRecordingStorageLimit(getConfig().sessions.storageLimitGiB ?? DEFAULT_RECORDING_STORAGE_GIB);
  await loadConnectorProof();
  await loadWorkerArchive();
  await loadLocalArchiveFamilyState();
  await reconcileArchivedFamilyProviderJobs();
  // Worker chats are archived in ChatGPT when the setting is on: a little after their worker reports
  // its task done (#1701), and once the broker retired them for good (#1460).
  onWorkerFinished((conversationId) => queueWorkerArchives([conversationId], Date.now(), workerArchiveFinishDelayMs()));
  onWorkerChatsRetired((conversationIds) => queueWorkerArchives(conversationIds));
  await loadBrowserProof();
  // Plugins ChatGPT already showed the refresh feature are created: Setup need not wait for a call.
  for (const surface of await enrolledPluginSurfaces()) notePluginInstalled(surface);
  // MCP server bootstrap installs the single composed native verifier. Until
  // that listener is live plugin calls remain conservatively denied.
  await pluginManager.initialize(userData);
  await reconcilePendingSlotVaultRetirements();
  markStartup('plugins');
  // Codex's "Prevent sleep while running": a sleeping computer stops a long run (#1086).
  const keepAwake = createKeepAwake({
    sessions: async () => (await listSessions()).map(summary => ({ ...summary, activityExpiresAt: sessionActivityExpiresAt(summary) })),
    enabled: () => getConfig().ui.keepAwake !== false,
    screen: () => getConfig().ui.keepScreenAwake === true,
    blocker: {
      start: kind => powerSaveBlocker.start(kind === 'screen' ? 'prevent-display-sleep' : 'prevent-app-suspension'),
      stop: id => { if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id); }
    }
  });
  installKeepAwake(keepAwake);
  onSessionChange(() => void keepAwake.refresh());
  setInterval(() => void keepAwake.refresh(), 60_000).unref();
  void keepAwake.refresh();
  // #1802: the window plays the sound; a closed window (only the tray left) plays none, and nor
  // does a page that is not listening yet (loading, reloading, crashed).
  const soundReadiness = createSoundReadiness();
  ipcMain.on('sound:ready', event => { if (window && !window.isDestroyed() && event.sender === window.webContents) soundReadiness.mark(event.sender); });
  installSoundCues({
    enabled: () => getConfig().ui.sounds === true,
    focused: () => window?.isFocused() === true,
    quietHours: () => soundQuietHours(getConfig().ui),
    now: () => Date.now(),
    play: kind => {
      if (!window || window.isDestroyed() || !soundReadiness.ready(window.webContents)) return false;
      window.webContents.send('sound:cue', kind);
      return true;
    },
    log: logInfo
  });
  // Phone notifications (ntfy): the app's network stack (system proxy) and the system's own idle
  // state, where three minutes without input, or a locked screen, count as away.
  installPhonePush({
    settings: () => ({ ...DEFAULT_PHONE_PUSH, ...getConfig().ui.phonePush }),
    // A failed read is reported, not treated as no token (phone-push.ts refuses to send).
    token: () => getSecret('ntfyToken'),
    now: () => Date.now(),
    idleState: () => powerMonitor.getSystemIdleState(180),
    post: async (url, body, headers) => {
      const reply = await net.fetch(url, { method: 'POST', body, headers, signal: AbortSignal.timeout(10_000) });
      return { ok: reply.ok, status: reply.status };
    },
    log: logInfo,
    telegram: telegramDestination
  });
  // Telegram's pause stands only until the person's own control changes the switch (#1990).
  onSessionAutomationChange((sessionId, on, from) => { if (from !== 'Telegram') noteAutomationChanged(sessionId, on); });
  // A Telegram bot of the person's own, as a second phone destination (#1934): outgoing requests only.
  void startTelegram({
    fetch: (url, init) => net.fetch(url, init),
    log: logInfo,
    mainText,
    details: () => ({ ...DEFAULT_PHONE_PUSH, ...getConfig().ui.phonePush }).includeDetails,
    chats: async () => statusChatsFrom(await listSessions(),
      { goal: goalSwitchFor, card: approvalCardView, activityExpiresAt: sessionActivityExpiresAt,
        held: sessionHoldsTurn }, Date.now()),
    // Phase 2 (2026-10-31): the app's own Stop and Goal/Loop switch, and the composer's send path.
    stop: async sessionId => {
      try {
        const controls = await sessionControlsFor(sessionId);
        const turnId = controls.activeTurnId ?? controls.heldTurnId;
        if (!turnId) return 'nothing';
        await stopSessionTurn(sessionId, turnId, { from: 'Telegram' });
        logInfo(`telegram: Stop requested for session ${sessionId}, turn ${turnId}`);
        return 'done';
      } catch (error) {
        logWarn(`telegram: could not stop session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        return 'failed';
      }
    },
    setAutomation: async (sessionId, on) => {
      const conversationId = (await getSession(sessionId).catch(() => null))?.conversationId;
      if (!conversationId) return false;
      try {
        // Off keeps which of Goal and Loop it was; on brings that one back.
        await setSessionAutomation(sessionId, on ? goalSwitchFor(conversationId).mode : 'off', undefined, 'Telegram');
        return true;
      } catch (error) {
        logWarn(`telegram: could not turn ${on ? 'on' : 'off'} Goal/Loop for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    steer: (sessionId, text) => steerFromTelegram({
      allowed: () => ({ ...DEFAULT_PHONE_PUSH, ...getConfig().ui.phonePush }).telegramSteer === true,
      session: getSession,
      followUpQueues: () => getConfig().ui.followUp === 'queue',
      send: sendDesktopInput,
      log: logInfo
    }, sessionId, text),
    deny: async (sessionId, cardId) => {
      const conversationId = (await getSession(sessionId).catch(() => null))?.conversationId;
      if (!conversationId) return 'already';
      const answer = requestApprovalAnswer(conversationId, cardId, 'deny');
      if (answer.ok) { logInfo(`approval card: the user chose deny in Telegram for ${conversationId}`); return 'denied'; }
      return answer.error === 'no_card' || answer.error === 'card_changed' || answer.error === 'answer_pending' ? 'already' : 'failed';
    }
  }).catch(error => logWarn(`telegram: could not start: ${error instanceof Error ? error.message : String(error)}`));
  // Codex's turn-completion notifications: a finished answer in a background window.
  const turnNotifier = createTurnNotifier({
    getSession,
    lastAnswer: async id => {
      const [answer] = await readRecentEvents(id, 1, { kinds: ['assistant_message'] });
      return answer?.kind === 'assistant_message' ? answer.message.text : null;
    },
    enabled: () => !markspanelAccessBlocked() && getConfig().ui.turnNotifications !== false && Notification.isSupported(),
    focused: () => window?.isFocused() === true,
    automated: conversationId => goalSwitchEnabledFor(conversationId),
    recentlyNotified: id => Date.now() - (chatNoticeAt.get(id) ?? 0) < 120_000,
    turnStartedAt: async id => {
      const [start] = await readRecentEvents(id, 1, { kinds: ['turn_start'] });
      return start?.time ?? null;
    },
    phone: event => { if (!markspanelAccessBlocked()) { soundCue('finished', event.sessionId); void pushToPhone({ kind: 'finished', ...event }); } },
    show: (title, body, sessionId) => {
      const notice = new Notification({ title, body });
      notice.on('click', () => clickFinishedChatNotification(process.platform, {
        openAppChat: () => {
          showWindow();
          if (!window) return;
          const target = window.webContents;
          const open = (): void => { if (!target.isDestroyed()) target.send('session:write', sessionId); };
          if (target.isLoadingMainFrame()) target.once('did-finish-load', open); else open();
        },
        openBrowserChat: async () => {
          logInfo('turn notice: clicked; requesting the recorded browser chat');
          await openSessionChat(sessionId);
          logInfo('turn notice: browser reveal request dispatched (window focus not confirmed)');
        },
        onBrowserFailure: error => logWarn(`turn notice: browser activation failed (${safeFailureReason(error)})`)
      }));
      finishedNoticeRetention.retain(notice);
      notice.show();
    }
  });
  turnNotifier.seed(await listSessions().catch(() => []));
  onSessionChange(change => void turnNotifier.handle(change.sessionIds ?? []));
  const outboundTurnNotifier = createOutboundTurnWatcher(getSession, queueOutboundNotice, {
    projectName: async projectId => (await listProjects()).find(project => project.id === projectId)?.name ?? 'Chat Marks',
    excerpt: async sessionId => {
      const [answer] = await readRecentEvents(sessionId, 1, { kinds: ['assistant_message'] });
      return answer?.kind === 'assistant_message' ? answer.message.text : null;
    }
  });
  outboundTurnNotifier.seed(await listSessions().catch(() => []));
  onSessionChange(change => void outboundTurnNotifier.changed(change.sessionIds ?? []).catch(() => undefined));
  // The updater owns availability: notify only when its observed latest version changes.
  let announcedRelease = updateStatus().latest;
  onUpdateChange(() => {
    if (markspanelAccessBlocked()) return;
    const status = updateStatus();
    const latest = status.latest;
    if (!latest || latest === announcedRelease || !isNewer(latest, status.current)) return;
    announcedRelease = latest;
    void queueOutboundNotice({ event: 'app-release', title: `Chat Marks ${latest}`, project: 'Chat Marks' }).catch(() => undefined);
  });
  // #1826: scheduled runs. Checked every 30 s and right after the computer wakes; a run missed
  // while it slept or the app was closed goes out once, labelled late.
  const scheduleDeps: RunnerDeps = {
    // A lookup that fails is not a deleted chat: the runner keeps the schedule and asks again.
    session: async id => { const summary = await getSession(id); return summary ? { id: summary.id, conversationId: summary.conversationId ?? null, activeTurnId: summary.activeTurnId ?? null, archived: !!summary.archivedAt } : null; },
    enqueue: input => markspanelAccessBlocked() ? Promise.reject(new Error('MarksPanel access is suspended')) : trackAuthTask(enqueueInput(input)),
    inputs: async () => (await listInputs()).map(row => ({ id: row.id, state: row.state, deliveredAt: row.deliveredAt, scheduled: row.scheduled,
      sendAuthorizedAt: row.sendAuthorizedAt, deliveryProof: deliveryProof(row) })),
    log: logInfo
  };
  const checkSchedules = () => {
    if (quitting || markspanelAccessBlocked()) return;
    void trackAuthTask(runDueSchedules(Date.now(), scheduleDeps)).catch(error => logWarn(`scheduled runs: the check failed (${error instanceof Error ? error.message : String(error)})`));
  };
  setInterval(checkSchedules, 30_000).unref();
  powerMonitor.on('resume', checkSchedules);
  checkSchedules();
  // The app's own requests follow the system proxy too, not only the tunnel (#1255).
  configureAppProxy(url => session.defaultSession.resolveProxy(url), () => [
    ...(getConfig().goal.provider.kind === 'custom' ? [getConfig().goal.provider.baseUrl] : []),
    ...pluginManager.remoteEndpoints()
  ]);
  await refreshAppProxy();
  setInterval(() => void refreshAppProxy(), 2 * 60_000).unref();
  if (windowActivation.isDisabled()) return;
  try { applyLoginStartup(app, getConfig().ui.startAtLogin === true); }
  catch (error) { logWarn(`Windows login startup: ${error instanceof Error ? error.message : String(error)}`); }
  // The renderer has its own explicit light/dark palette, so native chrome must follow the same
  // user choice instead of Electron's default `system` theme. On macOS this controls the window
  // frame, application menus and OS dialogs; on Linux/Windows it covers Electron-native UI.
  nativeTheme.themeSource = getConfig().ui.theme;
  // System (#1914): the window follows the operating system when it switches.
  watchSystemTheme(() => getConfig().ui, () => window, refreshPetOverlayAppearance);
  const savedGoalObjectives = await readDurable<GoalObjectivesSnapshot>(GOAL_OBJECTIVES_STATE);
  if (windowActivation.isDisabled()) return;
  restoreGoalObjectives(savedGoalObjectives);
  const savedGoalSwitches = await readDurable<GoalSwitchesSnapshot>(GOAL_SWITCHES_STATE);
  if (windowActivation.isDisabled()) return;
  restoreGoalSwitches(savedGoalSwitches);
  const savedGoalOutcomes = await readDurable<GoalOutcomesSnapshot>(GOAL_OUTCOMES_STATE);
  if (windowActivation.isDisabled()) return;
  restoreGoalOutcomes(savedGoalOutcomes);
  const savedGoalReplies = await readDurable<GoalRepliesSnapshot>(GOAL_REPLIES_STATE);
  if (windowActivation.isDisabled()) return;
  restoreGoalReplies(savedGoalReplies);
  restoreGoalHelperSize(await readDurable(GOAL_HELPER_SIZE_STATE));
  // Request ownership must exist before either side of the bridge can race in. A request id
  // that was proved yesterday remains the same workflow today even if its ChatGPT tab closed.
  await restoreRequestCorrelations();
  if (windowActivation.isDisabled()) return;
  // And the user's blocks, for the same reason: a chat blocked yesterday is still the rogue
  // turn today, and a block that loads after the first call is a tool the turn already got.
  await restoreBlockedChats();
  if (windowActivation.isDisabled()) return;
  // Strict allowlisting is fail-closed: restore the exact trust set before model-facing
  // endpoints can accept work, just as blocked-chat policy is restored above.
  await restoreTrustedChats();
  if (windowActivation.isDisabled()) return;
  // This computer's learned hold after a new tunnel-client (#1788), before any tunnel starts.
  await restoreRouteHold();
  setAgentConversationLookup(agentConversation);
  // The prime's chat is the user's own, so no extension report can name it. It is bound
  // when the recorder manages to place the prime's first call. See recordToolCall.
  setAgentBinder(bindConversation);
  // Before anything can call an agent tool, and before a run is restored: the broker
  // decides whether a previous run has been abandoned partly from which ChatGPT tabs are
  // open, and without this it can only answer "I cannot see" — which it treats, on
  // purpose, as a reason to leave the existing run alone.
  // How a fresh chat opens when no browser can be asked to open it. The app asks the OS for
  // the ChatGPT URL, which launches the browser if it is closed and creates the tab if there
  // is none — the two cases the old "wait for a ChatGPT tab to poll us" delivery could never
  // handle. Wired before any restored command is delivered, so a resume queued yesterday opens
  // as soon as the bridge starts rather than waiting for the user to visit ChatGPT.
  //
  // It is deliberately not how a page-driven Compact & Resume opens chat B. The OS resolves a
  // URL to whichever browser instance last had focus, which is a different window — and can be
  // a browser without this extension in it — from the one holding chat A. That decision belongs
  // to the browser that owns the source chat; see bridge.ts::offerPlacement.
  setBrowserOpener(async (url) => {
    // Let the command owner report launch failure; another browser may belong to another account.
    await openInPreferredBrowser(url);
  });

  // Persistence is a process-lifetime dependency of the broker, not a feature-toggle
  // dependency. Multi-agent can be enabled from Settings without restarting the process;
  // keeping both sinks wired from startup guarantees the first spawn can cross its durable
  // acceptance barrier even when this launch began with multi-agent disabled.
  onSwarmPersist(() => writeDurableSoon(SWARM_STATE, snapshotSwarm()));
  onSwarmPersistNow((snapshot, commitAllowed, synchronousCommit) => commitAllowed
    ? writeDurableNowIf(SWARM_STATE, snapshot, commitAllowed, synchronousCommit)
    : writeDurableNow(SWARM_STATE, snapshot));

  // A multi-agent run outlives this process. Restoring it before the bridge starts
  // means a worker that never joined gets its chat re-requested through the same queue
  // as a fresh one, rather than being stranded with a key nobody has.
  onRetiredWorkersPersist(() => writeDurableSoon(RETIRED_WORKERS_STATE, snapshotRetiredWorkers()));
  onRetiredWorkersPersistNow((snapshot) => writeDurableNow(RETIRED_WORKERS_STATE, snapshot));
  const retiredWorkers = await readDurable<RetiredWorkersSnapshot>(RETIRED_WORKERS_STATE);
  if (windowActivation.isDisabled()) return;
  restoreRetiredWorkers(retiredWorkers);
  const savedSwarm = await readDurable<SwarmSnapshot>(SWARM_STATE);
  if (windowActivation.isDisabled()) return;
  // From the saved snapshot itself, so families the restore prunes as expired keep their names in
  // history; in the background, since startup does not wait on presentation.
  void archiveWorkerAssignments(savedSwarm);
  restoreSwarm(savedSwarm);
  onCommittedTurnEnd((sessionId, conversationId, event) => {
    if (conversationId) void trackAuthTask(archiveRetiredWorkerAfterEnd(sessionId, conversationId, event.turnId))
      .catch(error => logWarn(`worker cleanup: turn-end archive reconciliation failed: ${String(error)}`));
  });
  onCommittedTurnStart(async (sessionId, conversationId, event) => {
    // A new worker turn supersedes any archive queued by its prior turn. If the browser
    // already claimed that archive, its durable receipt is followed by an unarchive job.
    await reconcileCommittedWorkerTurnStart(sessionId, conversationId, event);
  });
  void trackAuthTask(reconcileRetiredWorkerArchives()).catch(error => logWarn(`worker cleanup: startup archive reconciliation failed: ${String(error)}`));
  // Reconcile workers that finished before startup; finish callbacks are not replayed.
  void trackAuthTask(runCompletedWorkerArchiveSweep()).catch(error => logWarn(`worker archive: reconciliation failed: ${String(error)}`));
  setInterval(() => {
    if (quitting || markspanelAccessBlocked()) return;
    void trackAuthTask(runCompletedWorkerArchiveSweep()).catch(error => logWarn(`worker archive: reconciliation failed: ${String(error)}`));
  }, 60_000).unref();
  // Restore only marker-verified leases after broker identity is loaded and before any
  // browser/MCP worker can execute. An existing isolated worker retains its assigned
  // checkout even if autoWorktrees has subsequently been turned Off in Settings.
  if (getConfig().roots.length > 0) {
    try {
      // Recovery is authorized only by the durable broker workers loaded above, not by
      // self-asserting filesystem markers left from unaccepted or pruned allocations.
      const restoreStarted = performance.now();
      const recovered = await restoreManagedWorktrees(getConfig().roots, managedWorkerRecoveryIdentities());
      logInfo(`worktrees: restored ${recovered.restored.length} worker workspace(s); refused ${recovered.rejected.length} invalid marker(s) in ${Math.round(performance.now() - restoreStarted)} ms`);
      if (recovered.rejected.length) {
        // The reason is actionable, whereas "invalid marker" hides missing
        // directories and changed filesystem identities behind one count.
        // Do not log native paths or adopt a marker without broker proof.
        const failures = new Map<string, number>();
        for (const { error } of recovered.rejected) {
          const code = /^([A-Z][A-Z0-9_]+):/.exec(error)?.[1] ??
            (/^ENOENT:/.test(error) ? 'ENOENT' : 'OTHER');
          failures.set(code, (failures.get(code) ?? 0) + 1);
        }
        logWarn(`worktrees: restore refusals by cause: ${[...failures].map(([code, count]) => `${code}=${count}`).join(', ')}`);
      }
    } catch (error) {
      // No marker is accepted on failure; workspace resolution must still require an
      // exact active lease rather than silently sending this worker into the prime cwd.
      logWarn(`worktrees: restore failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (windowActivation.isDisabled()) return;
  }
  if (!getConfig().multiAgent.enabled) {
    // A feature toggle is a pause, not Clear swarm. Canonicalize any active incarnation left by
    // a crash into stopped prime-owned history before the bridge exists, then make that safer
    // projection durable. Re-enabling later in this process or after another restart recovers the
    // same exact worker conversations without letting disabled workers consume execution slots.
    pauseSwarmForDisable('multi-agent mode is disabled');
    await writeDurableNow(SWARM_STATE, snapshotSwarm());
    if (windowActivation.isDisabled()) return;
  }
  // Continuation recovery is after swarm restore because an interrupted durable rebind may
  // have to finish publishing the prime transfer that was frozen in that snapshot.
  setContinuationRecoveryHooks({
    repairPrimeTransfer: repairPrimeConversationAfterRecovery,
    hasPrimeFleet: primeFleetIn,
    isTurnLive: session => !!sessionActiveTurnFor(session) || sessionHoldsTurn(session)
  });
  const savedContinuations = await readDurable<ContinuationSnapshot>(CONTINUATIONS_STATE);
  if (windowActivation.isDisabled()) return;
  await restoreContinuations(savedContinuations);
  if (windowActivation.isDisabled()) return;
  await reconcileResumeRecreationLifecycle();
  if (windowActivation.isDisabled()) return;
  // After continuations: a migration record names the continuation token it opened.
  await installAccountMigration();
  await installMixedRuntime();
  if (windowActivation.isDisabled()) return;
  // History waits, the app-written brief fast path and the compaction watchdog (HISTORY-THROTTLE).
  await installRecovery();
  if (windowActivation.isDisabled()) return;
  await reconcileAgentRequestOwners();
  if (windowActivation.isDisabled()) return;
  markStartup('state');
  // Runtime GC consumes restored broker/session/exec ownership only. It owns no worker lifecycle
  // state and does not run until its first coarse interval after this point.
  startAgentRuntimeGc();

  // Do not let the new img-src origin permit arbitrary paths, tracking parameters,
  // or requests of another type to that host. Redirects are checked again by CSP:
  // an image cannot follow a Location header to a different remote origin.
  // Electron supports only one onBeforeRequest listener per session: registering
  // another one anywhere on defaultSession would replace this URL safety gate.
  // Keep future request checks inside this listener rather than adding a second.
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://images.openai.com/*'] }, (details, callback) => {
    const allowed = approvedChatGptImageRequest(details.url, details.resourceType, details.method);
    if (!allowed) logWarn('static ChatGPT image request refused: unapproved URL or resource type');
    callback({ cancel: !allowed });
  });

  // Strict CSP for our own page. Only the verified first-party static image host is
  // remote; scripts, connections and all other capabilities remain app-local.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          RENDERER_CONTENT_SECURITY_POLICY
        ]
      }
    });
  });

  await restoreJarvisMicrophoneConsent();
  // Both Electron permission gates enforce the same durable, app-wide consent.
  // This never starts capture; getUserMedia is still invoked by Jarvis PTT.
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const main = window && !window.isDestroyed() ? window.webContents : null;
    callback(!markspanelAccessBlocked() && jarvisMicrophoneConsented() && allowJarvisMicrophone({
      permission, fromMainWindow: !!main && contents === main, isMainFrame: details.isMainFrame === true,
      requestingUrl: details.requestingUrl ?? '', appUrl: main?.getURL() ?? '',
      mediaTypes: (details as { mediaTypes?: string[] }).mediaTypes
    }));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) => {
    const main = window && !window.isDestroyed() ? window.webContents : null;
    return !markspanelAccessBlocked() && jarvisMicrophoneConsented() && allowJarvisMicrophone({
      permission, fromMainWindow: !!main && contents === main,
      isMainFrame: details.isMainFrame === true,
      requestingUrl: details.requestingUrl ?? '', appUrl: main?.getURL() ?? '',
      mediaTypes: details.mediaType ? [details.mediaType] : []
    });
  });

  // From here on a second launch may safely focus/recreate the window: renderer security policy
  // is installed and the renderer's fixed IPC methods already have handlers before it can load.
  // The same quit the tray's Quit performs. It has to go through `quitting` for the window's
  // close-to-tray handler to let go: without it, quitting to install would hide the window and
  // leave the app running, which is exactly the trap the Install button exists to end.
  const whatsappDuplex = createWhatsAppDuplex({
    // Notification recipients form an explicit owner whitelist. No sender is
    // authorized by pairing alone, and the channel is completely off by default.
    allowed: async () => {
      if (markspanelAccessBlocked()) return [];
      const channel = (await notificationSettings()).channels['whatsapp-web'];
      if (markspanelAccessBlocked()) return [];
      return channel.enabled && channel.config.duplex === 'on'
        ? channel.destinations.filter(number => /^\d{8,15}$/.test(number)) : [];
    },
    sessions: async () => (await listSessions()).filter(item => !item.archivedAt && item.conversationId).map(item => ({
      id: item.id, title: item.title, conversationId: item.conversationId, updatedAt: item.updatedAt
    })),
    coordinatorSession: async () => {
      const company = await getCompany().catch(() => null);
      if (!company || company.demo) return null;
      const assignedSeat = resolveCompanyRole(company.company.roleAssignments, 'marks-coo', Date.now());
      const id = company.chatBindings['marks-coo'] ??
        (assignedSeat ? company.confirmedChatBindings[assignedSeat]?.sessionId : undefined);
      if (!id) return null;
      const session = await getSession(id);
      if (!session?.conversationId || session.archivedAt ||
          (company.chatBindings['marks-coo'] !== id && (!assignedSeat || company.confirmedChatBindings[assignedSeat]?.sessionId !== id))) return null;
      return { id: session.id, title: session.title, conversationId: session.conversationId, updatedAt: session.updatedAt };
    },
    active: async () => activeSessionId(),
    sendText: (number, text) => markspanelAccessBlocked() ? Promise.reject(new Error('MarksPanel suspended')) : trackAuthTask(sendWhatsAppWeb(number, text)),
    deliveryStatus: getWhatsAppWebDeliveryStatus,
    send: async (sessionId, text) => {
      if (markspanelAccessBlocked()) throw new Error('MarksPanel suspended');
      const entry = await trackAuthTask(sendDesktopInput({ id: randomUUID(), sessionId, text, mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null }));
      return { id: entry.id, state: entry.state };
    },
    approvals: () => approvalWaitingChats().flatMap(conversationId => {
      const card = approvalCardView(conversationId);
      return card ? [{ conversationId, cardId: card.id, title: 'Solicitação ChatGPT',
        details: card.suspicious ? 'Suspeito — aprove no chat de origem' : redactSecretText(card.lines.slice(0, 3).join(' · ')),
        allow: card.allow && !card.suspicious,
        // A command awaiting the exact host acknowledgement must not reappear
        // as a fresh approval every eight seconds.
        outcome: card.answer?.outcome === null ? 'pending'
          : card.answer?.outcome === 'clicked' || card.answer?.outcome === 'dismissed'
            ? card.answer.outcome : null }] : [];
    }),
    approvalStatus: approvalDecisionStatus,
    answer: (conversationId, cardId, choice) => {
      if (markspanelAccessBlocked()) return { ok: false, error: 'unavailable' };
      const result = requestApprovalAnswer(conversationId, cardId, choice);
      if (result.ok) void recordApprovalDecision(conversationId, cardId, { origin: 'desktop', route: 'ceo-click',
        decision: choice === 'allow' ? 'approved' : 'declined', reason: 'ceo', by: 'ceo' }).catch(() => undefined);
      return result.ok ? { ok: true } : { ok: false, error: result.error };
    },
    approveSafeBatch: async (sessionId, sender) => {
      const authorized = async (): Promise<boolean> => {
        if (markspanelAccessBlocked()) return false;
        const channel = (await notificationSettings()).channels['whatsapp-web'];
        return !markspanelAccessBlocked() && channel.enabled && channel.config.duplex === 'on' && channel.destinations.includes(sender);
      };
      if (!await authorized()) return null;
      const collect = async (): Promise<BatchCandidate[]> => {
        const rows = await Promise.all(approvalWaitingChats().slice(0, 100).map(async conversationId => {
          const session = await findSessionByConversation(conversationId, { requireUnique: true }).catch(() => null);
          const card = approvalCardView(conversationId);
          if (session?.id !== sessionId || session.endedAt !== null || !card) return null;
          const { answer: _answer, ...facts } = card;
          return { sessionId, conversationId, card: facts } satisfies BatchCandidate;
        }));
        return eligibleApprovalBatch(rows.filter((row): row is BatchCandidate => row !== null));
      };
      const before = await collect();
      const owner = window;
      if (before.length < 2 || !owner || owner.isDestroyed()) return null;
      const consent = await dialog.showMessageBox(owner, {
        type: 'warning', title: mainText('Approve all safe requests?'),
        message: mainText('Approve the pending safe tool requests?'),
        detail: `${before.length}\nSomente solicitações completas, rotineiras e não suspeitas entram; os demais cartões permanecem pendentes.`,
        buttons: [mainText('Cancel'), mainText('Confirm')], defaultId: 0, cancelId: 0, noLink: true
      });
      if (consent.response !== 1 || owner.isDestroyed() || window !== owner) return null;
      if (!await authorized()) return null;
      const after = await collect();
      if (window !== owner || owner.isDestroyed()) return null;
      const current = batchStillCurrent(before, after);
      if (current.length < 2) return null;
      const approved = applyApprovalBatch(current, () => window === owner && !owner.isDestroyed(),
        approvalCardView, row => {
          const receipt = requestApprovalAnswer(row.conversationId, row.card.id, 'allow');
          if (!receipt.ok) return false;
          void recordApprovalDecision(row.conversationId, row.card.id, { origin: 'desktop', route: 'ceo-click',
            decision: 'approved', reason: 'batch', by: 'ceo' }).catch(() => undefined);
          wakeApprovalConversation(row.conversationId);
          return true;
        });
      return { approved, excluded: before.length - approved };
    },
    latest: async sessionId => {
      const session = await getSession(sessionId);
      // A new streaming turn may already have started by the time the WhatsApp
      // poll runs. The previous *completed* answer is still valid, but a
      // streaming revision must never displace it in a limit-one query.
      if (!session || session.lastTurnOutcome !== 'completed' || !session.lastTurnEndAt) return null;
      const answers = await readRecentEvents(sessionId, 32, { kinds: ['assistant_message'] });
      return lastRelayableWhatsAppAnswer(answers, session.lastTurnEndAt);
    },
    delivered: async (sessionId, inputId) => {
      const events = await readRecentEvents(sessionId, 100, { kinds: ['user_message'] });
      return events.find(event => event.kind === 'user_message' && event.inputId === inputId && event.inputDelivery !== 'offered')?.seq ?? null;
    },
    completedSince: async (sessionId, afterSeq) => {
      const events = await readRecentEvents(sessionId, 200, { kinds: ['assistant_message', 'turn_end'] });
      return completedWhatsAppAnswers(events, events, afterSeq);
    },
    load: () => readDurable('whatsapp-duplex-control'),
    save: state => writeDurableNow('whatsapp-duplex-control', state),
    log: logInfo
  });
  setWhatsAppWebInbound((number, messageId, text) => markspanelAccessBlocked() ? Promise.resolve() : trackAuthTask(whatsappDuplex.incoming(number, messageId, text)));
  setWhatsAppApprovalCodes((...args) => markspanelAccessBlocked() ? Promise.resolve(null) : trackAuthTask(whatsappDuplex.approvalCode(...args)));
  onSessionChange(change => {
    if (!markspanelAccessBlocked() && change.sessionIds?.length) void trackAuthTask(whatsappDuplex.changed(change.sessionIds)).catch(() => undefined);
  });
  // The green connector transition is an independent opportunity to restore
  // an already paired Baileys session (including QR credentials). Explicit logout deletes
  // the saved auth and cannot be undone by this listener.
  const resumeEnabledWhatsApp = async (): Promise<void> => {
    if (quitting || markspanelAccessBlocked()) return;
    if (!(await notificationSettings()).channels['whatsapp-web'].enabled) {
      logInfo('WhatsApp resume: channel disabled');
      return;
    }
    if (quitting || markspanelAccessBlocked()) return;
    await trackAuthTask(resumeWhatsAppWeb());
  };
  watchWhatsAppResumeOnGreen(getStatus, onStatusChange, resumeEnabledWhatsApp, () => !quitting && !markspanelAccessBlocked());
  void resumeEnabledWhatsApp().catch(() => logWarn('WhatsApp resume: startup check failed'));
  setInterval(() => {
    if (quitting || markspanelAccessBlocked()) return;
    void getWhatsAppWebStatus().then(status => {
      if (markspanelAccessBlocked()) return;
      if (status.state !== 'connected') return;
      return trackAuthTask(whatsappDuplex.pollApprovals()).then(() => markspanelAccessBlocked() ? undefined : trackAuthTask(whatsappDuplex.changed([])));
    }).catch(() => undefined);
  }, 8_000).unref();
  registerIpc(
    () => window,
    () => {
      quitting = true;
      app.quit();
    },
    syncTray,
    () => quitting
  );
  // Company storage is initialized by registerIpc above; only start Company-bound
  // background work after that authority has a configured userData root.
  startProjectTaskPoolRuntime();
  startDataBackupScheduler();
  // Chats are restored here; the window, once enabled, can ask for its state before the pet overlay is ready.
  markStartup('restored');
  windowActivation.enable();
  if (!isBackgroundLaunch(process.argv)) windowActivation.request();
  // The desktop pet overlay is independent of the main window once started; it stays hidden
  // until a pet is enabled.
  // The pet has its own window and readiness state. Its package/page load must not hold the
  // workspace window hostage; the renderer reads the current overlay state when it loads.
  void startPetOverlay(() => window, () => windowActivation.request())
    .then(() => markStartup('petOverlay'))
    .catch(error => logWarn(`pet overlay startup failed: ${error instanceof Error ? error.message : String(error)}`));
  // macOS `activate` can fire on first launch, so do not wire it at module load where it could
  // create a BrowserWindow before Electron is ready. Once the initial window path is established,
  // Dock activation/re-launch can safely recreate or focus it.
  registerNativeWindowActivation(app, windowActivation.request);

  syncTray();
  if (process.platform === 'linux') void linuxTrayReachable().then(reachable => {
    linuxTrayVisible = reachable;
    const recover = trayRecovery.answered({ reachable, windowAlive: !!window && !window.isDestroyed(), quitting });
    if (recover === 'minimize' && window) {
      logInfo('window: brought back minimized, because it was closed before the tray check and no system tray is reachable');
      window.show(); window.minimize();
    }
  });
  onStatusChange(refreshTray);
  onSlotRuntimeChanged(refreshTray);
  // The built-in browser's own hooks live in its module, which loads only once it is selected.
  onCosBrowserLoaded(cosBrowser => { cosBrowser.onChange(refreshTray); refreshTray(); });
  onMainTextsChange(refreshTray);
  onMainTextsChange(() => writeDurableSoon(MAIN_TEXTS_STATE, mainTextTranslations()));

  logInfo('app started');

  // Historical Unattributed repair may legitimately scan and rewrite a large legacy bucket.
  // It is maintenance, not a prerequisite for showing the app or accepting new exact-id
  // traffic, so never make startup/reload wait behind years of old session history.
  queueDeterministicAttributionRepair();

  // Recording, workers and direct browser tools share one extension transport.
  // ipc.ts uses the same eligibility rule when settings change.
  // The CoS browser starts once the bridge listens: its extension looks for the app as soon as it
  // loads, and a miss would leave it waiting for its next retry.
  if (browserExtensionRequired(getConfig())) {
    void trackAuthTask(startBridge()).finally(() => { if (!markspanelAccessBlocked()) void syncCosBrowser(); });
  } else if (!markspanelAccessBlocked()) void syncCosBrowser();
  // Opt-in, and only once every fact it projects has been restored. ipc.ts starts and stops it
  // when the setting changes; a failed bind is logged and leaves the rest of the app untouched.
  if (getConfig().controlApi.enabled) {
    void trackAuthTask(startControlApi()).catch((error: Error) => logWarn(`control API did not start: ${error.message}`));
  }
  // Off by default; never publish a LAN listener unless HTTPS was explicitly
  // configured. The user's Markspanel login was verified before reaching here.
  if (process.env.CHAT_MARKS_MOBILE_PANEL === '1') {
    const host = process.env.CHAT_MARKS_MOBILE_HOST || '127.0.0.1';
    const port = Number(process.env.CHAT_MARKS_MOBILE_PORT || '17893');
    mobilePanelStart = startMobilePanel({
      userData, host, port,
      ...(process.env.CHAT_MARKS_MOBILE_TLS_CERT ? { tlsCert: process.env.CHAT_MARKS_MOBILE_TLS_CERT } : {}),
      ...(process.env.CHAT_MARKS_MOBILE_TLS_KEY ? { tlsKey: process.env.CHAT_MARKS_MOBILE_TLS_KEY } : {})
    }, {
      snapshot: async () => {
        if (markspanelAccessBlocked()) throw new Error('MarksPanel suspended');
        const [sessions, company] = await Promise.all([listSessions(), getCompany()]);
        if (markspanelAccessBlocked()) throw new Error('MarksPanel suspended');
        const recent = sessions.slice(0, 30);
        return {
          sessions: recent.map(s => ({
            id: s.id, title: s.title.slice(0, 160), updatedAt: s.updatedAt,
            state: s.activeTurnId ? 'working' : s.endedAt ? 'finished' : 'idle',
            conversationId: s.conversationId
          })),
          company: {
            name: company.company.name, demo: company.demo,
            seats: company.company.seats.slice(0, 20).map(seat => ({
              seat, state: 'unverified', tickets: company.requests.filter(req => req.seat === seat && req.status !== 'done').length
            })),
            requests: company.requests.slice(-40).map(req => ({ title: req.title, status: req.status, seat: req.seat }))
          },
          approvals: approvalWaitingChats().slice(0, 40).flatMap(conversationId => {
            const card = approvalCardView(conversationId);
            const title = sessions.find(s => s.conversationId === conversationId)?.title ?? 'Aprovação ChatGPT';
            return card ? [{
              conversationId, cardId: card.id, title: title.slice(0, 160),
              choiceEnabled: card.allow && !card.suspicious, outcome: card.answer?.outcome ?? null
            }] : [];
          })
        };
      },
      answer: (conversationId, cardId, choice) => {
        if (markspanelAccessBlocked()) return { ok: false, error: 'MarksPanel suspended' };
        const result = requestApprovalAnswer(conversationId, cardId, choice);
        if (result.ok) void recordApprovalDecision(conversationId, cardId, { origin: 'desktop', route: 'ceo-click',
          decision: choice === 'allow' ? 'approved' : 'declined', reason: 'ceo', by: 'ceo' }).catch(() => undefined);
        return result.ok ? { ok: true } : { ok: false, error: result.error };
      },
      history: async sessionId => {
        if (markspanelAccessBlocked()) throw new Error('MarksPanel suspended');
        const events = await readRecentEvents(sessionId, 40, { kinds: ['user_message', 'assistant_message'] });
        if (markspanelAccessBlocked()) throw new Error('MarksPanel suspended');
        return events.flatMap(event => {
          if (event.kind !== 'user_message' && (event.kind !== 'assistant_message' || !event.final)) return [];
          return [{
            seq: event.seq,
            kind: event.kind === 'user_message' ? 'user' as const : 'assistant' as const,
            text: redactSecretText(event.message.text).slice(0, 4000)
          }];
        });
      },
      send: async (sessionId, text) => {
        if (markspanelAccessBlocked()) throw new Error('MarksPanel suspended');
        const session = (await listSessions()).find(item => item.id === sessionId && !item.archivedAt && !!item.conversationId);
        if (markspanelAccessBlocked()) throw new Error('MarksPanel suspended');
        if (!session) throw new Error('session_not_available');
        const queued = await trackAuthTask(sendDesktopInput({
          id: randomUUID(), sessionId, text, mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null
        }));
        return { id: queued.id, state: queued.state };
      }
    }).then(async panel => {
      if (quitting || markspanelAccessBlocked() || windowActivation.isDisabled()) { await panel.stop(); return; }
      mobilePanel = panel;
      logInfo('mobile panel started (opt-in, authenticated)');
    })
      .catch(error => {
        if (markspanelAccessBlocked()) throw error;
        logWarn('mobile panel unavailable; check opt-in listener or TLS settings');
      });
  }
  if (getConfig().ui.autoConnect) {
    // Separate listeners/queues: a failed or stalled primary key/tunnel cannot
    // prevent either secondary account from starting its own transport.
    void connect();
    refreshSecondarySlotSettings();
  }
  void trackAuthTask(resumeUpdateRefresh()).catch((error: Error) => logWarn(`update refresh did not resume: ${error.message}`));

  // Never awaited: an unreachable GitHub, a slow download or a broken release must not delay a
  // window that is already on screen. Everything it learns arrives through the ordinary state
  // push, every failure ends inside it, and its own timer keeps it running for a tray app that
  // is never restarted.
  startUpdateChecks();
  // Warm the existing derived cache once, after startup, without delaying the UI.
  // A visit to Usage joins this same calculation; unchanged recordings cost no reads.
  void usageOverview(usageWarmup.signal).catch((error: Error) => {
    if (!usageWarmup.signal.aborted) logWarn(`usage background refresh failed: ${error.message}`);
  });
  protectedRuntimeReady = true;
  // Install the monitor only AFTER protected runtime bootstrap has completed.
  // Its first async verification may otherwise race a half-started bridge or
  // worker and make safe recovery impossible.
  stopMarkspanelMonitor = startMarkspanelSessionMonitor({
    isQuitting: () => quitting || windowActivation.isDisabled(),
    onExpiryWarning: (threshold, remainingMs) => {
      const expiry = new Date(Date.now() + remainingMs).toLocaleString('pt-BR');
      logWarn(`MarksPanel login expires at ${expiry}; reminder ${threshold}`);
      if (!Notification.isSupported()) return;
      const notice = new Notification({
        title: threshold === '24h' ? 'Chat Marks — sessão expira em 24 horas' : 'Chat Marks — sessão expira em 1 hora',
        body: `Sua sessão do MarksPanel expira em ${expiry}. Entre novamente antes desse horário para continuar o trabalho.`
      });
      notice.on('click', showWindow);
      notice.show();
    },
    onDegraded: (degraded, remainingMs) => {
      logWarn(degraded ? `MarksPanel local degraded mode; grace remaining ${Math.ceil(remainingMs / 60_000)} minutes` : 'MarksPanel local degraded mode cleared');
      if (degraded && Notification.isSupported()) {
        new Notification({ title: 'Chat Marks — modo local', body: 'MarksPanel indisponível. O trabalho local continua; a conexão será verificada automaticamente.' }).show();
      }
    },
    onAccessLost: reason => {
      logWarn(`Markspanel session ${reason}; suspending local access`);
      void recoverMarksPanel(reason).catch(error => {
        logError(`MarksPanel recovery failed: ${error instanceof Error ? error.message : 'unknown'}`);
        app.quit();
      });
    }
  });
});

setMarkspanelLogoutRemoteAbort(abortRemoteHostCommands);
app.on('before-quit', () => {
  stopDataBackupScheduler();
  stopProjectTaskPoolRuntime();
  stopMarkspanelMonitor?.();
  stopMarkspanelMonitor = null;
  if (!ownsAppRuntime(hasSingleInstanceLock)) return;
  // Do not keep the OS awake while bounded shutdown drains the app's owners.
  disposeKeepAwake();
  // Covers explicit sign-out, ordinary quit, and other terminal exit paths.
  // Do not wait for the bounded shutdown to start before aborting CLI children.
  abortPublishedCliInstallations();
  abortRemoteHostCommands();
  quitting = true;
  // From this point `will-quit` owns a bounded teardown. A Dock click/relaunch arriving while
  // that sequence drains must not recreate or reveal a window after the tray has disappeared.
  windowActivation.disable();
  usageWarmup.abort();
  void stopAgentRuntimeGc();
  // Its long poll would otherwise hold a request open while the app goes.
  stopTelegram();
});

app.on('window-all-closed', () => {
  if (!ownsAppRuntime(hasSingleInstanceLock)) return;
  // macOS convention: closing the last window is not quitting the application. The Dock/menu
  // bar stay alive and `activate` recreates it. Windows/Linux retain the explicit close-to-tray
  // preference; Cmd+Q / app.quit bypasses this event and still enters the shutdown sequence.
  if (shouldQuitOnWindowAllClosed(process.platform, getConfig().ui.minimizeToTray, completingMarkspanelLogin)) app.quit();
});

/**
 * Ends the process at once, without Chromium's teardown. Only for a shutdown sequence that has
 * already flushed every store and log line.
 */
function exitNow(code: number): void {
  (process as unknown as { reallyExit(code: number): void }).reallyExit(code);
}

app.on('will-quit', (event) => {
  // A secondary instance called app.quit() only to get out of the primary's way. It must be
  // allowed to exit normally: preventing that quit and flushing/stopping the primary's shared
  // stores from a process that never initialized or owns them is both a hang and data race.
  if (!ownsAppRuntime(hasSingleInstanceLock)) return;
  disposeKeepAwake();
  if (shutdownComplete) return;
  event.preventDefault();
  if (shutdownStarted) return;
  shutdownStarted = true;
  stopRecovery();
  stopInputStartup();
  tray?.destroy();
  tray = null;
  // A person who pressed Restart and install sees what happens until the installer takes over;
  // the main window is already gone here (2.1.38).
  const installing = installingVersion();
  if (installing) {
    onUpdateHandoffStep(setUpdateProgressStep);
    onInstallerTakeover(() => untilInstallerTakesOver());
    showUpdateProgress(installing);
  }

  void runShutdownSequence(
    [
      // Phase 1: stop the listeners from admitting work and let accepted requests drain.
      // The budget has to clear the drains it contains, or it would silently defeat them:
      // the bridge force-closes wedged localhost sockets at 15s and the MCP endpoint forces
      // its own drain at 30s. This is the outer bound on both, not a competing one. The control
      // API is read-only and drains within 2s; stopping it also removes its token file.
      {
        name: 'admission/drain',
        budgetMs: 40_000,
        run: () => [shutdownConnection(), shutdownBridge(), shutdownControlApi(), mobilePanel ? mobilePanel.stop() : Promise.resolve(), stopAgentRuntimeGc(), stopBrainEngineMcp()]
      },
      // Phase 2: only after request handlers are done may their owned child processes go.
      {
        name: 'process cleanup',
        budgetMs: 15_000,
        run: () => [unifiedExecManager.terminateAllProcesses(), workspaceTerminalsExited(), stopComputerHelper(), stopNetworkVnc(), shutdownPetOverlay(), stopWhatsAppWeb(), voiceStudio.action('stop'), meshLlm.action('stop'), shutdownMarksLlm(), stopClaudeMemRuntime(), pluginManager.close(),
          // SFTP sessions of projects on a server (#1469): their ssh would outlive the app on Windows.
          Promise.resolve().then(() => closeRemoteSessions()),
          Promise.resolve().then(() => loadedCosBrowser()?.stop())]
      },
      // Phase 3: recorder work can enqueue both session projections and named durable state.
      { name: 'recorder flush', budgetMs: 10_000, run: () => [flushRecorder()] },
      // These are independent writers. One rejection must never skip the other flush.
      { name: 'durable flush', budgetMs: 10_000, run: () => [flushSessions(), flushDurable()] },
      // Last, because it is the one phase whose effect is meant to outlive this process: a
      // staged update is handed to the platform's installer here, so the next start of the app
      // is the new version. Nothing is staged unless it downloaded whole and matched the
      // release's published SHA-256, and applying it cannot fail loudly - see update.ts.
      // An install folder that needs an administrator waits here for Windows' permission prompt
      // (#1492); exiting earlier would end that prompt with the app. Other handoffs take moments.
      { name: 'update handoff', budgetMs: ELEVATION_ANSWER_MS + 5_000, run: () => [applyStagedUpdate()] }
    ],
    {
      info: logInfo,
      warn: logWarn,
      error: logError,
      // Not `app.quit()`. See the note on ShutdownHooks.exit: a quit raised from the
      // continuation that ends this sequence is dropped by Electron, and the app is left
      // running with nothing to click and the single-instance lock still held.
      exit: () => {
        // The sequence has just logged its completion; a phase inside it would flush too early.
        void flushLogBeforeExit().finally(() => {
          shutdownComplete = true;
          // A Keychain read still waiting on the macOS password prompt holds Chromium's teardown,
          // so app.exit() would leave the process running with nothing to click, ignoring even
          // SIGTERM (2026-10-10, a new build quit before its prompt was answered). Every phase has
          // flushed by now; end the process directly instead.
          if (process.platform === 'darwin' && keychainReadPending()) exitNow(0);
          app.exit(0);
        });
      }
    }
  );
});

// Belt and braces: no web contents anywhere in this app may open a window or
// navigate. External links go through the vetted allowlist in ipc.ts instead.
// The CoS browser's pages are the one exception: a browser has to navigate, and signing in to
// ChatGPT is nothing but navigations and redirects. Its host sets their window rules itself.
app.on('web-contents-created', (_event, contents) => {
  if (loadedCosBrowser()?.browses(contents)) return;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  guardAdditionalSlotNavigations(contents);
});
