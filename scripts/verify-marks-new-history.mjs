/**
 * Push admission for new Marks commits. The old published line is immutable:
 * only commits introduced by this push are inspected and no history is rewritten.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const ZERO = /^0{40,64}$/;
const MARKS_EMAIL = '29124339+mvclaudianobj@users.noreply.github.com';
const MARKS_NAME = 'Marcos Claudiano';
const MAIL = /^[^\s<>@]+@users\.noreply\.github\.com$/i;

function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0) throw new Error('Git cannot verify the outgoing history.');
  return result.stdout.trim();
}

function isAncestor(oldSha, newSha) {
  return spawnSync('git', ['merge-base', '--is-ancestor', oldSha, newSha], { stdio: 'ignore' }).status === 0;
}

function inspectRange(base, tip) {
  if (!isAncestor(base, tip)) throw new Error('Push is not a fast-forward of the verified base.');
  const commits = git('rev-list', '--reverse', tip, `^${base}`).split('\n').filter(Boolean);
  for (const commit of commits) {
    const fields = git('show', '-s', '--format=%an%x00%ae%x00%cn%x00%ce', commit).split('\0');
    const [author, authorEmail, committer, committerEmail] = fields;
    if (!MAIL.test(authorEmail ?? '') || !MAIL.test(committerEmail ?? ''))
      throw new Error(`Commit ${commit} introduces a non-noreply author or committer.`);
    if ((author === MARKS_NAME && authorEmail !== MARKS_EMAIL) ||
        (committer === MARKS_NAME && committerEmail !== MARKS_EMAIL))
      throw new Error(`Commit ${commit} introduces an unexpected Marks identity.`);
  }
  return commits.length;
}

function verifyPush(lines) {
  const main = git('rev-parse', '--verify', 'refs/remotes/marks/main');
  let count = 0;
  for (const row of lines.split(/\r?\n/).filter(Boolean)) {
    const fields = row.split(/\s+/);
    if (fields.length !== 4) throw new Error('Malformed pre-push reference record.');
    const [localRef, localSha, remoteRef, remoteSha] = fields;
    if (ZERO.test(localSha)) throw new Error('Deletion requires a separate human-reviewed process.');
    if (!/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(localRef) ||
      localRef !== remoteRef) throw new Error('Only identical branch references are admitted.');
    // An existing remote tip MUST be an ancestor. A new branch may diverge from
    // current main, so verify its complete range since the common ancestor.
    // In neither case can a force/rebase silently republish old private history.
    const base = ZERO.test(remoteSha) ? git('merge-base', main, localSha) : remoteSha;
    count += inspectRange(base, localSha);
  }
  return count;
}

try {
  const [flag, ...args] = process.argv.slice(2);
  const count = flag === '--check-range' && args.length === 2
    ? inspectRange(args[0], args[1])
    : flag ? (() => { throw new Error('Usage: verify-marks-new-history.mjs [--check-range base tip]'); })()
      : verifyPush(readFileSync(0, 'utf8'));
  console.log(`New-history privacy verified (${count} new commit(s)).`);
} catch (error) {
  console.error(`New-history privacy blocked: ${error.message}`);
  process.exitCode = 1;
}
