import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { createDecisionModal, presentDecisionModal } from '../src/renderer/decision-modal.js';

const doms: JSDOM[] = [];
afterEach(() => { vi.unstubAllGlobals(); for (const dom of doms.splice(0)) dom.window.close(); });

describe('centralized decision surfaces', () => {
  it.each(['remoteApprovalBanner', 'marksVaultApprovalBanner', 'brainApprovalDialog', 'fullAccessApproval'])('%s uses one modal surface, focus and dismissal', id => {
    const dom = new JSDOM('<main></main>'); doms.push(dom);
    vi.stubGlobal('document', dom.window.document);
    dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; this.setAttribute('open', ''); };
    dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; this.removeAttribute('open'); this.dispatchEvent(new dom.window.Event('close')); };
    const dialog = createDecisionModal(id, 'Approval needed');
    const button = dom.window.document.createElement('button'); button.textContent = 'Deny'; dialog.append(button);
    presentDecisionModal(dialog, true);
    expect(dialog.tagName).toBe('DIALOG');
    expect(dialog.classList.contains('plugin-dialog')).toBe(true);
    expect(dialog.classList.contains('decision-modal')).toBe(true);
    expect(dialog.open).toBe(true);
    expect(dom.window.document.activeElement).toBe(button);
    dialog.close(); // browser Esc dismissal
    expect(dialog.open).toBe(false);
    presentDecisionModal(dialog, true); // pending approval may be re-opened
    expect(dialog.open).toBe(true);
    presentDecisionModal(dialog, false);
    expect(dialog.open).toBe(false);
  });
  it('shares responsive centered CSS and backdrop with standard plugin dialogs', () => {
    const css = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.plugin-dialog\s*\{[^}]*margin:\s*auto/s);
    expect(css).toMatch(/\.decision-modal\s*\{[^}]*width:\s*min\(620px,\s*calc\(100vw - 40px\)\)[^}]*margin:\s*auto/s);
    expect(css).toMatch(/\.decision-modal::backdrop\s*\{[^}]*background:/s);
  });
});
