import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('initializes unfinished-resume handling before live state can trigger reconnect checks', () => {
  const source = readFileSync(new URL('../src/renderer/main.ts', import.meta.url), 'utf8');
  const initialized = source.indexOf('const unfinishedResumeModal = initUnfinishedResumeModal(api);');
  const subscribed = source.indexOf('api.onStateChanged(next => apply(next, true));');

  expect(initialized).toBeGreaterThanOrEqual(0);
  expect(subscribed).toBeGreaterThan(initialized);
});
