import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script
import { parseArgs } from '../scripts/release-local.mjs';

describe('release-local --prerelease', () => {
  it('defaults to a stable (latest) release', () => {
    expect(parseArgs(['--tag', 'v2.1.50']).prerelease).toBe(false);
  });
  it('publishes as a pre-release only when asked', () => {
    expect(parseArgs(['--tag', 'v2.1.50', '--prerelease']).prerelease).toBe(true);
  });
});
