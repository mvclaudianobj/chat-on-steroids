import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The preload runs sandboxed: it can only load `electron` and its own bundle. A value import that reaches
 * a package such as `zod` makes the whole preload fail ("module not found") and the window opens empty.
 */
const root = path.resolve(import.meta.dirname, '..');
const ALLOWED = new Set(['electron']);
const valueImports = (source: string): string[] => {
  const found: string[] = [];
  const re = /(?:^|\n)\s*(import|export)\s+(type\s+)?([^;'"]*?)\s*from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    if (m[2]) continue; // import type / export type is erased
    const spec = m[4] ?? m[5];
    if (!spec) continue;
    // `import { type A, type B } from` is erased when every named import is a type.
    const named = /^\{([\s\S]*)\}$/.exec((m[3] ?? '').trim());
    if (named && named[1]!.split(',').map(s => s.trim()).filter(Boolean).every(s => s.startsWith('type '))) continue;
    found.push(spec);
  }
  return found;
};
const resolveLocal = (from: string, spec: string): string | null => {
  const base = path.resolve(path.dirname(from), spec.replace(/\.js$/, ''));
  for (const candidate of [`${base}.ts`, path.join(base, 'index.ts')]) if (existsSync(candidate)) return candidate;
  return null;
};

describe('sandboxed preload imports', () => {
  it('reaches no external package besides electron', () => {
    const entry = path.join(root, 'src', 'preload', 'index.ts');
    const seen = new Set<string>();
    const offenders: string[] = [];
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const spec of valueImports(readFileSync(file, 'utf8'))) {
        if (spec.startsWith('.')) {
          const next = resolveLocal(file, spec);
          if (next) visit(next);
        } else if (!spec.startsWith('node:') && !ALLOWED.has(spec)) {
          offenders.push(`${path.relative(root, file)} -> ${spec}`);
        }
      }
    };
    visit(entry);
    expect(offenders).toEqual([]);
  });
});
