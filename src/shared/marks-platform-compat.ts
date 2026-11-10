/**
 * Compatibility of the Marks-owned additions, not of Electron or the upstream app.
 * Verification is evidence from Ubuntu/Debian builds; a Windows installer does not
 * by itself verify the feature. Only an unavailable feature must refuse activation.
 */
export const MARKS_FEATURES = {
  whatsapp: { name: 'WhatsApp', portable: true },
  'jarvis-stt': { name: 'Jarvis STT', portable: true },
  'jarvis-tts': { name: 'Jarvis TTS', portable: true },
  'jarvis-recognizer': { name: 'Jarvis recognizer', portable: true },
  'cli-codex': { name: 'Codex CLI', portable: true },
  'cli-claude': { name: 'Claude CLI', portable: true },
  'cli-opencode': { name: 'OpenCode CLI', portable: true },
  ccr: { name: 'CCR', portable: false },
  cliproxy: { name: 'CLIProxyAPI', portable: false },
  brain: { name: 'Brain', portable: true },
  vault: { name: 'Vault K', portable: true },
  remote: { name: 'Remote / SSH', portable: true },
  vms: { name: 'VMs (Vagrant/Ansible)', portable: false },
  company: { name: 'Company', portable: true },
  workers: { name: 'Workers', portable: true },
  'linux-clipboard': { name: 'Linux clipboard', portable: false },
  'linux-screen-input': { name: 'Screen and input (Linux X11 only)', portable: false },
  notifications: { name: 'Notifications', portable: true },
  cluster: { name: 'Cluster', portable: false }
} as const;

export type MarksFeature = keyof typeof MARKS_FEATURES;
export type MarksSupport = 'verified' | 'experimental' | 'unavailable';
export interface MarksHost {
  os: string;
  distroId: string | null;
  distroVersion: string | null;
  session: 'x11' | 'wayland' | 'other' | null;
}
export interface MarksFeatureCompatibility {
  name: string;
  status: MarksSupport;
  reason: string;
  verifiedOn: string;
}
export type MarksCompatibility = Record<MarksFeature, MarksFeatureCompatibility>;

/** Parse os-release without shell evaluation. Values may be quoted and escaped. */
export function parseOsRelease(raw: string): Pick<MarksHost, 'distroId' | 'distroVersion'> {
  const values: Record<string, string> = {};
  for (const row of raw.split(/\r?\n/)) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(row.trim());
    if (!match) continue;
    const value = match[2]!;
    values[match[1]!] = /^".*"$/.test(value) ? value.slice(1, -1).replace(/\\(["\\$\x60])/g, '$1')
      : /^'.*'$/.test(value) ? value.slice(1, -1) : value;
  }
  return {
    distroId: values.ID?.toLowerCase() || null,
    distroVersion: values.VERSION_ID || null
  };
}

/** X11/Wayland matter to clipboard and speech capture but do not prove other OS support. */
export function resolveMarksCompatibility(host: MarksHost): MarksCompatibility {
  const verifiedDistro = host.os === 'linux' && (host.distroId === 'ubuntu' || host.distroId === 'debian');
  // Windows CI has demonstrated path/runtime failures for these integrations.
  // A green cross-platform Electron build is insufficient to publish their actions.
  const windowsBlocked = new Set<MarksFeature>(['brain', 'remote', 'jarvis-recognizer', 'cli-codex', 'cli-claude', 'cli-opencode']);
  return Object.fromEntries(Object.entries(MARKS_FEATURES).map(([id, feature]) => {
    const linuxOnly = !feature.portable;
    let status: MarksSupport = verifiedDistro ? 'verified'
      : host.os === 'linux' || !linuxOnly ? 'experimental' : 'unavailable';
    // Native Linux screen and input require an X11 session; Wayland has no portal backend.
    if (id === 'linux-screen-input' && (host.os !== 'linux' || host.session !== 'x11'))
      status = 'unavailable';
    // Linux clipboard integration requires an identified graphical session.
    if (id === 'linux-clipboard' && host.os === 'linux' && host.session !== 'x11' && host.session !== 'wayland')
      status = 'unavailable';
    // The distributed cluster is still a design, not an available production feature.
    if (id === 'cluster') status = 'unavailable';
    if (host.os === 'win32' && windowsBlocked.has(id as MarksFeature)) status = 'unavailable';
    const reason = id === 'linux-screen-input' && host.session === 'wayland' && host.os === 'linux'
      ? 'Wayland is unavailable: the native input backend requires Linux X11/XTest and no Wayland RemoteDesktop/ScreenCast portal is implemented.'
      : id === 'linux-screen-input' && status === 'unavailable'
        ? 'Screen and native input are available only on Linux X11 with XTest and required tools.'
      : status === 'verified' ? ''
      : status === 'experimental' ? 'This feature has not been verified on this system.'
      : id === 'cluster' ? 'This feature has not been released yet.'
      : host.os === 'win32' && windowsBlocked.has(id as MarksFeature)
        ? 'This feature is disabled on Windows until compatibility tests pass.'
      : linuxOnly ? 'This feature is available only on supported Linux systems.'
      : 'This feature requires a supported graphical session.';
    return [id, { name: feature.name, status, reason,
      verifiedOn: id === 'linux-screen-input' ? 'Linux X11 only (requires XTest, xwd, ffmpeg and python3)'
        : 'Linux (Ubuntu/Debian, X11/Wayland where applicable)' }];
  })) as MarksCompatibility;
}
