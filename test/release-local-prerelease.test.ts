import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script
import { maySkipTagBindingForDryRun, parseArgs, releaseArtifactsDirectory } from '../scripts/release-local.mjs';

describe('release-local --prerelease', () => {
  it('defaults to a stable (latest) release', () => {
    expect(parseArgs(['--tag', 'v2.1.50']).prerelease).toBe(false);
  });
  it('publishes as a pre-release only when asked', () => {
    expect(parseArgs(['--tag', 'v2.1.50', '--prerelease']).prerelease).toBe(true);
  });

  it('keeps Firefox included by default and requires a named omission mode', () => {
    expect(parseArgs(['--tag', 'v2.1.58.1']).firefoxMode).toBe('included');
    expect(parseArgs(['--tag', 'v2.1.58.1', '--firefox-mode', 'omitted']).firefoxMode).toBe('omitted');
    expect(parseArgs(['--tag', 'v2.1.58.1', '--firefox-mode=omitted']).firefoxMode).toBe('omitted');
    expect(() => parseArgs(['--tag', 'v2.1.58.1', '--firefox-mode', 'auto'])).toThrow(/firefoxMode must be included or omitted/);
  });

  it('allows an untagged dry-run only for the explicit eight-file Firefox-omitted mode', () => {
    expect(maySkipTagBindingForDryRun({ dryRun: true, firefoxMode: 'omitted' })).toBe(true);
    expect(maySkipTagBindingForDryRun({ dryRun: true, firefoxMode: 'included' })).toBe(false);
    expect(maySkipTagBindingForDryRun({ dryRun: false, firefoxMode: 'omitted' })).toBe(false);
  });

  it('accepts immutable prebuilt assets only in the named eight-file mode with their source SHA', () => {
    const source = '33cd1145b3e8bbe1b9e387616672d6c9eae87205';
    expect(parseArgs(['--tag', 'v2.1.58.1', '--dry-run', '--firefox-mode', 'omitted', '--artifact-dir', '/tmp/candidate', '--artifact-source-commit', source]))
      .toMatchObject({ artifactDir: '/tmp/candidate', artifactSourceCommit: source });
    expect(parseArgs(['--tag', 'v2.1.58.1', '--firefox-mode', 'omitted', '--artifact-dir', '/tmp/candidate', '--artifact-source-commit', source]))
      .toMatchObject({ dryRun: false, artifactDir: '/tmp/candidate', artifactSourceCommit: source });
    expect(releaseArtifactsDirectory({ artifactDir: '/tmp/candidate', releaseDir: '/tmp/worktree/release' })).toBe('/tmp/candidate');
    expect(releaseArtifactsDirectory({ releaseDir: '/tmp/worktree/release' })).toBe('/tmp/worktree/release');
    expect(() => parseArgs(['--tag', 'v2.1.58.1', '--artifact-dir', '/tmp/candidate', '--artifact-source-commit', source]))
      .toThrow(/--artifact-dir permitido SOMENTE com --firefox-mode omitted/);
    expect(() => parseArgs(['--tag', 'v2.1.58.1', '--dry-run', '--firefox-mode', 'omitted', '--artifact-dir', '/tmp/candidate']))
      .toThrow(/requer --artifact-source-commit/);
  });
});
