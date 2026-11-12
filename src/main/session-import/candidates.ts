/** Known import locations: lstat-only metadata, never enumerate or read until native consent. */
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionImportCandidate } from '../../shared/session-import.js';
import { approveSelectedImportFolder, authorizedImportRoot, type SelectedImportKind } from './selected-sources.js';

let tests: Array<{ path: string; kind: SelectedImportKind }> | null = null;
export function configureImportCandidatesForTests(value: typeof tests): void { tests = value; }

function known(): Array<{ path: string; kind: SelectedImportKind }> {
  if (tests) return tests;
  const home = os.homedir();
  const data = process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME)
    ? process.env.XDG_DATA_HOME : path.join(home, '.local', 'share');
  return [
    { path: path.join(data, 'markscode'), kind: 'database' },
    { path: path.join(data, 'opencode'), kind: 'database' },
    { path: path.join(data, 'chatmarks'), kind: 'database' },
    { path: path.join(data, 'chat-marks'), kind: 'database' },
    { path: path.join(home, '.openclaw'), kind: 'database' },
    { path: path.join(home, '.codex', 'sessions'), kind: 'codex' },
    { path: path.join(home, '.claude', 'projects'), kind: 'claude' }
  ];
}

export function listImportCandidates(): SessionImportCandidate[] {
  const result: SessionImportCandidate[] = [];
  for (const item of known().slice(0, 24)) {
    try {
      // Do not even enumerate a directory here; in particular never glob for .db or JSONL.
      const stat = lstatSync(item.path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      if (result.some(row => row.path === item.path && row.kind === item.kind)) continue;
      // Only inspect the expected filename by lstat. This never enumerates or opens
      // source contents before the native folder picker grants access.
      let database: { databasePath: string; databaseSize: number } | undefined;
      if (item.kind === 'database') {
        const expected = path.join(item.path, path.basename(item.path) === 'opencode' ? 'opencode.db' : 'markscode.db');
        try {
          const dbStat = lstatSync(expected);
          if (dbStat.isFile() && !dbStat.isSymbolicLink())
            database = { databasePath: expected, databaseSize: dbStat.size };
        } catch { /* The candidate directory is still valid without this filename. */ }
      }
      result.push({ id: createHash('sha256').update(`${item.kind}:${item.path}`).digest('hex').slice(0, 24),
        path: item.path, kind: item.kind, size: stat.size,
        authorized: authorizedImportRoot(item.path, item.kind), ...database });
    } catch { /* A missing candidate is not shown. */ }
  }
  return result;
}

/** The native picker has confirmed this exact candidate; fail closed on changed selections. */
export function authorizeImportCandidateFromPicker(id: string, chosenPath: string): void {
  const candidate = listImportCandidates().find(item => item.id === id);
  if (!candidate || chosenPath !== candidate.path)
    throw Error('Choose the displayed source folder to authorize it');
  approveSelectedImportFolder(candidate.path, candidate.kind);
}
