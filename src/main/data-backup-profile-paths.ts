/**
 * Remap profile-owned paths only in structured, non-secret JSON ledgers.
 * Work on verified staging bytes before the safety backup/swap, so a rewrite
 * error cannot damage the running profile. Encrypted originals remain opaque.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

const MAX_JSON_BYTES = 32 * 1024 * 1024;
const SECRET_NAME = /(?:^|\/)(?:secrets(?:\.[^/]*)?|marks-vault\.json)$/i;

function remapPath(value: string, source: string, destination: string): string {
  // win32.isAbsolute('/tmp/x') also returns true; POSIX paths must retain '/'.
  const windows = path.win32.isAbsolute(source) && !path.posix.isAbsolute(source);
  const separator = windows ? '\\' : '/';
  const from = source.replace(windows ? /[\\/]+$/ : /\/+$/, '');
  const to = destination.replace(windows ? /[\\/]+$/ : /\/+$/, '');
  const isSame = (left: string, right: string) => windows ? left.toLowerCase() === right.toLowerCase() : left === right;
  if (isSame(value, from)) return to;
  if (!isSame(value.slice(0, from.length), from) || value[from.length] !== separator) return value;
  const normalized = windows ? path.win32.normalize(value) : path.posix.normalize(value);
  // A textual profile prefix followed by traversal is not an owned child.
  if (!isSame(normalized, value)) return value;
  const suffix = value.slice(from.length);
  return to + (windows ? suffix.replace(/\\/g, path.sep) : suffix);
}

/** Rewrites only absolute string values rooted in the source profile. */
export async function relocateBackupProfilePaths(staging: string, files: ReadonlySet<string>,
  source: string | undefined, destination: string): Promise<number> {
  if (!source || !path.isAbsolute(source) && !path.win32.isAbsolute(source) || !path.isAbsolute(destination))
    return 0; // Older archives do not record their source; never guess it.
  if (source === destination) return 0;
  let changed = 0;
  for (const rel of files) {
    if (!rel.endsWith('.json') || SECRET_NAME.test(rel)) continue;
    const file = path.join(staging, ...rel.split('/'));
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error('A staged profile ledger is not a regular file.');
    if (stat.size > MAX_JSON_BYTES) continue;
    const bytes = await fs.readFile(file, 'utf8');
    let data: unknown;
    try { data = JSON.parse(bytes); }
    catch { continue; } // An unrelated JSON-like file may be opaque to this version.
    let rewritten = false;
    const visit = (value: unknown): unknown => {
      if (typeof value === 'string') {
        const mapped = remapPath(value, source, destination);
        if (mapped !== value) rewritten = true;
        return mapped;
      }
      if (Array.isArray(value)) return value.map(visit);
      if (value && typeof value === 'object') {
        // Mutate parsed own properties. Do not use Object.fromEntries on
        // untrusted keys such as __proto__.
        for (const key of Object.keys(value)) {
          (value as Record<string, unknown>)[key] = visit((value as Record<string, unknown>)[key]);
        }
      }
      return value;
    };
    visit(data);
    if (!rewritten) continue;
    await fs.writeFile(file, JSON.stringify(data), { mode: 0o600 });
    changed++;
  }
  return changed;
}
