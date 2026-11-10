import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error Local release runner is an ESM Node script without a declaration file.
import { prepareReleaseDir, verifyPublicReleaseTarget } from '../scripts/release-local.mjs';

const repo = 'repos/mvclaudianobj/chat-on-steroids/git';
const tag = 'v2.1.49';
const sha = 'a'.repeat(40);
const treeSha = 'b'.repeat(40);
const readmeSha = 'c'.repeat(40);
const versionSha = 'd'.repeat(40);
const readme = { path: 'README.md', type: 'blob', mode: '100644', sha: readmeSha };
const version = { path: 'release-version.txt', type: 'blob', mode: '100644', sha: versionSha };
type Remote = {
  commit?: Record<string, unknown>;
  tree?: Record<string, unknown>;
  blob?: Record<string, unknown>;
  unavailable?: string;
};
const fixture = (overrides: Remote = {}) => {
  const requests: string[] = [];
  const replies: Record<string, unknown> = {
    [`${repo}/commits/${sha}`]: overrides.commit ?? { sha, parents: [], tree: { sha: treeSha } },
    [`${repo}/trees/${treeSha}?recursive=1`]: overrides.tree ?? {
      sha: treeSha, truncated: false, tree: [readme, version]
    },
    [`${repo}/blobs/${versionSha}`]: overrides.blob ?? {
      size: Buffer.byteLength(`${tag}\n`), encoding: 'base64', content: Buffer.from(`${tag}\n`).toString('base64')
    }
  };
  const fetchJson = (endpoint: string) => {
    requests.push(endpoint);
    if (endpoint === `repos/mvclaudianobj/chat-on-steroids/git/ref/tags/${tag}` &&
        !Object.hasOwn(replies, endpoint)) throw new Error('gh api failed (HTTP 404)');
    if (endpoint === overrides.unavailable) throw new Error('gh api failed (HTTP 404)');
    if (!Object.hasOwn(replies, endpoint)) throw new Error('Unexpected remote request');
    return replies[endpoint];
  };
  return { requests, fetchJson };
};

describe('local release: public target ownership and version', () => {
  it('accepts an exact public, independent, metadata-only commit bound to the requested tag', () => {
    const f = fixture();
    expect(verifyPublicReleaseTarget(sha, tag, f.fetchJson)).toBe(sha);
    expect(f.requests).toEqual([
      `${repo}/commits/${sha}`, `${repo}/trees/${treeSha}?recursive=1`, `${repo}/blobs/${versionSha}`,
      'repos/mvclaudianobj/chat-on-steroids/git/ref/tags/v2.1.49'
    ]);
  });

  it('refuses invalid, missing and mismatched public commits', () => {
    const invalid = fixture();
    expect(() => verifyPublicReleaseTarget('abc', tag, invalid.fetchJson)).toThrow('SHA completo valido');
    expect(invalid.requests).toEqual([]);
    const missing = fixture({ unavailable: `${repo}/commits/${sha}` });
    expect(() => verifyPublicReleaseTarget(sha, tag, missing.fetchJson)).toThrow('HTTP 404');
    const mismatch = fixture({ commit: { sha: 'f'.repeat(40), parents: [], tree: { sha: treeSha } } });
    expect(() => verifyPublicReleaseTarget(sha, tag, mismatch.fetchJson)).toThrow('nao corresponde ao SHA');
  });

  it('refuses a commit with inherited code history', () => {
    const f = fixture({ commit: { sha, parents: [{ sha: 'e'.repeat(40) }], tree: { sha: treeSha } } });
    expect(() => verifyPublicReleaseTarget(sha, tag, f.fetchJson)).toThrow('independente');
  });

  it.each(['src/main/index.ts', 'scripts/release-local.mjs', 'package.json', 'package-lock.json', '.github/workflows/publish.yml'])(
    'refuses code or non-release file in the entire public tree: %s', file => {
      const f = fixture({ tree: { sha: treeSha, truncated: false, tree: [
        readme, version, { path: file, type: 'blob', mode: '100644', sha: 'e'.repeat(40) }
      ] } });
      expect(() => verifyPublicReleaseTarget(sha, tag, f.fetchJson)).toThrow('arquivo nao autorizado');
      expect(f.requests).not.toContain(`${repo}/blobs/${versionSha}`);
    }
  );

  it('refuses an incomplete tree, a symlink and a falsified tree identity', () => {
    const truncated = fixture({ tree: { sha: treeSha, truncated: true, tree: [readme, version] } });
    expect(() => verifyPublicReleaseTarget(sha, tag, truncated.fetchJson)).toThrow('integralmente');
    const symlink = fixture({ tree: { sha: treeSha, truncated: false, tree: [
      readme, { ...version, mode: '120000' }
    ] } });
    expect(() => verifyPublicReleaseTarget(sha, tag, symlink.fetchJson)).toThrow('nao autorizado');
    const swapped = fixture({ tree: { sha: 'e'.repeat(40), truncated: false, tree: [readme, version] } });
    expect(() => verifyPublicReleaseTarget(sha, tag, swapped.fetchJson)).toThrow('integralmente');
  });

  it('refuses a generic README-only public commit lacking release identity', () => {
    const f = fixture({ tree: { sha: treeSha, truncated: false, tree: [readme] } });
    expect(() => verifyPublicReleaseTarget(sha, tag, f.fetchJson)).toThrow('release-version.txt');
  });

  it('refuses a commit whose version marker differs from the requested release', () => {
    const content = Buffer.from('v2.1.48.3\n');
    const f = fixture({ blob: { size: content.length, encoding: 'base64', content: content.toString('base64') } });
    expect(() => verifyPublicReleaseTarget(sha, tag, f.fetchJson)).toThrow(`versao ${tag}`);
  });

  it('refuses an existing public tag that points to a different commit, even with valid release metadata', () => {
    const tagRef = `repos/mvclaudianobj/chat-on-steroids/git/ref/tags/${tag}`;
    const f = fixture();
    const fetchJson = (endpoint: string) => endpoint === tagRef
      ? { ref: `refs/tags/${tag}`, object: { type: 'commit', sha: 'e'.repeat(40) } }
      : f.fetchJson(endpoint);
    expect(() => verifyPublicReleaseTarget(sha, tag, fetchJson)).toThrow('SHA diferente');
  });

  it('accepts an annotated tag only when its peeled target matches the recorded public commit', () => {
    const tagRef = `repos/mvclaudianobj/chat-on-steroids/git/ref/tags/${tag}`;
    const annotatedSha = 'e'.repeat(40);
    const f = fixture();
    const fetchJson = (endpoint: string) => endpoint === tagRef
      ? { ref: `refs/tags/${tag}`, object: { type: 'tag', sha: annotatedSha } }
      : endpoint === `${repo}/tags/${annotatedSha}`
        ? { object: { type: 'commit', sha } }
        : f.fetchJson(endpoint);
    expect(verifyPublicReleaseTarget(sha, tag, fetchJson)).toBe(sha);
  });

  it('refuses public tag lookup errors other than a confirmed 404', () => {
    const tagRef = `repos/mvclaudianobj/chat-on-steroids/git/ref/tags/${tag}`;
    const f = fixture();
    const fetchJson = (endpoint: string) => {
      if (endpoint === tagRef) throw new Error('gh api failed (HTTP 403)');
      return f.fetchJson(endpoint);
    };
    expect(() => verifyPublicReleaseTarget(sha, tag, fetchJson)).toThrow('HTTP 403');
  });

  it('refuses unreadable version blobs or a network failure while checking the version', () => {
    const unreadable = fixture({ blob: { encoding: 'utf8', size: 8, content: tag } });
    expect(() => verifyPublicReleaseTarget(sha, tag, unreadable.fetchJson)).toThrow('nao pode ser validado');
    const unavailable = fixture({ unavailable: `${repo}/blobs/${versionSha}` });
    expect(() => verifyPublicReleaseTarget(sha, tag, unavailable.fetchJson)).toThrow('HTTP 404');
  });
});

// The full suite runs right before packaging and may leave an empty release/ behind.
describe('local release output directory', () => {
  const withTemp = (fn: (dir: string) => void) => {
    const base = mkdtempSync(path.join(os.tmpdir(), 'marks-release-dir-'));
    try { fn(path.join(base, 'release')); } finally { rmSync(base, { recursive: true, force: true }); }
  };

  it('creates a missing release directory', () => withTemp(dir => {
    prepareReleaseDir(dir);
    expect(statSync(dir).isDirectory()).toBe(true);
  }));

  it('accepts an existing empty release directory', () => withTemp(dir => {
    mkdirSync(dir);
    expect(() => prepareReleaseDir(dir)).not.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  }));

  it('refuses a release directory that already holds files and leaves them untouched', () => withTemp(dir => {
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'Chat-Marks-Linux-x64.deb'), 'previous build');
    expect(() => prepareReleaseDir(dir)).toThrow(/ja contem arquivos/);
    expect(readdirSync(dir)).toEqual(['Chat-Marks-Linux-x64.deb']);
  }));

  it('refuses a release path that is a file', () => withTemp(dir => {
    mkdirSync(path.dirname(dir), { recursive: true });
    writeFileSync(dir, 'not a directory');
    expect(() => prepareReleaseDir(dir)).toThrow(/ja contem arquivos/);
  }));
});
