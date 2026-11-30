import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// The build helper is intentionally plain JS; declare the tested boundary locally.
// @ts-expect-error no published TS declaration is needed for this internal script.
import { downloadPinnedArchive } from '../scripts/prepare-brain-claude-mem.mjs';

const directories: string[] = [];
function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'brain-claude-mem-package-test-'));
  directories.push(directory);
  return directory;
}
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

describe('claude-mem build-time archive fetch', () => {
  it('downloads a pinned archive into a private directory and verifies its checksum', async () => {
    const bytes = Buffer.from('pinned test archive');
    const directory = tempDirectory();
    const pin = { file: 'test.zip', url: 'https://github.com/oven-sh/test.zip', sha256: createHash('sha256').update(bytes).digest('hex') };
    let requested = '';
    const destination = await downloadPinnedArchive(pin, directory, async (url: string, init?: RequestInit) => {
      requested = url;
      expect(init?.redirect).toBe('follow');
      const response = new Response(bytes, { status: 200 });
      Object.defineProperty(response, 'url', { value: 'https://release-assets.githubusercontent.com/test.zip' });
      return response;
    });
    expect(requested).toBe(pin.url);
    expect(readFileSync(destination)).toEqual(bytes);
    expect(readdirSync(directory)).toEqual(['test.zip']);
  });

  it('removes the partial file and rejects a checksum mismatch', async () => {
    const directory = tempDirectory();
    const pin = { file: 'bad.zip', url: 'https://example.invalid/bad.zip', sha256: '0'.repeat(64) };
    await expect(downloadPinnedArchive(pin, directory, async () => new Response('wrong bytes', { status: 200 })))
      .rejects.toThrow('pinned SHA-256 mismatch');
    expect(readdirSync(directory)).toEqual([]);
  });

  it('rejects redirects to HTTP or unapproved hosts before writing the body', async () => {
    const directory = tempDirectory();
    const pin = { file: 'test.zip', url: 'https://github.com/oven-sh/test.zip', sha256: '0'.repeat(64) };
    await expect(downloadPinnedArchive(pin, directory, async () => {
      const response = new Response('not consumed', { status: 200 });
      Object.defineProperty(response, 'url', { value: 'http://attacker.invalid/test.zip' });
      return response;
    })).rejects.toThrow('redirected outside approved HTTPS hosts');
    expect(readdirSync(directory)).toEqual([]);
  });
});
