import type { AppApi } from '../preload/index.js';
import type { ClusterCapacityView, ClusterIdentityView } from '../shared/cluster.js';
import { onLanguageChange, t, ui } from './i18n.js';

export function initClusterUi(api: AppApi): void {
  const root = document.getElementById('clusterSettings');
  if (!root) return;
  const scope = root.closest<HTMLElement>('[data-panel="cluster"]') ?? root;
  const id = <T extends HTMLElement>(name: string) => scope.querySelector<T>('#' + name)!;
  const required = [
    'clusterTitle', 'clusterSubtitle', 'clusterSectionTitle', 'clusterSectionDescription',
    'clusterEnabledLabel', 'clusterEnabledHint', 'clusterEnabled', 'clusterShareLabel',
    'clusterShareHint', 'clusterShareDefaultAccount', 'clusterHostLabel', 'clusterHostStatus',
    'clusterQuotaLabel', 'clusterQuotaStatus', 'clusterRefreshCapacity', 'clusterCapacityStatus',
    'clusterIdentityLabel', 'clusterIdentityHint', 'clusterIdentity', 'clusterIdentityCopy', 'clusterNicknameLabel',
    'clusterNicknameHint', 'clusterNickname', 'clusterSave', 'clusterStatus'
  ];
  if (required.some(name => !scope.querySelector('#' + name))) return;
  const nickname = id<HTMLInputElement>('clusterNickname');
  const save = id<HTMLButtonElement>('clusterSave');
  const status = id<HTMLElement>('clusterStatus');
  const enabled = id<HTMLInputElement>('clusterEnabled');
  const share = id<HTMLInputElement>('clusterShareDefaultAccount');
  const capacityStatus = id<HTMLElement>('clusterCapacityStatus');
  const refresh = id<HTMLButtonElement>('clusterRefreshCapacity');
  const copyIdentity = id<HTMLButtonElement>('clusterIdentityCopy');
  let current: ClusterIdentityView | null = null;
  let capacity: ClusterCapacityView | null = null;
  let generation = 0;

  const labels: Record<string, string> = {
    clusterTitle: 'Marks Cluster', clusterSubtitle: "Use the default Marks account to view this host's status and quota.",
    clusterSectionTitle: 'Cluster settings', clusterSectionDescription: 'Cluster status is read from the Marks account. Chat history and memory are not shared.',
    clusterEnabledLabel: 'Enable Marks Cluster', clusterEnabledHint: 'Off by default. Enables read-only host and quota status for this installation.',
    clusterShareLabel: 'Share the default Marks account',
    clusterShareHint: 'Uses your signed-in Marks account only to check cluster status and quota. It does not share chats or memory.',
    clusterHostLabel: 'Host status', clusterQuotaLabel: 'Cluster quota', clusterIdentityLabel: 'Installation ID',
    clusterIdentityHint: 'Generated uniquely for this installation and cannot be edited or imported from a backup.',
    clusterNicknameLabel: 'Installation nickname', clusterNicknameHint: 'Optional local name shown to future cluster controls.',
    clusterSave: 'Save cluster identity', clusterRefreshCapacity: 'Refresh host and quota status'
  };
  for (const [elementId, key] of Object.entries(labels)) ui(id<HTMLElement>(elementId), 'textContent', () => t(key));

  const paint = (): void => {
    if (!current) return;
    id('clusterIdentity').textContent = current.installationId;
    nickname.value = current.nickname;
    enabled.checked = current.enabled;
    share.checked = current.shareDefaultAccount;
    share.disabled = !current.enabled;
    refresh.disabled = !current.enabled || !current.shareDefaultAccount;
    save.disabled = false;
    if (!current.enabled || !current.shareDefaultAccount) {
      capacity = null;
      capacityStatus.textContent = current.enabled ? t('Share the default Marks account to view host and quota status.') : t('Marks Cluster is off.');
      id('clusterHostStatus').textContent = t('Not checked');
      id('clusterQuotaStatus').textContent = t('Not checked');
    } else if (capacity) paintCapacity(capacity);
  };
  const paintCapacity = (value: ClusterCapacityView): void => {
    id('clusterHostStatus').textContent = `${t(({ pending_enrollment: 'Pending enrollment', active: 'Cluster host active', offline: 'Offline', revoked: 'Revoked' } as const)[value.host.status])}${value.host.alias ? ` · ${value.host.alias}` : ''}`;
    id('clusterQuotaStatus').textContent = `${value.quota.used} / ${value.quota.limit} ${value.quota.unit}`;
    if (value.quota.resetsAt) id('clusterQuotaStatus').textContent += ` · ${t('Resets: {0}', [new Date(value.quota.resetsAt).toLocaleString()])}`;
    if (value.host.lastSeenAt) id('clusterHostStatus').textContent += ` · ${t('Last seen: {0}', [new Date(value.host.lastSeenAt).toLocaleString()])}`;
    capacityStatus.textContent = '';
  };
  const request = async (payload?: { nickname?: string; enabled?: boolean; shareDefaultAccount?: boolean }): Promise<void> => {
    const requestGeneration = ++generation;
    const reply = await api.cluster(payload ? 'update' : 'view', payload);
    if (requestGeneration !== generation) return;
    if (!reply.ok || !reply.data) {
      status.textContent = t('Cluster identity unavailable.');
      if (current) paint();
      return;
    }
    if (!('version' in reply.data)) return;
    current = reply.data;
    status.textContent = '';
    paint();
    if (current.enabled && current.shareDefaultAccount) await loadCapacity(requestGeneration);
  };
  const loadCapacity = async (owner: number): Promise<void> => {
    const reply = await api.cluster('capacity');
    if (owner !== generation) return;
    if (reply.ok && reply.data && !('version' in reply.data)) {
      capacity = reply.data;
      paintCapacity(capacity);
      return;
    }
    capacity = null;
    const error = reply.ok ? '' : reply.error;
    capacityStatus.textContent = t(error === 'default-account-unavailable' ? 'Default Marks account unavailable.' : 'Cluster capacity unavailable.');
  };
  enabled.addEventListener('change', () => void request({ enabled: enabled.checked, ...(enabled.checked ? {} : { shareDefaultAccount: false }) }));
  share.addEventListener('change', () => void request({ shareDefaultAccount: share.checked }));
  refresh.addEventListener('click', () => { if (current?.enabled && current.shareDefaultAccount) void loadCapacity(++generation); });
  save.addEventListener('click', () => void request({ nickname: nickname.value }));
  copyIdentity.addEventListener('click', async () => {
    if (!current) return;
    if (await api.writeClipboard(current.installationId)) {
      copyIdentity.textContent = t('Copied');
      window.setTimeout(() => { copyIdentity.textContent = t('Copy'); }, 1600);
    }
  });
  onLanguageChange(paint);
  void request();
}
