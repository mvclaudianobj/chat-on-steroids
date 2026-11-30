/** Narrow client for the bundled claude-mem 16.1.3 loopback HTTP contract. */
import { redactSecretText } from '../redaction.js';
import { redactVaultText } from '../marks-vault-redaction.js';
import type { ClaudeMemIngestSink, ClaudeMemRecord } from './claude-mem-import.js';

export interface ClaudeMemClientHit {
  id: string;
  namespace: `slot:${1 | 2 | 3}` | 'history';
  content: string;
  title?: string;
  score?: number;
}
export interface ClaudeMemDiscoveredObservation { id: string; sourceFingerprint?: string }

export interface ClaudeMemClient {
  save: ClaudeMemIngestSink;
  deleteObservation(remoteId: string): Promise<void>;
  discoverSessionObservations(sessionId: string): Promise<ClaudeMemDiscoveredObservation[]>;
  recall(slot: 1 | 2 | 3, query: string, limit?: number, options?: { includeHistory?: boolean }): Promise<ClaudeMemClientHit[]>;
  searchHistory(query: string, limit?: number): Promise<ClaudeMemClientHit[]>;
}

const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_TEXT_CHARS = 12_000;
const MAX_QUERY_CHARS = 1_000;
const clean = (text: string): string => redactVaultText(redactSecretText(text));

function validatedBaseUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('Invalid claude-mem URL'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.port === '8701' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('claude-mem must use an explicit 127.0.0.1 URL');
  return url;
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function observationId(value: unknown): string | null {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const id = String(value);
  return /^[1-9][0-9]{0,18}$/.test(id) ? id : null;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) as unknown; } catch { throw new Error('claude-mem returned invalid JSON'); }
}

/** Construct per integration owner. Tests inject fetch; production supplies the owned loopback URL. */
export function createClaudeMemClient(rawBaseUrl: string, fetcher: typeof fetch = fetch): ClaudeMemClient {
  const base = validatedBaseUrl(rawBaseUrl);
  const request = async (pathname: string, init: RequestInit, notFoundIsSuccess = false): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetcher(new URL(pathname, base), {
        ...init, redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(2_000)
      });
    } catch { throw new Error('claude-mem loopback request failed'); }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('claude-mem response exceeded its size limit');
    }
    let text: string;
    try { text = await response.text(); } catch { throw new Error('claude-mem response could not be read'); }
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) throw new Error('claude-mem response exceeded its size limit');
    if (notFoundIsSuccess && response.status === 404) return null;
    if (!response.ok) throw new Error(`claude-mem returned HTTP ${response.status}`);
    return parseJson(text);
  };

  const save: ClaudeMemIngestSink = async (record: ClaudeMemRecord): Promise<string> => {
    const text = clean(record.content).slice(0, MAX_TEXT_CHARS).trim();
    if (!text) throw new Error('claude-mem rejected empty redacted text');
    const namespace = record.namespace;
    if (namespace !== 'history' && namespace !== 'slot:1' && namespace !== 'slot:2' && namespace !== 'slot:3')
      throw new Error('Invalid claude-mem record identity');
    const slot = namespace === 'history' ? null : Number(namespace.slice('slot:'.length));
    if ((slot !== null && ![1, 2, 3].includes(slot)) || !/^[a-f0-9]{64}$/.test(record.id)) throw new Error('Invalid claude-mem record identity');
    const project = slot === null ? 'chat-marks-history' : `chat-marks-slot-${slot}`;
    const payload = {
      text,
      title: `Chat Marks ${record.role} message`,
      project,
      metadata: {
        source: 'chat-marks-native',
        sourceFingerprint: record.id,
        platformSource: 'chat-marks',
        namespace,
        sessionId: record.sessionId,
        seq: record.seq,
        archived: record.source === 'archived'
      }
    };
    const result = object(await request('/api/memory/save', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
    }));
    const remoteId = observationId(result?.id);
    if (result?.success !== true || !remoteId)
      throw new Error('claude-mem did not acknowledge the memory save');
    return remoteId;
  };

  const deleteObservation: ClaudeMemClient['deleteObservation'] = async remoteId => {
    if (!/^[1-9][0-9]{0,18}$/.test(remoteId)) throw new Error('Invalid claude-mem observation id');
    const result = object(await request(`/api/observation/${remoteId}`, {
      method: 'DELETE', headers: { accept: 'application/json' }
    }, true));
    if (result && result.success !== true) throw new Error('claude-mem did not acknowledge the observation deletion');
  };

  const discoverSessionObservations: ClaudeMemClient['discoverSessionObservations'] = async sessionId => {
    if (!/^[a-zA-Z0-9_-]{8,120}$/.test(sessionId)) throw new Error('Invalid claude-mem session identity');
    const observations = new Map<string, ClaudeMemDiscoveredObservation>();
    for (const project of ['chat-marks-slot-1', 'chat-marks-slot-2', 'chat-marks-slot-3', 'chat-marks-history']) {
      for (let offset = 0; ; offset += 100) {
        if (offset > 10_000) throw new Error('claude-mem session listing exceeded its safe offset limit');
        const params = new URLSearchParams({ project, platformSource: 'chat-marks', offset: String(offset), limit: '100' });
        const page = object(await request(`/api/observations?${params.toString()}`, { method: 'GET', headers: { accept: 'application/json' } }));
        if (!Array.isArray(page?.items) || typeof page.hasMore !== 'boolean') throw new Error('claude-mem returned an invalid observation listing');
        if (page.offsetCapReached === true) throw new Error('claude-mem session listing exceeded its safe offset limit');
        for (const value of page.items) {
          const row = object(value);
          if (!row || row.project !== project) continue;
          let metadata = object(row.metadata);
          if (!metadata && typeof row.metadata === 'string') {
            try { metadata = object(JSON.parse(row.metadata) as unknown); } catch { metadata = null; }
          }
          if (metadata?.source === 'chat-marks-native' && metadata.sessionId === sessionId) {
            const id = observationId(row.id);
            if (!id) throw new Error('claude-mem returned an invalid observation id');
            const sourceFingerprint = typeof metadata.sourceFingerprint === 'string' && /^[a-f0-9]{64}$/.test(metadata.sourceFingerprint)
              ? metadata.sourceFingerprint : undefined;
            observations.set(id, { id, ...(sourceFingerprint ? { sourceFingerprint } : {}) });
          }
        }
        if (!page.hasMore) break;
        if (offset === 10_000) throw new Error('claude-mem listing reached its safe offset limit');
      }
    }
    return [...observations.values()];
  };

  const search = async (project: string, namespace: string, cue: string, limit: number): Promise<ClaudeMemClientHit[]> => {
    if (!cue) return [];
    const params = new URLSearchParams({ query: cue, projects: project, limit: String(limit), type: 'observations', format: 'json' });
    const result = object(await request(`/api/search?${params.toString()}`, { method: 'GET', headers: { accept: 'application/json' } }));
    if (!Array.isArray(result?.observations)) return [];
    const hits: ClaudeMemClientHit[] = [];
    for (const value of result.observations.slice(0, limit)) {
      const row = object(value);
      if (!row) continue;
      let metadata = object(row.metadata);
      if (!metadata && typeof row.metadata === 'string') {
        try { metadata = object(JSON.parse(row.metadata) as unknown); } catch { metadata = null; }
      }
      // Validate the returned project and namespace too; a broad or malformed upstream result fails closed.
      if (row.project !== project || metadata?.namespace !== namespace) continue;
      const rawContent = typeof row.narrative === 'string' ? row.narrative : typeof row.text === 'string' ? row.text : '';
      const content = clean(rawContent).trim().slice(0, MAX_TEXT_CHARS);
      if (!content) continue;
      const id = typeof row.id === 'string' || typeof row.id === 'number' ? String(row.id) : '';
      if (!id) continue;
      const title = typeof row.title === 'string' ? clean(row.title).trim().slice(0, 200) : '';
      hits.push({ id: `claude-mem:${namespace}:${id}`, namespace: namespace as ClaudeMemClientHit['namespace'], content,
        ...(title ? { title } : {}), ...(typeof row.score === 'number' && Number.isFinite(row.score) ? { score: row.score } : {}) });
    }
    return hits;
  };
  const normalizeSearch = (query: string, requestedLimit: number): { cue: string; limit: number } => ({
    cue: clean(query).trim().slice(0, MAX_QUERY_CHARS),
    limit: Math.max(1, Math.min(Math.floor(requestedLimit), 12))
  });
  const searchHistory: ClaudeMemClient['searchHistory'] = async (query, requestedLimit = 6) => {
    const { cue, limit } = normalizeSearch(query, requestedLimit);
    return search('chat-marks-history', 'history', cue, limit);
  };
  const recall: ClaudeMemClient['recall'] = async (slot, query, requestedLimit = 6, options = {}) => {
    const { cue, limit } = normalizeSearch(query, requestedLimit);
    const local = await search(`chat-marks-slot-${slot}`, `slot:${slot}`, cue, limit);
    if (!options.includeHistory) return local;
    const history = await search('chat-marks-history', 'history', cue, limit);
    // Keep slot results first while guaranteeing an explicitly requested history result
    // can be represented even when the slot search fills the entire result budget.
    const slotHits = history.length && local.length >= limit ? local.slice(0, limit - 1) : local.slice(0, limit);
    return [...slotHits, ...history.slice(0, Math.max(0, limit - slotHits.length))];
  };
  return { save, deleteObservation, discoverSessionObservations, recall, searchHistory };
}
