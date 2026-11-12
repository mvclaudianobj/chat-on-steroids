#!/usr/bin/env node
/**
 * Standalone MCP adapter for Chat Marks' opt-in loopback Control API.
 * UserData discovery is deliberately local. Never prints the bearer token.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

export function userDataCandidates(env = process.env, home = os.homedir(), platform = process.platform) {
  if (env.CHAT_MARKS_USERDATA?.trim()) {
    return [path.resolve(env.CHAT_MARKS_USERDATA.trim())];
  }
  const base = platform === 'win32' ? env.APPDATA || path.join(home, 'AppData', 'Roaming')
    : platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
      : env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [...new Set([
    path.join(base, 'chatmarks'),
    path.join(base, 'ChatMarks'),
    path.join(base, 'chat-on-steroids'),
    path.join(base, 'Chat On Steroids')
  ])];
}

export async function findControlEndpoint(candidates, read = fs.readFile) {
  for (const userData of candidates) {
    try {
      const file = path.join(userData, 'control-api', 'endpoint.json');
      const endpoint = JSON.parse(await read(file, 'utf8'));
      if (endpoint.protocol !== 1 || !Number.isInteger(endpoint.port) ||
          endpoint.port < 1 || endpoint.port > 65535) continue;
      return { userData, endpoint };
    } catch (error) {
      if (error?.code === 'ENOENT' || error instanceof SyntaxError) continue;
      throw error;
    }
  }
  throw new Error('Chat Marks Control API unavailable. Enable it in the app and check the userData profile.');
}

const TOOLS = [
  { name: 'chat_marks_status', description: 'Read Chat Marks local app and connector status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'chat_marks_sessions', description: 'List bounded local Chat Marks sessions.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false } },
  { name: 'chat_marks_health', description: 'Read local Control API readiness, without secrets.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'chat_marks_rename_session', description: 'Rename an existing local chat, when Control API actions are enabled.',
    inputSchema: { type: 'object', properties: {
      sessionId: { type: 'string', pattern: '^[0-9a-z-]{8,64}$' },
      title: { type: 'string', minLength: 1, maxLength: 160 }
    }, required: ['sessionId', 'title'], additionalProperties: false } },
  { name: 'chat_marks_read_control', description: 'Read bounded projects, notification events or Company metadata; never expose credentials.',
    inputSchema: { type: 'object', properties: {
      resource: { type: 'string', enum: ['projects', 'notifications', 'company-bindings', 'company-config'] }
    }, required: ['resource'], additionalProperties: false } }
];
const ROUTES = { chat_marks_status: '/v1/status', chat_marks_sessions: '/v1/sessions', chat_marks_health: '/v1/health',
  chat_marks_rename_session: '/v1/sessions', chat_marks_read_control: '/v1' };
const CONTROL_READ_PATHS = Object.freeze({ projects: '/v1/projects', notifications: '/v1/notifications',
  'company-bindings': '/v1/company/bindings', 'company-config': '/v1/company/config' });

export async function callControl(name, args = {}, options = {}) {
  const route = ROUTES[name];
  if (!route) throw new Error('Unknown MCP tool.');
  if (name === 'chat_marks_sessions' && args.limit !== undefined &&
      (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)) throw new Error('Invalid session limit.');
  if (name === 'chat_marks_rename_session' &&
    (typeof args.sessionId !== 'string' || !/^[0-9a-z-]{8,64}$/.test(args.sessionId) ||
     typeof args.title !== 'string' || !args.title.trim() || args.title.length > 160 ||
     Object.keys(args).some(key => key !== 'sessionId' && key !== 'title'))) throw new Error('Invalid rename request.');
  if (name === 'chat_marks_read_control' &&
      (typeof args.resource !== 'string' || !Object.hasOwn(CONTROL_READ_PATHS, args.resource) ||
       Object.keys(args).some(key => key !== 'resource'))) throw new Error('Invalid control resource.');
  const { userData, endpoint } = await findControlEndpoint(options.candidates ?? userDataCandidates());
  const token = (await fs.readFile(path.join(userData, 'control-api', 'token'), 'utf8')).trim();
  if (!token) throw new Error('Control API token unavailable.');
  const url = new URL(route, `http://127.0.0.1:${endpoint.port}`);
  if (name === 'chat_marks_sessions' && args.limit !== undefined) url.searchParams.set('limit', String(args.limit));
  const rename = name === 'chat_marks_rename_session';
  if (rename) url.pathname += `/${args.sessionId}/rename`;
  if (name === 'chat_marks_read_control') url.pathname = CONTROL_READ_PATHS[args.resource];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await (options.fetch ?? fetch)(url, {
      method: rename ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, ...(rename ? { 'Content-Type': 'application/json' } : {}) },
      ...(rename ? { body: JSON.stringify({ title: args.title.trim() }) } : {}), signal: controller.signal
    });
    if (!response.ok) throw new Error(`Chat Marks Control API responded HTTP ${response.status}.`);
    const result = await response.json();
    return JSON.stringify(result);
  } finally { clearTimeout(timer); }
}

export function handleMcp(message, call = callControl) {
  const id = message?.id;
  const method = message?.method;
  if (id === undefined || id === null) return null; // notifications are never answered
  const reply = result => ({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') return Promise.resolve(reply({
    protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'chat-marks-control', version: '1.0.0' }
  }));
  if (method === 'ping') return Promise.resolve(reply({}));
  if (method === 'tools/list') return Promise.resolve(reply({ tools: TOOLS }));
  if (method !== 'tools/call') return Promise.resolve({ jsonrpc: '2.0', id,
    error: { code: -32601, message: 'Unsupported MCP method.' } });
  const name = message?.params?.name;
  if (!Object.hasOwn(ROUTES, name)) return Promise.resolve(reply({
    content: [{ type: 'text', text: 'Unknown Chat Marks tool.' }], isError: true
  }));
  return Promise.resolve().then(() => call(name, message.params?.arguments ?? {}))
    .then(value => reply({ content: [{ type: 'text', text: value }] }))
    .catch(() => reply({ content: [{ type: 'text', text: 'Chat Marks local control request failed.' }], isError: true }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let pending = Promise.resolve();
  lines.on('line', line => {
    pending = pending.then(async () => {
      let request;
      try { request = JSON.parse(line); } catch { return; }
      const response = await handleMcp(request);
      if (response !== null) process.stdout.write(JSON.stringify(response) + '\n');
    }).catch(() => undefined);
  });
}
