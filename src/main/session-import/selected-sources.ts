/** Session-only directory grants. The native chooser owns consent, never caller text. */
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

export type SelectedImportKind = 'database' | 'codex' | 'claude';
const MAX_SELECTED = 12;
const selected = new Map<string, { kind: SelectedImportKind; dev: number; ino: number; real: string }>();

/** Recheck the exact directory inode granted by the native picker on every use. */
export function authorizedImportRoot(directory: string, kind: SelectedImportKind): boolean {
  const saved = selected.get(directory);
  if (!saved || saved.kind !== kind) return false;
  try {
    const stat = lstatSync(directory);
    return stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === saved.dev &&
      stat.ino === saved.ino && realpathSync(directory) === saved.real;
  } catch { return false; }
}

export function selectedImportFolders(kind: SelectedImportKind): string[] {
  return [...selected].filter(([root, entry]) => entry.kind === kind && authorizedImportRoot(root, kind)).map(([root]) => root);
}

/** Only call after a human explicitly chose a directory in the native OS picker. */
export function approveSelectedImportFolder(directory: string, kind: SelectedImportKind): void {
  if (!path.isAbsolute(directory)) throw Error('Select an absolute source folder');
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(directory) !== path.resolve(directory))
    throw Error('Selected source folder must be an ordinary directory');
  if (!selected.has(directory) && selected.size >= MAX_SELECTED) throw Error('Too many selected source folders');
  selected.set(directory, { kind, dev: stat.dev, ino: stat.ino, real: realpathSync(directory) });
}

export function clearSelectedImportFolders(): void { selected.clear(); }
