import { describe, expect, it } from 'vitest';
import { uniqueLocalResumeEvidence } from '../src/main/resume-dispatch-evidence.js';
import { resumeBootstrapText } from '../src/main/session/handoff.js';

describe('local-only unresolved destination evidence', () => {
  const token = 'local-proof-token-888';
  const text = resumeBootstrapText('The saved handoff is not a title or a URL', token);
  it('keeps one exact native user-message identity, not assistant text or unrelated messages', () => {
    const one = { kind: 'user_message', text, messageId: 'native-message-1' };
    const result = uniqueLocalResumeEvidence([one, { ...one }, {
      kind: 'assistant_message', text, messageId: 'other'
    }, { kind: 'user_message', text: 'unrelated', messageId: 'unrelated' }]);
    expect(result).toEqual({ candidates: [{ token, text, messageId: 'native-message-1' }], ambiguous: [] });
  });
  it('refuses competing identities and never picks the first candidate', () => {
    const result = uniqueLocalResumeEvidence([
      { kind: 'user_message', text, messageId: 'native-B' },
      { kind: 'user_message', text, messageId: 'native-C' }
    ]);
    expect(result).toEqual({ candidates: [], ambiguous: [token] });
  });
  it('does not infer ownership from a title or ordinary text', () => {
    expect(uniqueLocalResumeEvidence([
      { kind: 'user_message', text: 'Continue this session, please', messageId: 'native-1' },
      { kind: 'user_message', text: 'A RESUME marker in prose', messageId: 'native-2' }
    ])).toEqual({ candidates: [], ambiguous: [] });
  });
});
