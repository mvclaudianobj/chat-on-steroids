import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const secrets = vi.hoisted(() => new Map<string, string>());
vi.mock('../src/main/secrets.js', () => ({
  getSecret: vi.fn(async (key: string) => secrets.get(key) ?? null),
  setSecret: vi.fn(async (key: string, value: string) => { if (value) secrets.set(key, value); else secrets.delete(key); }),
  setSecrets: vi.fn(async (values: Record<string, string>) => {
    for (const [key, value] of Object.entries(values)) { if (value) secrets.set(key, value); else secrets.delete(key); }
  })
}));

import { approveExternalBrowser, authenticatedExternalBrowserSeenAt, externalBrowserCredential,
  externalBrowserId, externalBrowserSlotBinding, noteExternalBrowserSeen, revokeExternalBrowser } from '../src/main/external-browser-slot.js';
import { browserCarriesChatsInSlot, browserServesToolsInSlot, installSlotRoutingBackend,
  resetSlotRoutingForTests } from '../src/main/slot-routing.js';

beforeEach(async () => {
  secrets.clear();
  await revokeExternalBrowser(2);
  await revokeExternalBrowser(3);
});
afterEach(() => resetSlotRoutingForTests());

it('keeps a paired Chrome accessory out of chat ownership and within its authorized slot for tools', async () => {
  const browserId = 'chromeaccessory0000001';
  installSlotRoutingBackend({
    getSlotConfig: slot => ({ slot, enabled: true, label: `Slot ${slot}`, browser: 'cos', externalBrowserEnabled: true,
      tabsToKeepOpen: null, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 3 }),
    slotOfSession: async () => 2,
    connection: slot => ({ slot, state: 'disconnected', browserId: null, seenAt: null })
  });
  await approveExternalBrowser(2, browserId);
  noteExternalBrowserSeen(2, browserId);
  expect(browserCarriesChatsInSlot(2, browserId)).toBe(false);
  expect(browserServesToolsInSlot(2, browserId)).toBe(true);
  expect(browserServesToolsInSlot(1, browserId)).toBe(false);
});

it('serializes cross-slot approval so one external profile cannot be assigned twice concurrently', async () => {
  const browserId = 'chromeprofile0000000001';
  const results = await Promise.allSettled([
    approveExternalBrowser(2, browserId),
    approveExternalBrowser(3, browserId)
  ]);

  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
  expect(await externalBrowserId(2)).not.toBe(await externalBrowserId(3));
  expect([await externalBrowserId(2), await externalBrowserId(3)].filter(id => id === browserId)).toHaveLength(1);
});

it('continues processing slot mutations after one serialized operation rejects', async () => {
  const browserId = 'chromeprofile0000000002';
  await approveExternalBrowser(2, browserId);
  await expect(approveExternalBrowser(3, browserId)).rejects.toThrow(/already assigned/);
  await expect(approveExternalBrowser(3, 'chromeprofile0000000003')).resolves.toMatchObject({
    credential: expect.any(String), generation: expect.any(Number)
  });
  await revokeExternalBrowser(2);
  expect(await externalBrowserId(2)).toBeNull();
});

it('invalidates an in-flight authentication before rotating a same-slot credential', async () => {
  const browserId = 'chromeprofile0000000004';
  const tokenKey = 'slots/2/profiles/external-browser/credential';
  await approveExternalBrowser(2, browserId);
  const oldToken = secrets.get(tokenKey)!;
  let releaseRead!: (value: string | null) => void;
  let reportReadStarted!: () => void;
  const blockedRead = new Promise<string | null>(resolve => { releaseRead = resolve; });
  const readStarted = new Promise<void>(resolve => { reportReadStarted = resolve; });
  let shouldBlock = true;
  vi.mocked((await import('../src/main/secrets.js')).getSecret).mockImplementation(async key => {
    if (key === tokenKey && shouldBlock) {
      shouldBlock = false;
      reportReadStarted();
      return blockedRead;
    }
    return secrets.get(key) ?? null;
  });

  const pendingAuthentication = externalBrowserCredential(2, browserId);
  await readStarted;
  const newToken = (await approveExternalBrowser(2, browserId)).credential;
  expect(newToken).not.toBe(oldToken);
  releaseRead(oldToken);

  expect(await pendingAuthentication).toBeNull();
  const replacementBinding = externalBrowserSlotBinding(2, browserId);
  expect(replacementBinding).not.toBeNull();
  expect(await externalBrowserCredential(2, browserId)).toBe(newToken);
  expect(externalBrowserSlotBinding(2, browserId)).toEqual(replacementBinding);
});

it('clears the prior connection observation when the external profile is revoked', async () => {
  const browserId = 'chromeprofile0000000005';
  await approveExternalBrowser(2, browserId);
  noteExternalBrowserSeen(2, browserId);
  expect(authenticatedExternalBrowserSeenAt(2, browserId)).not.toBeNull();

  await revokeExternalBrowser(2);

  expect(authenticatedExternalBrowserSeenAt(2, browserId)).toBeNull();
  expect(externalBrowserSlotBinding(2, browserId)).toBeNull();
});

it('replaces the one slot credential and invalidates the previous browser profile', async () => {
  const previousId = 'chromeprofile0000000006';
  const replacementId = 'chromeprofile0000000007';
  await approveExternalBrowser(2, previousId);
  const replacement = await approveExternalBrowser(2, replacementId);

  expect(secrets.get('slots/2/profiles/external-browser/credential')).toBe(replacement.credential);
  expect(await externalBrowserId(2)).toBe(replacementId);
  expect(await externalBrowserCredential(2, previousId)).toBeNull();
  expect(await externalBrowserCredential(2, replacementId)).toBe(replacement.credential);
});

it('keeps a revoked slot blocked if secure deletion fails, until a new approval succeeds', async () => {
  const browserId = 'chromeprofile0000000008';
  const original = await approveExternalBrowser(2, browserId);
  const secretsApi = await import('../src/main/secrets.js');
  vi.mocked(secretsApi.setSecret).mockRejectedValueOnce(new Error('storage unavailable'));

  await expect(revokeExternalBrowser(2)).rejects.toThrow('storage unavailable');
  expect(await externalBrowserCredential(2, browserId)).toBeNull();

  const replacement = await approveExternalBrowser(2, browserId);
  expect(replacement.credential).not.toBe(original.credential);
  expect(await externalBrowserCredential(2, browserId)).toBe(replacement.credential);
});
