import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const settings = readFileSync('src/renderer/settings.css', 'utf8');
const company = readFileSync('src/renderer/company.css', 'utf8');
const standard = readFileSync('docs/design/ui-standard.md', 'utf8');

describe('Settings and Company form-grid contract', () => {
  it('keeps form inputs, selects and textareas fluid without widening their tracks', () => {
    for (const css of [settings, company]) {
      expect(css).toMatch(/box-sizing\s*:\s*border-box/);
      expect(css).toMatch(/min-width\s*:\s*0/);
      expect(css).toMatch(/width\s*:\s*100%/);
      expect(css).toMatch(/resize\s*:\s*vertical/);
    }
    expect(settings).toContain("input:not([type='checkbox']):not([type='radio'])");
    expect(company).toContain("input:not([type='checkbox']):not([type='radio'])");
    expect(settings).toContain('.slot-field > :is(input:not([type=\'number\']), select)');
  });

  it('collapses field grids for 900 px windows and wraps actions without clipping', () => {
    expect(settings).toMatch(/@media\s*\(max-width:\s*900px\)/);
    expect(settings).toMatch(/@container\s+settings-content\s*\(max-width:\s*680px\)/);
    expect(settings).toContain('grid-template-columns: minmax(0, 1fr)');
    expect(company).toMatch(/@media\s*\(max-width:\s*900px\)/);
    expect(company).toContain('grid-template-columns:minmax(0,1fr)');
    expect(company).toContain('flex-wrap:wrap');
    expect(standard).toContain('Deliberate compact exceptions');
    expect(standard).toContain('`.num` is 92 px');
    expect(standard).toContain('`.slot-settings-fields .slot-field` keeps its 110–225 px');
    const narrowSettings = settings.match(/@media\s*\(max-width:\s*900px\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(narrowSettings).toContain('.llm-roles');
  });
});
