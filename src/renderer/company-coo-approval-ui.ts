import { COO_HOST_APPROVAL_DEFAULT_RISKS, COO_HOST_APPROVAL_MODES, COO_RISK_CATEGORIES, defaultCooRiskCategories, type CompanySnapshot, type CooHostApprovalAudit, type CooHostApprovalMode, type CooRiskCategory } from '../shared/company.js';
import { t } from './i18n.js';

/** The policy change the section asks for; main confirms an enable natively and revokes at once. */
export type CooHostPolicyChange = { action: 'cooHostPolicy'; payload: { enabled: boolean; riskTerms: string[]; categories?: Record<CooRiskCategory, boolean>; mode?: CooHostApprovalMode } };

const modeHelp: Record<CooHostApprovalMode, [string, string]> = {
  strict: ['Strict — only recognized commands', 'marks-coo approves only a short list of recognized reads and tests. Anything else waits for you. Default.'],
  broad: ['Broad — everything except maximum risk', 'marks-coo reviews ordinary tools of confirmed seats and workers; suspicious or uncertain commands remain for the CEO. Deleting, losing, locking or freezing (rm, git reset --hard, force push, kill, shutdown, DROP…), secrets, read_file, cut-off cards, your risk terms and hidden commands (eval, $(…)) always wait for you.']
};

const categoryHelp: Record<CooRiskCategory, [string, string]> = {
  network: ['Network access', 'curl, wget, external URLs'], gitPush: ['Git push', 'git push to ordinary branches'],
  secrets: ['Secrets and vault', 'Credentials, tokens, vault requests'], release: ['Releases and publishing', 'deploy, publish, git tag'],
  remote: ['Remote SSH', 'ssh, scp, remote connections']
};

const decisionLabels: Record<CooHostApprovalAudit['decision'], string> = {
  allowed: 'Allowed by marks-coo', clicked: 'Pressed on the page', dismissed: 'Card dismissed', unconfirmed: 'Not confirmed by the page',
  'held-risk': 'Held for the CEO: risk', 'held-unattributed': 'Held for the CEO: ownership not exact',
  'held-unavailable': 'Held for the CEO: Allow unavailable', revoked: 'Withdrawn by revocation'
};

/** Toggle, CEO risk list and audit of marks-coo's host approvals, inside Company settings. */
export function mountCooHostApproval(host: HTMLElement, snapshot: CompanySnapshot, change: (request: CooHostPolicyChange) => void): void {
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] => {
    const item = document.createElement(tag); item.textContent = text; if (className) item.className = className; return item;
  };
  const policy = snapshot.cooHostApproval;
  host.replaceChildren();
  const heading = node('h3', t('COO host approvals')); heading.id = 'companyCooHostTitle';
  host.setAttribute('role', 'region'); host.setAttribute('aria-labelledby', heading.id);
  host.dataset.cooHostApproval = policy.enabled ? 'on' : 'off';
  host.append(heading, node('p', t('Let marks-coo press Allow once on ChatGPT tool approval cards in chats the Company provably owns. Off by default.'), 'company-dialog-hint'));
  if (snapshot.demo) { host.append(node('p', t('A real company is required for COO host approvals.'), 'company-dialog-hint')); return; }
  host.append(node('p', policy.enabled ? t('COO host approvals are on') : t('COO host approvals are off'), 'company-dialog-hint'));
  const toggleLabel = node('label', '', 'company-field');
  const toggle = document.createElement('input'); toggle.type = 'checkbox'; toggle.checked = policy.enabled; toggle.id = 'companyCooHostToggle';
  toggleLabel.append(toggle, node('span', t('Allow marks-coo to answer host approvals')));
  const termsLabel = node('label', '', 'company-field');
  const terms = document.createElement('textarea'); terms.id = 'companyCooHostTerms'; terms.value = policy.riskTerms.join('\n'); terms.rows = 8;
  termsLabel.append(node('span', t('CEO risk list (one term per line). Matching cards always stay for you.')), terms);
  let mode: CooHostApprovalMode = policy.mode ?? 'strict';
  const modes = document.createElement('fieldset'); modes.id = 'companyCooHostMode';
  modes.append(node('legend', t('COO approval mode')));
  for (const choice of COO_HOST_APPROVAL_MODES) {
    const label = node('label', '', 'company-field');
    const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'companyCooHostMode';
    radio.value = choice; radio.checked = mode === choice; radio.dataset.mode = choice;
    const [title, help] = modeHelp[choice];
    label.append(radio, node('span', t(title)), node('small', t(help)));
    modes.append(label);
  }
  const categories = policy.categories ? { ...policy.categories } : defaultCooRiskCategories();
  const controls = document.createElement('fieldset'); controls.id = 'companyCooRiskCategories';
  controls.append(node('legend', t('COO risk categories')),
    node('p', t('Irreparable disasters always require CEO approval.'), 'company-dialog-hint'));
  for (const category of COO_RISK_CATEGORIES) {
    const label = node('label', '', 'company-field');
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = categories[category];
    checkbox.dataset.category = category;
    checkbox.addEventListener('change', () => { categories[category] = checkbox.checked; });
    const [title, example] = categoryHelp[category];
    label.append(checkbox, node('span', t(title)), node('small', t(example)));
    controls.append(label);
  }
  const read = (): string[] => [...new Set(terms.value.split('\n').map(term => term.trim().toLowerCase()).filter(term => term.length >= 2 && term.length <= 80))].slice(0, 64);
  const button = (text: string, fn: () => void, className = 'btn'): HTMLButtonElement => {
    const item = node('button', t(text), className); item.type = 'button'; item.addEventListener('click', fn); return item;
  };
  const row = node('div', '', 'company-dialog-actions');
  row.append(button('Restore default risk list', () => { terms.value = COO_HOST_APPROVAL_DEFAULT_RISKS.join('\n'); }),
    button('Save COO host approval', () => change({ action: 'cooHostPolicy', payload: { enabled: toggle.checked, riskTerms: read(), categories, mode } }), 'btn btn-solid'));
  // Revocation never waits for the rest of the form: one click, effective at once.
  if (policy.enabled) row.append(button('Revoke COO host approvals now', () => change({ action: 'cooHostPolicy', payload: { enabled: false, riskTerms: policy.riskTerms } })));
  const legacy = node('p', t('Legacy risk list applies until categories are saved.'), 'company-dialog-hint');
  const broadTerms = node('p', t('Broad mode still holds every card matching the CEO risk list. Suspicious commands (including git push) are never covered, even if you remove a risk term.'), 'company-dialog-hint');
  // Categories only refine strict mode; broad mode shows the risk list, which still applies.
  const layout = () => {
    controls.hidden = mode === 'broad';
    broadTerms.hidden = mode !== 'broad';
    legacy.hidden = mode === 'broad' || !!policy.categories;
    termsLabel.hidden = mode !== 'broad' && !!policy.categories;
  };
  modes.addEventListener('change', event => {
    const radio = event.target as HTMLInputElement;
    if (radio.name === 'companyCooHostMode' && radio.checked) { mode = radio.value as CooHostApprovalMode; layout(); }
  });
  layout();
  host.append(toggleLabel, modes, controls, broadTerms, legacy, termsLabel, row, node('h4', t('Host approval audit')));
  const audit = document.createElement('ol'); audit.className = 'company-history'; audit.setAttribute('aria-label', t('Host approval audit'));
  for (const entry of policy.audit.slice(0, 30)) {
    const item = node('li', `${new Date(entry.at).toLocaleString()} · ${t(decisionLabels[entry.decision])} · ${t(entry.mode === 'broad' ? 'Broad' : 'Strict')} · ${entry.category ?? 'legacy'} · ${entry.command ?? entry.tool} · ${entry.seat ?? entry.conversationId} · ${entry.reason} · #${entry.fingerprint}`);
    item.dataset.decision = entry.decision;
    audit.append(item);
  }
  host.append(policy.audit.length ? audit : node('p', t('No host approval decisions yet'), 'company-dialog-hint'));
}
