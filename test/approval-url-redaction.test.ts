import { describe, expect, it } from 'vitest';
import { cooApprovalCardExcerpt } from '../src/main/company-coo-approval.js';
import { redactSecretText } from '../src/main/redaction.js';

const CASES: Array<[string, string, string]> = [
  ['token query', 'GET https://api.example.test/v1/items?token=abc123SECRETvalue&page=2', 'abc123SECRETvalue'],
  ['api_key query', 'curl https://api.example.test/v1?api_key=sk-live-9f8e7d6c5b4a', 'sk-live-9f8e7d6c5b4a'],
  ['access_token query', 'https://x.test/cb?access_token=ya29.A0ARrdaMsecretpart&state=1', 'ya29.A0ARrdaMsecretpart'],
  ['password query', 'https://x.test/login?user=a&password=hunter2hunter2', 'hunter2hunter2'],
  ['aws signed url', 'https://bucket.s3.amazonaws.com/key?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20260101&X-Amz-Signature=0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef'],
  ['gcs signed url', 'https://storage.googleapis.com/b/o?X-Goog-Credential=svc%40p.iam&X-Goog-Signature=fedcba9876543210fedcba9876543210', 'fedcba9876543210fedcba9876543210'],
  ['sas signature', 'https://acct.blob.core.windows.net/c/b?sv=2022-11-02&sig=Zm9vYmFyU0lHTkFUVVJF%3D&se=2026-12-01', 'Zm9vYmFyU0lHTkFUVVJF'],
  ['userinfo', 'git clone https://deploy:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/org/repo.git', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['fragment token', 'https://x.test/cb#access_token=fragmentSECRET123&type=bearer', 'fragmentSECRET123']
];
describe('credentials in query strings and signed URLs never reach the card excerpt', () => {
  it.each(CASES)('redacts %s', (_label, line, secret) => {
    expect(cooApprovalCardExcerpt([line], redactSecretText).join('\n')).not.toContain(secret);
  });
  it('keeps a plain non-secret URL readable', () => {
    expect(cooApprovalCardExcerpt(['curl https://api.example.test/v1/status?page=2'], redactSecretText).join('\n')).toContain('api.example.test');
  });
});
