import path from 'node:path';
import { rawPromises as fs, rawRealpathNative } from './rawfs.js';
import { readDurable, writeDurableNow } from './durable.js';
import { isExcludedLocalDirectory, isExcludedLocalResource } from './local-plugin-policy.js';
import type { LocalPluginEntry, LocalPluginSkill, LocalPluginsSnapshot } from '../shared/local-plugins.js';

const STATE = 'local-plugins';
const MAX_DIRECTORIES = 256;
const MAX_FILES = 4096;
const MAX_SKILLS = 128;
const realpath = (target: string): Promise<string> => process.platform === 'win32' ? rawRealpathNative(target) : fs.realpath(target);
const stablePath = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value;
const skillKey = (relative: string): string => relative.split(path.sep).join('/');

interface StoredDirectory { schema: 1; path: string | null }

function validateStored(value: unknown): StoredDirectory {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Local plugin settings are invalid');
  const row = value as Record<string, unknown>;
  if (row.schema !== 1 || !(row.path === null || (typeof row.path === 'string' && path.isAbsolute(row.path))))
    throw new Error('Local plugin settings are invalid');
  return { schema: 1, path: row.path as string | null };
}

export async function setLocalPluginsDirectory(selected: string | null): Promise<string | null> {
  let canonical: string | null = null;
  if (selected !== null) {
    if (!path.isAbsolute(selected)) throw new Error('Choose an absolute local plugin folder');
    const before = await fs.lstat(selected);
    if (!before.isDirectory() || before.isSymbolicLink()) throw new Error('Choose a real local plugin folder');
    canonical = await realpath(selected);
    const after = await fs.lstat(canonical);
    if (!after.isDirectory() || after.isSymbolicLink())
      throw new Error('The local plugin folder changed while it was selected');
  }
  await writeDurableNow(STATE, { schema: 1, path: canonical } satisfies StoredDirectory);
  return canonical;
}

async function selectedDirectory(): Promise<string | null> {
  const stored = await readDurable<unknown>(STATE, { strict: true });
  if (stored === null) return null;
  const row = validateStored(stored);
  return row.path;
}

async function regularFile(directory: string, name: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(path.join(directory, name));
    return stat.isFile() && !stat.isSymbolicLink();
  } catch { return false; }
}

async function discoverPlugins(root: string): Promise<LocalPluginEntry[]> {
  const definitions: Array<{ id: LocalPluginEntry['id']; folder: string; name: string; kind: LocalPluginEntry['kind']; markers: string[] }> = [
    { id: 'freevideo', folder: 'freevideo', name: 'FreeVideo', kind: 'mcp', markers: ['freevideo-cli.mjs'] },
    { id: 'chat-marks-control', folder: 'chat-marks-control', name: 'Chat Marks Control', kind: 'mcp', markers: ['server.mjs', 'cli.mjs'] },
    { id: 'vscode', folder: 'vscode/markscode', name: 'MarksCode for VS Code', kind: 'editor-extension', markers: ['package.json'] },
    { id: 'sublime', folder: 'sublime/markscode', name: 'MarksCode for Sublime Text', kind: 'editor-extension', markers: ['markscode.py'] }
  ];
  return Promise.all(definitions.map(async definition => {
    const folder = path.join(root, definition.folder);
    let validFolder = false;
    try {
      const stat = await fs.lstat(folder);
      validFolder = stat.isDirectory() && !stat.isSymbolicLink() && stablePath(await realpath(folder)) === stablePath(folder);
    } catch { /* Not installed in the selected folder. */ }
    const available = validFolder && (await Promise.all(definition.markers.map(marker => regularFile(folder, marker)))).every(Boolean);
    return { id: definition.id, name: definition.name, kind: definition.kind, available, skills: [] };
  }));
}

async function discoverSkills(root: string): Promise<{ skills: LocalPluginSkill[]; truncated: boolean }> {
  const result: LocalPluginSkill[] = [];
  let directories = 0;
  let files = 0;
  const visit = async (directory: string, relative: string, depth: number): Promise<void> => {
    if (++directories > MAX_DIRECTORIES || depth > 12) throw new Error('Local plugin folder exceeds the Skills scan limit');
    const before = await fs.lstat(directory);
    if (!before.isDirectory() || before.isSymbolicLink() || stablePath(await realpath(directory)) !== stablePath(directory))
      throw new Error('A local plugin folder changed during Skills discovery');
    const listing = await fs.opendir(directory);
    try {
      for await (const entry of listing) {
        if (++files > MAX_FILES) throw new Error('Local plugin folder exceeds the file scan limit');
        const child = path.join(directory, entry.name);
        const childRelative = path.join(relative, entry.name);
        const stat = await fs.lstat(child);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          if (!isExcludedLocalDirectory(entry.name)) await visit(child, childRelative, depth + 1);
        } else if (stat.isFile() && entry.name === 'SKILL.md') {
          // The selected root is the container of local plugins/Skills, not a Skill package itself.
          if (relative && !relative.split(path.sep).some(isExcludedLocalResource)) {
            const parent = path.dirname(child);
            if (stablePath(await realpath(parent)) === stablePath(parent)) {
              const display = path.basename(parent) || 'Skill';
              const relativePath = skillKey(path.relative(root, parent));
              result.push({ key: relativePath, name: display, relativePath });
            }
          }
        } else if (!stat.isFile()) {
          // Sockets, device nodes and other special files are never followed or exposed.
          continue;
        }
      }
    } finally { await listing.close().catch(() => undefined); }
    const after = await fs.lstat(directory);
    if (!after.isDirectory() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
        stablePath(await realpath(directory)) !== stablePath(directory))
      throw new Error('A local plugin folder changed during Skills discovery');
  };
  await visit(root, '', 0);
  const ordered = result.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return { skills: ordered.slice(0, MAX_SKILLS), truncated: ordered.length > MAX_SKILLS };
}

export async function localPluginsSnapshot(): Promise<LocalPluginsSnapshot> {
  const directory = await selectedDirectory();
  if (!directory) return { directory: null, status: 'unconfigured', plugins: [], skills: [], skillsTruncated: false };
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stablePath(await realpath(directory)) !== stablePath(directory))
      return { directory, status: 'unavailable', plugins: [], skills: [], skillsTruncated: false };
    const [plugins, discovered] = await Promise.all([discoverPlugins(directory), discoverSkills(directory)]);
    const { skills } = discovered;
    const pluginByFolder = new Map(plugins.map(plugin => [plugin.id, plugin]));
    for (const skill of skills) {
      const first = skill.relativePath.split('/')[0];
      const owner = pluginByFolder.get(first as LocalPluginEntry['id']);
      if (owner) owner.skills.push(skill);
    }
    return { directory, status: 'ready', plugins, skills, skillsTruncated: discovered.truncated };
  } catch {
    return { directory, status: 'unavailable', plugins: [], skills: [], skillsTruncated: false };
  }
}

/** Resolve only a current server-discovered Skill key; renderer input never becomes a path. */
export async function resolveLocalPluginSkill(key: string): Promise<{ directory: string; root: string }> {
  if (!key || key.length > 512 || key.includes('\\') || key.split('/').some(part => !part || part === '.' || part === '..'))
    throw new Error('Select a listed local Skill');
  const snapshot = await localPluginsSnapshot();
  if (!snapshot.directory || !snapshot.skills.some(skill => skill.key === key))
    throw new Error('The selected local Skill is no longer available');
  const directory = path.resolve(snapshot.directory, ...key.split('/'));
  if (!stablePath(directory).startsWith(stablePath(`${snapshot.directory}${path.sep}`)) || stablePath(await realpath(directory)) !== stablePath(directory))
    throw new Error('The selected local Skill path changed');
  const skillFile = path.join(directory, 'SKILL.md');
  const stat = await fs.lstat(skillFile);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('The selected local Skill is no longer available');
  return { directory, root: snapshot.directory };
}
