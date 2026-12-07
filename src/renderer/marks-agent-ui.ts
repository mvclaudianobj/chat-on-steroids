import { askConfirm } from './ask-dialog.js';
import type { AppApi } from '../preload/index.js';
import {
  type MarksAgentAction, type MarksAgentLoginEvent, type MarksAgentStatus
} from '../shared/marks-agent.js';
import { t, onLanguageChange } from './i18n.js';

type View = {
  badge: HTMLElement;
  detail: HTMLElement;
  facts: HTMLElement;
  actions: Record<'install' | 'start' | 'stop' | 'enable' | 'disable' | 'login' | 'open' | 'cancel' | 'logout', HTMLButtonElement>;
  code: HTMLElement;
  error: HTMLElement;
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function formatTime(value: number): string {
  try { return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)); }
  catch { return new Date(value).toLocaleString(); }
}

function versionParts(value: string): number[] | null {
  const match = /^(?:(\d+):)?(\d+)\.(\d+)\.(\d+)-(\d+)$/.exec(value);
  if (!match) return null;
  const parts = match.slice(1).map(part => Number(part ?? '0'));
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function comparePackageVersion(left: string, right: string): number | null {
  const a = versionParts(left); const b = versionParts(right);
  if (!a || !b) return null;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return a[i]! > b[i]! ? 1 : -1;
  return 0;
}

export function createMarksAgentUi(api: AppApi, hosts: readonly HTMLElement[]): { refresh(): Promise<void> } {
  const views = hosts.map((host, index): View => {
    const section = element('section', 'settings-section appearance-section marks-agent-section');
    section.dataset.marksAgentView = index === 0 ? 'settings' : 'setup';
    const surface = element('div', 'settings-surface modules-service');
    const badge = element('span', 'modules-status'); badge.setAttribute('role', 'status'); badge.setAttribute('aria-live', 'polite');
    const detail = element('p', 'modules-detail');
    const facts = element('p', 'marks-agent-facts');
    const actionsRoot = element('div', 'modules-service-actions');
    const actions = {} as View['actions'];
    const labels: Record<keyof View['actions'], string> = {
      install: 'Install / repair Marks Agent', start: 'Start service', stop: 'Stop service',
      enable: 'Enable service', disable: 'Disable service', login: 'Link Marks account',
      open: 'Open approval page', cancel: 'Cancel login', logout: 'Sign out of Marks Agent'
    };
    for (const name of Object.keys(labels) as Array<keyof View['actions']>) {
      const button = element('button', 'btn'); button.type = 'button'; button.dataset.marksAgentAction = name;
      button.textContent = t(labels[name]);
      actions[name] = button; actionsRoot.append(button);
    }
    const code = element('p', 'marks-agent-device-code'); code.setAttribute('role', 'status'); code.hidden = true;
    const error = element('p', 'modules-error'); error.setAttribute('role', 'alert'); error.hidden = true;
    surface.append(badge, detail, facts, actionsRoot, code, error);
    section.append(surface); host.append(section);
    return { badge, detail, facts, actions, code, error };
  });

  let status: MarksAgentStatus | null = null;
  let statusError = '';
  let loginEvent: MarksAgentLoginEvent | null = null;
  let busy = false;
  let openingApproval = false;
  let refreshing: Promise<void> | null = null;
  let userError = '';
  const buttonLabels: Record<keyof View['actions'], string> = {
    install: 'Install / repair Marks Agent', start: 'Start service', stop: 'Stop service',
    enable: 'Enable service', disable: 'Disable service', login: 'Link Marks account',
    open: 'Open approval page', cancel: 'Cancel login', logout: 'Sign out of Marks Agent'
  };

  function detailLines(current: MarksAgentStatus): string[] {
    const lines: string[] = [];
    if (current.binaryVersion) lines.push(t('Binary version: {0}', [current.binaryVersion]));
    if (current.packageVersion) lines.push(t('Package version: {0}', [current.packageVersion]));
    if (current.availablePackageVersion) lines.push(t('Available package version: {0}', [current.availablePackageVersion]));
    if (current.installed) lines.push(t('Service state: {0}', [current.serviceState]));
    if (current.serviceEnabled !== null) lines.push(t(current.serviceEnabled ? 'Service enabled' : 'Service disabled'));
    lines.push(t(current.loggedIn ? 'Marks account linked' : 'No Marks account linked'));
    if (current.hostId) lines.push(t('Host ID: {0}', [current.hostId]));
    if (current.inferencePlan) lines.push(t('Inference plan: {0}', [current.inferencePlan]));
    if (current.loggedIn) lines.push(t(current.inferenceCredentialPresent ? 'Inference credential available' : 'Inference credential unavailable'));
    if (current.lastHeartbeatAt !== null) lines.push(t('Last heartbeat: {0}', [formatTime(current.lastHeartbeatAt)]));
    return lines;
  }

  function paint(): void {
    for (const view of views) {
      const current = status;
      const loading = busy || refreshing !== null;
      const isLogin = loginEvent?.type === 'device-code';
      const compared = current?.packageVersion && current.availablePackageVersion
        ? comparePackageVersion(current.packageVersion, current.availablePackageVersion) : null;
      const upToDate = compared !== null && compared >= 0;
      const state = !current ? (statusError ? 'error' : 'unknown')
        : !current.supported ? 'unsupported'
          : !current.installed ? 'missing' : current.serviceActive ? 'running' : 'stopped';
      view.badge.dataset.state = state;
      view.badge.textContent = t(state === 'error' ? 'Status unavailable'
        : state === 'unknown' ? 'Checking status…'
          : state === 'unsupported' ? 'Unsupported system'
            : state === 'missing' ? 'Not installed'
              : state === 'running' ? 'Running' : 'Stopped');
      view.detail.textContent = !current ? t(statusError || 'Status unavailable')
        : !current.supported ? t('Marks Agent is available on Linux x64 only.')
          : !current.installed ? t('Install Marks Agent to link this computer to your Marks account.')
            : current.serviceActive ? t('The service is active. This does not confirm a recent heartbeat.')
              : t('The service is not active. Account registration and service status are separate.');
      view.facts.textContent = current ? detailLines(current).join(' · ') : '';
      for (const [name, button] of Object.entries(view.actions) as Array<[keyof View['actions'], HTMLButtonElement]>) {
        const label = name === 'install' && current?.installed
          ? compared === -1 ? 'Update Marks Agent' : upToDate ? 'Up to date' : 'Package version cannot be compared'
          : name === 'install' && upToDate ? 'Up to date' : buttonLabels[name];
        button.textContent = t(label);
        button.hidden = name === 'install' ? !current?.supported || !current.availablePackageVersion
          : name === 'start' ? !current?.installed || current.serviceActive
            : name === 'stop' ? !current?.installed || !current.serviceActive
              : name === 'enable' ? !current?.installed || current.serviceEnabled === true
                : name === 'disable' ? !current?.installed || current.serviceEnabled === false
              : name === 'login' ? !current?.installed || current.loggedIn || isLogin
                : name === 'open' ? !isLogin
                  : name === 'cancel' ? !isLogin
                    : name === 'logout' ? !current?.loggedIn : false;
        button.disabled = name === 'install' ? loading || !current?.supported || !current.availablePackageVersion ||
            Boolean(current.installed && compared !== -1)
          : name === 'open'
          ? !isLogin || !current?.supported || openingApproval
          : name === 'cancel' ? !isLogin || !current?.supported
          : loading || !current?.supported;
      }
      view.code.hidden = !isLogin;
      view.code.textContent = loginEvent?.type === 'device-code'
        ? t('Device code: {0} · expires {1}', [loginEvent.userCode, formatTime(loginEvent.expiresAt)]) : '';
      const message = loginEvent?.type === 'approved' ? t('Marks account linked to host {0}.', [loginEvent.hostAlias || loginEvent.hostId])
        : loginEvent?.type === 'cancelled' ? t('Marks Agent login was cancelled.')
          : loginEvent?.type === 'error' ? t('Marks Agent login failed ({0}).', [loginEvent.code]) : t(userError || statusError);
      view.error.textContent = message;
      view.error.hidden = !message;
    }
  }

  async function refresh(): Promise<void> {
    if (refreshing) return refreshing;
    const request = (async () => {
      statusError = '';
      try {
        const reply = await api.marksAgentStatus();
        if (!reply.ok) throw new Error(reply.error);
        status = reply.data;
      } catch (error) {
        status = null;
        statusError = 'Status unavailable';
      } finally {
        refreshing = null;
        paint();
      }
    })();
    refreshing = request;
    paint();
    return request;
  }

  async function act(action: MarksAgentAction): Promise<void> {
    if (busy || !status?.supported) return;
    if (action === 'install' && !await askConfirm(t('Confirm'), t('Install Marks Agent {0} with administrator permission? The package creates service accounts and state/config directories and is not a dry run. Based on existing /etc/marks files, it may enable/disable/restart marks-agent, enable/disable/start/stop marks-agent-pulsar.socket, and enable/disable/restart marks-agent-issuer. If /etc/marks/agent/pulsar-user exists, it adds that configured user to the marks-pulsar group.', [status.availablePackageVersion ?? '']))) return;
    if (action === 'logout' && !await askConfirm(t('Confirm'), t('Sign out of Marks Agent? This stops its service and removes the host account credentials.'))) return;
    busy = true; userError = ''; statusError = ''; loginEvent = null; paint();
    try {
      const reply = await api.marksAgentAction(action);
      if (!reply.ok) throw new Error(reply.error);
      status = reply.data;
    } catch (error) {
      userError = error instanceof Error && error.message === 'Administrator permission request was cancelled.'
        ? 'Administrator permission request was cancelled.' : 'The Marks Agent operation failed.';
      status = await api.marksAgentStatus().then(reply => reply.ok ? reply.data : null).catch(() => null);
    } finally { busy = false; paint(); }
  }

  for (const view of views) {
    view.actions.install.addEventListener('click', () => void act('install'));
    view.actions.start.addEventListener('click', () => void act('start'));
    view.actions.stop.addEventListener('click', () => void act('stop'));
    view.actions.enable.addEventListener('click', () => void act('enable'));
    view.actions.disable.addEventListener('click', () => void act('disable'));
    view.actions.logout.addEventListener('click', () => void act('logout'));
    view.actions.login.addEventListener('click', () => {
      if (busy || !status?.supported) return;
      busy = true; userError = ''; statusError = ''; loginEvent = null; paint();
      void api.marksAgentLogin().then(async reply => {
        if (!reply.ok) userError = 'Marks Agent login failed.';
        else if (!reply.data && loginEvent?.type !== 'error' && loginEvent?.type !== 'cancelled') userError = 'Marks Agent login did not complete.';
        const current = await api.marksAgentStatus();
        if (current.ok) status = current.data;
      }).catch(() => { userError = 'Marks Agent login failed.'; }).finally(() => { busy = false; paint(); });
    });
    view.actions.open.addEventListener('click', async () => {
      if (openingApproval || busy && loginEvent?.type !== 'device-code') return;
      openingApproval = true; userError = ''; paint();
      try { const reply = await api.marksAgentOpenDeviceApproval(); if (!reply.ok) throw new Error(reply.error); }
      catch { userError = 'Could not open the Marks approval page.'; }
      finally { openingApproval = false; paint(); }
    });
    view.actions.cancel.addEventListener('click', async () => {
      await api.marksAgentCancelLogin();
    });
  }

  api.onMarksAgentLoginEvent(event => {
    loginEvent = event;
    if (event.type === 'error') userError = '';
    paint();
  });
  onLanguageChange(paint);
  paint();
  return { refresh };
}
