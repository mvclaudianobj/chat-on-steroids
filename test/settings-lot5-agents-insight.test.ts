import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';

const html = readFileSync('src/renderer/index.html', 'utf8');
const css = readFileSync('src/renderer/settings.css', 'utf8');
const agents = ['goal', 'models', 'workers', 'tools', 'browser'] as const;
const tabs = ['settings', 'agents-goal', 'agents-models', 'agents-workers',
  'agents-tools', 'agents-browser', 'usage', 'activity'];

it('keeps all eight Agents and Insight navigation targets in their original groups', () => {
  const { document } = new JSDOM(html).window;
  for (const tab of tabs) {
    const button = document.querySelector<HTMLButtonElement>(`#tabs [data-tab="${tab}"]`);
    expect(button, tab).not.toBeNull();
    const group = button!.closest<HTMLElement>('[data-settings-group]')?.dataset.settingsGroup;
    expect(group, tab).toBe(tab === 'usage' || tab === 'activity' ? 'insight' : 'agents');
  }
});

it('preserves accessible page title and section copy for each Agents view', () => {
  const { document } = new JSDOM(html).window;
  const content = document.querySelector('.automation-content')!;
  expect(content.getAttribute('data-view')).toBe('settings');
  for (const page of agents) {
    const heading = content.querySelector<HTMLElement>(`header.settings-page-head[data-agents-page="${page}"]`);
    const sections = [...content.querySelectorAll<HTMLElement>(`header.settings-section-head[data-agents-page="${page}"]`)];
    const surfaces = [...content.querySelectorAll<HTMLElement>(`.settings-surface[data-agents-page="${page}"]`)];
    expect(heading?.querySelector('h1')?.textContent?.trim(), page).toBeTruthy();
    expect(heading?.querySelector('p')?.textContent?.trim(), page).toBeTruthy();
    expect(sections.length, page).toBeGreaterThan(0);
    expect(surfaces.length, page).toBeGreaterThan(0);
    expect(sections.every(section => !!section.querySelector('h2') && !!section.querySelector('p')), page).toBe(true);
  }
});

it('retains Usage and Activity surfaces and confines visual changes to shared Settings tokens', () => {
  const { document } = new JSDOM(html).window;
  expect(document.querySelector('[data-panel="usage"] .usage-summary#usageSummary')).not.toBeNull();
  expect(document.querySelector('[data-panel="usage"] #usageHeatmap')).not.toBeNull();
  expect(document.querySelector('[data-panel="activity"] #updateReadinessCard')).not.toBeNull();
  expect(document.querySelector('[data-panel="activity"] #fullFeed')).not.toBeNull();
  for (const selector of ['.automation-content > .settings-surface.pane', '.usage-panel .usage-message-surface',
    '.activity-panel .activity-content > .card']) expect(css).toContain(selector);
  expect(css).toContain('var(--r-lg)');
  expect(css).toContain('var(--text-scale,1)');
});
