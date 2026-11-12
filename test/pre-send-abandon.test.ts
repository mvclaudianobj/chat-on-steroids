import { describe, expect, it } from 'vitest';
import { preSendAbandonRescuable } from '../src/main/session/continuation.js';

const entry = (error: string | null, over: Partial<Parameters<typeof preSendAbandonRescuable>[0]> = {}) => ({
  state: 'aborted', error, openingFailures: 0, handoffId: '2026-11-12-abc', destinationSend: { state: 'not-attempted' }, ...over
});

describe('pre-send abandonment rescue', () => {
  it.each([
    ['the browser could not start the chat — the Project could not be opened; nothing was sent', 1, true],
    ['the browser could not start the chat — the Project could not be opened; nothing was sent', 0, true],
    ['the chat this app opened did not report back in time (built-in Chromium extension; last step: sending the task)', 0, true],
    ['it took too long and was given up on', 0, true],
    ['no page picked this command up before its deadline', 0, true],
    ['browser never picked up the saved handoff after 2 attempts; source chat is available again', 2, true],
    ['browser never picked up the saved handoff after 2 attempts; source chat is available again', 1, false],
    ['the user cancelled the continuation', 0, false],
    [null, 0, false]
  ])('error %j with %i opening failures -> %s', (error, failures, expected) => {
    expect(preSendAbandonRescuable(entry(error, { openingFailures: failures }))).toBe(expected);
  });

  it('never rescues a ticket whose page may already have sent the brief', () => {
    for (const state of ['dispatched-unresolved', 'sent', 'confirmed'])
      expect(preSendAbandonRescuable(entry('it took too long and was given up on', { destinationSend: { state } }))).toBe(false);
  });

  it('needs an aborted ticket with a saved handoff', () => {
    expect(preSendAbandonRescuable(entry('it took too long and was given up on', { state: 'claimed' }))).toBe(false);
    expect(preSendAbandonRescuable(entry('it took too long and was given up on', { handoffId: null }))).toBe(false);
  });
});
