/**
 * A small, executable-command allowlist for remembered approvals. A wrapper is
 * unwrapped only when its entire -c/-lc argument is one literal shell string.
 * Never use substring, startsWith, or partial argv matching as permission.
 */
const SHELL = /^(?:(?:\/usr)?\/bin\/)?(?:bash|sh) -(?:c|lc) (['"])([^\r\n]*)\1$/;
// Some native cards flatten argv into one line without preserving quotes.
// The complete trailing command still goes through the same strict allowlist.
const SHELL_FLAT = /^(?:(?:\/usr)?\/bin\/)?(?:bash|sh) -(?:c|lc) ([^'"\r\n]+)$/;
const UNSAFE = /[;&|<>$`\\\r\n\x00-\x1f\x7f'"(){}]/;

export function literalApprovalCommand(input: unknown): string | null {
  let source: string;
  if (typeof input === 'string') source = input.trim();
  else if (Array.isArray(input) && input.length >= 1 && input.length <= 3 &&
      input.every(word => typeof word === 'string')) {
    if (input.length === 3 && /^(?:(?:\/usr)?\/bin\/)?(?:bash|sh)$/.test(input[0]!) &&
        (input[1] === '-c' || input[1] === '-lc')) source = `${input[0]} ${input[1]} '${input[2]}'`;
    else if (input.every(word => /^[\w./=-]+$/.test(word))) source = input.join(' ');
    else return null;
  } else return null;
  if (!source || source.length > 1024) return null;
  const wrapped = SHELL.exec(source);
  if (wrapped) source = wrapped[2]!;
  else if (SHELL_FLAT.test(source)) source = SHELL_FLAT.exec(source)![1]!;
  else if (/^(?:(?:\/usr)?\/bin\/)?(?:bash|sh)(?:\s|$)/.test(source)) return null;
  if (!source || UNSAFE.test(source) || source.trim() !== source || /\s{2,}/.test(source)) return null;
  return source;
}

/** The complete allowed command, not the prefix alone, has been checked. */
export function approvalCommandPrefix(input: unknown): string | null {
  const command = literalApprovalCommand(input);
  if (!command) return null;
  if (/^git status(?: (?:--short|--branch|--porcelain(?:=v[12])?|-sb))*$/.test(command)) return 'git status';
  if (/^git diff(?: (?:--stat|--check|--name-only|--cached))*$/.test(command)) return 'git diff';
  if (/^git log(?: (?:--oneline|--graph|--decorate|-n[1-9]\d*|--max-count=[1-9]\d{0,2}))*$/.test(command)) return 'git log';
  if (command === 'npm run typecheck') return 'npm run typecheck';
  if (/^npx vitest run(?: test\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts)+$/.test(command) &&
      !command.split('/').includes('..')) return 'npx vitest run test/';
  return null;
}
