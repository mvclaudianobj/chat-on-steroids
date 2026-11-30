import { askConfirm } from './ask-dialog.js';
import { onLanguageChange, t } from './i18n.js';

type Provider = 'wireguard' | 'zerotier' | 'tailscale';
type Vpn = { provider: Provider; interfaceName: string; ipv4: string; state: 'connected'; networkId?: string; label?: string };
type Monitor = { id: string; name: string; width: number; height: number; x: number; y: number; primary: boolean };
type Port = { port: number; state: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed'; pid: number | null; address: string; interfaceName: string; provider: Provider; monitorId: string; reason: 'port-conflict' | 'process-exited' | 'monitor-changed' | 'startup-timeout' | null };
type Status = { platformSupported: boolean; x11Available: boolean; settings: { enabled: boolean; startWithApp: boolean; interfaceName: string | null; monitorId: string | null; port: number }; vpnInterfaces: Vpn[]; monitors: Monitor[]; ports: Port[]; requiredVaultEntries: { wireguardConfigPrefix: string; vncPasswordName: string } };
type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
type ConnectRequest = { provider: 'wireguard'; interfaceName: string } | { provider: 'zerotier'; networkId: string } | { provider: 'tailscale' };
export type NetworkApi = {
  networkVncStatus: () => Promise<Reply<Status>>;
  networkVncSettings: (patch: { enabled?: boolean; startWithApp?: boolean; interfaceName?: string | null; monitorId?: string | null; port?: number }) => Promise<Reply<Status['settings']>>;
  networkVpnConnect: (request: ConnectRequest) => Promise<Reply<Status>>;
  networkVpnDisconnect: (request: ConnectRequest) => Promise<Reply<Status>>;
  networkVncStart: (request: { interfaceName: string; address: string; monitorId: string; port: number }) => Promise<Reply<Port>>;
  networkVncStop: (port?: number) => Promise<Reply<Status>>;
  writeClipboard: (text: string) => Promise<Reply<boolean>>;
};
const DEFAULTS: Record<Provider, { base: number; scale: number }> = {
  wireguard: { base: 5904, scale: 1 }, tailscale: { base: 5907, scale: .75 }, zerotier: { base: 5910, scale: 1 }
};
const MONITOR_ORDER = ['DP-1-0', 'eDP-1', 'HDMI-1-0'];
const reasonText: Record<NonNullable<Port['reason']>, string> = {
  'port-conflict': 'Port already in use by another process', 'process-exited': 'VNC process exited',
  'monitor-changed': 'Monitor topology changed', 'startup-timeout': 'VNC startup timed out'
};
export function initNetworkVncUi(api: NetworkApi): void {
  const root = document.querySelector<HTMLElement>('[data-panel="network-vnc"]');
  if (!root) return;
  const page = root;
  const $ = <T extends HTMLElement>(id: string): T => page.querySelector<T>(`#${id}`)!;
  const matrix = $('networkVncMatrix') as HTMLTableElement;
  const tbody = matrix.tBodies[0]!;
  const statusLine = $('networkVncStatus');
  const legacy = $('networkVncLegacy');
  const enabled = $('networkVncEnabled') as HTMLInputElement;
  const startWithApp = $('networkVncStartWithApp') as HTMLInputElement;
  const refreshButton = $('networkVncRefresh') as HTMLButtonElement;
  const startAll = $('networkVncStartAll') as HTMLButtonElement;
  const stopAll = $('networkVncStopAll') as HTMLButtonElement;
  let current: Status | null = null;
  let busy = false;
  const notify = (message: string): void => { statusLine.textContent = t(message); };
  const unwrap = async <T>(reply: Promise<Reply<T>>): Promise<T> => {
    const result = await reply;
    if (!result?.ok) throw new Error(result?.error || 'Network / VNC operation failed');
    return result.data;
  };
  const call = async (action: () => Promise<unknown>): Promise<void> => {
    if (busy) return; busy = true; paintControls();
    try { await action(); await refresh(); }
    catch (error) { notify(error instanceof Error ? error.message : 'Network / VNC operation failed'); }
    finally { busy = false; paintControls(); }
  };
  const button = (label: string, action: () => void, disabled = false, args: readonly unknown[] = []): HTMLButtonElement => {
    const node = document.createElement('button'); node.type = 'button'; node.className = 'btn'; node.textContent = t(label, args); node.disabled = disabled || busy;
    node.addEventListener('click', action); return node;
  };
  function paintControls(): void {
    refreshButton.disabled = busy;
    startAll.disabled = busy || !current?.platformSupported || !current.x11Available || !current.vpnInterfaces.length || !current.monitors.length;
    stopAll.disabled = busy || !current?.ports.some(port => ['running', 'starting', 'stopping'].includes(port.state));
    enabled.checked = current?.settings.enabled ?? false;
    startWithApp.checked = current?.settings.startWithApp ?? false;
    enabled.disabled = busy || !current?.platformSupported || !current.x11Available;
    startWithApp.disabled = busy || !current?.settings.enabled;
  }
  function createCell(vpn: Vpn, monitor: Monitor, index: number): HTMLTableCellElement {
    const cell = document.createElement('td');
    const content = document.createElement('div'); content.className = 'network-vnc-cell';
    const port = DEFAULTS[vpn.provider].base + index;
    const record = current?.ports.find(item => item.port === port && item.interfaceName === vpn.interfaceName && item.monitorId === monitor.id);
    const head = document.createElement('div'); head.className = 'network-vnc-cell-head';
    const label = document.createElement('strong'); label.textContent = String(port);
    const toggle = document.createElement('input'); toggle.type = 'checkbox'; toggle.checked = !!record && ['running', 'starting', 'stopping'].includes(record.state);
    toggle.disabled = busy || !current?.settings.enabled || !current.x11Available || !record && !vpn.ipv4;
    toggle.setAttribute('aria-label', t('Enable VNC port {0}', [port]));
    toggle.addEventListener('change', () => void call(async () => {
      if (toggle.checked) await unwrap(api.networkVncStart({ interfaceName: vpn.interfaceName, address: vpn.ipv4, monitorId: monitor.id, port }));
      else await unwrap(api.networkVncStop(port));
    }));
    head.append(label, toggle);
    const state = document.createElement('span'); state.className = 'network-vnc-cell-state';
    state.textContent = record ? record.state === 'failed' ? t(record.reason ? reasonText[record.reason] : 'VNC failed') : t(record.state)
      : t('Stopped');
    const clip = document.createElement('span'); clip.className = 'network-vnc-cell-state';
    clip.textContent = `${monitor.width}×${monitor.height}+${monitor.x}+${monitor.y} · ${Math.round(DEFAULTS[vpn.provider].scale * 100)}%`;
    const actions = document.createElement('div'); actions.className = 'network-vnc-cell-actions';
    actions.append(button('Copy address', () => { void call(async () => { if (record?.state === 'running' && record.address) await unwrap(api.writeClipboard(`${record.address}:${port}`)); }); }, record?.state !== 'running' || !record.address));
    actions.append(button('View log', () => notify('Per-port logs are unavailable.'), true));
    content.append(head, state, clip, actions); cell.append(content); return cell;
  }
  function paintMatrix(): void {
    tbody.replaceChildren();
    if (!current) { const row = tbody.insertRow(); const cell = row.insertCell(); cell.colSpan = 4; cell.textContent = t('Network status unavailable'); return; }
    const monitors = [...current.monitors].sort((a, b) => {
      const ai = MONITOR_ORDER.indexOf(a.id), bi = MONITOR_ORDER.indexOf(b.id);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || a.x - b.x || a.y - b.y;
    });
    const head = matrix.tHead?.rows[0];
    if (head) { while (head.cells.length > 1) head.deleteCell(1); for (const monitor of monitors) { const th = document.createElement('th'); th.scope = 'col'; th.textContent = monitor.id; head.append(th); } }
    for (const vpn of current.vpnInterfaces) {
      const row = tbody.insertRow(); const title = document.createElement('th'); title.scope = 'row';
      const name = document.createElement('strong'); name.textContent = vpn.interfaceName;
      const meta = document.createElement('span'); meta.className = 'network-vnc-row-meta';
      meta.textContent = `${vpn.ipv4} · ${Math.round(DEFAULTS[vpn.provider].scale * 100)}% · ${vpn.label ?? vpn.networkId ?? vpn.provider}`;
      const startNetwork = button('Start network {0}', () => void call(async () => {
        if (!current?.settings.enabled) await unwrap(api.networkVncSettings({ enabled: true }));
        for (const [index, monitor] of monitors.entries()) {
          await unwrap(api.networkVncStart({ interfaceName: vpn.interfaceName, address: vpn.ipv4, monitorId: monitor.id, port: DEFAULTS[vpn.provider].base + index }));
        }
      }), !current.x11Available, [vpn.interfaceName]);
      const rowActions = document.createElement('span'); rowActions.className = 'network-vnc-row-meta'; rowActions.append(startNetwork);
      title.append(name, meta, rowActions); row.append(title);
      monitors.forEach((monitor, index) => row.append(createCell(vpn, monitor, index)));
    }
    if (!current.vpnInterfaces.length || !monitors.length) { const row = tbody.insertRow(); const cell = row.insertCell(); cell.colSpan = Math.max(1, monitors.length + 1); cell.textContent = t('No connected VPN interfaces or active monitors were detected.'); }
  }
  function paintNetworks(): void {
    for (const provider of ['wireguard', 'zerotier', 'tailscale'] as const) {
      const card = page.querySelector<HTMLElement>(`[data-network="${provider}"]`)!;
      const rows = current?.vpnInterfaces.filter(item => item.provider === provider) ?? [];
      const set = (selector: string, value: string): void => { const node = card.querySelector<HTMLElement>(selector); if (node) node.textContent = value; };
      set('[data-network-status]', rows.length ? t('Connected') : t('No connected interface detected'));
      set('[data-network-state]', rows.length ? t('Connected') : t('Off / unavailable'));
      set('[data-network-package]', t('Status not reported by backend'));
      set('[data-network-interface]', rows.map(row => row.interfaceName).join(', ') || '—');
      set('[data-network-ip]', rows.map(row => row.ipv4).join(', ') || '—');
      set('[data-network-peers]', rows.map(row => row.label ?? row.networkId ?? '—').join(', ') || '—');
      const networkIdInput = card.querySelector<HTMLInputElement>('#networkVncZeroTierId');
      if (networkIdInput) networkIdInput.disabled = busy;
      for (const action of card.querySelectorAll<HTMLButtonElement>('[data-action]')) {
        const kind = action.dataset.action ?? '';
        action.disabled = busy || kind === 'wireguard-import' || (kind === 'wireguard-up' && rows.length !== 1);
        if (kind.endsWith('-up') || kind.endsWith('-join')) action.onclick = () => void call(async () => {
          if (provider === 'zerotier') { const networkId = (card.querySelector<HTMLInputElement>('#networkVncZeroTierId')?.value ?? '').trim(); await unwrap(api.networkVpnConnect({ provider, networkId })); }
          else if (provider === 'wireguard') { if (rows.length !== 1) return; await unwrap(api.networkVpnConnect({ provider, interfaceName: rows[0]!.interfaceName })); }
          else await unwrap(api.networkVpnConnect({ provider }));
        });
        if (kind.endsWith('-down') || kind.endsWith('-leave')) action.onclick = () => void call(async () => {
          if (provider === 'zerotier') { const networkId = (card.querySelector<HTMLInputElement>('#networkVncZeroTierId')?.value ?? '').trim(); await unwrap(api.networkVpnDisconnect({ provider, networkId })); }
          else if (provider === 'wireguard') { for (const row of rows) await unwrap(api.networkVpnDisconnect({ provider, interfaceName: row.interfaceName })); }
          else await unwrap(api.networkVpnDisconnect({ provider }));
        });
      }
    }
  }
  function paint(): void { paintControls(); paintNetworks(); paintMatrix(); }
  async function refresh(): Promise<void> {
    try { current = await unwrap(api.networkVncStatus()); notify('Network and VNC status updated.'); }
    catch { current = null; notify('Network / VNC backend is not available yet.'); }
    paint();
  }
  enabled.addEventListener('change', () => void call(async () => { await unwrap(api.networkVncSettings({ enabled: enabled.checked })); }));
  startWithApp.addEventListener('change', () => void call(async () => { await unwrap(api.networkVncSettings({ startWithApp: startWithApp.checked })); }));
  refreshButton.addEventListener('click', () => void refresh());
  startAll.addEventListener('click', () => void call(async () => {
    if (!await askConfirm(t('Confirm'), t('Start all VPN × monitor VNC endpoints?'))) return;
    await unwrap(api.networkVncSettings({ enabled: true }));
    const monitors = [...(current?.monitors ?? [])].sort((a, b) => { const ai = MONITOR_ORDER.indexOf(a.id), bi = MONITOR_ORDER.indexOf(b.id); return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || a.x - b.x || a.y - b.y; });
    for (const vpn of current?.vpnInterfaces ?? []) for (const [index, monitor] of monitors.entries())
      await unwrap(api.networkVncStart({ interfaceName: vpn.interfaceName, address: vpn.ipv4, monitorId: monitor.id, port: DEFAULTS[vpn.provider].base + index }));
  }));
  stopAll.addEventListener('click', () => void call(async () => {
    if (!await askConfirm(t('Confirm'), t('Stop all VNC endpoints owned by Chat Marks?'), t('Stop server'), { danger: true })) return;
    await unwrap(api.networkVncStop());
  }));
    const legacyStatus = document.createElement('p');
    legacyStatus.textContent = t('Legacy listener status is unavailable.');
    const legacyTakeover = button('Take over and restart with password', () => void (async () => {
      if (!await askConfirm(t('Confirm'), t('Take over and restart legacy VNC listeners with a password?'), t('Take over and restart with password'), { danger: true })) return;
      notify('Authenticated legacy takeover is unavailable; no listener was stopped.');
    })(), true);
    const legacyNote = document.createElement('p');
    legacyNote.textContent = t('Legacy listener inventory and authenticated takeover are unavailable.');
    legacy.replaceChildren(legacyStatus, legacyTakeover, legacyNote);
  onLanguageChange(() => { paint(); });
  paint(); void refresh();
}
