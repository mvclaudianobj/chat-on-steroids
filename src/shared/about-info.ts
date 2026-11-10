/** What Settings > About shows and what its Copy button puts on the clipboard, for a support message. */
export interface AboutInfo {
  appVersion: string;
  extensionVersion: string | null;
  tunnelVersion: string | null;
  /** Short hash of the build's commit; null leaves the line out. */
  commit: string | null;
  platform: string;
  arch: string;
}

const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,39}$/;
/** A value from outside the renderer's own code is shown only when it looks like a version. */
export const cleanVersion = (value: string | null | undefined): string | null => value && VERSION.test(value.trim()) ? value.trim() : null;
export const cleanCommit = (value: string | null | undefined): string | null => value && /^[0-9a-f]{7,12}$/.test(value) ? value : null;

/** Plain English on purpose: the text goes to people who read English, whatever the interface language. */
export function aboutSupportText(info: AboutInfo): string {
  const commit = cleanCommit(info.commit);
  return [
    `Chat Marks ${cleanVersion(info.appVersion) ?? 'unknown'}`,
    `Extension: ${cleanVersion(info.extensionVersion) ?? 'not connected'}`,
    `Tunnel client: ${cleanVersion(info.tunnelVersion) ?? 'unknown'}`,
    ...(commit ? [`Build: ${commit}`] : []),
    `Platform: ${info.platform.replace(/[\r\n]+/g, ' ').slice(0, 60)} ${info.arch.replace(/[^\w.-]/g, '').slice(0, 20)}`.trimEnd()
  ].join('\n');
}
