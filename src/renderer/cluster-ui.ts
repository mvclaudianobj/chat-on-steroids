import type { AppApi } from '../preload/index.js';
import type { ClusterIdentityView } from '../shared/cluster.js';
import { onLanguageChange, t } from './i18n.js';

export function initClusterUi(api: AppApi): void {
  const root = document.getElementById('clusterSettings');
  if (!root) return;
  const id = <T extends HTMLElement>(name: string) => root.querySelector<T>('#' + name)!;
  const nickname = id<HTMLInputElement>('clusterNickname');
  const save = id<HTMLButtonElement>('clusterSave');
  const status = id<HTMLElement>('clusterStatus');
  let current: ClusterIdentityView | null = null;

  const paint = (): void => {
    if (!current) return;
    id('clusterIdentity').textContent = `${t('Installation ID')}: ${current.installationId}`;
    nickname.value = current.nickname;
    save.disabled = false;
  };
  const request = async (payload?: { nickname?: string }): Promise<void> => {
    const reply = await api.cluster(payload ? 'update' : 'view', payload);
    if (!reply.ok || !reply.data) {
      status.textContent = t('Cluster identity unavailable.');
      return;
    }
    current = reply.data;
    status.textContent = '';
    paint();
  };
  save.addEventListener('click', () => void request({ nickname: nickname.value }));
  onLanguageChange(paint);
  void request();
}
