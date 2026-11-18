import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** Prefer the copy shipped beside the app; retain the documented per-user install as fallback. */
export function resolveLinuxDesktopBinary(options: {
  resourcesPath?: string | null;
  homeDirectory?: string;
  exists?: (filename: string) => boolean;
} = {}): string {
  const runtimeResourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const resourcesPath = options.resourcesPath === undefined ? runtimeResourcesPath : options.resourcesPath;
  const homeDirectory = options.homeDirectory ?? homedir();
  const exists = options.exists ?? existsSync;
  const bundled = resourcesPath ? path.join(resourcesPath, 'agent-desktop', 'agent-desktop') : null;
  if (bundled && exists(bundled)) return bundled;
  return path.join(homeDirectory, '.local', 'bin', 'agent-desktop');
}
