import path from 'node:path';

/**
 * Linux window managers do not reliably recover the icon from AppImage metadata on direct
 * launches. Windows can also show a generic taskbar icon when the running window has no native
 * icon, even when the installer and desktop shortcut have the correct executable icon.
 * Both packaged platforms ship the same PNG generated from icon_marks_new.png, while development
 * launches can use the tracked source PNG without depending on a prior packaging run.
 * macOS continues using its application bundle icon.
 */
export function browserWindowIconPath(
  platform: NodeJS.Platform,
  packaged: boolean,
  resourcesPath: string
): string | undefined {
  if (platform !== 'linux' && platform !== 'win32') return undefined;
  return packaged ? path.join(resourcesPath, 'runtime-icon.png') : path.join(process.cwd(), 'icon_marks_new.png');
}

/**
 * The Windows taskbar matches a running window to its Start/desktop shortcut through this id,
 * which the NSIS installer writes into the shortcuts from `appId` in electron-builder.yml.
 * Without it the window joins a separate group with a generic icon.
 */
export const WINDOWS_APP_USER_MODEL_ID = 'com.chatonsteroids.app';
