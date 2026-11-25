/** Route every tool exposed by the pinned Playwright MCP through the paired Chrome accessory. */
import type { CallToolResult } from '@modelcontextprotocol/client';
import { browserControl } from '../browser-control.js';
import { effectiveCapabilities, getConfig } from '../config.js';
import { isChatBlocked } from '../session/blocked-chats.js';
import { conversationAttachment } from '../session/store.js';
import { compactingConversation } from '../session/continuation.js';
import { dormantWorkerNotice, endedWorkerNotice, retiredWorkerForConversation } from '../agents.js';
import { currentCall } from '../mcp/call-context.js';
import { owningSlot } from '../slot-routing.js';
import { logInfo } from '../logger.js';
import type { BrowserResult, BrowserTool } from '../../shared/browser-control.js';
import type { ChatSlot } from '../../shared/slots.js';

type Page = {
  slot: ChatSlot;
  browserId: string;
  tabId: string;
  pageId: string;
  consoleAfter: number;
  networkRequests: Map<number, string>;
  refs: Map<string, string>;
};

/** Exact `tools/list` output from the catalog's pinned @playwright/mcp 0.0.80. */
export const PLAYWRIGHT_MCP_TOOLS_080 = [
  'browser_close', 'browser_resize', 'browser_console_messages', 'browser_handle_dialog',
  'browser_evaluate', 'browser_file_upload', 'browser_drop', 'browser_find', 'browser_fill_form',
  'browser_press_key', 'browser_type', 'browser_navigate', 'browser_navigate_back',
  'browser_network_requests', 'browser_network_request', 'browser_run_code_unsafe',
  'browser_take_screenshot', 'browser_snapshot', 'browser_click', 'browser_drag', 'browser_hover',
  'browser_select_option', 'browser_tabs', 'browser_wait_for'
] as const;

const playwrightTools = new Set<string>(PLAYWRIGHT_MCP_TOOLS_080);
const pages = new Map<string, Page>();
const fallbackTargets = new Map<string, string>();

export function rememberPlaywrightTarget(sessionId: string, url: string): void {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') fallbackTargets.set(sessionId, parsed.href);
  } catch { /* invalid targets are never persisted */ }
}

export function previousPlaywrightTarget(sessionId: string): string | null {
  return fallbackTargets.get(sessionId) ?? null;
}

function response(value: unknown, isError = false): CallToolResult {
  return { isError, content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] };
}

function unsupported(name: string, detail?: string): CallToolResult {
  return response(`não suportado no Chrome acessório: ${name}${detail ? ` (${detail})` : ''}.`, true);
}

function textOf(result: BrowserResult): string {
  const value = result.value;
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof (value as { text?: unknown }).text === 'string')
    return (value as { text: string }).text;
  return JSON.stringify(value ?? '');
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function targetOf(args: Record<string, unknown>): string | null {
  const target = args.target ?? args.ref;
  return typeof target === 'string' && target.length > 0 ? target : null;
}

function imageResponse(result: BrowserResult): CallToolResult {
  if (result.error) return response(result.error, true);
  if (!result.image) return response(result.value);
  return { content: [
    { type: 'text', text: JSON.stringify(result.value ?? {}) },
    { type: 'image', data: result.image.data, mimeType: result.image.mimeType }
  ] };
}

/** Browser tools use the paired Chrome profile exclusively; none can fall through to isolated Chromium. */
export async function callPlaywrightAccessory(name: string, args: Record<string, unknown>, requireAccessory = false): Promise<CallToolResult | null> {
  if (!playwrightTools.has(name)) return requireAccessory && name.startsWith('browser_') ? unsupported(name) : null;
  const ctx = currentCall();
  const sessionId = ctx?.caller.sessionId;
  const conversationId = ctx?.caller.conversationId;
  if (!sessionId || !conversationId) {
    logInfo(`tools: ${name} slot=unknown via=chrome-accessory reason=session-unattributed`);
    return response('Chrome acessório não conectado: não foi possível identificar a sessão deste chat.', true);
  }
  const slot = await owningSlot(sessionId);
  if (!slot) {
    logInfo(`tools: ${name} slot=unknown via=chrome-accessory reason=slot-unresolved`);
    return response('Chrome acessório não conectado: o slot desta sessão não pôde ser confirmado.', true);
  }
  const accessories = browserControl.browsers().filter(client => client.transport === 'chrome-accessory' && client.enabled);
  if (accessories.length !== 1) {
    const reason = accessories.length ? 'multiple-accessories' : 'not-connected';
    logInfo(`tools: ${name} slot=${slot} via=chrome-accessory reason=${reason}`);
    return response('Chrome acessório não conectado: conecte a extensão do Chrome à porta 8701 e tente novamente.', true);
  }
  const accessory = accessories[0]!;
  const owner = `session:${sessionId}`;
  const key = `${slot}:${sessionId}`;
  // Log the public Playwright tool once, regardless of how many lower-level browser RPCs it needs.
  logInfo(`tools: ${name} slot=${slot} via=chrome-accessory`);
  const canUse = async (write: boolean): Promise<boolean> => {
    const capability = write ? 'control' : 'screen';
    const config = getConfig();
    return effectiveCapabilities(config)[capability] && await owningSlot(sessionId) === slot &&
      await conversationAttachment(conversationId, sessionId) === 'current' &&
      !isChatBlocked(conversationId) && !compactingConversation(conversationId) &&
      !retiredWorkerForConversation(conversationId) && !dormantWorkerNotice(conversationId) &&
      !endedWorkerNotice(conversationId) && effectiveCapabilities(getConfig())[capability];
  };
  const run = async (tool: BrowserTool, input: Record<string, unknown>): Promise<BrowserResult> =>
    browserControl.execute(tool, { ...input, browserId: accessory.id }, owner, conversationId,
      () => canUse(tool === 'browser_navigate' || tool === 'browser_action' || tool === 'browser_evaluate' ||
        tool === 'browser_tabs' && ['new', 'close'].includes(String(input.action))), slot);

  const pageForChat = async (): Promise<Page> => {
    const existing = pages.get(key);
    if (existing?.slot === slot && existing.browserId === accessory.id) return existing;
    const created = await run('browser_tabs', { action: 'new', url: 'about:blank' });
    const tabId = (created.value as { tabId?: unknown } | undefined)?.tabId;
    if (created.error || typeof tabId !== 'string') throw new Error(created.error ?? 'Could not open a persistent Chrome tab.');
    const attached = await run('browser_tabs', { action: 'attach', tabId });
    const value = attached.value as { pageId?: unknown } | undefined;
    if (attached.error || typeof value?.pageId !== 'string') throw new Error(attached.error ?? 'Could not attach the Chrome tab.');
    const page: Page = { slot, browserId: accessory.id, tabId, pageId: value.pageId, consoleAfter: 0, networkRequests: new Map(), refs: new Map() };
    pages.set(key, page);
    return page;
  };
  const pageIdFrom = (result: BrowserResult, previous: Page): Page => {
    const next = (result.value as { pageId?: unknown } | undefined)?.pageId;
    if (typeof next === 'string') previous.pageId = next;
    return previous;
  };
  const snapshot = async (page: Page, options: Record<string, unknown> = {}): Promise<BrowserResult> => {
    const result = await run('browser_snapshot', { tabId: page.tabId, pageId: page.pageId, mode: 'auto', maxChars: 24000, maxNodes: 1000, ...options });
    pageIdFrom(result, page);
    const value = record(result.value);
    if (value && typeof value.text === 'string') {
      page.refs.clear();
      value.text = value.text.replace(/\[([^\]]*:(e\d+))\]/g, (match, fullRef: string, alias: string) => {
        if (!fullRef.toLowerCase().startsWith(`${page.pageId.toLowerCase()}:`)) return match;
        page.refs.set(alias, fullRef);
        return `[${alias}]`;
      });
      if (Array.isArray(value.refs)) value.refs = value.refs.map(ref => {
        if (typeof ref !== 'string') return ref;
        const alias = ref.match(/(e\d+)$/)?.[1];
        if (!alias) return ref;
        page.refs.set(alias, ref);
        return alias;
      });
    }
    return result;
  };
  const exactRef = (page: Page, ref: string): string => page.refs.get(ref) ?? ref;
  const action = (page: Page, operation: string, options: Record<string, unknown> = {}): Promise<BrowserResult> =>
    run('browser_action', { tabId: page.tabId, pageId: page.pageId, action: operation, ...options,
      ...(typeof options.ref === 'string' ? { ref: exactRef(page, options.ref) } : {}),
      ...(typeof options.toRef === 'string' ? { toRef: exactRef(page, options.toRef) } : {}) });
  const listedTabs = async (): Promise<{ result: BrowserResult; tabs: Array<Record<string, unknown>> }> => {
    const result = await run('browser_tabs', { action: 'list', offset: 0, limit: 100 });
    const value = record(result.value);
    const tabs = Array.isArray(value?.tabs) ? value.tabs.map(record).filter((row): row is Record<string, unknown> => !!row) : [];
    return { result, tabs };
  };
  const attachListedTab = async (tabId: string): Promise<BrowserResult> => {
    const attached = await run('browser_tabs', { action: 'attach', tabId });
    const pageId = (attached.value as { pageId?: unknown } | undefined)?.pageId;
    if (!attached.error && typeof pageId === 'string') pages.set(key, { slot, browserId: accessory.id, tabId, pageId, consoleAfter: 0, networkRequests: new Map(), refs: new Map() });
    return attached;
  };

  try {
    if (name === 'browser_tabs') {
      const actionName = args.action;
      if (actionName === 'list') {
        const { result } = await listedTabs();
        return response(result.error ?? result.value, !!result.error);
      }
      if (actionName === 'new') {
        const result = await run('browser_tabs', { action: 'new', url: typeof args.url === 'string' ? args.url : 'about:blank' });
        const tabId = (result.value as { tabId?: unknown } | undefined)?.tabId;
        if (result.error || typeof tabId !== 'string') return response(result.error ?? 'Chrome did not return the new tab identity.', true);
        const attached = await attachListedTab(tabId);
        return response(attached.error ?? result.value, !!attached.error);
      }
      if (actionName === 'close' || actionName === 'select') {
        const index = Number(args.index);
        if (!Number.isSafeInteger(index) || index < 0) return response(`${name} requires a nonnegative tab index.`, true);
        const { result, tabs } = await listedTabs();
        if (result.error) return response(result.error, true);
        const tab = tabs[index];
        if (!tab || typeof tab.tabId !== 'string') return response(`Tab index ${index} is not available in the Chrome accessory.`, true);
        if (actionName === 'select') {
          const attached = await attachListedTab(tab.tabId);
          return response(attached.error ?? attached.value, !!attached.error);
        }
        const closed = await run('browser_tabs', { action: 'close', tabId: tab.tabId });
        if (!closed.error && pages.get(key)?.tabId === tab.tabId) pages.delete(key);
        return response(closed.error ?? closed.value, !!closed.error);
      }
      return response(`Unknown browser_tabs action: ${String(actionName)}.`, true);
    }

    if (name === 'browser_file_upload') return unsupported(name, 'o upload de arquivos precisa de seleção de arquivos autorizada pelo app');
    if (name === 'browser_run_code_unsafe') return unsupported(name, 'execução de código Playwright no processo do servidor não é exposta pelo Chrome acessório');

    if (name === 'browser_network_requests') {
      if (args.filename) return unsupported(name, 'salvar em arquivo');
      let filter: RegExp | null = null;
      if (typeof args.filter === 'string') {
        if (args.filter.length > 300) return response('The network filter is too long.', true);
        try { filter = new RegExp(args.filter); } catch { return response('The network filter is not a valid regular expression.', true); }
      }
      const page = await pageForChat();
      const result = await run('browser_network', { tabId: page.tabId, after: 0, limit: 200 });
      if (result.error) return response(result.error, true);
      const value = record(result.value);
      const entries = Array.isArray(value?.entries) ? value.entries.map(record).filter((row): row is Record<string, unknown> => !!row) : [];
      const staticResource = (row: Record<string, unknown>) => /^(image|font|stylesheet|script)$/i.test(String(row.resourceType ?? row.type ?? '')) ||
        /\.(?:css|m?js|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf)(?:[?#]|$)/i.test(String(row.url ?? ''));
      const selected = entries.filter(row => (args.static === true || !staticResource(row) || Number(row.status) >= 400) &&
        (!filter || (filter.lastIndex = 0, filter.test(String(row.url ?? '')))));
      const requests = new Map<number, string>();
      selected.forEach((row, index) => { if (typeof row.requestId === 'string') requests.set(index + 1, row.requestId); });
      page.networkRequests = requests;
      return response(selected.map((row, index) => `${index + 1}. ${row.method ?? 'GET'} ${row.url ?? ''} ${row.status ?? ''}`).join('\n') || 'No matching network requests.');
    }

    if (name === 'browser_network_request') {
      if (args.filename) return unsupported(name, 'salvar em arquivo');
      const index = Number(args.index);
      const page = pages.get(key);
      const requestId = page?.networkRequests.get(index);
      if (!requestId) return response('Run browser_network_requests first; that request index is not retained for this chat.', true);
      const part = args.part;
      if (part === 'request-headers' || part === 'request-body' || part === 'response-headers')
        return unsupported(name, String(part));
      const result = await run('browser_network', { tabId: page!.tabId, requestId, ...(part === 'response-body' || part === undefined ? { body: true } : {}) });
      return response(result.error ?? result.value, !!result.error);
    }

    if (name === 'browser_wait_for') {
      const time = typeof args.time === 'number' ? args.time : (args.text || args.textGone ? 10 : 0);
      if (time < 0 || time > 20) return response('browser_wait_for supports a maximum wait of 20 seconds on the Chrome accessory.', true);
      if (typeof args.text === 'string' && typeof args.textGone === 'string') return response('Specify text or textGone, not both.', true);
      const page = await pageForChat();
      const deadline = Date.now() + time * 1000;
      do {
        const result = await snapshot(page, { maxChars: 24000, maxNodes: 1000 });
        if (result.error) return response(result.error, true);
        const text = textOf(result).toLocaleLowerCase();
        if (typeof args.text === 'string' && text.includes(args.text.toLocaleLowerCase())) return response(`Found text: ${args.text}`);
        if (typeof args.textGone === 'string' && !text.includes(args.textGone.toLocaleLowerCase())) return response(`Text disappeared: ${args.textGone}`);
        if (!args.text && !args.textGone && Date.now() >= deadline) return response(`Waited ${time} seconds.`);
        if (Date.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(250, deadline - Date.now())));
      } while (Date.now() <= deadline);
      return response(typeof args.text === 'string' ? `Timed out waiting for text: ${args.text}` : `Timed out waiting for text to disappear: ${String(args.textGone)}`, true);
    }

    const page = await pageForChat();
    if (name === 'browser_close') {
      const result = await run('browser_tabs', { action: 'close', tabId: page.tabId });
      if (!result.error) pages.delete(key);
      return response(result.error ?? { closed: true }, !!result.error);
    }
    if (name === 'browser_resize') {
      if (typeof args.width !== 'number' || typeof args.height !== 'number') return response('browser_resize requires width and height.', true);
      const result = await action(page, 'resize', { width: args.width, height: args.height });
      return response(result.error ?? result.value, !!result.error);
    }
    if (name === 'browser_console_messages') {
      if (args.filename) return unsupported(name, 'salvar em arquivo');
      const result = await run('browser_console', { tabId: page.tabId, after: args.all === true ? 0 : page.consoleAfter,
        limit: 100, level: args.level ?? 'info' });
      if (result.error) return response(result.error, true);
      const value = record(result.value);
      if (typeof value?.nextCursor === 'number' && args.all !== true) page.consoleAfter = value.nextCursor;
      const entries = Array.isArray(value?.entries) ? value.entries : [];
      return response(entries.map(entry => typeof entry === 'string' ? entry : JSON.stringify(entry)).join('\n') || 'No console messages.');
    }
    if (name === 'browser_handle_dialog') {
      if (typeof args.accept !== 'boolean') return response('browser_handle_dialog requires accept.', true);
      const result = await action(page, 'dialog', { accept: args.accept, ...(typeof args.promptText === 'string' ? { text: args.promptText } : {}) });
      return response(result.error ?? result.value, !!result.error);
    }
    if (name === 'browser_evaluate') {
      if (args.filename) return unsupported(name, 'salvar resultado em arquivo');
      if (args.target || args.element) return unsupported(name, 'avaliação direcionada a elemento; use uma referência DOM com browser_action');
      if (typeof args.function !== 'string' || args.function.length > 24000) return response('browser_evaluate requires a function of at most 24,000 characters.', true);
      const result = await run('browser_evaluate', { tabId: page.tabId, pageId: page.pageId, expression: `(${args.function})()` });
      return response(result.error ?? result.value, !!result.error);
    }
    if (name === 'browser_drop') {
      if (Array.isArray(args.paths) && args.paths.length) return unsupported(name, 'arrastar arquivos locais');
      const target = targetOf(args);
      if (!target || !record(args.data) || !Object.values(args.data as Record<string, unknown>).every(value => typeof value === 'string'))
        return response('browser_drop requires a target ref and MIME-typed string data.', true);
      const data = args.data as Record<string, string>;
      if (Object.keys(data).length > 16 || Object.values(data).some(value => value.length > 20_000)) return response('browser_drop data exceeds the accessory limits.', true);
      const result = await action(page, 'drop', { ref: target, data });
      return response(result.error ?? result.value, !!result.error);
    }
    if (name === 'browser_find') {
      if (args.regex) return unsupported(name, 'busca por regex; use text');
      if (typeof args.text !== 'string' || !args.text) return response('browser_find requires text.', true);
      const result = await snapshot(page);
      if (result.error) return response(result.error, true);
      const lines = textOf(result).split('\n');
      const needle = args.text.toLocaleLowerCase();
      const matches = lines.map((line, index) => ({ line, index })).filter(row => row.line.toLocaleLowerCase().includes(needle));
      return response(matches.slice(0, 20).map(({ line, index }) => `${index + 1}: ${line}`).join('\n') || `No snapshot text matched: ${args.text}`);
    }
    if (name === 'browser_fill_form') {
      if (!Array.isArray(args.fields)) return response('browser_fill_form requires fields.', true);
      const completed: unknown[] = [];
      for (const field of args.fields) {
        const row = record(field);
        const target = row ? targetOf(row) : null;
        if (!row || !target || typeof row.value !== 'string') return response('Each browser_fill_form field needs a target and string value.', true);
        if (row.type === 'combobox') {
          const result = await action(page, 'select', { ref: target, values: [row.value] });
          if (result.error) return response(result.error, true);
          completed.push(result.value);
        } else if (row.type === 'textbox') {
          const result = await action(page, 'fill', { ref: target, text: row.value });
          if (result.error) return response(result.error, true);
          completed.push(result.value);
        } else return unsupported(name, `tipo de campo ${String(row.type)}`);
      }
      return response({ completed: completed.length, results: completed });
    }
    if (name === 'browser_press_key') {
      if (typeof args.key !== 'string') return response('browser_press_key requires key.', true);
      const result = await action(page, 'key', { key: args.key });
      return response(result.error ?? result.value, !!result.error);
    }
    if (name === 'browser_type') {
      if (typeof args.text !== 'string') return response('browser_type requires text.', true);
      if (args.slowly === true) return unsupported(name, 'digitação caractere a caractere');
      const target = targetOf(args);
      if (!target) return response('browser_type requires a target ref from browser_snapshot.', true);
      const result = await action(page, 'type', { ref: target, text: args.text });
      if (result.error) return response(result.error, true);
      if (args.submit === true) {
        const submitted = await action(page, 'key', { key: 'Enter' });
        return response(submitted.error ?? { typed: true, submit: submitted.value }, !!submitted.error);
      }
      return response(result.value);
    }
    if (name === 'browser_navigate') {
      if (typeof args.url !== 'string') return response('browser_navigate requires a URL.', true);
      const result = await run('browser_navigate', { tabId: page.tabId, pageId: page.pageId, action: 'url', url: args.url });
      if (result.error) return response(result.error, true);
      pageIdFrom(await snapshot(page, { maxChars: 1000, maxNodes: 40 }), page);
      rememberPlaywrightTarget(sessionId, args.url);
      return response(result.value);
    }
    if (name === 'browser_navigate_back') {
      const result = await run('browser_navigate', { tabId: page.tabId, pageId: page.pageId, action: 'back' });
      if (!result.error) pageIdFrom(await snapshot(page, { maxChars: 1000, maxNodes: 40 }), page);
      return response(result.error ?? result.value, !!result.error);
    }
    if (name === 'browser_take_screenshot') {
      if (args.filename || args.target || args.element) return unsupported(name, 'salvar ou capturar elemento específico');
      if (args.scale === 'device') return unsupported(name, 'escala device');
      if (args.type && args.type !== 'jpeg') return unsupported(name, `formato ${String(args.type)}; o Chrome acessório retorna JPEG`);
      return imageResponse(await run('browser_screenshot', { tabId: page.tabId, fullPage: args.fullPage === true }));
    }
    if (name === 'browser_snapshot') {
      if (args.filename) return unsupported(name, 'salvar snapshot em arquivo');
      if (args.depth !== undefined) return unsupported(name, 'limite de profundidade do snapshot');
      const options: Record<string, unknown> = {};
      if (args.boxes === true) options.format = 'dom';
      if (typeof args.target === 'string') {
        if (!args.target || args.target.length > 1000 || /^(?:text|role|label|placeholder|testid)=/i.test(args.target))
          return unsupported(name, 'target precisa ser um seletor CSS de até 1.000 caracteres');
        options.selector = args.target;
      }
      const result = await snapshot(page, options);
      return response(result.error ?? result.value, !!result.error);
    }
    if (name === 'browser_click') {
      const target = targetOf(args);
      if (!target) return response('browser_click requires a target ref from browser_snapshot.', true);
      if (!/^e\d+$/.test(target)) return unsupported(name, 'CSS selectors; use a ref from browser_snapshot');
      const modifiers = Array.isArray(args.modifiers) ? args.modifiers : [];
      const clickCount = args.doubleClick === true ? 2 : 1;
      const result = await action(page, 'click', { ref: target, button: args.button ?? 'left', clickCount, modifiers });
      return response(result.error ?? result.value, !!result.error);
    }
    if (name === 'browser_drag') {
      const start = typeof args.startTarget === 'string' ? args.startTarget : null;
      const end = typeof args.endTarget === 'string' ? args.endTarget : null;
      if (!start || !end) return response('browser_drag requires startTarget and endTarget refs.', true);
      if (!/^e\d+$/.test(start) || !/^e\d+$/.test(end)) return unsupported(name, 'CSS selectors; use refs from browser_snapshot');
      const result = await action(page, 'drag', { ref: start, toRef: end });
      return response(result.error ?? result.value, !!result.error);
    }
    if (name === 'browser_hover') {
      const target = targetOf(args);
      if (!target) return response('browser_hover requires a target ref from browser_snapshot.', true);
      if (!/^e\d+$/.test(target)) return unsupported(name, 'CSS selectors; use a ref from browser_snapshot');
      const result = await action(page, 'hover', { ref: target });
      return response(result.error ?? result.value, !!result.error);
    }
    if (name === 'browser_select_option') {
      const target = targetOf(args);
      if (!target || !Array.isArray(args.values)) return response('browser_select_option requires target and values.', true);
      if (!/^e\d+$/.test(target)) return unsupported(name, 'CSS selectors; use a ref from browser_snapshot');
      const result = await action(page, 'select', { ref: target, values: args.values });
      return response(result.error ?? result.value, !!result.error);
    }
    return unsupported(name);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Chrome accessory operation failed.';
    if (/BROWSER_OFFLINE|BROWSER_NOT_DISPATCHED|BROWSER_RESULT_UNCONFIRMED/.test(message)) pages.delete(key);
    return response(message, true);
  }
}
