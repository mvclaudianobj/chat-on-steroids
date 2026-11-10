import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const builderConfig = readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8');
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  description: string;
};
const debConfig = builderConfig.split(/^deb:\s*$/m)[1] ?? '';

describe('Linux deb branding and package migration', () => {
  it('uses Chat Marks metadata and declares replacement of the legacy package', () => {
    expect(debConfig).toContain('packageName: chat-marks');
    expect(debConfig).toContain('synopsis: Chat Marks — desktop workspace for ChatGPT');
    expect(debConfig).toContain('description: Chat Marks — desktop workspace for ChatGPT');
    expect(debConfig).not.toContain(packageJson.description);
    expect(debConfig).toContain('--conflicts=chat-on-steroids');
    expect(debConfig).toContain('--replaces=chat-on-steroids');
    expect(debConfig).toContain('--provides=chat-on-steroids');
  });
});
