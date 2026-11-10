import type { CooRiskCategory } from '../shared/company.js';
import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isReleaseVersion } from '../shared/types.js';

export type CooRiskResult = {
  level: 'normal' | 'risk' | 'disaster';
  category: CooRiskCategory | 'normal' | 'disaster';
  reason: string;
  command: string;
};

const UNKNOWN_REASON = 'unrecognized or dynamic command requires CEO inspection';
const UNSAFE_REASON = 'irreversible operation requires CEO approval';

/**
 * An approval card is a short visual preview, never an executable syntax tree.
 * The parser accepts only a single complete command, with exact known arguments.
 * It never evaluates shell quoting, expansion, aliases, shell scripts or wrappers.
 */
function commandFromCard(lines: readonly string[]): { tool: string; value: string } | null {
  let tool: string | null = null;
  let command: string | null = null;
  let file: string | null = null;
  for (const line of lines) {
    const text = line.trim();
    if (text === 'Allow ChatGPT to use Chat Marks Core?' || text === 'Allow?') continue;
    const toolLine = /^Tool:\s*([a-z][a-z0-9_.-]*)$/i.exec(text);
    if (toolLine && tool === null) { tool = toolLine[1]!.toLowerCase(); continue; }
    const cmdLine = /^(?:cmd|command|exec_command):\s*(.+)$/i.exec(text);
    if (cmdLine && command === null) { command = cmdLine[1]!; continue; }
    const pathLine = /^path:\s*(.+)$/i.exec(text);
    if (pathLine && file === null) { file = pathLine[1]!; continue; }
    return null;
  }
  if (command !== null && file === null && (tool === null || tool === 'exec_command')) {
    return { tool: 'exec_command', value: command };
  }
  if (tool === 'read_file' && command === null && file !== null) return { tool, value: file };
  return null;
}

/** Audit only the name of a verified tool; do not persist argument or URL material. */
export function cooCommandSummary(lines: readonly string[]): string {
  return commandFromCard(lines)?.tool ?? 'unknown';
}

// A leading dash is syntactically valid for an option. Which options are allowed
// is decided by the command-specific grammar below, never by this tokenizer.
const ATOM = /^[a-zA-Z0-9._/@:+%-]+$/;
const IDENTIFIER = /^[a-zA-Z][a-zA-Z0-9._-]{0,80}$/;
const REF = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,100}$/;
const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[a-zA-Z0-9._/-]+$/;
const HTTP_URL = /^https?:\/\/[a-zA-Z0-9.-]+(?::[0-9]{2,5})?(?:\/[a-zA-Z0-9._~/%+-]*)?$/;
const HOST = /^(?:[a-zA-Z][a-zA-Z0-9_-]*@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/;

/** Credentials and keys by name, on any component of a relative path. */
export function sensitiveReadPath(value: string): boolean {
  return value.split(/[\\/]/).some(part => /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|id_.*|credentials(?:\.json)?|.*\.(?:pem|key))$/i.test(part)) ||
    /(?:^|[\\/])\.git[\\/]config$/i.test(value);
}

/** Relative project files only; hidden credentials stay under the CEO's control. */
function safeReadPath(value: string): boolean {
  return SAFE_PATH.test(value) && !value.startsWith('-') && !sensitiveReadPath(value);
}

/**
 * Extract only the file operand of a fully recognized, read-only shell card.
 * read_file is never auto-approved (see classifyCooRisk), so it has no operand here.
 */
export function cooReadFileOperand(lines: readonly string[]): string | null {
  if (classifyCooRisk(lines).level !== 'normal') return null;
  const parsed = commandFromCard(lines);
  if (!parsed || parsed.tool !== 'exec_command') return null;
  const args = parsed.value.split(' ');
  if (!['cat', 'head', 'tail', 'wc', 'grep'].includes(args[0]!)) return null;
  return args.at(-1) ?? null;
}

/**
 * Called by the approval owner after the textual allowlist, for shell reads
 * (cat/head/tail/wc/grep). Every path component must exist and must not be a
 * symlink; each hop stays inside the workspace and the canonical path passes the
 * same sensitive-name filter. Only metadata is queried: no file data is read here.
 *
 * ACCEPTED RESIDUAL RISK: the shell opens the file itself, after this check. A
 * regular file or directory inside the workspace can still be replaced in between;
 * that requires the agent itself to swap it during the approval window, which the
 * CEO accepted for these read-only commands. Any symlink goes to the CEO.
 */
export async function cooReadPathVerified(workspaceRoot: string, file: string): Promise<boolean> {
  if (!path.isAbsolute(workspaceRoot) || !safeReadPath(file)) return false;
  try {
    const root = await realpath(workspaceRoot);
    if (!(await stat(root)).isDirectory()) return false;
    let current = root;
    for (const part of file.split('/')) {
      if ((await lstat(path.join(current, part))).isSymbolicLink()) return false;
      current = await realpath(path.join(current, part));
      const relative = path.relative(root, current);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative) || !safeReadPath(relative)) return false;
    }
    return (await stat(current)).isFile();
  } catch {
    // Missing, inaccessible, broken, looping or otherwise unprovable path: CEO.
    return false;
  }
}

/** Every flag must be on this program's list; accept at most one path. */
function listArgsAllowed(argv: readonly string[]): boolean {
  const flags = new Set(['-1', '-a', '-l', '-h', '-d', '-la', '-al', '-lh', '-hl', '-lah', '-alh', '--all']);
  let i = 0;
  while (i < argv.length && argv[i]!.startsWith('-') && flags.has(argv[i]!)) i++;
  return argv.length - i <= 1 && (i === argv.length || safeReadPath(argv[i]!));
}

function countArgsAllowed(argv: readonly string[]): boolean {
  const flags = new Set(['-l', '-w', '-c', '-m']);
  let i = 0;
  while (i < argv.length && flags.has(argv[i]!)) i++;
  return argv.length - i === 1 && safeReadPath(argv[i]!);
}

function previewArgsAllowed(argv: readonly string[]): boolean {
  if (argv.length === 1) return safeReadPath(argv[0]!);
  return argv.length === 3 && argv[0] === '-n' && /^[1-9][0-9]{0,2}$/.test(argv[1]!) &&
    Number(argv[1]) <= 200 && safeReadPath(argv[2]!);
}

function grepArgsAllowed(argv: readonly string[]): boolean {
  const flags = new Set(['-n', '-i', '-F']);
  let i = 0;
  while (i < argv.length && flags.has(argv[i]!)) i++;
  return argv.length - i === 2 && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/.test(argv[i]!) &&
    safeReadPath(argv[i + 1]!);
}

export function classifyCooRisk(lines: readonly string[]): CooRiskResult {
  const parsed = commandFromCard(lines);
  const command = parsed?.tool ?? 'unknown';
  const verdict = (level: CooRiskResult['level'], category: CooRiskResult['category'], reason: string): CooRiskResult =>
    ({ level, category, reason, command });
  const hold = (reason = UNKNOWN_REASON) => verdict('disaster', 'disaster', reason);
  if (!parsed) return hold();

  // The app opens read_file targets after the approval, and no approval can be bound
  // to that later open, so every read_file card stays with the CEO.
  if (parsed.tool === 'read_file') return hold('read_file approvals are decided by the CEO');
  // Accept plain ASCII tokens only. This rejects pipelines, redirects, newlines,
  // substitutions, shell metacharacters, quotations, globbing and concatenation.
  const source = parsed.value;
  if (source !== source.trim() || /[^\x20-\x7e]/.test(source) || /\s{2,}/.test(source)) return hold();
  const args = source.split(' ');
  if (!args.length || args.some(arg => !ATOM.test(arg))) return hold();
  const [program, subcommand, ...rest] = args;

  // All destructive executables and subcommands are unconditionally CEO-only,
  // including operations on paths inside the project.
  if (/^(?:rm|rmdir|unlink|shred|truncate|dd|mkfs(?:\..*)?|wipefs|kill|killall|pkill|reboot|shutdown|poweroff|halt|fuser|find|systemctl|sql|sqlite3|psql|mysql|busybox)$/i.test(program ?? '') ||
      (program === 'git' && /^(?:clean|reset|reflog|gc|prune|filter-branch)$/.test(subcommand ?? '')) ||
      /^(?:DROP|DELETE|TRUNCATE)$/i.test(program ?? ''))
    return hold(UNSAFE_REASON);

  // A short finite allowlist. Unknown binaries, flags, subcommands, scripts,
  // -c alias configuration, Git hooks, wrappers and secondary commands all fail.
  if (program === 'git') {
    if (subcommand === 'status' && rest.every(arg => ['--short', '--branch', '--porcelain', '-sb'].includes(arg)))
      return verdict('normal', 'normal', 'recognized git status');
    if (subcommand === 'diff' && rest.every(arg => ['--stat', '--check', '--name-only'].includes(arg)))
      return verdict('normal', 'normal', 'recognized git diff');
    if (subcommand === 'log' && rest.every(arg => ['-1', '--oneline'].includes(arg)))
      return verdict('normal', 'normal', 'recognized git log');
    if (subcommand === 'push' && rest.length === 2 && IDENTIFIER.test(rest[0]!) &&
        REF.test(rest[1]!) && !rest[1]!.startsWith('-') && !rest[1]!.includes('..'))
      return verdict('risk', 'gitPush', 'recognized git push');
    if (subcommand === 'tag' && rest.length === 1 && rest[0]!.startsWith('v') && isReleaseVersion(rest[0]!.slice(1)))
      return verdict('risk', 'release', 'recognized tag creation');
    return hold();
  }
  if (program === 'curl' && ((args.length === 2 && HTTP_URL.test(args[1]!)) ||
      (args.length === 3 && ['--head', '-I'].includes(args[1]!) && HTTP_URL.test(args[2]!))))
    return verdict('risk', 'network', 'recognized HTTP request');
  if (program === 'wget' && args.length === 3 && subcommand === '--spider' && HTTP_URL.test(rest[0]!))
    return verdict('risk', 'network', 'recognized HTTP probe');
  if (program === 'ssh' && args.length === 2 && HOST.test(subcommand!))
    return verdict('risk', 'remote', 'recognized SSH session');
  if (program === 'npm' && (
      (args.length === 2 && subcommand === 'test') ||
      (args.length === 3 && subcommand === 'run' && ['test', 'lint', 'typecheck'].includes(rest[0]!))))
    return verdict('normal', 'normal', 'recognized npm verification');
  if (program === 'npm' && args.length === 2 && subcommand === 'publish')
    return verdict('risk', 'release', 'recognized package publication');
  if (program === 'ls' && listArgsAllowed(args.slice(1)))
    return verdict('normal', 'normal', 'recognized directory listing');
  if (program === 'cat' && args.length === 2 && safeReadPath(subcommand!))
    return verdict('normal', 'normal', 'recognized file read');
  if ((program === 'head' || program === 'tail') && previewArgsAllowed(args.slice(1)))
    return verdict('normal', 'normal', 'recognized bounded file preview');
  if (program === 'wc' && countArgsAllowed(args.slice(1)))
    return verdict('normal', 'normal', 'recognized file count');
  if (program === 'grep' && grepArgsAllowed(args.slice(1)))
    return verdict('normal', 'normal', 'recognized file search');
  if (program === 'vault' && ((args.length === 2 && subcommand === 'status') ||
      (args.length === 4 && subcommand === 'kv' && rest[0] === 'get' && SAFE_PATH.test(rest[1]!) )))
    return verdict('risk', 'secrets', 'recognized vault operation');
  return hold();
}
