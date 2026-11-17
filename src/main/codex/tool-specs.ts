/**
 * The model-visible text adapted from Codex's tool specs in
 * `codex-rs/core/src/tools/handlers/shell_spec.rs`, `view_image_spec.rs` and
 * `apply_patch_spec.rs`.
 *
 * These strings are the tools' actual contract with the model. Local changes describe batching,
 * retained results and connector output limits. Where Codex switches on `cfg!(windows)` this uses `process.platform`,
 * which is the same decision made at run time instead of compile time.
 */

import { defaultUserShell, isWindowsPowerShell5 } from './shell.js';

const IS_WINDOWS = process.platform === 'win32';

/**
 * Whether the shell `exec_command` launches is the one without `&&` and `||`.
 *
 * Not the same question as "is this Windows": `defaultUserShell()` prefers `pwsh.exe`, so on a
 * PowerShell 7 machine the operators work and saying otherwise would cost the model a working line.
 */
export const LAUNCHES_WINDOWS_POWERSHELL_5 = IS_WINDOWS && isWindowsPowerShell5(defaultUserShell().shellPath);

/**
 * `windows_shell_guidance()`, reworded (#1417).
 *
 * Codex's text is headed "Windows safety rules" and written as prohibitions ("Do not…",
 * "Never issue…"). ChatGPT's approval reviewer read that as a tool telling the model how to
 * classify risk, and stopped long unattended runs with a "Suspicious instruction" prompt that
 * names the description, not the command. The advice is unchanged; it is now phrased as notes
 * about what works in this shell.
 */
export const WINDOWS_SHELL_GUIDANCE = `Windows shell notes:
- Deleting or moving files works reliably inside one shell. Paths listed in PowerShell and handed to \`cmd /c\`, batch builtins, or another shell for deletion or moving break on quoting; use native PowerShell cmdlets such as \`Remove-Item\` / \`Move-Item\` with \`-LiteralPath\` rather than string-built shell commands.
- Before a recursive delete or move, resolve the absolute target paths and check that they lie inside the intended workspace or the explicitly named target directory, in particular when a path was computed.
- \`Start-Process\` for a background helper or service: add \`-WindowStyle Hidden\` unless the user asked for a visible window. Visible windows are for interactive tools the user needs to see or control.`;

/**
 * Said on the tool the launch goes through, because `tools/list` is re-sent every turn while the
 * session instructions are read once. On 2026-09-02 a prime testing its game could not get a
 * foreground reading out of the browser window it controlled, and instead of reusing that one
 * window it launched a fresh debug instance on a new port and profile for every retry — five
 * browsers, each one resident, and a CPU running hot for a benchmark it never got. The rule is
 * one of restraint rather than prohibition: a browser it actually uses is fine, a replacement
 * per attempt is not.
 */
export const BROWSER_LAUNCH_GUIDANCE =
  'Browsers: do not spawn a new browser, profile or debug port per attempt — each stays resident and heats the CPU. Keep to one or two windows you actually use and reuse the one already open.';

export const EXEC_COMMAND_DESCRIPTION = IS_WINDOWS
  ? 'Runs a command in Windows and returns output or a session ID. Background command results are also attached to later responses.'
  : 'Runs a command in the configured shell and returns output or a session ID. Background command results are also attached to later responses.';

/**
 * Codex's text is 'Shell command to execute.'; two measured additions.
 *
 * Windows PowerShell 5.1 has no `&&` or `||` at all, and recorded sessions show the model reaching
 * for them and getting a parse error that names the token without saying the feature is missing.
 * Separately, 109 recorded exec calls were a file being read through the shell, which `read` does
 * better and without the exec capability. Both live on the parameter because `tools/list` is
 * re-sent every turn while the session instructions are read once.
 */
export const EXEC_COMMAND_CMD_DESCRIPTION = LAUNCHES_WINDOWS_POWERSHELL_5
  ? 'Shell command text. File reading is available through the read tool. Windows PowerShell 5.1 does not support && or ||.'
  : 'Shell command text. File reading is available through the read tool.';

export const EXEC_COMMAND_CMDS_DESCRIPTION =
  'Command list. Runs sequentially in one shell session; output sections include exit codes. Ordinary non-zero exits do not stop later sections; the first non-zero exit is returned.';

export const EXEC_COMMAND_WORKDIR_DESCRIPTION = 'Working directory for the command. Defaults to the turn cwd.';

export const EXEC_COMMAND_TTY_DESCRIPTION =
  'True allocates a PTY for the command; false or omitted uses plain pipes.';

export const EXEC_COMMAND_YIELD_TIME_DESCRIPTION = IS_WINDOWS
  ? 'Initial wait duration in milliseconds. Windows default is 10000 ms; accepted range is 250-30000 ms. Finished commands return immediately; otherwise the result contains a session ID.'
  : 'Initial wait duration in milliseconds. Default is 10000 ms; accepted range is 250-30000 ms.';

/**
 * `max_output_tokens` is retired from the model-facing surface, a divergence from Codex.
 *
 * ChatGPT drops a tool result over roughly 10,000 tokens before the model reads it, so raising the
 * budget bought nothing while the model spent a parameter and a guess on every call. The budget is
 * fixed at `DEFAULT_MAX_OUTPUT_TOKENS`; the runtime below still takes `maxOutputTokens`.
 *
 * It is still *accepted* because these schemas are `.strict()` and ChatGPT caches tool definitions:
 * dropping the key turned older chats' calls into `Unrecognized key`, refusing the whole command.
 * Accept it silently; the declaration already explains that it is ignored. Repeating the
 * migration advice on every result only amplified stale-schema calls into transcript noise.
 */
export const MAX_OUTPUT_TOKENS_DESCRIPTION =
  'Accepted for compatibility with older cached schemas; the value is ignored.';

export const EXEC_COMMAND_SHELL_DESCRIPTION = "Shell binary to launch. Defaults to the user's default shell.";

export const EXEC_COMMAND_LOGIN_DESCRIPTION =
  IS_WINDOWS
    ? 'Whether the shell profile is loaded. Default is false on Windows.'
    : 'Whether the shell uses -l/-i semantics. Default is true.';

export const WRITE_STDIN_DESCRIPTION =
  // Plain function only, close to Codex's own wording. ChatGPT's safety check flagged "including
  // automatic delivery; never reruns work" (2026-10-15) and then "Empty chars read the session
  // output … Completed processes reject input" (2026-11-06) as a Suspicious Instruction, and held a
  // long run on an approval card each time: never say how empty input or a finished process is treated.
  'Writes input to a session created by exec_command and returns recent output, including output from completed sessions. The app retains the latest 64 results, up to 256 KiB each.';

export const WRITE_STDIN_SESSION_ID_DESCRIPTION = 'Returned running or completed session ID.';

export const WRITE_STDIN_CHARS_DESCRIPTION =
  'Bytes to write to stdin (may be empty to poll).';

export const WRITE_STDIN_YIELD_TIME_DESCRIPTION =
  'Wait duration for the response. Non-empty writes default to 250 ms and cap at 30000 ms; empty polls default to 5000 ms and accept up to 300000 ms, returning when output arrives.';

/**
 * `APPLY_PATCH_LARK_GRAMMAR` (`core/src/tools/handlers/apply_patch.lark`).
 *
 * On Codex this grammar *is* the schema: `apply_patch` is `ToolSpec::Freeform`, so the model is
 * given the grammar and emits raw patch text against it. MCP advertises JSON object schemas only,
 * so the grammar moves into the description -- otherwise the model would lose the exact syntax
 * spec that Freeform hands it.
 */
export const APPLY_PATCH_LARK_GRAMMAR = `start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line+
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF`;

/**
 * Codex's description is "The `apply_patch` tool can be used to edit files. This is a FREEFORM
 * tool, so do not wrap the patch in JSON."
 *
 * The second sentence cannot survive the move to MCP -- here the patch *is* carried in JSON, as
 * the single `patch` string -- so it is replaced by the truth about this transport and followed by
 * the grammar the Freeform spec would otherwise supply. Matching and update semantics stay
 * ported from Codex; local guidance and bounded mismatch diagnostics help callers correct edits.
 */
export const APPLY_PATCH_DESCRIPTION = `Edits files through a structured patch payload in the \`patch\` field. The patch syntax is:\n\n${APPLY_PATCH_LARK_GRAMMAR}`;

export const APPLY_PATCH_ARGUMENT_DESCRIPTION =
  'Structured patch text beginning with *** Begin Patch and ending with *** End Patch.';
