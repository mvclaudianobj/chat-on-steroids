import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const html = readFileSync('src/renderer/index.html', 'utf8');
const css = readFileSync('src/renderer/network-vnc.css', 'utf8');
const ui = readFileSync('src/renderer/network-vnc-ui.ts', 'utf8');
const locales = ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'];
const keys = [
  'Network & remote access', 'VPN networks',
  'Remote desktop server (VNC)', 'VNC is off by default. It listens only on the selected VPN IPv4 addresses, never on the LAN, wildcard or IPv6.',
  'Enable VNC server', 'Start with Chat Marks', 'Network × monitor matrix', 'Monitor endpoints', 'Server log',
  'Start all', 'Start network {0}', 'Stop all', 'Legacy listener outside Chat Marks, without password',
  'Take over and restart with password', 'Legacy listener status is unavailable.',
  'Take over and restart legacy VNC listeners with a password?',
  'Legacy listener inventory and authenticated takeover are unavailable.',
  'Authenticated legacy takeover is unavailable; no listener was stopped.',
  'Per-port logs are unavailable.',
  'Enable VNC port {0}', 'Port already in use by another process'
];

describe('Network and remote access Settings UI', () => {
  it('adds the network/monitor matrix and keeps only unsupported controls unavailable', () => {
    expect(html).toContain('class="panel settings-standard-page network-vnc-panel scroll" data-panel="network-vnc"');
    expect(html).toContain('class="settings-page-content network-vnc-content"');
    expect(html).toContain('class="settings-page-head"><h1 id="networkVncTitle"');
    expect(html.match(/class="settings-section" aria-labelledby="networkVnc/g)?.length).toBe(4);
    expect(html).toContain('class="settings-section-head"');
    expect(html).toContain('class="settings-surface network-vnc-vnc"');
    expect(css).toContain('.network-vnc-content { display: grid; align-content: start; gap: 28px;');
    expect(css).toContain('.network-vnc-content > .settings-page-head { margin-bottom: 0; }');
    expect(html).toContain('data-tab="network-vnc"');
    expect(html).toContain('data-panel="network-vnc"');
    expect(html).toContain('A password is mandatory and is read from Cofre K');
    expect(html).toContain('id="networkVncEnabled" type="checkbox" disabled');
    expect(html).toContain('id="networkVncStartWithApp" type="checkbox" disabled');
    expect(html).toContain('id="networkVncStartAll"');
    expect(html).toContain('id="networkVncStopAll"');
    expect(html).toContain('id="networkVncMatrix"');
    expect(html).toContain('<th scope="col">DP-1-0</th><th scope="col">eDP-1</th><th scope="col">HDMI-1-0</th>');
    expect(html).not.toContain('Waiting for backend contract');
    expect(html).not.toContain('Waiting for network and monitor status');
    expect(ui).toContain("record.state === 'failed'");
    expect(ui).toContain('reasonText[record.reason]');
    expect(ui).toContain("record?.state === 'running'");
    expect(ui).toContain('Start network {0}');
    expect(html).toContain('value="5904" disabled');
    expect(html).toContain('value="5907" disabled');
    expect(html).toContain('value="5910" disabled');
  });
  it('uses the CEO 3-monitor × 2-network port defaults and provider scales', () => {
    expect(ui).toContain('wireguard: { base: 5904, scale: 1 }');
    expect(ui).toContain('tailscale: { base: 5907, scale: .75 }');
    expect(ui).toContain('zerotier: { base: 5910, scale: 1 }');
    expect(ui).toContain("const MONITOR_ORDER = ['DP-1-0', 'eDP-1', 'HDMI-1-0']");
  });
  it('uses responsive Settings surfaces and semantic appearance tokens', () => {
    expect(css).toContain('var(--ink)');
    expect(css).toContain('var(--line)');
    expect(css).toContain('var(--text-scale, 1)');
    expect(css).toContain('@media (max-width: 900px)');
    expect(css).toContain('grid-template-columns: minmax(0, 1fr)');
    expect(css).toContain('flex-wrap: wrap');
    expect(css).toContain('.network-vnc-matrix');
  });
  it('provides every page string in all twelve supported locale catalogs', () => {
    for (const locale of locales) {
      const catalog = JSON.parse(readFileSync(`src/renderer/locales/${locale}.json`, 'utf8')) as Record<string, string>;
      for (const key of keys) expect(catalog[key], `${locale}: ${key}`).toBeTruthy();
    }
  });
});
