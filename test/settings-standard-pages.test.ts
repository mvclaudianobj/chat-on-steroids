import { beforeAll, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const OWNED = ['home', 'general', 'jarvis', 'notifications', 'approvals', 'remote-hosts',
  'setup', 'brain', 'appearance', 'cluster', 'modules', 'module-cli-proxy'] as const;
let document: Document;
let css: string;

beforeAll(async () => {
  const root = path.join(process.cwd(), 'src/renderer');
  const [html, settings, brain] = await Promise.all([
    readFile(path.join(root, 'index.html'), 'utf8'),
    readFile(path.join(root, 'settings.css'), 'utf8'),
    readFile(path.join(root, 'brain.css'), 'utf8')
  ]);
  document = new JSDOM(html).window.document;
  css = settings + brain;
});

it('normalizes all twelve Overview and Modules pages without extending to Agents or Insight', () => {
  for (const name of OWNED) {
    const panel = document.querySelector<HTMLElement>(`[data-panel="${name}"]`);
    expect(panel, `Settings page ${name}`).not.toBeNull();
    expect(panel!.classList.contains('settings-standard-page'), name).toBe(true);
    const head = panel!.querySelector<HTMLElement>('.settings-page-content > .settings-page-head');
    expect(head, `${name} page title`).not.toBeNull();
    expect(head!.querySelector('h1')?.textContent?.trim(), `${name} title`).toBeTruthy();
    expect(head!.querySelector('p')?.textContent?.trim(), `${name} subtitle`).toBeTruthy();
    expect(panel!.querySelectorAll('.appearance-section:not(.settings-section)').length, name).toBe(0);
  }
  for (const name of ['activity', 'usage']) {
    expect(document.querySelector(`[data-panel="${name}"]`)?.classList.contains('settings-standard-page'), name).toBe(false);
  }
  expect(document.querySelector('[data-view="settings"]')?.classList.contains('settings-standard-page')).toBe(false);
});

it('gives approvals a padded shared list surface and remote hosts a separate section header', () => {
  for (const id of ['approvalInboxList', 'projectApprovalGrantsList']) {
    const list = document.getElementById(id)!;
    expect(list.classList.contains('settings-surface'), id).toBe(true);
    expect(list.classList.contains('settings-list-surface'), id).toBe(true);
    expect(list.closest('[data-panel="approvals"]')).not.toBeNull();
  }
  const title = document.getElementById('remoteFormTitle')!;
  const header = title.closest('.settings-section-head');
  expect(header).not.toBeNull();
  expect(header!.querySelector('#remoteNew')).not.toBeNull();
  expect(title.closest('.settings-surface')).toBeNull();
  const brainFirst = document.querySelector('[data-panel="brain"] .brain-library > .settings-surface-section');
  expect(brainFirst?.querySelector('h3')?.textContent?.trim()).toBe('Automatically saved memories');
  expect(brainFirst?.querySelector('#brainAutoSavedList')).not.toBeNull();
  for (const id of ['remoteName', 'remotePassword', 'remoteSave', 'remoteRows', 'remotePending']) {
    expect(document.getElementById(id)?.closest('.settings-surface'), id).not.toBeNull();
  }
});

it('uses shared spacing, typography and appearance tokens rather than hard-coded page colors', () => {
  expect(css).toContain('.settings-standard-page .settings-list-surface');
  expect(css).toContain('gap: 12px;');
  expect(css).toContain('padding: 16px 18px;');
  expect(css).toContain('.settings-standard-page .setup-heading.settings-page-head { margin-bottom: 28px; }');
  expect(css).toContain('var(--text-scale, 1)');
  expect(css).toContain('var(--soft)');
  expect(css).toContain('var(--line)');
});
