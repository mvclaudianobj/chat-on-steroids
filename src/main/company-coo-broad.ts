/**
 * The COO's broad approval mode (CEO, 2026-10-31): "Até os comandos de risco quero dar permissões se
 * eu quiser, para não travar, a única coisa é risco máximo, apagar, perder, travar, congelar
 * considerados de desastre irreparável."
 *
 * Strict mode approves a short allowlist. Broad mode inverts it: any card from a confirmed seat is
 * approved, chains and unknown programs included, unless some part of it is a maximum-risk
 * operation (delete, lose, lock up, freeze), touches a secret, or hides the command it runs.
 *
 * The card is a visual preview, so this is a lexical reading of it, never an execution. Whatever
 * the lexer cannot read with certainty goes to the CEO. Reasons are fixed texts: no argument,
 * path or secret from the card is ever copied into a reason.
 *
 * ACCEPTED RESIDUAL RISK: paths are resolved lexically (no symlink resolution), and an unknown
 * program or script may itself do anything. The CEO chose this trade-off for broad mode.
 */
import path from 'node:path';
import { literalApprovalCommand } from './approval-command-prefix.js';
import type { CooRiskResult } from './company-coo-risk.js';
import { sensitiveReadPath } from './company-coo-risk.js';

export interface CooBroadContext {
  /** The chat's local workspace root; null when unknown, remote or contested. */
  workspace: string | null;
  /** The home directory `~` and `$HOME` stand for. */
  home: string;
}

type Word = { text: string; dynamic: boolean };
type Redirect = { write: boolean; target: Word };
type Segment = { words: Word[]; redirects: Redirect[]; piped: boolean; stdin: boolean; scope?: 'open' | 'close' };
type Verdict = { kind: 'disaster' | 'secret' | 'dynamic'; reason: string } | null;
/**
 * Every directory the shell may be in at this point (null: unknown), and the pushd stack. A `cd`
 * adds a possibility instead of replacing one, because it may fail, run in a pipeline's subshell
 * or be skipped by && / ||. A write must be allowed from every possible directory.
 */
type State = { cwds: Array<string | null>; stack: Array<Array<string | null>> };

const MAX_DEPTH = 4;
const UNPARSED = 'broad: command could not be read with certainty';

// ------------------------------------------------------------------ card

const SHELLS = /^(?:bash|sh|zsh|dash|ksh|mksh|fish)$/;

/*
 * ChatGPT's live card (2026-10-25) does not name the tool. It shows the connector, a localized
 * question and the shared data as "label: value" rows whose labels ChatGPT itself words and
 * translates ("Befehl: echo test"). Broad mode therefore needs one row it can positively read as
 * the command; a card without one (read_file, apply_patch, …) stays with the CEO.
 */
const COMMAND_WORD = /^(?:cmds?|commands?|exec_command|comandos?|befehle?|commandes?|команд[аыу]?|komut(?:lar)?|komutu)$/i;
const COMMAND_CJK = /コマンド|명령|命令|指令|lệnh/i;
const WORKDIR_LABEL = /workdir|cwd|working.?dir|director|diret[óo]rio|pasta|verzeichnis|r[ée]pertoire|каталог|директор|dizin|thư mục|ディレクトリ|디렉터리|目录|目錄/i;
const SHELL_LABEL = /^(?:shell|интерпретатор)$/i;

type BroadCard =
  | { tool: 'exec_command'; commands: string[]; workdir: string | null; shell: string | null; other: string[] }
  | { tool: string; fields: Map<string, string>; text: string };

const isCommandLabel = (label: string): boolean =>
  label.toLowerCase().split(/[\s_/–—-]+/).some(token => COMMAND_WORD.test(token)) || COMMAND_CJK.test(label);

function broadCard(lines: readonly string[]): BroadCard | null {
  let tool: string | null = null;
  const commands: string[] = [];
  const fields = new Map<string, string>();
  const other: string[] = [];
  let workdir: string | null = null;
  let shell: string | null = null;
  let commandRows = 0;
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    const toolLine = /^Tool:\s*([a-z][a-z0-9_.-]*)$/i.exec(text);
    if (toolLine && tool === null) { tool = toolLine[1]!.toLowerCase(); continue; }
    const row = /^([^:]{1,48}):\s+(.+)$/.exec(text);
    if (!row) { other.push(text); continue; }
    const label = row[1]!.trim();
    const value = row[2]!;
    fields.set(label.toLowerCase(), value);
    if (/^cmds$/i.test(label) || (isCommandLabel(label) && value.trim().startsWith('['))) {
      commandRows++;
      try {
        const list: unknown = JSON.parse(value);
        if (!Array.isArray(list) || !list.length || !list.every(item => typeof item === 'string')) return null;
        commands.push(...list as string[]);
      } catch { return null; }
    } else if (isCommandLabel(label)) { commandRows++; commands.push(value); }
    else if (WORKDIR_LABEL.test(label)) { if (workdir !== null) return null; workdir = value.trim(); }
    else if (SHELL_LABEL.test(label)) shell = value.trim();
    else other.push(value);
  }
  if (tool === 'read_file') return { tool, fields, text: lines.join('\n') };
  if (tool !== null && tool !== 'exec_command') return { tool, fields, text: lines.join('\n') };
  if (commandRows !== 1 || !commands.length) return null;
  return { tool: 'exec_command', commands, workdir, shell, other };
}

export type CooCoreCommand =
  | { kind: 'git-status' | 'git-rev-parse' | 'git-log' | 'git-diff' | 'typecheck' | 'vitest-focused'; summary: string; workdir: string | null }
  | { kind: 'read-file'; summary: 'read_file'; path: string }
  | { kind: 'read-files'; summary: 'read'; paths: string[] }
  | { kind: 'local-api-health'; summary: 'curl local API health' };

/** Reads a small set of actual Core cards. This is observation only: callers must still
 * validate roots/identity and use the existing approval owner; this function never executes. */
export function readCooCoreCommand(lines: readonly string[]): CooCoreCommand | null {
  if (!lines.length || lines.length >= 8 || lines.some(line => line.length >= 300)) return null;
  let tool: string | null = null;
  let command: string | null = null;
  let target: string | null = null;
  let targets: string[] | null = null;
  let workdir: string | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    const toolMatch = /^Tool:\s*([a-z][a-z0-9_.-]*)$/i.exec(line);
    if (toolMatch) { if (tool) return null; tool = toolMatch[1]!.toLowerCase(); continue; }
    const row = /^([^:]{1,48}):\s+(.+)$/.exec(line);
    if (!row) {
      // A second, unparsed command line cannot be hidden behind a recognized one.
      if (/^(?:Allow ChatGPT to use Chat Marks Core\?|Allow\?|Chat Marks Core \(marks\)|Permitir que o ChatGPT use Chat Marks Core \(marks\)\?|Os dados compartilhados incluem:)$/i.test(line)) continue;
      return null;
    }
    const label = row[1]!.trim().toLowerCase();
    const value = row[2]!.trim();
    if (['cmd', 'command', 'comando', 'exec_command', 'command_exec', 'commands'].includes(label)) { if (command !== null) return null; command = value; }
    else if (['path', 'file', 'caminho'].includes(label)) { if (target !== null) return null; target = value; }
    else if (label === 'paths') {
      if (targets !== null) return null;
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch { return null; }
      if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 8 ||
          !parsed.every(row => typeof row === 'string' && row.length >= 1 && row.length <= 4096)) return null;
      targets = parsed;
    }
    else if (/^(?:workdir|cwd|working directory|diretório de trabalho|diretorio de trabalho)$/i.test(label)) { if (workdir !== null) return null; workdir = value; }
    else if (/^(?:os dados compartilhados incluem|shared data includes)$/i.test(label)) continue;
    else if (label !== 'reason' && label !== 'motivo') return null;
  }
  if (tool === 'read' && targets !== null && target === null && command === null && workdir === null)
    return { kind: 'read-files', summary: 'read', paths: targets };
  if (tool === 'read_file' && target !== null && targets === null && command === null) {
    const targetPath = target;
    return targetPath ? { kind: 'read-file', summary: 'read_file', path: targetPath } : null;
  }
  if (tool !== null && tool !== 'exec_command' && tool !== 'command_exec' || !command) return null;
  const direct = literalApprovalCommand(command);
  if (!direct) return null;
  const words = direct.split(' ');
  const is = (...expected: string[]) => expected.length === words.length && expected.every((word, i) => word === words[i]);
  if (words[0] === 'git') {
    if (is('git', 'status', '--short', '--branch') || is('git', 'status', '--porcelain=v1') || is('git', 'status') || is('git', 'status', '--short')) return { kind: 'git-status', summary: 'git status', workdir };
    if (is('git', 'rev-parse', 'HEAD')) return { kind: 'git-rev-parse', summary: 'git rev-parse', workdir };
    if (words[1] === 'log' && words.slice(2).length >= 1 && words.length <= 5 && words.slice(2).every(word => /^-(?:[1-9][0-9]?|[1-9][0-9]?\d?)$/.test(word) || ['--oneline', '--decorate'].includes(word)) && words.slice(2).some(word => word === '--oneline')) return { kind: 'git-log', summary: 'git log', workdir };
    if (is('git', 'diff', '--stat') || is('git', 'diff', '--check') || is('git', 'diff', '--name-only')) return { kind: 'git-diff', summary: 'git diff', workdir };
  }
  if (is('npm', 'run', 'typecheck')) return { kind: 'typecheck', summary: 'npm run typecheck', workdir };
  if (words[0] === 'npx' && words[1] === 'vitest' && words[2] === 'run' && words.length === 4 &&
      /^test\/[a-zA-Z0-9._/-]+\.test\.ts$/.test(words[3]!) && !words[3]!.split('/').includes('..'))
    return { kind: 'vitest-focused', summary: 'Vitest focused', workdir };
  if (words[0] === 'curl' && words.length === 3 && ['-fsS', '-sS'].includes(words[1]!) &&
      /^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]{1,5}\/v1\/health$/.test(words[2]!))
    return { kind: 'local-api-health', summary: 'curl local API health' };
  return null;
}

/**
 * Words on the card that are not the command (the connector, the question, a justification):
 * never executed, but read for the same maximum-risk words so a mislabelled row cannot slip past.
 */
function looseText(text: string): Verdict {
  if (SQL_DISASTER.test(text) || FORK_BOMB.test(text) || /(?:^|\s)--(?:force|hard)\b/.test(text))
    return { kind: 'disaster', reason: 'broad: maximum risk named on the card' };
  const tokens = text.split(/[\s"'`()[\]{},;|&<>]+/).filter(Boolean);
  if (tokens.some(token => DISASTER_PROGRAMS.test(token))) return { kind: 'disaster', reason: 'broad: maximum risk named on the card' };
  if (tokens.some(secretWord)) return { kind: 'secret', reason: 'broad: reads a secret' };
  return null;
}

// ----------------------------------------------------------------- lexer

/** A POSIX-shell reading of one command line: words, redirections, separators and subshell scopes. */
function lexShell(source: string): Segment[] | null {
  const segments: Segment[] = [];
  const fresh = (piped: boolean): Segment => ({ words: [], redirects: [], piped, stdin: piped });
  let current = fresh(false);
  let word: string | null = null;
  let dynamic = false;
  let pending: { write: boolean } | null = null;
  let depth = 0;
  const endWord = () => {
    if (word === null) return;
    const item = { text: word, dynamic };
    if (pending) { current.redirects.push({ write: pending.write, target: item }); if (!pending.write) current.stdin = true; pending = null; }
    else current.words.push(item);
    word = null; dynamic = false;
  };
  const endSegment = (piped = false): boolean => {
    endWord();
    if (pending) return false;
    if (current.words.length || current.redirects.length) segments.push(current);
    current = fresh(piped);
    return true;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === ' ' || c === '\t') { endWord(); continue; }
    if (c === '\n') { if (!endSegment()) return null; continue; }
    if (c === '\\') { if (next === undefined) return null; if (next !== '\n') word = (word ?? '') + next; i++; continue; }
    if (c === "'") {
      const end = source.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? '') + source.slice(i + 1, end); i = end; continue;
    }
    if (c === '"') {
      let text = '';
      let j = i + 1;
      for (; j < source.length && source[j] !== '"'; j++) {
        const d = source[j]!;
        if (d === '`') return null;
        if (d === '\\' && j + 1 < source.length) {
          const e = source[j + 1]!;
          if ('$`"\\\n'.includes(e)) { text += e === '\n' ? '' : e; j++; continue; }
          text += d; continue;
        }
        if (d === '$') {
          if (source[j + 1] === '(') return null;
          if (/[A-Za-z_{@*#?!$0-9-]/.test(source[j + 1] ?? '')) dynamic = true;
        }
        text += d;
      }
      if (j >= source.length) return null;
      word = (word ?? '') + text; i = j; continue;
    }
    if (c === '`') return null;
    if (c === '$') {
      if (next === '(' || next === "'" || next === '"') return null;
      if (next !== undefined && /[A-Za-z_{@*#?!$0-9-]/.test(next)) dynamic = true;
      word = (word ?? '') + c; continue;
    }
    if (c === '#' && word === null) break;
    if (c === '>' || c === '<') {
      // A word of digits glued to the operator is a file descriptor, not an operand.
      if (word !== null && /^[0-9]+$/.test(word) && !dynamic) word = null;
      endWord();
      if (pending) return null;
      if (next === '(') return null;
      if (c === '<' && next === '<') {
        if (source[i + 2] === '<') { pending = { write: false }; i += 2; continue; }
        return null;
      }
      let j = i + 1;
      if (c === '>' && (next === '>' || next === '|')) j++;
      if (c === '<' && next === '>') j++;
      if (source[j] === '&') {
        const fd = /^(?:[0-9]+|-)/.exec(source.slice(j + 1));
        if (fd) { i = j + fd[0].length; continue; }
        if (c === '<') return null;
        j++;
      }
      pending = { write: c === '>' || next === '>' };
      i = j - 1; continue;
    }
    if (c === '&') {
      if (next === '&') { if (!endSegment()) return null; i++; continue; }
      if (next === '>') {
        endWord(); if (pending) return null;
        pending = { write: true }; i += source[i + 2] === '>' ? 2 : 1; continue;
      }
      if (!endSegment()) return null; continue;
    }
    if (c === '|') {
      if (next === '|') { if (!endSegment()) return null; i++; continue; }
      if (next === '&') i++;
      if (!endSegment(true)) return null; continue;
    }
    if (c === ';') { if (!endSegment()) return null; continue; }
    if (c === '(' || c === ')') {
      // `name()` defines a function, which hides what later runs under that name.
      if (c === '(' && word !== null) return null;
      if (!endSegment()) return null;
      if (c === ')' && --depth < 0) return null;
      if (c === '(') depth++;
      // A subshell's `cd` ends with it: the analyzer saves and restores the directory here.
      segments.push({ ...fresh(false), scope: c === '(' ? 'open' : 'close' });
      continue;
    }
    word = (word ?? '') + c;
  }
  if (!endSegment() || depth !== 0) return null;
  return segments;
}

// ------------------------------------------------------------------ paths

const DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty']);
const MAX_CWDS = 8;

/**
 * Every directory a word may name. A relative word is resolved against every directory the shell
 * may be in (see State); null stands for a place that cannot be determined.
 */
function resolveAll(word: Word, state: State, ctx: CooBroadContext): Array<string | null> {
  let text = word.text;
  if (word.dynamic) {
    const home = /^(?:\$HOME|\$\{HOME\})(\/.*)?$/.exec(text);
    if (!home || (home[1] ?? '').includes('$')) return [null];
    text = ctx.home + (home[1] ?? '');
  }
  if (text === '~' || text.startsWith('~/')) text = ctx.home + text.slice(1);
  else if (text.startsWith('~')) return [null];
  if (path.posix.isAbsolute(text)) return [path.posix.resolve(text)];
  return state.cwds.map(cwd => cwd === null ? null : path.posix.resolve(cwd, text));
}

const within = (child: string, parent: string): boolean => {
  const relative = path.posix.relative(parent, child);
  return !!relative && !relative.startsWith('..') && !path.posix.isAbsolute(relative);
};
const sameOrWithin = (child: string, parent: string): boolean => child === parent || within(child, parent);

function writable(target: string | null, ctx: CooBroadContext, directory: boolean): boolean {
  if (target === null) return false;
  if (DEVICES.has(target) || /^\/dev\/fd\/[0-9]+$/.test(target)) return true;
  if (within(target, '/tmp') || within(target, '/var/tmp')) return true;
  if (!ctx.workspace) return false;
  const root = path.posix.resolve(ctx.workspace);
  return directory ? sameOrWithin(target, root) : within(target, root);
}

/** A file the agent may overwrite, move or create: strictly inside the workspace or a temp dir, from every possible cwd. */
function mayWrite(word: Word, state: State, ctx: CooBroadContext): boolean {
  if (word.text === '-') return true;
  return resolveAll(word, state, ctx).every(target => writable(target, ctx, false));
}

/** A directory the agent may write into: the workspace itself, inside it, or a temp dir. */
function mayWriteDir(word: Word, state: State, ctx: CooBroadContext): boolean {
  return resolveAll(word, state, ctx).every(target => writable(target, ctx, true));
}

/** Writing into the current directory, wherever the shell may be. */
const cwdWritable = (state: State, ctx: CooBroadContext): boolean => mayWriteDir({ text: '.', dynamic: false }, state, ctx);

/** `/`, a top-level directory, a home directory or an ancestor of home: never changed recursively. */
function criticalRoot(word: Word, state: State, ctx: CooBroadContext): boolean {
  const home = path.posix.resolve(ctx.home);
  return resolveAll(word, state, ctx).some(target => target === null || target === '/' || path.posix.dirname(target) === '/' ||
    sameOrWithin(home, target) || /^\/home\/[^/]+$/.test(target));
}

/** The workspace itself or one of its ancestors. */
function holdsWorkspace(word: Word, state: State, ctx: CooBroadContext): boolean {
  if (!ctx.workspace) return true;
  const root = path.posix.resolve(ctx.workspace);
  return resolveAll(word, state, ctx).some(target => target === null || sameOrWithin(root, target));
}

/** Home, or a directory that contains it: copying or searching it reaches every secret. */
function coversHome(word: Word, state: State, ctx: CooBroadContext): boolean {
  const home = path.posix.resolve(ctx.home);
  return resolveAll(word, state, ctx).some(target => target === null || sameOrWithin(home, target));
}

function changeDirectory(state: State, targets: Array<string | null>): void {
  // A `cd` may fail, run in a pipeline's subshell or be skipped by && / ||: the old directory stays possible.
  const next = [...new Set([...state.cwds, ...targets])];
  state.cwds = next.length > MAX_CWDS ? [null] : next;
}

// --------------------------------------------------------------- secrets

const SECRET_PART = /^(?:\.git-credentials|\.pgpass|\.gnupg|\.password-store|\.kube|\.vault-token|\.docker|keyrings?|\.azure|\.terraformrc|\.terraform\.d|\.[a-z0-9_]*_?history|\.history)$/i;
const SECRET_PATH = /(?:^|\/)\.config\/(?:gh|gcloud|hub|op|rclone|github-copilot|doctl|configstore)(?:\/|$)|(?:^|\/)proc\/[^/]+\/environ$/i;
const SECRET_SAMPLES = ['.env', '.env.local', '.ssh', '.aws', '.npmrc', '.netrc', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'credentials',
  'credentials.json', 'server.pem', 'private.key', '.git-credentials', '.pgpass', '.gnupg', '.password-store', '.kube', '.docker',
  '.azure', '.bash_history', '.zsh_history', 'environ', '.vault-token'];

function globToRegExp(glob: string): RegExp | null {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') source += '.*';
    else if (c === '?') source += '.';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end < 0) return null;
      source += `[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`; i = end;
    } else source += c.replace(/[.+^${}()|\\\]]/g, '\\$&');
  }
  try { return new RegExp(`^${source}$`, 'i'); } catch { return null; }
}

/** A glob with some literal part that could expand to a secret's name (`~/.ss*` / `id*`). */
function secretGlob(text: string): boolean {
  if (!/[*?[]/.test(text)) return false;
  return text.split('/').some(component => {
    if (!/[*?[]/.test(component) || /^[*?]+$/.test(component)) return false;
    const pattern = globToRegExp(component);
    return !pattern || SECRET_SAMPLES.some(sample => pattern.test(sample));
  });
}

function secretWord(text: string): boolean {
  if (SECRET_PATH.test(text) || secretGlob(text)) return true;
  return text.split(/[=:,]/).some(part => part && (sensitiveReadPath(part) ||
    part.split(/[\\/]/).some(component => SECRET_PART.test(component))));
}

/** A variable whose value is a credential by name: GITHUB_TOKEN, DB_PASSWORD, AWS_SECRET_ACCESS_KEY, … */
const secretVariable = (name: string): boolean =>
  !/^(?:OLD)?PWD$/.test(name) && /TOKEN|SECRET|KEY|PASS|PWD|CREDENTIAL|AUTH/i.test(name);

function expandsSecret(word: Word): boolean {
  if (!word.dynamic) return false;
  if (/\$\{!/.test(word.text)) return true;
  return [...word.text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].some(match => secretVariable(match[1]!));
}

// --------------------------------------------------------------- programs

const DISASTER_PROGRAMS = /^(?:rm|rmdir|unlink|shred|srm|wipe|truncate|dd|mkfs(?:\..+)?|mke2fs|mkswap|wipefs|fdisk|sfdisk|gdisk|cfdisk|parted|blkdiscard|kill|killall|killall5|pkill|xkill|fuser|shutdown|reboot|poweroff|halt|telinit|rimraf|trash|trash-put|trash-empty|chattr|swapoff|umount|pm-suspend|pm-hibernate|rtcwake|lvremove|vgremove|pvremove)$/;
const INFRA_CLIS = /^(?:docker|podman|nerdctl|kubectl|oc|helm|terraform|tofu|pulumi|aws|gcloud|gsutil|az|gh|glab|vault|redis-cli|mongo|mongosh|virsh|lxc|incus|multipass|vagrant|minikube|kind|k3d|heroku|flyctl|fly|vercel|netlify|firebase|supabase|wrangler|doctl|hcloud|s3cmd|rclone|zfs|zpool)$/;
const DESTROY_VERBS = /^(?:rm|rmi|rb|delete|destroy|purge|prune|drop|wipe|erase|nuke|flushall|flushdb|drain|cordon)$/i;
const SQL_DISASTER = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|VIEW|INDEX|USER|ROLE|KEYSPACE|COLLECTION)|DELETE\s+FROM|FLUSHALL|FLUSHDB|dropDatabase)\b|\bTRUNCATE\s+(?:TABLE\s+)?[A-Za-z_"`[]/i;
const FORK_BOMB = /[^\s;&|(){}]+\s*\(\s*\)\s*\{/;
const INLINE_CODE_RISK = /\b(?:rm|rmSync|rmdir|rmdirSync|rmtree|unlink|unlinkSync|remove|removedirs|truncate|truncateSync|shutil|subprocess|system|popen|spawn|spawnSync|exec|execSync|execFile|execFileSync|execv|execvp|child_process|fork|kill|eval|Function|__import__|writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|chmod|chown|rename|renameSync|DROP|DELETE|TRUNCATE)\b|open\s*\([^)]*,\s*['"][wax+]/;
/** Variables that make an ordinary program run another command or load foreign code. */
const DANGEROUS_ENV = /^(?:GIT_PAGER|PAGER|MANPAGER|GIT_SSH_COMMAND|GIT_SSH|GIT_EDITOR|GIT_SEQUENCE_EDITOR|EDITOR|VISUAL|GIT_EXTERNAL_DIFF|GIT_ASKPASS|SSH_ASKPASS|GIT_CONFIG_[A-Z0-9_]*|GIT_DIR|GIT_WORK_TREE|GIT_EXEC_PATH|LD_[A-Z_]+|DYLD_[A-Z_]+|BASH_ENV|ENV|PATH|PROMPT_COMMAND|IFS|SHELLOPTS|BASHOPTS|NODE_OPTIONS|NODE_PATH|PYTHONSTARTUP|PYTHONPATH|PERL5OPT|PERL5LIB|RUBYOPT|LESSOPEN|BROWSER|npm_config_[A-Za-z_]*|NPM_CONFIG_[A-Z_]*)$/;
const UNCHECKED_INTERPRETERS = /^(?:lua|luajit|tclsh|wish|Rscript|R|julia|pwsh|powershell|irb|guile|sbcl|clisp|ghc|ghci|runghc|erl|escript|elixir|iex|scala|groovy|kotlin|kotlinc|jshell|expect|swift|php[0-9.]*|osascript|awk|gawk|mawk|nawk)$/;
const PACKAGE_REMOVE = /^(?:remove|purge|uninstall|autoremove|erase|rm|un|r|del|delete|unlink|prune)$/;
const PACKAGE_MANAGERS = /^(?:apt|apt-get|aptitude|dnf|yum|zypper|snap|flatpak|brew|port|apk|pkg|emerge|nix-env|pip[0-9.]*|pipx|uv|conda|mamba|gem|cargo|npm|pnpm|yarn|bun)$/;
const DB_CLIENTS = /^(?:psql|mysql|mariadb|sqlite3?|mongo|mongosh|redis-cli|cqlsh|clickhouse-client|duckdb)$/;

const optionCluster = (word: string, letter: string): boolean => /^-[A-Za-z]+$/.test(word) && word.includes(letter);
const disaster = (what: string): Verdict => ({ kind: 'disaster', reason: `broad: maximum risk (${what})` });
const hidden = (what: string): Verdict => ({ kind: 'dynamic', reason: `broad: ${what}` });
const SECRET_VERDICT: Verdict = { kind: 'secret', reason: 'broad: reads a secret' };

/**
 * The values given to some options: long names (`--output x`, `--output=x`, also single-dash
 * names like `-out`) and short letters, including a letter inside a cluster (`-bt dir`, `-sSLo f`)
 * or glued to its value (`-o7z`).
 */
function optionValues(args: readonly Word[], short: string, long: readonly string[]): Word[] {
  const out: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const { text, dynamic } = args[i]!;
    if (text === '--') break;
    const name = long.find(item => text === item || text.startsWith(`${item}=`));
    if (name) {
      if (text === name) { if (args[i + 1]) out.push(args[i + 1]!); i++; }
      else out.push({ text: text.slice(name.length + 1), dynamic });
      continue;
    }
    if (!short || !/^-[A-Za-z0-9]/.test(text)) continue;
    const body = text.slice(1);
    const at = [...body].findIndex(letter => short.includes(letter));
    if (at < 0) continue;
    const rest = body.slice(at + 1);
    if (rest) out.push({ text: rest, dynamic });
    else if (args[i + 1]) { out.push(args[i + 1]!); i++; }
  }
  return out;
}

/** Non-option words, skipping the values of the given short letters and long names. */
function operands(args: readonly Word[], short = '', long: readonly string[] = []): Word[] {
  const out: Word[] = [];
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const { text } = args[i]!;
    if (options && text === '--') { options = false; continue; }
    if (options && text.startsWith('-') && text !== '-') {
      if (long.includes(text)) i++;
      else if (!text.startsWith('--') && short && short.includes(text.at(-1)!) && /^-[A-Za-z0-9]+$/.test(text)) i++;
      continue;
    }
    out.push(args[i]!);
  }
  return out;
}

function scanInlineCode(code: string): Verdict {
  if (INLINE_CODE_RISK.test(code)) return disaster('inline code can delete, run or overwrite');
  if (code.split(/[\s'"`();]+/).some(secretWord)) return SECRET_VERDICT;
  return null;
}

/** Shells, interpreters and package runners that read the command text from an option. */
type Unwrapped = { words: Word[]; resetCwd?: boolean } | { shellText: Word; resetCwd?: boolean } | { verdict: Verdict };

function skipOptions(words: readonly Word[], withValue: ReadonlySet<string>, start = 1): number {
  let i = start;
  while (i < words.length && words[i]!.text.startsWith('-') && words[i]!.text !== '-') {
    if (words[i]!.text === '--') return i + 1;
    if (withValue.has(words[i]!.text)) i++;
    i++;
  }
  return i;
}

function assignment(text: string): { name: string; value: string } | null {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s.exec(text);
  return match ? { name: match[1]!, value: match[2]! } : null;
}

/** `VAR=value` before a command or in env/export: hidden commands, foreign code or a secret. */
const SAFE_NODE_OPTION = /^--(?:max-old-space-size|max-semi-space-size|stack-size|enable-source-maps|no-warnings|trace-warnings|unhandled-rejections|no-deprecation|trace-deprecation)(?:=[\w.-]+)?$/;

function checkAssignment(word: Word): Verdict {
  const set = assignment(word.text);
  if (!set) return null;
  // NODE_OPTIONS=--max-old-space-size=8192 is the house rule for big suites; --require is not.
  const harmlessNode = set.name === 'NODE_OPTIONS' && !word.dynamic && set.value.trim().split(/\s+/).every(option => SAFE_NODE_OPTION.test(option));
  if (DANGEROUS_ENV.test(set.name) && !harmlessNode) return hidden('an environment variable can run a hidden command');
  if (secretWord(set.value)) return SECRET_VERDICT;
  return null;
}

/** Package runners: `npx`, `npm exec|x`, `pnpm exec|dlx`, `yarn exec|dlx`, `bun x`, `bunx`, `pnpx`. */
function unwrapRunner(words: readonly Word[], start: number): Unwrapped {
  const rest = words.slice(start);
  const shellMode = rest.findIndex(word => ['-c', '--call', '--shell-mode'].includes(word.text));
  if (shellMode >= 0) {
    const text = rest.slice(shellMode + 1).filter(word => !/^-/.test(word.text) && !['exec', 'x', 'dlx'].includes(word.text));
    if (!text.length) return { verdict: hidden('runner command text is missing') };
    return { shellText: { text: text.map(word => word.text).join(' '), dynamic: text.some(word => word.dynamic) } };
  }
  return { words: words.slice(skipOptions(words, new Set(['-p', '--package', '-w', '--workspace', '--filter', '-F']), start)) };
}

function unwrap(words: readonly Word[], state: State, ctx: CooBroadContext): Unwrapped | 'none' {
  const name = path.posix.basename(words[0]!.text);
  const second = words[1]?.text;
  switch (name) {
    case 'sudo': case 'doas': {
      const chdir = words.some(word => word.text === '-D' || word.text.startsWith('--chdir'));
      return { words: words.slice(skipOptions(words, new Set(['-u', '-g', '-p', '-C', '-h', '-r', '-t', '-U', '-D', '-R', '-T']))), resetCwd: chdir };
    }
    case 'pkexec': return { words: words.slice(skipOptions(words, new Set(['--user']))) };
    case 'nohup': case 'builtin': case 'busybox': case 'corepack': return { words: words.slice(1) };
    case 'setsid': return { words: words.slice(skipOptions(words, new Set())) };
    case 'nice': return { words: words.slice(skipOptions(words, new Set(['-n', '--adjustment']))) };
    case 'ionice': return { words: words.slice(skipOptions(words, new Set(['-c', '-n', '-p', '-P', '-u']))) };
    case 'stdbuf': return { words: words.slice(skipOptions(words, new Set(['-i', '-o', '-e']))) };
    case 'time': return { words: words.slice(skipOptions(words, new Set(['-f', '-o']))) };
    case 'exec': return { words: words.slice(skipOptions(words, new Set(['-a']))) };
    case 'firejail': return { words: words.slice(skipOptions(words, new Set())), resetCwd: true };
    case 'chroot': {
      const i = skipOptions(words, new Set(['--userspec', '--groups']));
      return { words: words.slice(i + 1), resetCwd: true };
    }
    case 'unshare': return { words: words.slice(skipOptions(words, new Set(['-S', '-G', '-R', '-w', '--setuid', '--setgid', '--root', '--wd']))), resetCwd: true };
    case 'nsenter': return { words: words.slice(skipOptions(words, new Set(['-t', '--target', '-S', '-G', '--setuid', '--setgid']))), resetCwd: true };
    case 'strace': case 'ltrace': {
      const output = optionValues(words.slice(1), 'o', ['--output']);
      if (output.some(word => !mayWrite(word, state, ctx))) return { verdict: disaster('trace output outside the workspace') };
      return { words: words.slice(skipOptions(words, new Set(['-o', '-e', '-p', '-s', '-u', '-E', '-a', '-b', '-I', '-O', '-P', '-S', '-X', '-U', '--output']))) };
    }
    case 'parallel': {
      const i = skipOptions(words, new Set(['-j', '--jobs', '-N', '-n', '-L', '-S', '--sshlogin', '--env', '-I', '--colsep', '-d', '--delimiter', '-a', '--arg-file']));
      if (words.some(word => /^(?:-S|--sshlogin|--sshloginfile|--slf)/.test(word.text))) return { verdict: hidden('parallel runs on another host') };
      const end = words.findIndex((word, index) => index >= i && /^:::+$/.test(word.text));
      const command = words.slice(i, end < 0 ? undefined : end);
      if (!command.length) return { verdict: hidden('parallel reads its commands from input') };
      return { words: command };
    }
    case 'runuser': {
      const c = words.findIndex(word => word.text === '-c' || word.text === '--command');
      if (c >= 0) return words[c + 1] ? { shellText: words[c + 1]!, resetCwd: true } : { verdict: hidden('wrapped command text is missing') };
      return { words: words.slice(skipOptions(words, new Set(['-u', '--user', '-g', '--group', '-G', '--supp-group', '-s', '--shell', '-w']))) };
    }
    case 'command': {
      if (words.slice(1).some(word => word.text === '-v' || word.text === '-V')) return { words: [] };
      return { words: words.slice(skipOptions(words, new Set())) };
    }
    case 'timeout': {
      const i = skipOptions(words, new Set(['-s', '-k', '--signal', '--kill-after']));
      return { words: words.slice(i + 1) };
    }
    case 'env': {
      let i = 1;
      let chdir = false;
      for (; i < words.length; i++) {
        const text = words[i]!.text;
        if (text === '-S' || text.startsWith('--split-string')) return { verdict: hidden('env -S hides the command') };
        if (text === '-C' || text === '--chdir') { chdir = true; i++; continue; }
        if (text === '-u' || text === '--unset') { i++; continue; }
        if (text.startsWith('-')) continue;
        if (assignment(text)) { const verdict = checkAssignment(words[i]!); if (verdict) return { verdict }; continue; }
        break;
      }
      // `env` alone prints every variable, tokens included.
      if (i >= words.length) return { verdict: SECRET_VERDICT };
      return { words: words.slice(i), resetCwd: chdir };
    }
    case 'xargs':
      return { words: words.slice(skipOptions(words, new Set(['-I', '-i', '-n', '-P', '-d', '-E', '-e', '-L', '-l', '-s', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file']))) };
    case 'flock': {
      const i = skipOptions(words, new Set(['-w', '--timeout', '-E', '--conflict-exit-code']));
      const after = words.slice(i + 1);
      if (after[0]?.text === '-c' || after[0]?.text === '--command') return after[1] ? { shellText: after[1] } : { verdict: hidden('wrapped command text is missing') };
      return { words: after };
    }
    case 'watch': {
      const rest = words.slice(skipOptions(words, new Set(['-n', '--interval', '-d'])));
      if (!rest.length) return { words: [] };
      return { shellText: { text: rest.map(word => word.text).join(' '), dynamic: rest.some(word => word.dynamic) } };
    }
    case 'npx': case 'bunx': case 'pnpx': return unwrapRunner(words, 1);
    case 'npm': return second === 'exec' || second === 'x' ? unwrapRunner(words, 2) : 'none';
    case 'pnpm': case 'yarn': return second === 'dlx' || second === 'exec' ? unwrapRunner(words, 2) : 'none';
    case 'bun': return second === 'x' ? unwrapRunner(words, 2) : 'none';
    case 'su': {
      let command: Word | null = null;
      let login = false;
      for (let i = 1; i < words.length; i++) {
        const text = words[i]!.text;
        if (text === '-c' || text === '--command') { command = words[++i] ?? null; if (!command) return { verdict: hidden('wrapped command text is missing') }; continue; }
        if (text.startsWith('--command=')) { command = { text: text.slice(10), dynamic: words[i]!.dynamic }; continue; }
        if (text === '-' || text === '-l' || text === '--login') { login = true; continue; }
        if (text === '-s' || text === '--shell' || text === '-g' || text === '-G' || text === '--group') { i++; continue; }
      }
      return command ? { shellText: command, resetCwd: login } : { words: [] };
    }
    default: return 'none';
  }
}

/**
 * [program, inline-code flag whose code is the next word, the same flag glued to its code or
 * given with `=`]. Only the separated form is read; a glued `-e"…"`, `-c"…"` or `--eval=…` is
 * code the scanner would not see in full, so it goes to the CEO.
 */
const SCANNED_INTERPRETERS: Array<[RegExp, RegExp, RegExp?]> = [
  [/^python[0-9.]*$/, /^-[A-Za-z]*c$/, /^-[A-Za-z]*c./],
  [/^(?:node|nodejs)$/, /^(?:-e|--eval|-p|--print|-pe|eval)$/, /^(?:--(?:eval|print)=|-[A-Za-z]*[ep].)/],
  [/^(?:bun|deno)$/, /^(?:-e|--eval|-p|--print|-pe|eval)$/],
  [/^perl[0-9.]*$/, /^-[A-Za-z]*[eE]$/],
  [/^ruby[0-9.]*$/, /^-[A-Za-z]*e$/]
];

function analyzeGit(args: Word[], state: State, ctx: CooBroadContext): Verdict {
  const texts = args.map(word => word.text);
  let gitState: State = state;
  let i = 0;
  for (; i < texts.length; i++) {
    const arg = texts[i]!;
    if (arg === '-C') {
      const dir = args[++i];
      gitState = { cwds: dir ? [...new Set(resolveAll(dir, gitState, ctx))] : [null], stack: [] };
      continue;
    }
    if (arg === '--git-dir' || arg === '--work-tree' || arg === '--namespace') { i++; continue; }
    if (arg.startsWith('-c')) {
      // `-c name=value` and the glued `-cname=value` set the same configuration.
      const setting = arg === '-c' ? texts[++i] ?? '' : arg.slice(2);
      if (/^(?:alias\.|core\.(?:sshcommand|pager|editor|fsmonitor|hookspath|gitproxy|askpass)\b|.*\.(?:command|cmd|helper|driver|textconv|program|clean|smudge|process)\b)/i.test(setting))
        return hidden('git -c may run a hidden command');
      continue;
    }
    if (arg.startsWith('--exec-path') || arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=')) continue;
    if (arg.startsWith('-')) continue;
    break;
  }
  const sub = texts[i] ?? '';
  const restWords = args.slice(i + 1);
  const rest = texts.slice(i + 1);
  const has = (...flags: string[]) => rest.some(arg => flags.includes(arg));
  const cluster = (letter: string) => rest.some(arg => optionCluster(arg, letter));
  const git = (what: string) => disaster(`git ${what}`);
  switch (sub) {
    case 'clean': return has('-n', '--dry-run') ? null : git('clean');
    case 'reset': return has('--hard', '--merge') ? git('reset --hard') : null;
    case 'checkout': {
      const dash = rest.indexOf('--');
      if ((dash >= 0 && dash < rest.length - 1) || has('.', '-f', '--force', '--ours', '--theirs', '-B', '-p', '--patch') || cluster('f'))
        return git('checkout over uncommitted work');
      return null;
    }
    case 'restore':
      return (has('--staged', '-S') && !has('--worktree', '-W')) ? null : git('restore over uncommitted work');
    case 'switch':
      return has('--discard-changes', '-f', '--force', '-C', '--force-create') ? git('switch --discard-changes') : null;
    case 'push':
      if (rest.some(arg => /^--force(?:-with-lease|-if-includes)?(?:=|$)/.test(arg)) || has('--mirror', '--delete', '--prune') ||
          cluster('f') || cluster('d') || rest.some(arg => /^[+:]/.test(arg)))
        return git('push --force/--delete');
      return null;
    case 'branch':
      return has('-D', '-M', '-C', '-f', '--force') || cluster('D') || cluster('M') || (has('-d', '--delete') && cluster('f'))
        ? git('branch -D') : null;
    case 'stash': return rest[0] === 'drop' || rest[0] === 'clear' ? git('stash drop/clear') : null;
    case 'worktree': return rest[0] === 'remove' && (has('-f', '--force') || cluster('f')) ? git('worktree remove --force') : null;
    case 'reflog': return rest[0] === 'expire' || rest[0] === 'delete' ? git('reflog expire') : null;
    case 'gc': return rest.some(arg => arg.startsWith('--prune')) ? git('gc --prune') : null;
    case 'prune': case 'filter-branch': case 'filter-repo': return git(sub);
    case 'update-ref': return has('-d', '--delete') ? git('update-ref -d') : null;
    case 'tag': return has('-d', '--delete') ? git('tag -d') : null;
    case 'rm': return has('-f', '--force') || cluster('f') ? git('rm --force') : null;
    case 'submodule': return rest.includes('deinit') && (has('-f', '--force') || cluster('f')) ? git('submodule deinit --force') : null;
    case 'lfs': return rest[0] === 'prune' ? git('lfs prune') : null;
    case 'remote': return rest[0] === 'remove' || rest[0] === 'rm' ? git('remote remove') : null;
    case 'credential': case 'credential-store': case 'credential-cache': return SECRET_VERDICT;
    case 'config':
      // A stored alias, hook path, pager, filter or credential helper runs later, out of sight.
      return rest.some(arg => /^(?:alias\.|core\.|include\.|includeif\.|credential|filter\.|diff\..*\.(?:textconv|command)|merge\..*\.driver|sequence\.editor|gpg\.(?:.*\.)?program|pager\.|url\..*insteadof|.*hook)/i.test(arg))
        ? hidden('git config can store a hidden command') : null;
    case 'archive': {
      const output = optionValues(restWords, 'o', ['--output']);
      return output.some(word => !mayWrite(word, gitState, ctx)) ? git('archive outside the workspace') : null;
    }
    default: return null;
  }
}

/** A lock-out mode: the owner loses read or write (000, 0444, a-w, -r, u=x, …). */
function lockoutMode(mode: string): boolean {
  if (/^[0-7]{3,4}$/.test(mode)) return !/[2367]/.test(mode.at(-3)!) || /^[0-3]$/.test(mode.at(-3)!);
  return mode.split(',').some(clause => {
    const match = /^([ugoa]*)([-=+])([rwxXst]*)$/.exec(clause);
    if (!match) return false;
    const [, who, op, perms] = match;
    const owner = !who || /[ua]/.test(who!);
    if (!owner) return false;
    if (op === '-') return /[rw]/.test(perms!);
    if (op === '=') return !/w/.test(perms!) || !/r/.test(perms!);
    return false;
  });
}

function analyzePermissions(name: string, args: Word[], state: State, ctx: CooBroadContext): Verdict {
  const texts = args.map(word => word.text);
  const recursive = texts.some(text => text === '--recursive' || optionCluster(text, 'R'));
  if (name === 'setfacl') {
    if (recursive) return disaster('setfacl -R');
    return operands(args, 'mMxX', ['--modify', '--set', '--remove', '--set-file', '--modify-file', '--remove-file'])
      .some(word => criticalRoot(word, state, ctx)) ? disaster('setfacl on / or home') : null;
  }
  if ((name === 'chown' || name === 'chgrp') && recursive) return disaster(`${name} -R`);
  // chmod accepts `-w` as a mode, so a mode-shaped option counts as the mode.
  const modeWords = texts.filter(text => /^[0-7]{3,4}$/.test(text) || /^[ugoa]*[-+=][rwxXst]*(?:,[ugoa]*[-+=][rwxXst]*)*$/.test(text));
  if (name === 'chmod' && modeWords.some(lockoutMode)) return disaster('chmod removes read or write');
  const targets = operands(args).filter(word => !modeWords.includes(word.text)).slice(name === 'chmod' ? 0 : 1);
  if (targets.some(word => resolveAll(word, state, ctx).some(target => target === '/')) ||
      (recursive && targets.some(word => criticalRoot(word, state, ctx) || holdsWorkspace(word, state, ctx))))
    return disaster(`${name} -R on /, home or the workspace`);
  return null;
}

/** Copies, archives and downloads: every place they write must be inside the workspace. */
function analyzeWrites(name: string, args: Word[], state: State, ctx: CooBroadContext): Verdict | undefined {
  const texts = args.map(word => word.text);
  const outside = (what: string, words: Word[], directory = false) =>
    words.some(word => !(directory ? mayWriteDir : mayWrite)(word, state, ctx)) ? disaster(`${what} outside the workspace`) : null;
  const leaksHome = (words: Word[]) => words.some(word => coversHome(word, state, ctx)) ? SECRET_VERDICT : null;
  switch (name) {
    case 'cp': case 'mv': case 'install': case 'ln': {
      const valueShort = name === 'install' ? 'tSmogC' : 'tS';
      const targetDir = optionValues(args, 't', ['--target-directory']);
      const files = operands(args, valueShort, ['--target-directory', '--suffix', '--mode', '--owner', '--group']);
      if (name === 'cp' && texts.some(text => text === '--recursive' || text === '--archive' || optionCluster(text, 'r') || optionCluster(text, 'R') || optionCluster(text, 'a'))) {
        const verdict = leaksHome(targetDir.length ? files : files.slice(0, -1));
        if (verdict) return verdict;
      }
      if (targetDir.length) return outside(name, targetDir, true) ?? (name === 'mv' ? outside('mv', files) : null);
      if (!files.length) return null;
      const destination = files.at(-1)!;
      if (!mayWriteDir(destination, state, ctx)) return disaster(`${name} onto a path outside the workspace`);
      return name === 'mv' ? outside('mv', files.slice(0, -1)) : null;
    }
    case 'tee': return outside('tee', operands(args));
    case 'sed': {
      const scripts = optionValues(args, 'e', ['--expression']);
      const files = operands(args, 'efl', ['--expression', '--file', '--line-length']);
      if (!scripts.length && files.length) scripts.push(files.shift()!);
      if (texts.some(text => text === '-f' || text.startsWith('--file')) ||
          scripts.some(script => /\/[A-Za-z0-9]*[ew][A-Za-z0-9]*(?:\s|;|}|$)|(?:^|[;{}])\s*[0-9$,/^]*\s*[eEwWrR](?:\s|$)/.test(script.text)))
        return hidden('sed can run or write files from its script');
      if (!texts.some(text => /^-[A-Za-z]*i/.test(text) || text.startsWith('--in-place'))) return null;
      return outside('sed -i', files);
    }
    case 'tar': case 'bsdtar': {
      const normalized = args.length && /^[A-Za-z]+$/.test(args[0]!.text) ? [{ ...args[0]!, text: `-${args[0]!.text}` }, ...args.slice(1)] : args;
      const flags = normalized.map(word => word.text);
      if (flags.some(text => text === '--remove-files')) return disaster('tar --remove-files');
      if (flags.some(text => text === '-P' || text === '--absolute-names' || optionCluster(text, 'P'))) return disaster('tar with absolute paths');
      const create = flags.some(text => ['--create', '--append', '--update'].includes(text) || (/^-[A-Za-z]+$/.test(text) && /[cru]/.test(text)));
      const directories = optionValues(normalized, 'C', ['--directory']);
      const archives = optionValues(normalized, 'f', ['--file']);
      if (create) {
        const verdict = leaksHome([...directories, ...operands(normalized, 'fCbTXVgLK', ['--file', '--directory', '--exclude', '--files-from'])]);
        return verdict ?? outside('tar archive', archives);
      }
      if (directories.length) return outside('tar extraction', directories, true);
      return flags.some(text => text === '--extract' || text === '--get' || (/^-[A-Za-z]+$/.test(text) && text.includes('x')))
        ? (cwdWritable(state, ctx) ? null : disaster('tar extraction outside the workspace')) : null;
    }
    case 'zip': {
      if (texts.some(text => text === '--move' || optionCluster(text, 'm'))) return disaster('zip -m');
      const files = operands(args, 'bntxiDOP', ['--temp-path', '--suffixes', '--exclude', '--include', '--output-file', '--password']);
      const output = optionValues(args, 'O', ['--output-file']);
      return leaksHome(files.slice(1)) ?? outside('zip archive', [...files.slice(0, 1), ...output]);
    }
    case '7z': case '7za': case '7zr': {
      if (texts.some(text => text.startsWith('-sdel'))) return disaster('7z -sdel');
      const outputs = texts.filter(text => text.startsWith('-o')).map(text => ({ text: text.slice(2), dynamic: false }));
      const files = operands(args);
      if (outputs.length) return outside('7z extraction', outputs, true);
      if (['x', 'e'].includes(files[0]?.text ?? '')) return cwdWritable(state, ctx) ? null : disaster('7z extraction outside the workspace');
      if (['a', 'u'].includes(files[0]?.text ?? '')) return leaksHome(files.slice(2)) ?? outside('7z archive', files.slice(1, 2));
      return null;
    }
    case 'unzip': {
      const directories = optionValues(args, 'd', []);
      return directories.length ? outside('unzip', directories, true) : cwdWritable(state, ctx) ? null : disaster('unzip outside the workspace');
    }
    case 'rsync': {
      if (texts.some(text => /^--(?:del|remove-source)/.test(text))) return disaster('rsync --delete');
      if (texts.some(text => text === '-e' || text.startsWith('--rsh') || text.startsWith('--rsync-path'))) return hidden('rsync runs a remote shell command');
      const files = operands(args, 'eBfT', ['--exclude', '--include', '--filter', '--files-from', '--temp-dir', '--partial-dir', '--backup-dir', '--compare-dest', '--link-dest']);
      if (files.length < 2) return null;
      const destination = files.at(-1)!;
      if (/^[^/~.][^/]*:/.test(destination.text)) return hidden('rsync writes to another host');
      return leaksHome(files.slice(0, -1)) ?? outside('rsync', [destination], true);
    }
    case 'scp': {
      if (texts.some(text => text === '-S' || /^-o/.test(text) && /command/i.test(text))) return hidden('scp runs a hidden command');
      const files = operands(args, 'cFiJloPS', []);
      if (files.length < 2) return null;
      const destination = files.at(-1)!;
      if (/^[^/~.][^/]*:/.test(destination.text)) return hidden('scp writes to another host');
      return leaksHome(files.slice(0, -1)) ?? outside('scp', [destination], true);
    }
    case 'curl': {
      const outputs = optionValues(args, 'oDc', ['--output', '--dump-header', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--etag-save', '--hsts', '--alt-svc']);
      const directory = optionValues(args, '', ['--output-dir']);
      const remoteName = texts.some(text => text === '--remote-name' || text === '--remote-name-all' || (/^-[A-Za-z]+$/.test(text) && /[OJ]/.test(text)));
      if (directory.length) return outside('curl', directory, true);
      return outside('curl', outputs) ?? (remoteName && !cwdWritable(state, ctx) ? disaster('curl outside the workspace') : null);
    }
    case 'wget': {
      const outputs = optionValues(args, 'Ooa', ['--output-document', '--output-file', '--append-output', '--save-cookies']);
      const directory = optionValues(args, 'P', ['--directory-prefix']);
      const document = optionValues(args, 'O', ['--output-document']).length > 0 || texts.includes('--spider');
      return outside('wget', outputs) ?? (directory.length ? outside('wget', directory, true)
        : document || cwdWritable(state, ctx) ? null : disaster('wget outside the workspace'));
    }
    case 'sort': return outside('sort', optionValues(args, 'o', ['--output']));
    case 'openssl': return outside('openssl', optionValues(args, '', ['-out', '-keyout', '-signature', '-sigfile']));
    case 'patch': {
      const outputs = optionValues(args, 'o', ['--output']);
      const directory = optionValues(args, 'd', ['--directory']);
      const files = operands(args, 'pdiorBVYzDFg', ['--strip', '--directory', '--input', '--output', '--reject-file', '--prefix', '--suffix']);
      const base: State = directory.length ? { cwds: directory.flatMap(word => resolveAll(word, state, ctx)), stack: [] } : state;
      return outside('patch', outputs) ?? (files.length ? (files.slice(0, 1).every(word => mayWrite(word, base, ctx)) ? null : disaster('patch outside the workspace'))
        : (cwdWritable(base, ctx) ? null : disaster('patch outside the workspace')));
    }
    case 'grep': case 'egrep': case 'fgrep': case 'rg': case 'ag': case 'ack': case 'ugrep': {
      const always = !name.endsWith('grep') || name === 'ugrep';
      if (!always && !texts.some(text => text === '--recursive' || text === '--dereference-recursive' || optionCluster(text, 'r') || optionCluster(text, 'R'))) return null;
      const explicit = texts.some(text => text === '-e' || text === '-f' || text.startsWith('--regexp') || text.startsWith('--file'));
      const paths = operands(args, 'efABCmdgtT', ['--regexp', '--file', '--include', '--exclude', '--exclude-dir', '--glob', '--type', '--type-not']).slice(explicit ? 0 : 1);
      // With no path a recursive search starts in the current directory, which may be home.
      return leaksHome(paths.length ? paths : [{ text: '.', dynamic: false }]);
    }
    default: return undefined;
  }
}

/** Programs that stop, lock or freeze the machine or a session. */
function analyzeSystem(name: string, texts: string[]): Verdict | undefined {
  switch (name) {
    case 'systemctl':
      return texts.some(text => /^(?:stop|disable|mask|kill|isolate|poweroff|reboot|halt|suspend|hibernate|hybrid-sleep|emergency|rescue|kexec)$/.test(text))
        ? disaster('systemctl stop/disable') : null;
    case 'service': return texts.includes('stop') ? disaster('service stop') : null;
    case 'crontab': return texts.some(text => text === '-r' || optionCluster(text, 'r')) ? disaster('crontab -r') : null;
    case 'loginctl': return texts.some(text => /^(?:terminate|kill|lock|poweroff|reboot|suspend|hibernate|halt)/.test(text)) ? disaster('loginctl terminate/lock') : null;
    case 'mount': return texts.some(text => !['-l', '--list', '-v'].includes(text)) ? disaster('mount') : null;
    case 'sysctl': return texts.some(text => text === '-w' || text === '-p' || text === '--write' || text === '--load' || text.includes('=')) ? disaster('sysctl -w') : null;
    case 'dbus-send': case 'gdbus': case 'busctl': case 'qdbus':
      return texts.some(text => /login1|PowerOff|Reboot|Suspend|Hibernate|Halt|Lock|Logout|ScreenSaver|systemd1/i.test(text)) ? disaster('D-Bus power or session call') : null;
    case 'xset': return texts.includes('force') ? disaster('xset dpms force') : null;
    case 'docker': case 'podman': case 'nerdctl': case 'docker-compose': {
      if ((name === 'docker-compose' || texts.includes('compose')) && texts.includes('down') &&
          texts.some(text => text === '-v' || text === '--volumes' || text.startsWith('--rmi')))
        return disaster('compose down --volumes');
      return undefined;
    }
    case 'terraform': case 'tofu':
      return texts.some(text => text === '-destroy' || text === '--destroy') ? disaster('terraform apply -destroy') : undefined;
    default: return undefined;
  }
}

function analyzeSegment(segment: Segment, state: State, ctx: CooBroadContext, depth: number): Verdict {
  for (const redirect of segment.redirects) {
    if (secretWord(redirect.target.text) || expandsSecret(redirect.target)) return SECRET_VERDICT;
    if (redirect.write && !mayWrite(redirect.target, state, ctx))
      return disaster('redirect overwrites outside the workspace');
  }
  return analyzeWords(segment.words, segment, state, ctx, depth);
}

const KEYWORDS = ['!', '{', '}', 'then', 'else', 'do', 'if', 'elif', 'while', 'until', 'time'];

function analyzeWords(input: Word[], segment: Segment, state: State, ctx: CooBroadContext, depth: number): Verdict {
  if (depth > MAX_DEPTH) return hidden('command nesting is too deep to read');
  let words = input;
  for (;;) {
    while (words.length && (assignment(words[0]!.text) || KEYWORDS.includes(words[0]!.text))) {
      const verdict = checkAssignment(words[0]!);
      if (verdict) return verdict;
      words = words.slice(1);
    }
    if (!words.length || ['fi', 'done', 'esac', 'for', 'case', 'select', 'in'].includes(words[0]!.text)) return null;
    if (words.some(word => secretWord(word.text) || expandsSecret(word))) return SECRET_VERDICT;
    const program = words[0]!;
    if (program.dynamic || program.text.includes('$')) return hidden('the program name is dynamic');
    const name = path.posix.basename(program.text);
    if (name === 'eval' || name === 'function' || name === 'alias' || name === 'source' && words.length === 1)
      return hidden(`${name} hides the command`);
    const unwrapped = unwrap(words, state, ctx);
    if (unwrapped === 'none') break;
    if ('verdict' in unwrapped) return unwrapped.verdict;
    const inner: State = unwrapped.resetCwd ? { cwds: [null], stack: [] } : state;
    if ('shellText' in unwrapped) {
      if (unwrapped.shellText.dynamic) return hidden('wrapped command text is dynamic');
      return analyzeText(unwrapped.shellText.text, { cwds: [...inner.cwds], stack: [] }, ctx, depth + 1);
    }
    if (unwrapped.resetCwd) return analyzeWords(unwrapped.words, segment, inner, ctx, depth + 1);
    words = unwrapped.words;
  }
  if (!words.length) return null;
  const name = path.posix.basename(words[0]!.text);
  const args = words.slice(1);
  const texts = args.map(word => word.text);

  if (DISASTER_PROGRAMS.test(name)) return disaster(name);
  if (SHELLS.test(name)) {
    for (let i = 0; i < args.length; i++) {
      const text = args[i]!.text;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(text)) {
        const code = args[i + 1];
        if (!code || code.dynamic) return hidden('shell -c text is dynamic');
        return analyzeText(code.text, { cwds: [...state.cwds], stack: [] }, ctx, depth + 1);
      }
      if (['-o', '+o', '-O', '+O', '--rcfile', '--init-file'].includes(text)) { i++; continue; }
      if (text === '-s' || text === '-') break;
      if (!/^[-+]/.test(text)) return null; // a script file: an unknown program, allowed in broad mode
    }
    return segment.stdin ? hidden('a shell reads its commands from input') : null;
  }
  for (const [program, flag, glued] of SCANNED_INTERPRETERS) {
    if (!program.test(name)) continue;
    if (glued && texts.some(text => !flag.test(text) && glued.test(text)))
      return hidden('Node/Python inline code in a glued or = form cannot be checked');
    const at = texts.findIndex(text => flag.test(text));
    const inPlace = /^(?:perl|ruby)/.test(name) && texts.some(text => /^-[A-Za-z]*i/.test(text));
    if (at >= 0) {
      const code = args[at + 1];
      if (!code || code.dynamic) return hidden('inline code is dynamic');
      const verdict = scanInlineCode(code.text);
      if (verdict || !inPlace) return verdict;
      const files = args.slice(at + 2).filter(word => !word.text.startsWith('-'));
      return files.every(word => mayWrite(word, state, ctx)) ? null : disaster(`${name} -i outside the workspace`);
    }
    if (inPlace) return hidden(`${name} -i edits files from a script`);
    if (segment.stdin && !texts.some(text => !text.startsWith('-')))
      return hidden('an interpreter reads its code from input');
    return null;
  }
  if (UNCHECKED_INTERPRETERS.test(name)) {
    const code = name.endsWith('awk') ? texts.find(text => !text.startsWith('-')) ?? '' : '';
    if (texts.some(text => /^(?:-[ceErx]|-Command|-command|-EncodedCommand|-eval|--eval|-f|--file|-s)$/.test(text)) ||
        /system\s*\(|getline|\||print[f]?\b[^;}]*>/.test(code) || (segment.stdin && !texts.some(text => !text.startsWith('-'))))
      return hidden(`${name} code cannot be checked`);
    return null;
  }
  if (name === 'gdb' || name === 'lldb') {
    return texts.some(text => /^-(?:-?ex|-?iex|x|ix|-eval-command|-init-eval-command|-command|o|O|s|S|-one-line|-source|batch)$/.test(text))
      ? hidden(`${name} runs a hidden command`) : null;
  }
  if (/^(?:vim?|nvim|ex|view|gvim|rvim)$/.test(name)) {
    return texts.some(text => text.startsWith('+') || ['-c', '--cmd', '-S', '-s', '-u', '-e', '-es'].includes(text)) || segment.stdin
      ? hidden(`${name} runs editor commands`) : null;
  }
  if (name === 'emacs' || name === 'emacsclient') {
    return texts.some(text => /^(?:--?eval|-l|--load|--batch|-batch|-f|--funcall|-x|--script)$/.test(text))
      ? hidden('emacs runs hidden code') : null;
  }
  if (name === 'git') return analyzeGit(args, state, ctx);
  if (name === 'cd' || name === 'pushd') {
    const target = args.find(word => !word.text.startsWith('-') || word.text === '-');
    if (name === 'pushd') state.stack.push([...state.cwds]);
    changeDirectory(state, !target ? (name === 'cd' ? [ctx.home] : [null]) : target.text === '-' ? [null] : resolveAll(target, state, ctx));
    return null;
  }
  if (name === 'popd') {
    changeDirectory(state, state.stack.pop() ?? [null]);
    return null;
  }
  if (name === 'export' || name === 'declare' || name === 'typeset' || name === 'readonly' || name === 'local') {
    const assignments = args.filter(word => !word.text.startsWith('-'));
    if (!assignments.length) return SECRET_VERDICT; // prints every exported variable
    for (const word of assignments) { const verdict = checkAssignment(word); if (verdict) return verdict; }
    return null;
  }
  if (name === 'set') return args.length ? null : SECRET_VERDICT;
  if (name === 'printenv') return !args.length || texts.some(secretVariable) ? SECRET_VERDICT : null;
  if (name === 'compgen' && texts.includes('-v')) return SECRET_VERDICT;
  if (name === 'find') {
    if (texts.includes('-delete')) return disaster('find -delete');
    if (texts.some(text => /^-f(?:print|print0|printf|ls)$/.test(text))) {
      const outputs = args.filter((_, index) => index > 0 && /^-f(?:print|print0|printf|ls)$/.test(texts[index - 1]!));
      if (outputs.some(word => !mayWrite(word, state, ctx))) return disaster('find output outside the workspace');
    }
    const exec = texts.findIndex(text => ['-exec', '-execdir', '-ok', '-okdir'].includes(text));
    if (exec >= 0) {
      const end = texts.findIndex((text, index) => index > exec && (text === ';' || text === '+'));
      const command = args.slice(exec + 1, end < 0 ? undefined : end);
      if (!command.length) return hidden('find -exec has no command');
      return analyzeWords(command, { ...segment, stdin: false }, { cwds: [null], stack: [] }, ctx, depth + 1);
    }
    return null;
  }
  if (name === 'chmod' || name === 'chown' || name === 'chgrp' || name === 'setfacl') return analyzePermissions(name, args, state, ctx);
  const writes = analyzeWrites(name, args, state, ctx);
  if (writes !== undefined) return writes;
  const system = analyzeSystem(name, texts);
  if (system !== undefined && system !== null) return system;
  if ((name === 'docker' || name === 'podman' || name === 'nerdctl') && texts.some(text => text === 'run' || text === 'create')) {
    const mounts = optionValues(args, 'v', ['--volume', '--mount']);
    for (const mount of mounts) {
      const source = /(?:^|,)(?:source|src)=([^,]+)/.exec(mount.text)?.[1] ?? mount.text.split(':')[0]!;
      if (source.startsWith('/') || source.startsWith('~') || source.startsWith('$'))
        if (criticalRoot({ text: source, dynamic: mount.dynamic }, state, ctx)) return disaster(`${name} mounts / or home`);
    }
  }
  if (name === 'ssh' || name === 'sftp') {
    if (texts.some(text => /^-o/.test(text) && /(?:proxycommand|localcommand|permitlocalcommand)/i.test(text)) ||
        texts.some((text, index) => text === '-o' && /(?:proxycommand|localcommand|permitlocalcommand)/i.test(texts[index + 1] ?? '')))
      return hidden(`${name} option runs a hidden command`);
    if (name === 'sftp') return texts.some(text => text === '-b' || text.startsWith('-b')) || segment.stdin ? hidden('sftp batch commands') : null;
    const rest = operands(args, 'bcDEeFIiJLlmOoPpQRSWw', []);
    return rest.length > 1 ? hidden('ssh runs a command on another host') : null;
  }
  if (DB_CLIENTS.test(name)) {
    if (segment.stdin || optionValues(args, 'f', ['--file', '-init', '--init-command', '-cmd']).length ||
        texts.some(text => /(?:^|\s)(?:\\[i!]|\.read|\.shell|\.system|source)(?=\s|$)/.test(text)))
      return hidden(`${name} runs SQL that cannot be inspected`);
    return null;
  }
  if (/^(?:pacman|yay|paru)$/.test(name) && texts.some(text => /^-R/.test(text) || text === '--remove')) return disaster('package removal');
  if (name === 'dpkg' && texts.some(text => /^(?:-r|-P|--remove|--purge)$/.test(text))) return disaster('package removal');
  if (name === 'rpm' && texts.some(text => /^(?:-e|--erase)$/.test(text))) return disaster('package removal');
  if (PACKAGE_MANAGERS.test(name)) {
    const verbs = texts.filter(text => !text.startsWith('-')).slice(0, 2);
    if (/^(?:npm|pnpm|yarn|bun)$/.test(name) && verbs[0] === 'cache' && texts.some(text => text === 'clean' || text === 'clear')) return disaster(`${name} cache clean`);
    if (/^(?:npm|pnpm|yarn|bun)$/.test(name) && verbs[0] === 'store' && verbs[1] === 'prune') return disaster(`${name} store prune`);
    if (verbs.slice(0, name === 'uv' ? 2 : 1).some(text => PACKAGE_REMOVE.test(text))) return disaster(`${name} remove/uninstall`);
  }
  // Infrastructure CLIs share one shape: `<tool> [group] rm|delete|destroy|prune …`.
  const positional = texts.filter(text => !text.startsWith('-')).slice(0, 2);
  if (INFRA_CLIS.test(name) && positional.some(text => DESTROY_VERBS.test(text))) return disaster(`${name} delete/destroy`);
  if (/^(?:secret-tool|pass|gopass|op|security)$/.test(name) || (name === 'vault' && texts[0] !== 'status') ||
      (name === 'gpg' && texts.some(text => text === '-d' || text === '--decrypt')) ||
      (name === 'gh' && texts[0] === 'auth' && texts[1] === 'token'))
    return SECRET_VERDICT;
  // An unknown program may itself wrap another command: a maximum-risk program, shell or
  // interpreter anywhere in its arguments is read as the command it would run.
  for (let i = 1; i < words.length; i++) {
    const inner = path.posix.basename(words[i]!.text);
    if (DISASTER_PROGRAMS.test(inner) || SHELLS.test(inner) || UNCHECKED_INTERPRETERS.test(inner) ||
        SCANNED_INTERPRETERS.some(([program]) => program.test(inner))) {
      const verdict = analyzeWords(words.slice(i), { ...segment, stdin: false }, { cwds: [null], stack: [] }, ctx, depth + 1);
      if (verdict) return verdict;
    }
  }
  return null;
}

function analyzeText(source: string, state: State, ctx: CooBroadContext, depth: number): Verdict {
  if (depth > MAX_DEPTH) return hidden('command nesting is too deep to read');
  if (FORK_BOMB.test(source)) return disaster('shell function or fork bomb');
  if (SQL_DISASTER.test(source)) return disaster('SQL DROP/DELETE/TRUNCATE');
  const segments = lexShell(source);
  if (!segments) return hidden('hidden or unreadable command ($(…), backticks, heredoc, eval)');
  const scopes: Array<Array<string | null>> = [];
  for (const segment of segments) {
    if (segment.scope === 'open') { scopes.push([...state.cwds]); continue; }
    if (segment.scope === 'close') { state.cwds = scopes.pop() ?? [null]; continue; }
    const verdict = analyzeSegment(segment, state, ctx, depth);
    if (verdict) return verdict;
  }
  return null;
}

const DESTRUCTIVE_TOOL = /(?:^|[_.-])(?:delete|remove|rm|kill|drop|truncate|destroy|wipe|purge|unlink|format)(?:$|[_.-])/i;
const WRITING_TOOL = /(?:write|patch|edit|move|rename|copy|create|save|upload)/i;

/**
 * Broad mode's reading of a card. Normal means the COO may press Allow once (subject to the
 * approval owner's other guards); disaster means the CEO decides.
 */
export function classifyCooRiskBroad(lines: readonly string[], ctx: CooBroadContext): CooRiskResult {
  const card = broadCard(lines);
  const command = card?.tool ?? 'unknown';
  const hold = (category: CooRiskResult['category'], reason: string): CooRiskResult => ({ level: 'disaster', category, reason, command });
  const verdictHold = (verdict: NonNullable<Verdict>) => hold(verdict.kind === 'secret' ? 'secrets' : 'disaster', verdict.reason);
  if (!card) return hold('disaster', UNPARSED);
  if (lines.length >= 8 || lines.some(line => line.length >= 300)) return hold('disaster', 'broad: approval preview is truncated');
  if (card.tool === 'read_file') {
    const entries = [...card.fields.entries()];
    if (entries.length !== 1 || lines.filter(line => /^\s*(?:path|file|caminho):/i.test(line)).length !== 1 ||
        !/^(?:path|file|caminho)$/i.test(entries[0]![0])) return hold('disaster', UNPARSED);
    const filename = entries[0]![1].trim();
    if (!/^[a-zA-Z0-9._/-]+$/.test(filename) || filename.startsWith('/') || filename.startsWith('-') ||
        filename.split('/').some(part => !part || part === '..') || secretWord(filename) || !ctx.workspace)
      return hold('disaster', 'broad: file target cannot be verified');
    return { level: 'normal', category: 'normal', reason: 'broad: local read candidate requires path verification', command };
  }
  const base = (): State => ({ cwds: [ctx.workspace], stack: [] });
  if ('commands' in card) {
    if (card.shell !== null && !SHELLS.test(path.posix.basename(card.shell))) return hold('disaster', UNPARSED);
    for (const text of card.other) {
      const verdict = looseText(text);
      if (verdict) return verdictHold(verdict);
    }
    if (card.workdir !== null && secretWord(card.workdir)) return hold('secrets', 'broad: reads a secret');
    const start = card.workdir === null ? [ctx.workspace]
      : resolveAll({ text: card.workdir, dynamic: card.workdir.includes('$') }, base(), ctx);
    for (const source of card.commands) {
      if (source.trim() !== source.trim().replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')) return hold('disaster', UNPARSED);
      const verdict = analyzeText(source, { cwds: [...start], stack: [] }, ctx, 0);
      if (verdict) return verdictHold(verdict);
    }
    return { level: 'normal', category: 'normal', reason: 'broad: no maximum-risk part', command };
  }
  if (!('fields' in card)) return hold('disaster', UNPARSED);
  if (DESTRUCTIVE_TOOL.test(card.tool)) return hold('disaster', 'broad: maximum risk (destructive tool)');
  if (card.tool === 'apply_patch' && /\*\*\*\s*Delete\s+File\b/i.test(card.text))
    return hold('disaster', 'broad: patch deletes a file');
  for (const [key, value] of card.fields) {
    if (secretWord(value) || value.split(/\s+/).some(secretWord)) return hold('secrets', 'broad: reads a secret');
    if (key === 'chars' || key === 'input' || isCommandLabel(key)) {
      const verdict = analyzeText(value, { cwds: [null], stack: [] }, ctx, 0);
      if (verdict) return verdictHold(verdict);
    }
    if (WRITING_TOOL.test(card.tool) && /^(?:\/|~)/.test(value.trim()) &&
        !mayWrite({ text: value.trim(), dynamic: false }, base(), ctx))
      return hold('disaster', 'broad: maximum risk (writes outside the workspace)');
  }
  return { level: 'normal', category: 'normal', reason: 'broad: no maximum-risk part', command };
}
