import { describe, expect, it, vi } from 'vitest';
import { createClaudeMemClient } from '../src/main/brain/claude-mem-client.js';
import type { ClaudeMemRecord } from '../src/main/brain/claude-mem-import.js';

const record: ClaudeMemRecord = { id: 'a'.repeat(64), namespace: 'slot:2', source: 'native', sessionId: 'session-0002', seq: 7, role: 'assistant', content: 'A safe decision.' };

describe('native claude-mem v16.1.3 client contract', () => {
  it('accepts only an explicit loopback HTTP endpoint', () => {
    expect(() => createClaudeMemClient('http://example.com:37777')).toThrow(/127.0.0.1/);
    expect(() => createClaudeMemClient('http://127.0.0.1:37777')).not.toThrow();
    expect(() => createClaudeMemClient('http://127.0.0.1:8701')).toThrow(/127.0.0.1/);
    expect(() => createClaudeMemClient('https://127.0.0.1:37777')).toThrow(/127.0.0.1/);
    expect(() => createClaudeMemClient('http://user@127.0.0.1:37777')).toThrow(/127.0.0.1/);
  });

  it('saves with the proven manual memory schema and slot-scoped idempotency metadata', async () => {
    const fetcher = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => new Response(JSON.stringify({ success: true, id: 42 }), { status: 200 }));
    const client = createClaudeMemClient('http://127.0.0.1:37777', fetcher as typeof fetch);
    await client.save(record);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe('http://127.0.0.1:37777/api/memory/save');
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ project: 'chat-marks-slot-2', text: 'A safe decision.', metadata: {
      sourceFingerprint: record.id, namespace: 'slot:2', sessionId: 'session-0002', seq: 7, platformSource: 'chat-marks'
    } });
    expect(init?.redirect).toBe('error');
    expect(init?.credentials).toBe('omit');
  });

  it('deletes one exact observation id and treats a prior deletion as an idempotent ACK', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, id: 42 }), { status: 200 }))
      .mockResolvedValueOnce(new Response('', { status: 404 }));
    const client = createClaudeMemClient('http://127.0.0.1:37777', fetcher as typeof fetch);
    await client.deleteObservation('42');
    await client.deleteObservation('42');
    expect(fetcher.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ['http://127.0.0.1:37777/api/observation/42', 'DELETE'],
      ['http://127.0.0.1:37777/api/observation/42', 'DELETE']
    ]);
    await expect(client.deleteObservation('0')).rejects.toThrow(/Invalid/);
  });

  it('discovers only exact-session observations across the app-owned projects', async () => {
    const requested: string[] = [];
    const fetcher = vi.fn(async (url: URL | RequestInfo) => {
      const parsed = new URL(String(url)); requested.push(parsed.searchParams.get('project')!);
      const project = parsed.searchParams.get('project')!;
      return new Response(JSON.stringify({ items: [
        { id: 71, project, metadata: JSON.stringify({ source: 'chat-marks-native', sessionId: 'session-0002' }) },
        { id: 72, project, metadata: { source: 'chat-marks-native', sessionId: 'session-0003' } },
        { id: 73, project, metadata: { source: 'other', sessionId: 'session-0002' } }
      ], hasMore: false, offset: 0, limit: 100 }), { status: 200 });
    });
    const client = createClaudeMemClient('http://127.0.0.1:37777', fetcher as typeof fetch);
    await expect(client.discoverSessionObservations('session-0002')).resolves.toEqual([{ id: '71' }]);
    expect(requested).toEqual(['chat-marks-slot-1', 'chat-marks-slot-2', 'chat-marks-slot-3', 'chat-marks-history']);
  });

  it('refuses legacy discovery when the upstream listing was capped before all records were read', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ items: [], hasMore: false, offsetCapReached: true }), { status: 200 }));
    const client = createClaudeMemClient('http://127.0.0.1:37777', fetcher as typeof fetch);
    await expect(client.discoverSessionObservations('session-0002')).rejects.toThrow(/offset limit/);
  });

  it('saves slotless historical sessions to the history namespace', async () => {
    const fetcher = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => new Response(JSON.stringify({ success: true, id: 43 }), { status: 200 }));
    const client = createClaudeMemClient('http://127.0.0.1:37777', fetcher as typeof fetch);
    await client.save({ ...record, namespace: 'history' });
    const [, init] = fetcher.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toMatchObject({ project: 'chat-marks-history', metadata: { namespace: 'history' } });
  });

  it('rejects non-canonical slot namespace spellings on save', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ success: true, id: 43 }), { status: 200 }));
    const client = createClaudeMemClient('http://127.0.0.1:37777', fetcher as typeof fetch);
    await expect(client.save({ ...record, namespace: 'slot:01' as ClaudeMemRecord['namespace'] })).rejects.toThrow(/Invalid claude-mem record identity/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('requires an explicit slot and bounds the observation search to its project', async () => {
    const fetcher = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => new Response(JSON.stringify({ observations: [
      { id: 11, title: 'Remembered', narrative: 'A safe note.', score: 0.8, project: 'chat-marks-slot-3', metadata: { namespace: 'slot:3' } },
      { id: 12, title: 'Other slot', narrative: 'Must not be returned from another project.' }
    ] }), { status: 200 }));
    const client = createClaudeMemClient('http://127.0.0.1:37777', fetcher as typeof fetch);
    const hits = await client.recall(3, 'what matters', 99);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ id: 'claude-mem:slot:3:11', namespace: 'slot:3', title: 'Remembered', content: 'A safe note.' });
    const [url] = fetcher.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.pathname).toBe('/api/search');
    expect(parsed.searchParams.get('projects')).toBe('chat-marks-slot-3');
    expect(parsed.searchParams.get('type')).toBe('observations');
    expect(parsed.searchParams.get('format')).toBe('json');
    expect(parsed.searchParams.get('limit')).toBe('12');
  });

  it('does not search legacy history implicitly for an ordinary slot recall', async () => {
    const requested: string[] = [];
    const fetcher = vi.fn(async (url: URL | RequestInfo) => {
      const parsed = new URL(String(url));
      const project = parsed.searchParams.get('projects')!;
      requested.push(project);
      const observations = [{ id: 22, title: 'Legacy', narrative: 'Must not cross into ordinary slot recall.',
        project: 'chat-marks-history', metadata: { namespace: 'history' } }];
      return new Response(JSON.stringify({ observations }), { status: 200 });
    });
    const client = createClaudeMemClient('http://127.0.0.1:37777', fetcher as typeof fetch);
    const hits = await client.recall(2, 'remember');
    expect(requested).toEqual(['chat-marks-slot-2']);
    expect(hits).toEqual([]);
  });

  it('searches legacy history only after explicit opt-in and validates its namespace', async () => {
    const requested: string[] = [];
    const fetcher = vi.fn(async (url: URL | RequestInfo) => {
      const parsed = new URL(String(url));
      const project = parsed.searchParams.get('projects')!;
      requested.push(project);
      return new Response(JSON.stringify({ observations: [
        { id: 31, narrative: 'Legacy cross-slot memory.', project, metadata: { namespace: project === 'chat-marks-history' ? 'history' : 'slot:1' } },
        { id: 32, narrative: 'Wrong namespace proof.', project, metadata: { namespace: project === 'chat-marks-history' ? 'slot:1' : 'slot:3' } }
      ] }), { status: 200 });
    });
    const client = createClaudeMemClient('http://127.0.0.1:37777', fetcher as typeof fetch);
    const hits = await client.recall(1, 'remember', 4, { includeHistory: true });
    expect(requested).toEqual(['chat-marks-slot-1', 'chat-marks-history']);
    expect(hits.map(hit => hit.namespace)).toEqual(['slot:1', 'history']);
    expect(hits[1]).toMatchObject({ id: 'claude-mem:history:31', content: 'Legacy cross-slot memory.' });
    const bounded = await client.recall(1, 'remember', 1, { includeHistory: true });
    expect(bounded).toHaveLength(1);
    expect(bounded[0]?.namespace).toBe('history');
    expect(requested.slice(2)).toEqual(['chat-marks-slot-1', 'chat-marks-history']);
  });

  it('rejects unacknowledged saves and oversized responses without leaking payloads', async () => {
    const rejected = createClaudeMemClient('http://127.0.0.1:37777', vi.fn(async () => new Response('{}', { status: 503 })) as typeof fetch);
    await expect(rejected.save(record)).rejects.toThrow('HTTP 503');
    const oversized = createClaudeMemClient('http://127.0.0.1:37777', vi.fn(async () => new Response('x'.repeat(1_048_577))) as typeof fetch);
    await expect(oversized.recall(1, 'query')).rejects.toThrow(/size limit/);
  });
});
