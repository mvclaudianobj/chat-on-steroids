/**
 * What's New: the highlights of the version the app just updated to, once (#1172).
 *
 * The highlights are the release notes' own Highlights, shortened, and written in each release PR
 * next to the notes. Literal `t()` calls keep the catalog audit able to see each key, so every
 * language ships them like the rest of the interface. A version without an entry shows nothing.
 */
import { releaseNotesUrl, whatsNewAction } from '../shared/whats-new.js';
import { $, el, icon, run } from './dom.js';
import { t, ui } from './i18n.js';
import { primaryShortcut } from './shortcuts.js';

interface Highlight { icon: string; title: () => string; text: () => string }
interface Release { lead: () => string; highlights: Highlight[] }

const CHAT_MARKS_2_1_54_33: Release = {
  lead: () => t('Use the built-in browser and Chrome extension side by side in one slot.'),
  highlights: [
    { icon: 'i-browser', title: () => t('Pair Chrome alongside the built-in browser'), text: () => t('Enable the external extension for a slot in Settings → Slots; each browser keeps a separate authorization.') },
    { icon: 'i-lock', title: () => t('See why Chrome cannot connect'), text: () => t('The extension now explains when a slot needs explicit authorization instead of only showing App inaccessible.') }
  ]
};

const CHAT_MARKS_2_1_54_31: Release = {
  lead: () => t("Three independent account slots, slot-aware browser tools, and cross-slot session reading."),
  highlights: [
    { icon: 'i-browser', title: () => t("Browser tools follow the selected slot"), text: () => t("The extension uses that slot's dedicated local port and never tries another account profile.") },
    { icon: 'i-chat', title: () => t("Read the team's sessions across slots"), text: () => t("Verified Company chats can read bounded, read-only history from another slot.") },
    { icon: 'i-lock', title: () => t("Revoke a browser profile safely"), text: () => t("In-flight requests from a disconnected profile cannot rejoin the browser broker.") }
  ]
};

const CHAT_MARKS_2_1_54: Release = {
  lead: () => t("Chat Marks 2.1.54 brings safer agent queues, worker cleanup, and the official community release."),
  highlights: [
    { icon: 'i-chat', title: () => t("Safer agent queues"), text: () => t("Pending requests stay in order and are combined before delivery; acknowledged messages are never replayed.") },
    { icon: 'i-agents', title: () => t("End and archive workers"), text: () => t("The app waits for each worker's exact turn to end and explains any cleanup still pending.") },
    { icon: 'i-check-circle', title: () => t("Chats ready at startup"), text: () => t("Your saved conversations appear as soon as the app opens.") }
  ]
};

const CHAT_MARKS_2_1_54_28: Release = {
  lead: () => t("Automatic Debian updates work again for Chat Marks installations."),
  highlights: [
    { icon: 'i-retry', title: () => t("Restore automatic Debian update detection"), text: () => t("The updater now recognizes the installed chat-marks package and keeps compatibility with the old chat-on-steroids package name.") }
  ]
};

const CHAT_MARKS_2_1_54_29: Release = {
  lead: () => t("Chat migration, safer sleep control, and direct coordinator messages on WhatsApp."),
  highlights: [
    { icon: 'i-browser', title: () => t("Move chats between account slots"), text: () => t("Continue in the destination account from a saved-history brief; create its native project first when needed.") },
    { icon: 'i-monitor', title: () => t("Let the computer sleep when idle"), text: () => t("Keep Awake is now opt-in and releases its hold when work ends, the session expires, or the app shuts down.") },
    { icon: 'i-chat', title: () => t("Message your coordinator on WhatsApp"), text: () => t("Use /msg coo-ext; replies return after the app confirms delivery and completion. Bulk approvals still require native confirmation.") }
  ]
};

const CHAT_MARKS_2_1_54_30: Release = {
  lead: () => t("Private network access, WhatsApp commands, and approval alerts."),
  highlights: [
    { icon: 'i-lock', title: () => t("Connect over WireGuard or Tailscale"), text: () => t("Select the current private IPv4 address. Loopback remains the default, and a missing address never falls back silently.") },
    { icon: 'i-chat', title: () => t("WhatsApp self-chat commands"), text: () => t("Use /menu or /ajuda in your own linked chat to get the command list. Only exact commands are handled.") },
    { icon: 'i-check-circle', title: () => t("Find approvals from the menu"), text: () => t("Approval alerts open the central Approvals page, which lists pending cards even when the chat timeline has moved past them.") }
  ]
};

const CHAT_MARKS_2_1_60: Release = {
  lead: () => t("Search by pasted address and Prime chats only, chats open in a browser tab marked, undelivered messages shown as such, and a fuller Compact & Resume."),
  highlights: [
    { icon: 'i-search', title: () => t("Find chats faster"), text: () => t("Paste a ChatGPT address to find its chat, or limit search to Prime chats.") },
    { icon: 'i-browser', title: () => t("See which chats are open"), text: () => t("A globe marks a chat that is open in a browser tab, and its menu offers Show browser tab.") },
    { icon: 'i-chat', title: () => t("Undelivered messages are visible"), text: () => t("A message ChatGPT has not received carries a Queued or Failed badge.") },
    { icon: 'i-retry', title: () => t("A fuller Compact & Resume"), text: () => t("The brief carries a verified snapshot of files and commands, and /compact takes a focus.") }
  ]
};

const RELEASES: Readonly<Record<string, Release>> = {
  '2.1.60.1': CHAT_MARKS_2_1_60,
  '2.1.60': CHAT_MARKS_2_1_60,
  '2.1.59': {
    lead: () => t("A steadier Compact & Resume, sends that no longer block the chat, a right-click menu in the built-in browser, and renames that reach ChatGPT."),
    highlights: [
      { icon: 'i-retry', title: () => t("A steadier Compact & Resume"), text: () => t("A restored handoff and a repeated journal entry no longer stall it.") },
      { icon: 'i-stop', title: () => t("Sends no longer block the chat"), text: () => t("A message whose delivery was never confirmed no longer stops every later message.") },
      { icon: 'i-gear', title: () => t("Right-click in the built-in browser"), text: () => t("Pages in the built-in browser now have a menu to cut, copy, paste and select, and to copy links and images.") },
      { icon: 'i-chat', title: () => t("Renames reach ChatGPT"), text: () => t("An opt-in setting renames the open ChatGPT chat when you rename it here.") }
    ]
  },
  '2.1.58': {
    lead: () => t("Answers recorded again on ChatGPT's new layout, queues that release sooner, endless reloads stopped, and Electron 45."),
    highlights: [
      { icon: 'i-retry', title: () => t("Answers recorded again"), text: () => t("Pages with ChatGPT's new layout no longer hide answers from the app, and Compact & Resume finishes again.") },
      { icon: 'i-stop', title: () => t("Queues release sooner"), text: () => t("A message waiting behind a stuck or given-up turn goes out once nothing is working.") },
      { icon: 'i-agents', title: () => t("Goal and Loop let go"), text: () => t("A finished Goal or Loop run frees its browser tabs, and Goal no longer ends while the plan has open steps.") },
      { icon: 'i-gear', title: () => t("A newer browser engine"), text: () => t("The built-in browser now runs on Electron 45 (Chromium 156).") }
    ]
  },
  '2.1.57': {
    lead: () => t("Linux windows that stay reachable, file names that stay whole, uploads that no longer stick, and commands that say how they ended."),
    highlights: [
      { icon: 'i-folder', title: () => t("Files keep their names"), text: () => t("A backslash in a file name is kept on macOS and Linux, and one unreadable name no longer empties the Git panel.") },
      { icon: 'i-retry', title: () => t("Uploads no longer stick"), text: () => t("A message goes out when ChatGPT renames an uploaded file, for example to report(1).md.") },
      { icon: 'i-lock', title: () => t("Linux keeps the app reachable"), text: () => t("Closing the window on a desktop without a tray minimizes it instead of hiding it.") },
      { icon: 'i-terminal', title: () => t("Commands say how they ended"), text: () => t("A command killed by a signal now reports 128 plus the signal number.") }
    ]
  },
  '2.1.56': {
    lead: () => t("Stuck turns you can end, Goal chats that don't stall, a steadier model choice, and long recordings that open fast."),
    highlights: [
      { icon: 'i-stop', title: () => t("Stop ends a stuck turn"), text: () => t("A Stop for a turn no browser page holds now ends it, so queued messages go out again.") },
      { icon: 'i-agents', title: () => t("Goal chats don't stall"), text: () => t("A short answer that ends while Goal is still sending its last message now gets its next message.") },
      { icon: 'i-gear', title: () => t("A steadier model choice"), text: () => t("A reasoning level you ask for opens the chat directly, and a native Enter that already set it counts.") },
      { icon: 'i-bolt', title: () => t("Long recordings open fast"), text: () => t("A very long chat's recording opens in under a second, not minutes, and no line is dropped.") }
    ]
  },
  '2.1.55.2': {
    lead: () => t('A tidier Settings and simpler chat creation.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Temporary chats stay in New chat'), text: () => t('The duplicate sidebar button is removed; both temporary chat choices remain in the New chat menu.') },
      { icon: 'i-browser', title: () => t('Change slot at a glance'), text: () => t('The shorter label fits the menu while its tooltip keeps the full explanation.') },
      { icon: 'i-gear', title: () => t('Collapse Settings groups'), text: () => t('Groups with subpages remember their state and open automatically for the active page.') },
      { icon: 'i-check-circle', title: () => t('Settings and Company share a layout'), text: () => t('Shared spacing, typography and appearance tokens make sections, lists, cards and modals easier to scan.') }
    ]
  },
  '2.1.55': {
    lead: () => t("Restore a turn's edited files, manage Skills from their cards, free storage per chat, and safer saves after a crash."),
    highlights: [
      { icon: 'i-retry', title: () => t("Restore a turn"), text: () => t("Changed files can put a turn's edited files back, with Undo in Review.") },
      { icon: 'i-skill', title: () => t("Manage installed Skills"), text: () => t("Pause, re-enable or reveal an installed Skill from its card menu.") },
      { icon: 'i-chart', title: () => t("Free space per chat"), text: () => t("The storage dialog shows what one chat uses and frees its images or long texts.") },
      { icon: 'i-lock', title: () => t("Safer after a crash"), text: () => t("Chat groups, settings imports and edit checkpoints stay consistent when a save or move is interrupted.") }
    ]
  },
  '2.1.55.1': {
    lead: () => t("Restore a turn's edited files with Community v2.1.55 features, paired Chrome browser tools and safer chat handoffs."),
    highlights: [
      { icon: 'i-lock', title: () => t("Community v2.1.55 features"), text: () => t("Includes turn file restore, Skills management, per-chat storage, and safer crash recovery.") },
      { icon: 'i-browser', title: () => t("Use paired Chrome for Playwright"), text: () => t("Supported Playwright tools use the persistent paired Chrome accessory on port 8701, with one tab per chat. File upload and unsafe code tools are explicitly unsupported.") },
      { icon: 'i-agents', title: () => t("Keep one worker after a slot rebind"), text: () => t("Once a replacement proves the new slot binding, the previous embedded worker stops polling and cannot act with stale ownership.") },
      { icon: 'i-retry', title: () => t("Resolve uncertain Compact & Resume sends"), text: () => t("When delivery to the destination is uncertain, the handoff waits for a decision rather than resending and risking a duplicate.") }
    ]
  },

  '2.1.54.33': CHAT_MARKS_2_1_54_33,
  '2.1.54.31': CHAT_MARKS_2_1_54_31,
  '2.1.54.30': CHAT_MARKS_2_1_54_30,
  '2.1.54.29': CHAT_MARKS_2_1_54_29,
  '2.1.54.28': CHAT_MARKS_2_1_54_28,
  '2.1.54.22': CHAT_MARKS_2_1_54,
  '2.1.54.21': CHAT_MARKS_2_1_54,
  '2.1.54.20': CHAT_MARKS_2_1_54,
  '2.1.54.19': CHAT_MARKS_2_1_54,
  '2.1.54.18': CHAT_MARKS_2_1_54,
  '2.1.54.17': CHAT_MARKS_2_1_54,
  '2.1.54.16': CHAT_MARKS_2_1_54,
  '2.1.54.14': CHAT_MARKS_2_1_54,
  '2.1.54.1': {
    lead: () => t("Goal chats that don't stand idle, a tidier Settings, faster chat updates, and the files a chat edited."),
    highlights: [
      { icon: 'i-agents', title: () => t("Goal chats don't stand idle"), text: () => t("A Goal or Loop chat whose Compact & Resume got stuck goes on from its saved summary.") },
      { icon: 'i-gear', title: () => t("A tidier Settings"), text: () => t("Agents settings are split into five short pages instead of one very long one.") },
      { icon: 'i-retry', title: () => t("Chats update faster"), text: () => t("A new message or tool call shows up in the open chat much sooner.") },
      { icon: 'i-git-diff', title: () => t("What a chat edited"), text: () => t("Review lists the files this chat changed and opens each recorded diff.") }
    ]
  },
  '2.1.52.2': {
    lead: () => t("Project resume can recover without deleting your own text."),
    highlights: [
      { icon: 'i-retry', title: () => t("Restore Project drafts safely"), text: () => t("Compact & Resume clears the exact first message restored by a Project home, up to 3 times. Text you added stays untouched, and resume stops safely.") },
      { icon: 'i-check-circle', title: () => t("Close a stuck rescue"), text: () => t("A rescue without proof of sending can block compaction. Only your click and native confirmation can safely close that rescue.") },
      { icon: 'i-folder', title: () => t("Archive migrated source"), text: () => t("Select migrated source chats in a batch: your click and native confirmation archive them with idle or finished workers and safely handle old pending messages. Active workers block this; archived source chats stay in history until you delete them.") }
    ]
  },
  '2.1.53.1': {
    lead: () => t("Compact & Resume in Projects, Goal chats that recover, and safer saves over SSH."),
    highlights: [
      { icon: 'i-retry', title: () => t("Compact & Resume in Projects"), text: () => t("It works in a Project that already holds chats started through the app.") },
      { icon: 'i-agents', title: () => t("Goal chats keep going"), text: () => t("A Goal chat no longer stops for good after a Continue that failed.") },
      { icon: 'i-lock', title: () => t("Safer saves over SSH"), text: () => t("If a save fails, your original file stays as it was.") },
      { icon: 'i-chat', title: () => t("Write mid-answer in any language"), text: () => t("A message sent while ChatGPT is answering now goes out on pages in every language.") }
    ]
  },
  '2.1.53.42': {
    lead: () => t("Three account slots, audited approvals, and Linux desktop control."),
    highlights: [
      { icon: 'i-chat', title: () => t("Use three isolated account slots"), text: () => t("Slots 2 and 3 use separate browser profiles and reconnect independently. They start off and never borrow Slot 1 credentials.") },
      { icon: 'i-check-circle', title: () => t("Review approvals in one place"), text: () => t("See full approval cards. Approve all until restart only after native confirmation; every decision stays audited and scoped.") },
      { icon: 'i-monitor', title: () => t("Control the Linux desktop"), text: () => t("On X11, /controlar-maquina enables per-chat mouse and keyboard actions with fresh screenshots and an emergency stop. Verified on Linux only.") },
      { icon: 'i-retry', title: () => t("Keep chats and resumes safe"), text: () => t("Compact & Resume preserves the brief and requires send proof. Idle tabs and caches are cleaned without clearing site storage.") }
    ]
  },
  '2.1.52': {
    lead: () => t("A list of your scheduled messages, and search through whole long chats."),
    highlights: [
      { icon: 'i-clock', title: () => t("Scheduled"), text: () => t("One list of every scheduled message, where you can pause, run or delete each.") },
      { icon: 'i-search', title: () => t("Search whole chats"), text: () => t("Search now reads the whole history of very long chats.") },
      { icon: 'i-retry', title: () => t("Compact & Resume holds up"), text: () => t("A page reload in a Project no longer makes it fail every time.") },
      { icon: 'i-skill', title: () => t("Skills only when wanted"), text: () => t("A Skill is not chosen when you say not to use it.") }
    ]
  },
  '2.1.51': {
    lead: () => t("Steps for you, a limit on busy chats, and Telegram notifications."),
    highlights: [
      { icon: 'i-terminal', title: () => t("Steps for you"), text: () => t("When ChatGPT needs something only you can do, it hands you the step. You run it and mark it done.") },
      { icon: 'i-agents', title: () => t("A limit on busy chats"), text: () => t("Choose how many chats may work at once. Your own messages always go out.") },
      { icon: 'i-phone', title: () => t("Telegram notifications"), text: () => t("Link your own bot to get a message when a chat finishes or needs you, and stop or pause it from your phone.") },
      { icon: 'i-stop', title: () => t("Stop works all the way"), text: () => t("After a Stop, a chat no longer stays busy, and your next message goes out.") }
    ]
  },
  '2.1.52.1': {
    lead: () => t("Project recovery, safer approvals, clearer diagnostics and local models."),
    highlights: [
      { icon: 'i-retry', title: () => t("Project recovery"), text: () => t("Clicking or typing keeps the Compact & Resume ticket and brief. It waits for quiet, retries up to 3 times, then rescues only in the original browser. Seat moves and old tickets without send proof need your click.") },
      { icon: 'i-check-circle', title: () => t("Approval cards"), text: () => t("Suspect CLI and held ChatGPT-web cards need native confirmation; worker cards stay steady. Unseated rescue-chat approval cards now notify you.") },
      { icon: 'i-search', title: () => t("History and extension diary"), text: () => t("History diagnostics expose stalled recovery. If the extension's offline diary fills, final answers and user messages come first; intermediate content is compacted with a gap warning.") },
      { icon: 'i-monitor', title: () => t("MarksLLM byte limits"), text: () => t("Local-model context limits use UTF-8 bytes, not character counts.") }
    ]
  },
  '2.1.51.10': {
    lead: () => t("Safer chat recovery, profile moves and clearer controls."),
    highlights: [
      { icon: 'i-retry', title: () => t("Recover long chats"), text: () => t("Compact & Resume is more reliable, with earlier compaction and session imports.") },
      { icon: 'i-folder', title: () => t("Protect and move your data"), text: () => t("Backup, restore and migrate profiles with safer paths and vault handling.") },
      { icon: 'i-lock', title: () => t("Safer CLI controls"), text: () => t("See CLI chat permission notices and Codex/CCR configuration warnings.") },
      { icon: 'i-check-circle', title: () => t("Company and setup improvements"), text: () => t("Company settings gain tabs, plus local MCP and default-browser diagnostics.") }
    ]
  },
  '2.1.51.9': {
    lead: () => t("Move your data to the ChatMarks directory safely."),
    highlights: [
      { icon: 'i-folder', title: () => t("Data migration to ChatMarks"), text: () => t("After your consent, your previous profile is moved into the ChatMarks directory, keeping existing secrets and resuming interrupted moves.") },
      { icon: 'i-chat', title: () => t("Editable role prompts"), text: () => t("Edit the prompt of each of the seven company roles from Company settings.") },
      { icon: 'i-check-circle', title: () => t("Goal status in every chat"), text: () => t("Each chat now shows whether its Goal is really running instead of trusting a stale turn.") }
    ]
  },
  '2.1.51.8': {
    lead: () => t("Protect scheduled work and search complete chats."),
    highlights: [
      { icon: 'i-clock', title: () => t("Manage scheduled messages"), text: () => t("See and manage schedules across your chats from one place.") },
      { icon: 'i-search', title: () => t("Search complete conversations"), text: () => t("History search now covers the full recorded conversation, including long chats.") }
    ]
  },
  '2.1.51.7': {
    lead: () => t("Your settings and memories stay with you after the ChatMarks rename."),
    highlights: [
      { icon: 'i-folder', title: () => t("Restore your existing profile"), text: () => t("ChatMarks reuses your existing settings, company coordinator assignments, memories and Claude Code installation when you upgrade.") }
    ]
  },
  '2.1.50.10': {
    lead: () => t("Import sessions from Codex CLI and Claude Code."),
    highlights: [
      { icon: 'i-terminal', title: () => t("CLI session imports"), text: () => t("Preview and import Codex CLI and Claude Code sessions into an existing chat; incomplete transcript exports are refused.") }
    ]
  },
  '2.1.50.9': {
    lead: () => t("Automatic resume recreation, Loop and cron, /permissions, Piper voices and session import/export."),
    highlights: [
      { icon: 'i-retry', title: () => t("Automatic resume recreation"), text: () => t("Unfinished chats are recreated from a saved briefing when the browser never picks them up, and you can reopen the resume dialog manually from the sidebar.") },
      { icon: 'i-clock', title: () => t("Loop, cron and Claude /loop"), text: () => t("Loop runs on intervals and minute schedules with a global cap of 3, and each Claude chat gets an opt-in native /loop button.") },
      { icon: 'i-lock', title: () => t("Permissions, voices and sessions"), text: () => t("A per-chat Codex /permissions selector (Read Only by default, Full Access opt-in with confirmation), optional Piper voices, and session import and export.") }
    ]
  },
  '2.1.50.8': {
    lead: () => t("Autonomous Codex COO chats, seat titles, centered dialogs and login expiry warnings."),
    highlights: [
      { icon: 'i-bolt', title: () => t("Autonomous Codex COO"), text: () => t("Codex chats created by the COO can answer Chat Marks tool confirmations on their own, under strict identity checks.") },
      { icon: 'i-chat', title: () => t("Seat titles"), text: () => t("Company chat titles follow their seat, such as [*coo] or [marksN], and never grant authority.") },
      { icon: 'i-clock', title: () => t("Centered dialogs and login warnings"), text: () => t("Native dialogs open centered with one responsive layout, and you can be warned 24 hours and 1 hour before your login expires.") }
    ]
  },
  '2.1.50.7': {
    lead: () => t("Resume unfinished chats, safer Compact & Resume recovery and a VPN grace period."),
    highlights: [
      { icon: 'i-bookmark-fill', title: () => t("Resume unfinished chats"), text: () => t("After a restart, a bounded dialog offers to resume chats that were still working.") },
      { icon: 'i-check-circle', title: () => t("Compact & Resume recovery"), text: () => t("If the browser never picks up the new chat, the app retries and then releases the chat so you can continue.") },
      { icon: 'i-folder', title: () => t("VPN outage grace"), text: () => t("A MarksPanel outage no longer stops local work already admitted; revoked or expired logins still block.") }
    ]
  },
  '2.1.50.6': {
    lead: () => t("Codex folders, safer command wrappers and queued Core chat messages."),
    highlights: [
      { icon: 'i-folder', title: () => t("Codex folders"), text: () => t("Codex chats no longer ask for extra approved folders or a network checkbox; writable roots follow the project.") },
      { icon: 'i-check-circle', title: () => t("Command wrappers"), text: () => t("A routine command inside bash -lc or exec can be approved for the session through the same narrow allowlist.") },
      { icon: 'i-bookmark-fill', title: () => t("Queued Core messages"), text: () => t("Core chat control holds a message for a busy Empresa chat until a safe turn and says it is waiting.") }
    ]
  },
  '2.1.50.5': {
    lead: () => t("Safer approvals, goals for CLI chats, Core chat control and Brain fixes."),
    highlights: [
      { icon: 'i-check-circle', title: () => t("Safer approvals"), text: () => t("Risky commands are held by intent, and the Company line shows what was approved for you, by you or held.") },
      { icon: 'i-loop', title: () => t("Goal, Loop and Schedule"), text: () => t("CLI chats get /goal, /loop and /schedule in the / menu.") },
      { icon: 'i-bookmark-fill', title: () => t("Brain memory"), text: () => t("Automatic capture reports its status, and each agent keeps its own memory.") }
    ]
  },
  '2.1.50.4': {
    lead: () => t("Slash commands for Codex, Claude and OpenCode chats."),
    highlights: [
      { icon: 'i-chat', title: () => t("Slash commands"), text: () => t("Type / in a CLI chat to compact it, resume an earlier chat, start a new one, change the model or see its status.") }
    ]
  },
  '2.1.50.3': {
    lead: () => t("Faster windows, chats that recover from history limits, a safer Mixed mode and smoother approvals."),
    highlights: [
      { icon: 'i-bolt', title: () => t("Performance"), text: () => t("A panel shows the CPU and memory of every tab; the app opens fewer pages and refreshes its window less often.") },
      { icon: 'i-retry', title: () => t("Chats keep going"), text: () => t("A chat limited by ChatGPT reopens by itself or continues in a new chat from a summary the app wrote.") },
      { icon: 'i-chat', title: () => t("Mixed mode"), text: () => t("Switching engines asks for your consent first, and Mixed mode stays off until you turn it on for a chat.") },
      { icon: 'i-check-circle', title: () => t("Practical approvals"), text: () => t("Verified routine Codex CLI approvals are accepted in Auto mode, and per-chat folders and network consent are remembered.") }
    ]
  },
  '2.1.50.2': {
    lead: () => t("Practical approvals for tool cards, a four-hour project grant and calmer notifications."),
    highlights: [
      { icon: 'i-bolt', title: () => t("Practical approvals"), text: () => t("Fully read, safe tool cards are approved for you; risky ones still wait for a person.") },
      { icon: 'i-clock', title: () => t("Four-hour project grant"), text: () => t("A CEO-confirmed grant covers a project's chats for four hours.") },
      { icon: 'i-check-circle', title: () => t("Calmer notifications"), text: () => t("The same approval notice is not repeated for ten minutes, and a digest gathers the rest.") },
      { icon: 'i-file-text', title: () => t("Card diagnostics"), text: () => t("Copy the last redacted cards to see why one is still waiting.") }
    ]
  },
  '2.1.51.6': {
    lead: () => t("Jarvis speech, session imports and faster long chats."),
    highlights: [
      { icon: 'i-speaker', title: () => t("Listen to answers with Jarvis"), text: () => t("Listen to a timeline answer and stop playback with another click.") },
      { icon: 'i-folder', title: () => t("Import sessions and restore chat actions"), text: () => t("Preview and import local sessions; use the chat menu for Compact & Resume and other actions.") },
      { icon: 'i-bolt', title: () => t("Mixed Mode and chat performance"), text: () => t("Configure engine handoffs and reduce unnecessary work while long chats update.") }
    ]
  },
  '2.1.50': {
    lead: () => t("Move chats between projects, chats that keep going, and an extension that updates during long runs."),
    highlights: [
      { icon: 'i-folder', title: () => t("Move chats between projects"), text: () => t("Drag a chat onto a project, or use Move to project in its menu. Undo puts it back.") },
      { icon: 'i-retry', title: () => t("Chats keep going"), text: () => t("When a chat's next step is not picked up, the app keeps trying, tells you, and offers Continue now.") },
      { icon: 'i-plug', title: () => t("The extension updates itself"), text: () => t("It no longer waits for every long-running chat to finish first.") },
      { icon: 'i-bolt', title: () => t("Big chats stay fast"), text: () => t("Very long chats no longer slow the app down.") }
    ]
  },
  '2.1.49.3': {
    lead: () => t("Mixed mode in a modal for every chat, approvals that apply on the first click, and chats that follow your ChatGPT account."),
    highlights: [
      { icon: 'i-chat', title: () => t("Mixed mode"), text: () => t("Open it from any chat's header: three suggested steps you can edit, reorder and save.") },
      { icon: 'i-check-circle', title: () => t("Approvals on the first click"), text: () => t("Allow on a ChatGPT tool card works even when ChatGPT redraws the card.") },
      { icon: 'i-lock', title: () => t("Chats follow your account"), text: () => t("A chat from another ChatGPT account moves its work to a new chat in the current account.") },
      { icon: 'i-terminal', title: () => t("API chats by control API"), text: () => t("The control API drives Codex and OpenCode chats like ChatGPT chats.") }
    ]
  },
  '2.1.49.2': {
    lead: () => t("Quieter approvals, manual Mixed mode, employee aliases and a safer sign-out."),
    highlights: [
      { icon: 'i-check-circle', title: () => t("Discreet approvals"), text: () => t("Tool approvals no longer steal focus; temporary blanket approvals stay scoped and revocable.") },
      { icon: 'i-chat', title: () => t("Mixed mode"), text: () => t("Switch engines yourself in a chat, using the models you chose from each engine's catalog.") },
      { icon: 'i-terminal', title: () => t("Employee aliases"), text: () => t("Give seats display names; technical IDs and permissions never change.") },
      { icon: 'i-lock', title: () => t("Safer sign-out"), text: () => t("Signing out stops pending CLI, SSH, Brain and Company work before anything else runs.") }
    ]
  },
  '2.1.49.1': {
    lead: () => t("Long chats that get through ChatGPT's limits, pop-ups out of the way, and message times."),
    highlights: [
      { icon: 'i-chat', title: () => t("Long chats keep going"), text: () => t("When ChatGPT limits a long chat's history, the app waits instead of reloading it.") },
      { icon: 'i-check-circle', title: () => t("Pop-ups out of the way"), text: () => t("ChatGPT's announcements no longer block new chats or your messages.") },
      { icon: 'i-lock', title: () => t("Your mouse stays yours"), text: () => t("Only chats this app can name use your screen, mouse and keyboard.") },
      { icon: 'i-clock', title: () => t("Message times"), text: () => t("Turn on Show message times in Settings → General to see when each message was sent.") }
    ]
  },
  '2.1.48.4': {
    lead: () => t("Jarvis with ChatGPT normal"),
    highlights: [
      { icon: 'i-lock', title: () => t("COO chat-link confirmation"), text: () => t("Confirm or revoke chair-to-chat links before permitted COO approvals; CEO-only risks remain protected.") },
      { icon: 'i-chat', title: () => t("Safer VoiceStudio and local Jarvis"), text: () => t("Trusted local tools and language-aware offline speech with Piper.") },
      { icon: 'i-check-circle', title: () => t("WhatsApp self-chat approvals"), text: () => t("Approve or deny pending requests from your own linked WhatsApp chat, including LID.") },
      { icon: 'i-lock', title: () => t("Company confirmed seats"), text: () => t("Confirm each seat and chat for COO approvals; read_file, secrets and disasters stay with the CEO.") },
      { icon: 'i-image', title: () => t("Paste clipboard images"), text: () => t("Paste an image with Ctrl+V or the menu, including alongside text.") },
      { icon: 'i-camera', title: () => t("Capture screen"), text: () => t("Screen capture is available only on Linux X11.") },
      { icon: 'i-monitor', title: () => t("Linux X11 screen capture"), text: () => t("Composer screenshots are available on Linux X11; physical mouse and keyboard input are disabled.") },
      { icon: 'i-chat', title: () => t("Jarvis speech controls"), text: () => t("Listen uses the speech queue; typed questions and chat switches do not cut off playback.") },
      { icon: 'i-search', title: () => t("Brain automatic memories"), text: () => t("Opt-in capture avoids sensitive information and respects daily limits.") },
      { icon: 'i-lock', title: () => t("Recover saved SSH hosts"), text: () => t("Confirm host removal, undo it and preserve the original identity.") },
      { icon: 'i-chat', title: () => t("Jarvis local speech on Linux"), text: () => t("Use optional offline recognition and Piper speech with retryable model installation.") },
      { icon: 'i-terminal', title: () => t("Company live seats"), text: () => t("See verified activity separately from manual status and archive completed workers safely.") },
      { icon: 'i-chat', title: () => t("VoiceStudio on Linux"), text: () => t("Choose an authorized local voice profile for speech on this computer.") },
      { icon: 'i-check-circle', title: () => t("WhatsApp approval replies"), text: () => t("Reply to pending approvals from your own WhatsApp chat without losing important notices.") },
      { icon: 'i-lock', title: () => t("Verified local releases"), text: () => t("Local publishing checks the exact public metadata commit and version before proceeding.") },
      { icon: 'i-lock', title: () => t("COO risk categories"), text: () => t("The COO can approve selected categories; deletion, data loss, locking, freezing and read_file always require the CEO.") },
      { icon: 'i-check-circle', title: () => t("Centered decisions and safe Continue"), text: () => t("Permission dialogs stay centered; automatic continuation restores only verified live work.") }
    ]
  },
  '2.1.48.3': {
    lead: () => `${t("A reviewer for Goal steps, a theme that follows your system, and a question before the mouse and keyboard.")} ${t("Vault, notifications, Brain memory and new ways to work with agents.")}`,
    highlights: [
      { icon: 'i-check-circle', title: () => t("Goal step reviewer"), text: () => t("A second chat checks each Goal step's file changes before the next one.") },
      { icon: 'i-sun', title: () => t("Follows your system"), text: () => t("Light or dark as your computer is set, also when it switches.") },
      { icon: 'i-keyboard', title: () => t("Asks before taking over"), text: () => t("A small question asks before a chat uses your mouse and keyboard.") },
      { icon: 'i-chat', title: () => t("Messages that get through"), text: () => t("Also when you close the chat's tab while sending, or ChatGPT changes its model menu.") },
      { icon: 'i-chat', title: () => t("Jarvis with ChatGPT normal"), text: () => t("Select a ChatGPT chat, enable Jarvis in Settings, and hold its microphone. CLIProxy is optional.") },
      { icon: 'i-terminal', title: () => t("Agent routes and remote labs"), text: () => t("Choose Codex or Claude routes, manage SSH hosts, VMs and the agent company prototype.") },
      { icon: 'i-lock', title: () => t("Vault and notifications"), text: () => t("Keep secrets in the vault and set up notifications with channel tests and SMTP certificate pinning.") },
      { icon: 'i-search', title: () => t("Brain memory"), text: () => t("Recall and save local memories, connect optional sources and selectively import past conversations.") }
    ]
  },
  '2.1.48': {
    lead: () => t("A reviewer for Goal steps, a theme that follows your system, and a question before the mouse and keyboard."),
    highlights: [
      { icon: 'i-check-circle', title: () => t("Goal step reviewer"), text: () => t("A second chat checks each Goal step's file changes before the next one.") },
      { icon: 'i-sun', title: () => t("Follows your system"), text: () => t("Light or dark as your computer is set, also when it switches.") },
      { icon: 'i-keyboard', title: () => t("Asks before taking over"), text: () => t("A small question asks before a chat uses your mouse and keyboard.") },
      { icon: 'i-chat', title: () => t("Messages that get through"), text: () => t("Also when you close the chat's tab while sending, or ChatGPT changes its model menu.") }
    ]
  },
  '2.1.47': {
    lead: () => t("Scheduled runs, changed files under each answer, commit and pull request from Review, and your own chat style."),
    highlights: [
      { icon: 'i-clock', title: () => t("Scheduled runs"), text: () => t("A chat can send itself a message every few hours, daily or weekly.") },
      { icon: 'i-git-diff', title: () => t("Changed files"), text: () => t("Each answer that edited files shows what it changed.") },
      { icon: 'i-git-branch', title: () => t("Commit from Review"), text: () => t("Commit the chosen files, then push and open a pull request.") },
      { icon: 'i-pencil', title: () => t("Your own chat style"), text: () => t("Rewrite how ChatGPT talks and writes in new chats.") }
    ]
  },
  '2.1.45.3': {
    lead: () => t('Jarvis voice now works with normal ChatGPT chats, with clear setup and microphone consent.'),
    highlights: [
      { icon: 'i-chat', title: () => t('Jarvis with ChatGPT normal'), text: () => t('Select a ChatGPT chat, enable Jarvis in Settings, and hold its microphone. CLIProxy is optional.') }
    ]
  },
  '2.1.45.2': {
    lead: () => t("Vault, notifications, Brain memory and new ways to work with agents."),
    highlights: [
      { icon: 'i-lock', title: () => t("Vault and notifications"), text: () => t("Keep secrets in the vault and set up notifications with channel tests and SMTP certificate pinning.") },
      { icon: 'i-search', title: () => t("Brain memory"), text: () => t("Recall and save local memories, connect optional sources and selectively import past conversations.") },
      { icon: 'i-terminal', title: () => t("Agent routes and remote labs"), text: () => t("Choose Codex or Claude routes, manage SSH hosts, VMs and the agent company prototype.") },
      { icon: 'i-chat', title: () => t("Jarvis and ZeroClaw"), text: () => t("Use Jarvis voice in your selected ChatGPT conversation or optional CLIProxy chats, and review MarksClaw profiles before importing into ZeroClaw.") }
    ]
  },
  '2.1.45.1': {
    lead: () => t("Chat groups, bookmarks, drafts that wait for you, and a better Review."),
    highlights: [
      { icon: 'i-group', title: () => t("Chat groups"), text: () => t("Sort a project's chats into groups from its ⋯ menu.") },
      { icon: 'i-bookmark-fill', title: () => t("Bookmarks"), text: () => t("Bookmark an answer and jump back to it from the chat's header.") },
      { icon: 'i-pencil', title: () => t("Drafts that wait"), text: () => t("A pencil marks chats with an unsent message, and drafts come back after a restart.") },
      { icon: 'i-git-diff', title: () => t("A better Review"), text: () => t("Right-click an untracked file to add it, or its folder, to .gitignore.") }
    ]
  },
  '2.1.44.2': {
    lead: () => t("A route for each Codex and Claude Code chat, ZeroClaw's own page, and the right extension notice."),
    highlights: [
      { icon: 'i-git-branch', title: () => t("A route for each chat"), text: () => t("Codex and Claude Code use the CLI's own account by default, or Claude Code Router when it is found.") },
      { icon: 'i-agents', title: () => t("Real model names"), text: () => t("Model lists show each model's full name and version, not just a short alias.") },
      { icon: 'i-module-zeroclaw', title: () => t("ZeroClaw has its own page"), text: () => t("Open it below Pets in the sidebar; Configure agent now draws its setup.") },
      { icon: 'i-browser', title: () => t("The right extension notice"), text: () => t("The extension update notice follows the browser you chose for ChatGPT.") }
    ]
  },
  '2.1.44.1': {
    lead: () => t("Pictures with /image, keyboard shortcuts, and a quicker message after Stop."),
    highlights: [
      { icon: 'i-image', title: () => t("Ask for a picture"), text: () => t("Start a message with /image, and ChatGPT draws it with its own image tool.") },
      { icon: 'i-bolt', title: () => t("Keyboard shortcuts"), text: () => t("{0} starts a new chat, Ctrl+Tab moves between chats, and Esc twice stops an answer.", [primaryShortcut('N')]) },
      { icon: 'i-stop', title: () => t("Quicker after Stop"), text: () => t("A message you send right after Stop goes out at once.") },
      { icon: 'i-agents', title: () => t("Sub-agent chats tidy up"), text: () => t("With archiving on, a worker's chat is archived two minutes after its task is done.") }
    ]
  },
  '2.1.46': {
    lead: () => t("Phone notifications, a settings backup, keys kept from ChatGPT, and high contrast."),
    highlights: [
      { icon: 'i-phone', title: () => t("Phone notifications"), text: () => t("Get a note on your phone when a chat needs you or a long chat finishes.") },
      { icon: 'i-export', title: () => t("Settings backup"), text: () => t("Move your settings to another computer; saved keys only if you choose.") },
      { icon: 'i-lock', title: () => t("Keys stay with you"), text: () => t("API keys and tokens in what tools return are hidden before ChatGPT sees them.") },
      { icon: 'i-palette', title: () => t("Easier to read"), text: () => t("High contrast, eight accent colors, line spacing and a more legible font.") }
    ]
  },
  '2.1.45': {
    lead: () => t("Chat groups, bookmarks, drafts that wait for you, and a better Review."),
    highlights: [
      { icon: 'i-group', title: () => t("Chat groups"), text: () => t("Sort a project's chats into groups from its ⋯ menu.") },
      { icon: 'i-bookmark-fill', title: () => t("Bookmarks"), text: () => t("Bookmark an answer and jump back to it from the chat's header.") },
      { icon: 'i-pencil', title: () => t("Drafts that wait"), text: () => t("A pencil marks chats with an unsent message, and drafts come back after a restart.") },
      { icon: 'i-git-diff', title: () => t("A better Review"), text: () => t("Right-click an untracked file to add it, or its folder, to .gitignore.") }
    ]
  },
  '2.1.44': {
    lead: () => t("Pictures with /image, keyboard shortcuts, and a quicker message after Stop."),
    highlights: [
      { icon: 'i-image', title: () => t("Ask for a picture"), text: () => t("Start a message with /image, and ChatGPT draws it with its own image tool.") },
      { icon: 'i-bolt', title: () => t("Keyboard shortcuts"), text: () => t("{0} starts a new chat, Ctrl+Tab moves between chats, and Esc twice stops an answer.", [primaryShortcut('N')]) },
      { icon: 'i-stop', title: () => t("Quicker after Stop"), text: () => t("A message you send right after Stop goes out at once.") },
      { icon: 'i-agents', title: () => t("Sub-agent chats tidy up"), text: () => t("With archiving on, a worker's chat is archived two minutes after its task is done.") }
    ]
  },
  '2.1.43.2': {
    lead: () => t("Chat with CLIProxy models in the app's own chat, and manage CLIProxyAPI from Modules."),
    highlights: [
      { icon: 'i-chat', title: () => t("Chat with CLIProxy"), text: () => t("New chat → CLIProxy: its models in the same chat screen, with Stop and your own model choice.") },
      { icon: 'i-gear', title: () => t("CLIProxyAPI managed here"), text: () => t("Install or update the official release, save the console password and create API keys.") },
      { icon: 'i-pencil', title: () => t("New chat in every layout"), text: () => t("The Inbox layout's new chat button also offers CLIProxy, MarksCode, Codex and Claude.") },
      { icon: 'i-retry', title: () => t("Console sign-in fixed"), text: () => t("Status checks no longer lock the CLIProxyAPI console out with failed sign-ins.") }
    ]
  },
  '2.1.43.1': {
    lead: () => t("See what sub-agents do, long work that keeps going, and clearer Settings."),
    highlights: [
      { icon: 'i-agents', title: () => t("See what a sub-agent does"), text: () => t("Opening a sub-agent shows each action with its result and the files it changed.") },
      { icon: 'i-retry', title: () => t("Long work keeps going"), text: () => t("Compact & Resume steps in during long answers, and Goal and Loop continue in a fresh turn.") },
      { icon: 'i-gear', title: () => t("Clearer Settings"), text: () => t("Plain words throughout, and the sidebar layout picked from a picture.") },
      { icon: 'i-paw', title: () => t("Meet Whip"), text: () => t("A cheeky new pet that cracks its whip so the work goes faster.") }
    ]
  },
  '2.1.43': {
    lead: () => t("See what sub-agents do, long work that keeps going, and clearer Settings."),
    highlights: [
      { icon: 'i-agents', title: () => t("See what a sub-agent does"), text: () => t("Opening a sub-agent shows each action with its result and the files it changed.") },
      { icon: 'i-retry', title: () => t("Long work keeps going"), text: () => t("Compact & Resume steps in during long answers, and Goal and Loop continue in a fresh turn.") },
      { icon: 'i-gear', title: () => t("Clearer Settings"), text: () => t("Plain words throughout, and the sidebar layout picked from a picture.") },
      { icon: 'i-paw', title: () => t("Meet Whip"), text: () => t("A cheeky new pet that cracks its whip so the work goes faster.") }
    ]
  },
  '2.1.42.1': {
    lead: () => t('Bring back earlier messages, calmer answers, and long work that keeps going.'),
    highlights: [
      { icon: 'i-arrow-up', title: () => t('Bring back earlier messages'), text: () => t('Press Up in an empty message box to bring back what you sent in this chat.') },
      { icon: 'i-file-text', title: () => t('Answers that read calmly'), text: () => t('While ChatGPT writes, whole paragraphs fade in instead of the text jumping.') },
      { icon: 'i-retry', title: () => t('Long work keeps going'), text: () => t('A fresh turn now keeps every tool result and never runs a command twice.') },
      { icon: 'i-agents', title: () => t('Sub-agents start reliably'), text: () => t('Also on a slow computer, and with a second browser that is not updated yet.') }
    ]
  },
  '2.1.41.1': {
    lead: () => t('Edit your earlier messages, branch a chat, and sub-agents that start every time.'),
    highlights: [
      { icon: 'i-pencil', title: () => t('Edit your messages'), text: () => t('Change an earlier message and continue from it; what it replaces folds away, nothing is lost.') },
      { icon: 'i-git-branch', title: () => t('Branch in new chat'), text: () => t('Continue from any answer in a new chat, and keep the original chat exactly as it was.') },
      { icon: 'i-chat', title: () => t('Inbox sidebar'), text: () => t('Optional: all your chats together, active ones first. Under Appearance → Sidebar layout.') },
      { icon: 'i-agents', title: () => t('Sub-agents that start'), text: () => t('Reliable on a busy computer; one that starts late rejoins its run.') }
    ]
  },
  '2.1.41': {
    lead: () => t('Edit your earlier messages, branch a chat, and sub-agents that start every time.'),
    highlights: [
      { icon: 'i-pencil', title: () => t('Edit your messages'), text: () => t('Change an earlier message and continue from it; what it replaces folds away, nothing is lost.') },
      { icon: 'i-git-branch', title: () => t('Branch in new chat'), text: () => t('Continue from any answer in a new chat, and keep the original chat exactly as it was.') },
      { icon: 'i-chat', title: () => t('Inbox sidebar'), text: () => t('Optional: all your chats together, active ones first. Under Appearance → Sidebar layout.') },
      { icon: 'i-agents', title: () => t('Sub-agents that start'), text: () => t('Reliable on a busy computer; one that starts late rejoins its run.') }
    ]
  },
  '2.1.40.1': {
    lead: () => `${t('Modules')} · MarksPanel`,
    highlights: [
      { icon: 'i-terminal', title: () => t('Modules'), text: () => `${t('Modules')}: MarksCode, Codex, Claude, MarksClaw.` },
      { icon: 'i-check-circle', title: () => t('Authentication'), text: () => `${t('Sign in')} · MarksPanel.` }
    ]
  },
  '2.1.40': {
    lead: () => t('Projects on a server, Skills and files anywhere in the composer, and a repair for Mac permissions.'),
    highlights: [
      { icon: 'i-terminal', title: () => t('Projects on a server'), text: () => t('Add a folder over SSH; ChatGPT reads, edits and runs commands there with your own SSH setup.') },
      { icon: 'i-skill', title: () => t('/ and @ anywhere'), text: () => t('Pick a Skill with / or a project file with @ at any point in a message.') },
      { icon: 'i-lock', title: () => t('Mac permissions repaired'), text: () => t('If an update left Desktop access broken on a Mac, one click repairs it.') },
      { icon: 'i-plug', title: () => t('Prefer Plugins'), text: () => t('If you like, messages the app sends use your Plugins app instead of Core.') }
    ]
  },
  '2.1.39.3': {
    lead: () => `${t('Modules')} · MarksPanel`,
    highlights: [
      { icon: 'i-terminal', title: () => t('Modules'), text: () => `${t('Modules')}: MarksCode, Codex, Claude, MarksClaw.` },
      { icon: 'i-check-circle', title: () => t('Authentication'), text: () => `${t('Sign in')} · MarksPanel.` }
    ]
  },
  '2.1.39.2': {
    lead: () => t('Open a project to use Files and Review'),
    highlights: [
      { icon: 'i-folder', title: () => t('Files'), text: () => t('Choose a local project for this panel. Your conversation stays where it is.') },
      { icon: 'i-git-diff', title: () => t('Review'), text: () => t('Choose a local project for this panel. Your conversation stays where it is.') }
    ]
  },
  '2.1.39.1': {
    lead: () => t('Fresh turns that work while ChatGPT thinks, and a fuller diagnostics report.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Fresh turns that hold'), text: () => t('Long work now also continues in a fresh turn while ChatGPT is thinking or running a tool.') },
      { icon: 'i-browser', title: () => t('No chats in incognito'), text: () => t('Chats the app opens go to your regular browser window, never an incognito one.') },
      { icon: 'i-check-circle', title: () => t('A fuller diagnostics report'), text: () => t('It also shows how the app is installed, the browser, crashes, frequent warnings and each chat\'s state, still without anything personal.') }
    ]
  },
  '2.1.38': {
    lead: () => t('Firefox, fresh turns for long work, and approvals you answer in the app.'),
    highlights: [
      { icon: 'i-globe', title: () => t('Firefox'), text: () => t('Choose Firefox as the ChatGPT browser. Its add-on is signed by Mozilla and updates itself.') },
      { icon: 'i-retry', title: () => t('Fresh turns for long work'), text: () => t('Long work continues in a fresh turn every 30 minutes, so it no longer breaks after about 40 minutes.') },
      { icon: 'i-check-circle', title: () => t('Approvals in the app'), text: () => t('Answer ChatGPT\'s tool approval cards with Deny or Allow once, right in the app.') },
      { icon: 'i-arrow-down', title: () => t('Update all'), text: () => t('Activity shows the app, the extension and each plugin with its status, and one button updates them.') },
      { icon: 'i-chart', title: () => t('Codex and Claude Code in Usage'), text: () => t('See Codex\'s limits and the tokens Codex and Claude Code used, and ask for your usage in a chat.') }
    ]
  },
  '2.1.37.1': {
    lead: () => t('Marks joins your pets.'),
    highlights: [
      { icon: 'i-paw', title: () => 'Marks', text: () => t('Enable Marks, the silver robotic wolf, in Pets.') }
    ]
  },
  '2.1.37': {
    lead: () => t('Find in chat, slash commands, and messages that go where you want.'),
    highlights: [
      { icon: 'i-search', title: () => t('Find in chat'), text: () => t('{0} searches the whole chat, older messages included.', [primaryShortcut('F')]) },
      { icon: 'i-terminal', title: () => t('Slash commands'), text: () => t('Type / in the message box to pick a model, rename or pin the chat, see its status and more.') },
      { icon: 'i-bolt', title: () => t('Send now'), text: () => t('A queued message can join the running answer right away, and you choose what Enter does.') },
      { icon: 'i-check-circle', title: () => t('Told when a chat finishes'), text: () => t('A notification when a chat is done while the app is in the background, and the computer stays awake while it works.') },
      { icon: 'i-agents', title: () => t('Worker chats out of the way'), text: () => t('Turn it on, and worker chats are archived in ChatGPT once the app is done with them.') }
    ]
  },
  '2.1.36': {
    lead: () => t('Steadier long runs, a tunnel that works behind a proxy, and ChatGPT\'s own words.'),
    highlights: [
      { icon: 'i-retry', title: () => t('Steadier long runs'), text: () => t('Chats recover more reliably, also after your computer sleeps, and the timeline keeps a long turn in order.') },
      { icon: 'i-globe', title: () => t('Works behind a proxy'), text: () => t('The tunnel to ChatGPT uses your system\'s proxy by itself.') },
      { icon: 'i-chat', title: () => t('Better dictation on Windows'), text: () => t('Dictation uses Windows\' own speech recognition, with punctuation and much better accuracy.') },
      { icon: 'i-plug', title: () => t('Plugins, as ChatGPT calls them'), text: () => t('The app now says plugin, like ChatGPT, and plugins with many tools can be installed.') },
      { icon: 'i-terminal', title: () => t('Start chats from your own tools'), text: () => t('The Local control API can start a new chat and send its events as they happen.') }
    ]
  },
  '2.1.35': {
    lead: () => t('ChatGPT Projects for your projects, workers in their own Git copy, and steadier long runs.'),
    highlights: [
      { icon: 'i-folder', title: () => t('Projects in ChatGPT'), text: () => t('New projects get their own ChatGPT Project, and their new chats open inside it.') },
      { icon: 'i-browser', title: () => t('Background chats in a tab group'), text: () => t('Background chats can stay in one collapsed tab group in your browser window instead of their own window.') },
      { icon: 'i-git-diff', title: () => t('Workers in their own Git copy'), text: () => t('When you turn it on, each new worker gets its own Git worktree and branch, away from your checkout.') },
      { icon: 'i-chat', title: () => t('Dictation on Windows'), text: () => t('The microphone button turns your speech into text in the message box, and you send it when you\'re ready.') },
      { icon: 'i-plug', title: () => t('Rename your plugins'), text: () => t('Chat Marks apps you rename in ChatGPT keep working.') }
    ]
  },
  '2.1.34': {
    lead: () => t('Goal on every plan, Compact & Resume in Projects, and a background window that stays.'),
    highlights: [
      { icon: 'i-target', title: () => t('Goal on every plan'), text: () => t('On plans without a model picker, such as Free, Goal and Loop follow-ups use the chat\'s current model instead of failing.') },
      { icon: 'i-steps', title: () => t('Compact & Resume in Projects'), text: () => t('Moving a chat inside a ChatGPT Project to a new chat now completes, and the new chat stays in that Project.') },
      { icon: 'i-browser', title: () => t('A background window that stays'), text: () => t('Background chats keep using the same window after the extension updates or reloads.') },
      { icon: 'i-plug', title: () => t('Clearer plugin hints'), text: () => t('When ChatGPT calls a tool its plugin doesn\'t have, the result names the plugin that has it.') },
      { icon: 'i-terminal', title: () => t('Fewer repeated commands'), text: () => t('When ChatGPT starts a command that is still running in that chat, the result points it to the running one.') }
    ]
  },
  '2.1.33': {
    lead: () => t('Reuse a saved summary, see why a message waits, and a background window that follows you.'),
    highlights: [
      { icon: 'i-steps', title: () => t('Reuse a saved summary'), text: () => t('If Compact & Resume stops after ChatGPT wrote its summary, open the new chat with that summary instead of starting over.') },
      { icon: 'i-clock', title: () => t('See why a message waits'), text: () => t('A queued message says when it is waiting for the browser extension or for a running tool call.') },
      { icon: 'i-browser', title: () => t('The background window follows you'), text: () => t('With Background chats on, the chat you select in the app is the one its background window shows.') },
      { icon: 'i-retry', title: () => t('Calmer when ChatGPT is busy'), text: () => t('When ChatGPT limits how fast history loads, recovery waits as long as ChatGPT asks instead of reloading again.') },
      { icon: 'i-bolt', title: () => t('Lighter on your computer'), text: () => t('Open ChatGPT chats use much less CPU while they wait.') }
    ]
  },
  '2.1.32': {
    lead: () => t('Messages that reach the running answer, the choices ChatGPT asks you about, and a Stop that sticks.'),
    highlights: [
      { icon: 'i-bolt', title: () => t('Messages reach the running answer'), text: () => t('Send directly puts your message into the running answer as a real ChatGPT message, even while a command runs, and the command keeps its result.') },
      { icon: 'i-check-circle', title: () => t("ChatGPT's choices in the timeline"), text: () => t('When ChatGPT asks you to pick an option, the timeline shows the question and its choices.') },
      { icon: 'i-ban', title: () => t('A Stop that sticks'), text: () => t('Stop ends the turn even when a late tool result reopens it, and the timeline says when it stopped.') },
      { icon: 'i-chart', title: () => t('A clearer Usage page'), text: () => t('Whole token counts, a lower bound for costs without a price, and the newest weeks of activity first.') },
      { icon: 'i-skill', title: () => t('Skills in your language'), text: () => t('The recommended skills describe themselves in the language of the app.') }
    ]
  },
  '2.1.31': {
    lead: () => t('GPT-6 support, a timeline that reads like ChatGPT, and a clearer view of your sub-agents.'),
    highlights: [
      { icon: 'i-sparkle', title: () => t('Ready for GPT-6'), text: () => t('Pick GPT-6, GPT-5.6 or GPT-5.5 with Instant, Medium or High. Goal, Loop and Compact & Resume work on GPT-6.') },
      { icon: 'i-steps', title: () => t('A timeline in rounds'), text: () => t("Each turn reads in rounds like ChatGPT's own, with the model's notes between steps, a live status line and formulas.") },
      { icon: 'i-agents', title: () => t('A clearer sub-agent list'), text: () => t('Each worker is named for its job and shows its task, its state and its model.') },
      { icon: 'i-lock', title: () => t('Setup asks what ChatGPT may do'), text: () => t('The same permission switches as in Workspace, and Setup tells you when access is limited.') },
      { icon: 'i-panel-right', title: () => t('Panels in the title bar'), text: () => t('The panel buttons moved to the title bar, and the right panel now runs the full height of the window.') }
    ]
  },
  '2.1.30': {
    lead: () => t('See what changed after each update, and long runs that stop and recover more calmly.'),
    highlights: [
      { icon: 'i-sparkle', title: () => t("What's new, after every update"), text: () => t('A short summary like this one shows once after each update, with a link to the full notes.') },
      { icon: 'i-retry', title: () => t('Clear stops for stuck messages'), text: () => t('If ChatGPT never picks up a queued message, the app tries three times, then tells you and keeps it queued.') },
      { icon: 'i-agents', title: () => t('Steadier sub-agents'), text: () => t('New worker tabs get more time on slow connections, and a worker no longer gets stuck behind its own unsent message.') },
      { icon: 'i-gear', title: () => t('Your settings stay put'), text: () => t("A settings file the app can't read no longer resets everything: the app reads it anyway or keeps a copy.") },
      { icon: 'i-loop', title: () => t('Recovery stays on'), text: () => t("When the app reuses a quiet chat's tab for a new chat, that chat keeps its automatic recovery.") }
    ]
  },
  '2.1.29': {
    lead: () => t('Pin your chats, search from anywhere, and know when ChatGPT is waiting for you.'),
    highlights: [
      { icon: 'i-pin', title: () => t('Pin chats'), text: () => t('Keep the chats you use most at the top of the sidebar.') },
      { icon: 'i-more', title: () => t('One menu for every chat'), text: () => t("Pin, rename, open or copy a chat's link from its ⋯ menu.") },
      { icon: 'i-search', title: () => t('Search from anywhere'), text: () => t('{0} finds any chat and opens it at the message that matched.', [primaryShortcut('K')]) },
      { icon: 'i-gear', title: () => t('Search your settings'), text: () => t('Type in Settings to find any setting on any page.') },
      { icon: 'i-lock', title: () => t('Know when ChatGPT is waiting'), text: () => t('When ChatGPT asks you to allow a tool, the chat tells you instead of standing still.') },
      { icon: 'i-plug', title: () => t('One connection control'), text: () => t('A small capsule in the sidebar shows the connection and tells you if it drops.') }
    ]
  }
};

/**
 * The entry a version paints. A Marks patch release (X.Y.Z.N) without its own entry shows the
 * highlights of the community release it integrates (X.Y.Z), under its own version number.
 */
function releaseEntry(version: string): Release | undefined {
  if (Object.hasOwn(RELEASES, version)) return RELEASES[version];
  const parts = version.split('.');
  const base = parts.length === 4 ? parts.slice(0, 3).join('.') : undefined;
  return base && Object.hasOwn(RELEASES, base) ? RELEASES[base] : undefined;
}

export function hasHighlights(version: string): boolean {
  return version === '2.1.48.4' || version === '2.1.48.3' || releaseEntry(version) !== undefined;
}

/** Paints the dialog for one version; separate from showing it so a check can paint any entry. */
export function paintWhatsNew(version: string): boolean {
  // The Marks patch releases retain community highlights while showing their own version
  // and opening its own release notes.
  const release = releaseEntry(version);
  if (!release) return false;
  ui($('whatsNewVersion'), 'textContent', () => t('Version {0}', [version]));
  ui($('whatsNewLead'), 'textContent', release.lead);
  $('whatsNewList').replaceChildren(...release.highlights.map((item, index) => {
    const row = el('li', 'whats-new-item');
    // The rows arrive one after another, after the card and its tile.
    row.style.setProperty('--i', String(index));
    const badge = el('span', 'whats-new-icon');
    badge.append(icon(item.icon));
    const words = el('div', 'whats-new-words');
    words.append(el('b', '', item.title), el('span', '', item.text));
    row.append(badge, words);
    return row;
  }));
  $<HTMLButtonElement>('whatsNewNotes').dataset.version = version;
  return true;
}

/**
 * Centred in a window of odd width or height, the dialog starts half a pixel off the pixel grid
 * and every icon in it blurs and drifts by that half pixel. Its own size is whole pixels, so
 * whole-pixel margins keep it centred within half a pixel and crisp. Margins, not a transform:
 * a fractional transform rasterises the glyphs off the grid all the same.
 */
function snapToPixels(dialog: HTMLDialogElement): void {
  if (!dialog.open) return;
  const x = (window.innerWidth - dialog.offsetWidth) / 2;
  const y = (window.innerHeight - dialog.offsetHeight) / 2;
  dialog.style.margin = x < 0 || y < 0 ? '' : `${Math.floor(y)}px ${Math.ceil(x)}px ${Math.ceil(y)}px ${Math.floor(x)}px`;
}

let wired = false;
function wire(dialog: HTMLDialogElement): void {
  if (wired) return;
  wired = true;
  window.addEventListener('resize', () => snapToPixels(dialog));
  const close = (): void => {
    if (!dialog.open || dialog.classList.contains('is-closing')) return;
    dialog.classList.add('is-closing');
    const done = (): void => { dialog.classList.remove('is-closing'); if (dialog.open) dialog.close(); };
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) done();
    else { dialog.addEventListener('animationend', done, { once: true }); window.setTimeout(done, 280); }
  };
  $('whatsNewDone').addEventListener('click', close);
  $('whatsNewNotes').addEventListener('click', () => {
    const version = $<HTMLButtonElement>('whatsNewNotes').dataset.version;
    if (version) void run(window.api.openLink(releaseNotesUrl(version), { external: true }));
  });
  // Escape and a click on the backdrop dismiss it like the button does, with the same motion.
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('click', event => { if (event.target === dialog) close(); });
}

/**
 * Decides once per start: shows the dialog after a real update to a version with highlights and
 * records the version once it has been shown, so it never shows twice; any other version change is
 * recorded at once. A fresh install has already recorded
 * its version in the main process, before anything here runs.
 */
export function initWhatsNew(current: string | null, lastSeen: string | undefined): void {
  if (!current) return;
  const action = whatsNewAction(current, lastSeen, hasHighlights);
  if (action === 'none') return;
  if (action !== 'show' || !paintWhatsNew(current)) { void run(window.api.markWhatsNewSeen()); return; }
  const dialog = $<HTMLDialogElement>('whatsNewDialog');
  wire(dialog);
  // After the window has painted its first state, so the dialog opens over a settled app. Another
  // open dialog wins; the version is recorded only once this one has really been shown.
  // Another dialog (the unfinished-recovery prompt, for one) goes first; this one waits until it
  // closes instead of being skipped for the whole session.
  const show = (): void => {
    if (dialog.open) return;
    if (document.querySelector('dialog[open]')) { window.setTimeout(show, 500); return; }
    dialog.showModal();
    snapToPixels(dialog);
    // Enter answers it at once; the focus ring appears only once the keyboard is used.
    $('whatsNewDone').focus({ focusVisible: false } as FocusOptions);
    void run(window.api.markWhatsNewSeen());
  };
  window.setTimeout(show, 600);
}
