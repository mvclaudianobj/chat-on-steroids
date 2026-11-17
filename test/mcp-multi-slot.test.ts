import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// This HTTP-route test does not exercise the optional WhatsApp notification adapter.
vi.mock('../src/main/notification-center.js', () => ({}));

const { startMcpServer } = await import('../src/main/mcp/server.js');
const { defaultConfig, initConfigPath } = await import('../src/main/config.js');
const cfg = defaultConfig();
const context = (profile: string) => () => ({
  roots: [], caps: cfg.capabilities, readOnly: true, setupProfileId: profile
});
let dir = '';
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'marks-mcp-slots-')); initConfigPath(dir); });
afterEach(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });

const metadata = (url: string) => {
  const parsed = new URL(url);
  parsed.pathname = `/.well-known/oauth-protected-resource${parsed.pathname}`;
  return fetch(parsed);
};

it('dedicated Slot 2 listener never publishes Slot 1 routes or rotates its live proof tokens', async () => {
  const primary = await startMcpServer(context('profile-1'));
  const original = primary.probeHeaders;
  const existing = primary.urls.core;
  const secondary = await startMcpServer(context('profile-2'), {}, {
    dedicatedSlot: 2,
    additionalSlots: [{ slot: 2, getContext: context('profile-2'), admit: () => true }]
  });
  try {
    expect(secondary.slotUrls?.[1]).toBeUndefined();
    expect(secondary.slotUrls?.[2]?.core).toContain('/mcp/slot-2/core/');
    expect(secondary.probeHeaders).not.toEqual(primary.probeHeaders);
    expect(primary.probeHeaders).toEqual(original);
    expect((await metadata(existing)).status).toBe(200);
    expect((await metadata(secondary.slotUrls![2]!.core)).status).toBe(200);
    const injectedPrimary = new URL(secondary.slotUrls![2]!.core);
    injectedPrimary.pathname = new URL(existing).pathname;
    expect((await fetch(injectedPrimary)).status).toBe(404);
    await secondary.stop();
    // Slot 2's dedicated listener may stop/restart, but Slot 1's listener and
    // its bearer URL must remain live throughout that independent lifecycle.
    expect((await metadata(existing)).status).toBe(200);
    const reconnected = await startMcpServer(context('profile-2'), {}, {
      dedicatedSlot: 2,
      additionalSlots: [{ slot: 2, getContext: context('profile-2'), admit: () => true }]
    });
    expect((await metadata(existing)).status).toBe(200);
    expect((await metadata(reconnected.slotUrls![2]!.core)).status).toBe(200);
    await reconnected.stop();
    expect((await metadata(existing)).status).toBe(200);
  } finally {
    await secondary.stop();
    await primary.stop();
  }
});

it('serves isolated slot routes without changing the legacy Slot 1 paths', async () => {
  let allowed = false;
  const endpoint = await startMcpServer(context('profile-1'), { core: 'a'.repeat(43) }, {
    additionalSlots: [{ slot: 2, getContext: context('profile-2'), admit: () => allowed, kept: { core: 'b'.repeat(43) } }]
  });
  try {
    expect(new URL(endpoint.urls.core).pathname).toBe(`/mcp/core/${'a'.repeat(43)}`);
    expect(new URL(endpoint.slotUrls![2]!.core).pathname).toBe(`/mcp/slot-2/core/${'b'.repeat(43)}`);
    expect((await metadata(endpoint.urls.core)).status).toBe(200);
    expect((await metadata(endpoint.slotUrls![2]!.core)).status).toBe(503);
    allowed = true;
    expect((await metadata(endpoint.slotUrls![2]!.core)).status).toBe(200);
    const wrong = endpoint.slotUrls![2]!.core.replace('/core/', '/plugins/');
    expect((await metadata(wrong)).status).toBe(404);
    endpoint.drainSlot!(2);
    expect((await metadata(endpoint.slotUrls![2]!.core)).status).toBe(503);
    expect((await metadata(endpoint.urls.core)).status).toBe(200);
  } finally { await endpoint.stop(); }
});

it('fails closed on duplicate additional slot owners', async () => {
  await expect(startMcpServer(context('profile-1'), {}, {
    additionalSlots: [
      { slot: 2, getContext: context('profile-2'), admit: () => true },
      { slot: 2, getContext: context('profile-3'), admit: () => true }
    ]
  })).rejects.toThrow(/duplicate MCP slot owner/);
});

it('rejects missing Setup identity and bearer tokens reused between owners', async () => {
  await expect(startMcpServer(context('profile-1'), {}, {
    additionalSlots: [{ slot: 2, getContext: context(''), admit: () => true }]
  })).rejects.toThrow(/bound Setup profile/);
  await expect(startMcpServer(context('profile-1'), { core: 'a'.repeat(43) }, {
    additionalSlots: [{ slot: 2, getContext: context('profile-2'), admit: () => true, kept: { desktop: 'a'.repeat(43) } }]
  })).rejects.toThrow(/token belongs to another owner/);
});

it('fails closed when a live admission callback throws', async () => {
  const endpoint = await startMcpServer(context('profile-1'), {}, {
    additionalSlots: [{ slot: 2, getContext: context('profile-2'), admit: () => { throw new Error('owner unavailable'); } }]
  });
  try {
    expect((await metadata(endpoint.slotUrls![2]!.core)).status).toBe(503);
    expect((await metadata(endpoint.urls.core)).status).toBe(200);
  } finally { await endpoint.stop(); }
});
