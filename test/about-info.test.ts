import { describe, expect, it } from 'vitest';
import { aboutSupportText, cleanCommit, cleanVersion } from '../src/shared/about-info.js';

const base = { appVersion: '2.1.51.8', extensionVersion: '2.1.51.8', tunnelVersion: '0.4.1', commit: '39cf1c04', platform: 'Linux', arch: 'x64' };

describe('support text', () => {
  it('lists the versions, the build and the platform', () => {
    expect(aboutSupportText(base)).toBe('Chat Marks 2.1.51.8\nExtension: 2.1.51.8\nTunnel client: 0.4.1\nBuild: 39cf1c04\nPlatform: Linux x64');
  });
  it('omits the build line without a hash and says what is missing', () => {
    expect(aboutSupportText({ ...base, commit: null, extensionVersion: null, tunnelVersion: null }))
      .toBe('Chat Marks 2.1.51.8\nExtension: not connected\nTunnel client: unknown\nPlatform: Linux x64');
  });
  it('never carries a path, a multi-line value or anything that is not a version or a hash', () => {
    expect(cleanVersion('/home/user/app')).toBeNull();
    expect(cleanVersion('1.0\nsecret')).toBeNull();
    expect(cleanCommit('/home/user')).toBeNull();
    expect(cleanCommit('ABCDEF12')).toBeNull();
    const text = aboutSupportText({ ...base, commit: '/home/me/x', tunnelVersion: '/opt/tunnel', platform: 'Linux\nroot' });
    expect(text).not.toContain('/home');
    expect(text).not.toContain('/opt');
    expect(text.split('\n')).toHaveLength(4);
  });
});

describe('build commit injection', () => {
  it('uses a valid BUILD_COMMIT, ignores an invalid one, and yields only a short hex hash', async () => {
    const { buildCommit } = await import('../electron.vite.config.js');
    const saved = process.env.BUILD_COMMIT;
    try {
      process.env.BUILD_COMMIT = 'ABCDEF123456';
      expect(buildCommit()).toBe('abcdef12');
      process.env.BUILD_COMMIT = '/home/me/x';
      expect(buildCommit() ?? '').toMatch(/^(?:[0-9a-f]{7,12})?$/);
    } finally { if (saved === undefined) delete process.env.BUILD_COMMIT; else process.env.BUILD_COMMIT = saved; }
  });
});
