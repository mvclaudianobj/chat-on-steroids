import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import { rawPromises as fs } from './rawfs.js';
import { readDurable, writeDurableNow } from './durable.js';
import { getConfig, updateConfig } from './config.js';
import { nativePathIdentity, resolvePath, uniqueRootName } from './sandbox.js';
import { parseRemote, remoteIdentity, sftpFor } from './remote/ssh.js';
import { SftpError, type SftpClient } from './remote/sftp.js';
import type { RemoteFolder, Root } from '../shared/types.js';
import { bindSessionProject, findSessionByConversation, getSession, indexedSessions, markProjectNote, moveSessionProject, setSessionRemoteMode } from './session/store.js';
import { workspaceForChat } from './workspace.js';
import { chatGroupsState, movedChatGroup, placeMovedChat } from './chat-groups.js';
import type { ChatGroupsState } from '../shared/chat-groups.js';
import { logInfo, logWarn } from './logger.js';
import { CHATGPT_PROJECT_ID, MAX_RELATED_FOLDERS, PROJECT_COLORS, chatgptProjectLink, type ChatgptProjectLink, type LocalProject, type ProjectColor, type RelatedFolderView } from '../shared/projects.js';
import { chatgptAccountForSlot, isListedChatgptProject } from './chatgpt-project-catalog.js';
import type { ChatSlot } from '../shared/slots.js';

const at = z.number().finite().nonnegative();
const requestId = z.string().uuid();
const chatgptSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('requested'), requestId, updatedAt: at }),
  z.object({ state: z.literal('claimed'), requestId, owner: z.string().min(1).max(64), updatedAt: at }),
  z.object({ state: z.literal('creating'), requestId, owner: z.string().min(1).max(64), updatedAt: at }),
  z.object({ state: z.literal('linked'), id: z.string().regex(CHATGPT_PROJECT_ID), updatedAt: at }),
  z.object({ state: z.literal('failed'), requestId, error: z.string().max(500), updatedAt: at }),
  z.object({ state: z.literal('uncertain'), requestId, error: z.string().max(500), updatedAt: at })
]);
const projectSchema = z.object({
  id: z.string().uuid(), name: z.string().min(1).max(160), path: z.string().min(1).max(32768),
  color: z.enum(PROJECT_COLORS).optional(),
  createdAt: z.number().finite().nonnegative(), ungrouped: z.boolean().optional(), secretsShieldOff: z.boolean().optional(),
  chatgpt: chatgptSchema.optional(),
  chatgptSlots: z.object({
    2: z.object({ accountHash: z.string().regex(/^[0-9a-f]{16}$/), link: chatgptSchema }).strict().optional(),
    3: z.object({ accountHash: z.string().regex(/^[0-9a-f]{16}$/), link: chatgptSchema }).strict().optional()
  }).strict().optional(),
  remoteProfile: z.object({ profileId: z.string().uuid(), folder: z.string().min(1).max(4096) }).strict().optional(),
  remote: z.object({ host: z.string().min(1).max(255), port: z.number().int().min(1).max(65535).optional(), path: z.string().min(1).max(4096), profileId: z.string().uuid().optional() }).optional(),
  relatedFolders: z.array(z.string().min(1).max(32768)).max(MAX_RELATED_FOLDERS).optional().catch(undefined)
});
const catalogSchema = z.array(projectSchema).max(200);
let mutations: Promise<unknown> = Promise.resolve();
const samePath = (a: string, b: string) => nativePathIdentity(a) === nativePathIdentity(b);

/** The mirror hash belongs only to the cache path, never the user's project label. */
function remoteProjectName(profileName: string, folder: string, hasSibling: boolean): string {
  const name = profileName.trim() || 'SSH profile';
  return (hasSibling ? `${name} · ${folder}` : name).slice(0, 160);
}
function isLegacyMirrorName(project: LocalProject): boolean {
  const profile = project.remoteProfile;
  if (!profile) return false;
  const hash = path.basename(project.path);
  return /^[a-f0-9]{24}$/i.test(hash) && project.name === hash &&
    path.basename(path.dirname(project.path)) === profile.profileId &&
    path.basename(path.dirname(path.dirname(project.path))) === 'remote-mirrors';
}

export async function listProjects(): Promise<LocalProject[]> {
  let raw: unknown;
  try {
    // Only an absent catalog is empty. Treating damaged or temporarily unreadable state as
    // [] would let the next catalog mutation overwrite every existing project's identity.
    raw = await readDurable<unknown>('projects', { strict: true });
  } catch {
    logWarn('projects: refused to read or change the catalog because its saved state is unreadable');
    throw new Error('Project catalog is invalid');
  }
  if (raw === null) return [];
  const parsed = catalogSchema.safeParse(raw);
  if (!parsed.success || new Set(parsed.data.map(row => row.id)).size !== parsed.data.length) {
    logWarn('projects: refused to read or change the catalog because its saved rows are invalid or duplicated');
    throw new Error('Project catalog is invalid');
  }
  return parsed.data;
}
export async function getProject(id: string): Promise<LocalProject | null> {
  return (await listProjects()).find(project => project.id === id) ?? null;
}
/**
 * Folder picker callers approve roots separately; project selection cannot widen them.
 * `chatgpt: 'later'` leaves the native ChatGPT Project undecided while the person chooses between
 * a new one and one they already have (#1756); `createChatgptProjectFor` or `linkChatgptProject` follows.
 */
export function addProject(folderPath: string, options: { chatgpt?: 'later' } = {}): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    if (!path.isAbsolute(folderPath)) throw new Error('Choose an absolute local project folder');
    const resolved = await resolvePath(getConfig().roots, folderPath);
    if (!(await fs.stat(resolved.real)).isDirectory()) throw new Error('Choose a project folder');
    const projects = await listProjects();
    const existing = projects.find(project => samePath(project.path, resolved.real));
    if (existing) {
      if (!existing.ungrouped) return existing;
      const { ungrouped: _, ...restored } = existing;
      await writeDurableNow('projects', projects.map(project => project.id === existing.id ? restored : project));
      return restored;
    }
    if (projects.length >= 200) throw new Error('Project catalog limit reached');
    // Only a project created here gets a native ChatGPT Project; an existing or restored one
    // above keeps exactly what it had.
    const project: LocalProject = { id: randomUUID(), name: (path.basename(resolved.real) || resolved.real).slice(0, 160), path: resolved.real, createdAt: Date.now(),
      ...(options.chatgpt === 'later' ? {} : { chatgpt: { state: 'requested', requestId: randomUUID(), updatedAt: Date.now() } as const }) };
    await writeDurableNow('projects', [...projects, project]);
    logInfo(`projects: project ${project.id} asks for a new ChatGPT Project`);
    return project;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/** A local, already-approved folder; SFTP never makes it a remote workspace/root. */
export function addRemoteProfileProject(folderPath: string, profileId: string, remoteFolder: string): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    if (!path.isAbsolute(folderPath) || !/^[a-f0-9-]{36}$/i.test(profileId)) throw new Error('Invalid local folder or profile');
    const { listRemoteHosts } = await import('./remote/hosts.js');
    const host = (await listRemoteHosts()).find(row => row.id === profileId && row.type === 'ssh');
    if (!host) throw new Error('SSH profile no longer exists');
    const checked = parseRemote(`${host.user}@${host.host}:${host.port}`, remoteFolder);
    const resolved = await resolvePath(getConfig().roots, folderPath);
    if (!(await fs.stat(resolved.real)).isDirectory()) throw new Error('Choose a local project folder');
    const projects = await listProjects();
    const existing = projects.find(row => samePath(row.path, resolved.real));
    if (existing && !existing.remoteProfile) throw new Error('This folder already belongs to another project');
    if (existing && (existing.remoteProfile?.profileId !== profileId || existing.remoteProfile.folder !== checked.path)) throw new Error('This mirror belongs to another remote profile or folder');
    if (existing) return existing;
    if (projects.length >= 200) throw new Error('Project catalog limit reached');
    const name = remoteProjectName(host.name, checked.path, projects.some(row => row.remoteProfile?.profileId === profileId));
    const project: LocalProject = { id: randomUUID(), name, path: resolved.real,
      remoteProfile: { profileId, folder: checked.path }, createdAt: Date.now() };
    await writeDurableNow('projects', [...projects, project]);
    return project;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/** One-time conservative startup migration: only untouched, verified automatic mirror hashes. */
export function migrateRemoteProjectNames(): Promise<number> {
  const operation = mutations.then(async () => {
    const projects = await listProjects();
    const eligible = projects.filter(isLegacyMirrorName);
    if (!eligible.length) return 0;
    const { listRemoteHosts } = await import('./remote/hosts.js');
    const profiles = await listRemoteHosts();
    let count = 0;
    const migrated = projects.map(project => {
      if (!isLegacyMirrorName(project)) return project;
      const profile = profiles.find(host => host.id === project.remoteProfile?.profileId && host.type === 'ssh');
      if (!profile) return project; // Never guess for a deleted or inaccessible profile.
      count++;
      const sibling = projects.some(row => row.id !== project.id && row.remoteProfile?.profileId === profile.id);
      return { ...project, name: remoteProjectName(profile.name, project.remoteProfile!.folder, sibling) };
    });
    if (count) await writeDurableNow('projects', migrated);
    return count;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

export function renameProject(id: string, name: string): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    z.string().uuid().parse(id);
    const cleaned = z.string().trim().min(1).max(160).parse(name);
    if (/[\u0000-\u001f\u007f]/.test(cleaned)) throw new Error('Invalid project name');
    const projects = await listProjects();
    const project = projects.find(row => row.id === id && !row.ungrouped);
    if (!project) throw new Error('Project not found');
    if (project.name === cleaned) return project;
    const renamed = { ...project, name: cleaned };
    await writeDurableNow('projects', projects.map(row => row.id === id ? renamed : row));
    return renamed;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/** Private local cache for a remote-profile project; remote SSH is its real authority. */
export async function createRemoteProfileProject(userData: string, profileId: string, remoteFolder: string): Promise<LocalProject> {
  const { listRemoteHosts } = await import('./remote/hosts.js');
  const host = (await listRemoteHosts()).find(item => item.id === profileId && item.type === 'ssh');
  if (!host) throw new Error('SSH profile not found');
  const checked = parseRemote(`${host.user}@${host.host}:${host.port}`, remoteFolder);
  if (!path.isAbsolute(userData)) throw new Error('Invalid data directory');
  const root = path.join(userData, 'remote-mirrors');
  const target = path.join(root, profileId, createHash('sha256').update(checked.path).digest('hex').slice(0, 24));
  for (const folder of [root, path.dirname(target), target]) {
    await fs.mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
    const stat = await fs.lstat(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(folder) !== folder) throw new Error('Unsafe mirror folder');
  }
  await updateConfig(config => {
    if (config.roots.some(item => !item.remote && samePath(item.path, target))) return config;
    if (config.roots.length >= 32) throw new Error('Folder limit reached');
    return { ...config, roots: [...config.roots, { name: uniqueRootName(`remote-${host.name}`, config.roots), path: target }] };
  });
  return addRemoteProfileProject(target, profileId, checked.path);
}


/**
 * Adds a folder on a server as a project and an approved root (#1469), by its real path there.
 * The server is asked once, over SFTP: the folder must exist and be a folder. `~/app` resolves
 * against the server's home, the way `ssh -s sftp` resolves a relative path.
 */
export function addRemoteProject(address: string, folder: string, deps: { connect?: (remote: RemoteFolder) => Promise<SftpClient> } = {}, options: { chatgpt?: 'later' } = {}, profileId?: string): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    const asked = parseRemote(address, folder);
    const connection = profileId ? { ...asked, profileId } : asked;
    const client = await (deps.connect ?? sftpFor)(connection);
    const query = asked.path === '~' ? '.' : asked.path.startsWith('~/') ? asked.path.slice(2) : asked.path;
    let realPath: string;
    try { realPath = await client.realpath(query); }
    catch (error) {
      if (error instanceof SftpError && error.code === 'ENOENT') throw new Error(`Folder not found on the server: ${asked.path}`);
      throw error;
    }
    const stats = await client.stat(realPath).catch(error => {
      if (error instanceof SftpError && error.code === 'ENOENT') throw new Error(`Folder not found on the server: ${asked.path}`);
      throw error;
    });
    if (!stats.isDirectory) throw new Error(`${asked.path} on the server is not a folder`);
    const remote: RemoteFolder = { host: asked.host, ...(asked.port ? { port: asked.port } : {}), path: realPath, ...(profileId ? { profileId } : {}) };
    const identity = remoteIdentity(remote);
    const projects = await listProjects();
    const sameLegacyRemote = (candidate: RemoteFolder): boolean => candidate.path === realPath &&
      candidate.host.toLowerCase() === asked.host.toLowerCase() && (candidate.port ?? 22) === (asked.port ?? 22);
    const existing = projects.find(project => project.remote && (remoteIdentity(project.remote) === identity ||
      (!!profileId && !project.remote.profileId && sameLegacyRemote(project.remote))));
    await updateConfig(config => {
      const found = config.roots.find(root => root.remote && (remoteIdentity(root.remote) === identity ||
        (!!profileId && !root.remote.profileId && sameLegacyRemote(root.remote))));
      if (found) {
        if (found.remote?.profileId === profileId) return config;
        return { ...config, roots: config.roots.map(root => root === found
          ? { ...root, path: identity, remote } : root) };
      }
      if (config.roots.length >= 32) throw new Error('Folder limit reached');
      return { ...config, roots: [...config.roots, { name: uniqueRootName(path.posix.basename(realPath) || 'server', config.roots), path: identity, remote }] };
    });
    if (existing) {
      const { ungrouped: _, ...restored } = existing;
      const updated = { ...restored, remote };
      if (existing.ungrouped || existing.remote?.profileId !== profileId)
        await writeDurableNow('projects', projects.map(project => project.id === existing.id ? updated : project));
      return updated;
    }
    if (projects.length >= 200) throw new Error('Project catalog limit reached');
    const project: LocalProject = { id: randomUUID(), name: (path.posix.basename(realPath) || identity).slice(0, 160), path: identity, remote,
      createdAt: Date.now(), ...(options.chatgpt === 'later' ? {} : { chatgpt: { state: 'requested', requestId: randomUUID(), updatedAt: Date.now() } as const }) };
    await writeDurableNow('projects', [...projects, project]);
    logInfo(`projects: project ${project.id} asks for a new ChatGPT Project`);
    return project;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/** Presentation metadata only; changing it never revalidates or alters project workspace authority. */
export function setProjectColor(projectId: string, color: ProjectColor | null): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    z.string().uuid().parse(projectId);
    const normalized = z.enum(PROJECT_COLORS).nullable().parse(color);
    const projects = await listProjects();
    const project = projects.find(row => row.id === projectId);
    if (!project) throw new Error('Project not found');
    if (project.color === (normalized ?? undefined)) return project;
    const { color: _, ...withoutColor } = project;
    const updated: LocalProject = normalized ? { ...withoutColor, color: normalized } : withoutColor;
    await writeDurableNow('projects', projects.map(row => row.id === projectId ? updated : row));
    return updated;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/**
 * Links a CoS project to a ChatGPT Project the account already has (#1756), by its id. Only a
 * Project ChatGPT recently listed, never one another listed CoS project holds, and never over a
 * creation in flight: none yet, a `failed` or `uncertain` one, or a mistaken link may be replaced.
 */
export function linkChatgptProject(projectId: string, chatgptId: string, slot: ChatSlot = 1): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    z.string().uuid().parse(projectId);
    if (!CHATGPT_PROJECT_ID.test(chatgptId)) throw new Error('That is not a ChatGPT Project');
    const projects = await listProjects();
    const project = projects.find(row => row.id === projectId && !row.ungrouped);
    if (!project) throw new Error('Project not found');
    const link = chatgptProjectLink(project, slot);
    const account = slot === 1 ? null : await chatgptAccountForSlot(slot);
    if (slot !== 1 && !account) throw new Error('This browser account is not verified for the selected slot');
    if (link?.state === 'linked' && link.id === chatgptId) return project;
    const refuse = (why: string, message: string): never => {
      logInfo(`projects: project ${projectId}: link to the ChatGPT Project ${chatgptId} refused (${why})`);
      throw new Error(message);
    };
    if (link && link.state !== 'linked' && link.state !== 'failed' && link.state !== 'uncertain') refuse('its ChatGPT Project is being created', 'Its ChatGPT Project is being created');
    if (!(await isListedChatgptProject(chatgptId, Date.now(), slot))) refuse('not listed for this account', 'That Project is not one ChatGPT lists for this account');
    const owner = projects.find(row => {
      const candidate = chatgptProjectLink(row, slot);
      return !row.ungrouped && row.id !== projectId && candidate?.state === 'linked' && candidate.id === chatgptId &&
        (slot === 1 || row.chatgptSlots?.[slot as 2 | 3]?.accountHash === account?.accountHash);
    });
    if (owner) refuse('already linked to another project', 'That ChatGPT Project is already linked to another project');
    const linked: ChatgptProjectLink = { state: 'linked', id: chatgptId, updatedAt: Date.now() };
    const updated: LocalProject = slot === 1 ? { ...project, chatgpt: linked } : { ...project,
      chatgptSlots: { ...project.chatgptSlots, [slot]: { accountHash: account!.accountHash, link: linked } } };
    await writeDurableNow('projects', projects.map(row => row.id === projectId ? updated : row));
    logInfo(`projects: project ${projectId} linked to the existing ChatGPT Project ${chatgptId}`);
    return updated;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/**
 * Starts creating a new ChatGPT Project for a project that has none yet; one that has one keeps it,
 * unless `replace` asks for a new one in place of a linked, failed or uncertain one (never over a
 * creation in flight).
 */
export function createChatgptProjectFor(projectId: string, options: { replace?: boolean; slot?: ChatSlot } = {}): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    const slot = options.slot ?? 1;
    z.string().uuid().parse(projectId);
    const projects = await listProjects();
    const project = projects.find(row => row.id === projectId && !row.ungrouped);
    if (!project) throw new Error('Project not found');
    const account = slot === 1 ? null : await chatgptAccountForSlot(slot);
    if (slot !== 1 && !account) throw new Error('This browser account is not verified for the selected slot');
    const link = chatgptProjectLink(project, slot);
    if (slot !== 1 && project.chatgptSlots?.[slot as 2 | 3] &&
        project.chatgptSlots[slot as 2 | 3]!.accountHash !== account!.accountHash)
      throw new Error('The saved ChatGPT Project belongs to a different account in this slot');
    if (link && !options.replace) return project;
    if (link && link.state !== 'linked' && link.state !== 'failed' && link.state !== 'uncertain') throw new Error('Its ChatGPT Project is being created');
    const requested: ChatgptProjectLink = { state: 'requested', requestId: randomUUID(), updatedAt: Date.now() };
    const updated: LocalProject = slot === 1 ? { ...project, chatgpt: requested } : { ...project,
      chatgptSlots: { ...project.chatgptSlots, [slot]: { accountHash: account!.accountHash, link: requested } } };
    if (link) logInfo(`projects: project ${projectId} asks for a new ChatGPT Project in place of its previous one`);
    await writeDurableNow('projects', projects.map(row => row.id === projectId ? updated : row));
    return updated;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/**
 * Takes a project's ChatGPT Project link away (Haz on #1757): its new chats start outside any
 * ChatGPT Project until another is chosen. Nothing in ChatGPT changes; the Project and its chats
 * stay there. Never while a new one is being created.
 */
export function unlinkChatgptProject(projectId: string, slot: ChatSlot = 1): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    z.string().uuid().parse(projectId);
    const projects = await listProjects();
    const project = projects.find(row => row.id === projectId && !row.ungrouped);
    if (!project) throw new Error('Project not found');
    const link = chatgptProjectLink(project, slot);
    if (!link) return project;
    if (link.state !== 'linked' && link.state !== 'failed' && link.state !== 'uncertain') throw new Error('Its ChatGPT Project is being created');
    let updated: LocalProject;
    if (slot === 1) { const { chatgpt: _, ...rest } = project; updated = rest; }
    else { const slots = { ...project.chatgptSlots }; delete slots[slot]; updated = { ...project, ...(Object.keys(slots).length ? { chatgptSlots: slots } : {}) }; if (!Object.keys(slots).length) delete (updated as { chatgptSlots?: unknown }).chatgptSlots; }
    await writeDurableNow('projects', projects.map(row => row.id === projectId ? updated : row));
    logInfo(`projects: project ${projectId} no longer uses a ChatGPT Project (the Project stays in ChatGPT)`);
    return updated;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/** Remove only the grouping. One catalog commit also covers unloaded sessions and
 * in-flight inputs without rewriting their durable workspace/receipt identities. */
export function removeProject(id: string): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    z.string().uuid().parse(id);
    const projects = await listProjects();
    const project = projects.find(row => row.id === id);
    if (!project) throw new Error('Project not found');
    const removed = { ...project, ungrouped: true };
    if (!project.ungrouped) await writeDurableNow('projects', projects.map(row => row.id === id ? removed : row));
    return removed;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}
export async function assignSessionProject(sessionId: string, projectId: string): Promise<void> {
  const project = await getProject(projectId);
  if (!project) throw new Error('Project not found');
  await resolveProject(project);
  await bindSessionProject(sessionId, project.id);
  if (project.remoteProfile) {
    const session = await getSession(sessionId);
    if (session?.remoteMode === undefined) await setSessionRemoteMode(sessionId, project.remoteProfile.profileId);
  }
}
export async function projectWorkspace(projectId: string): Promise<{ virtual: string; real: string }> {
  const project = await getProject(projectId);
  if (!project) throw new Error('Project not found');
  return resolveProject(project);
}
async function resolveProject(project: LocalProject): Promise<{ virtual: string; real: string }> {
  if (project.remote) {
    // A server project is its root: the same folder, checked on the server (#1469).
    const identity = remoteIdentity(project.remote);
    const root = getConfig().roots.find(entry => entry.remote && remoteIdentity(entry.remote) === identity);
    if (!root) throw new Error('Project folder changed or is unavailable');
    try {
      const resolved = await resolvePath(getConfig().roots, `/${root.name}`, { remote: true });
      return { virtual: resolved.virtual, real: resolved.real };
    } catch (error) {
      throw new Error(`The project's server folder is unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const resolved = await resolvePath(getConfig().roots, project.path);
  if (!samePath(resolved.real, project.path) || !(await fs.stat(resolved.real)).isDirectory()) throw new Error('Project folder changed or is unavailable');
  return { virtual: resolved.virtual, real: resolved.real };
}
/** The approved folder on a server (#1469) that holds this virtual path, if it is on one. */
export function serverRootOf(virtual: string): Root | undefined {
  const name = virtual.split('/').find(part => part.length > 0)?.toLowerCase();
  return getConfig().roots.find(root => root.remote !== undefined && root.name.toLowerCase() === name);
}

/**
 * A project's folder on this computer, for what reads only this computer's disk (its Skills). A
 * folder on a server has none: its chats list the Skills here, and the server's are not read in v1.
 */
export function localProjectPath(folder: { virtual: string; real: string } | null): string | null {
  return folder && !serverRootOf(folder.virtual) ? folder.real : null;
}

/** Null means no project. A broken explicit binding is an error, never permission to guess cwd. */
/** #1797: turns the secrets shield off (or back on) for one project's chats. On leaves no flag behind. */
export function setProjectSecretsShieldOff(projectId: string, off: boolean): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    z.string().uuid().parse(projectId);
    z.boolean().parse(off);
    const projects = await listProjects();
    const project = projects.find(row => row.id === projectId);
    if (!project) throw new Error('Project not found');
    if ((project.secretsShieldOff === true) === off) return project;
    const { secretsShieldOff: _, ...without } = project;
    const updated: LocalProject = off ? { ...without, secretsShieldOff: true } : without;
    try {
      await writeDurableNow('projects', projects.map(row => row.id === projectId ? updated : row));
    } catch (error) {
      // The store retries a failed write later. A switch reported as failed must not land then,
      // so the unchanged list takes its place as the write to retry.
      await writeDurableNow('projects', projects).catch(() => undefined);
      throw error;
    }
    return updated;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/**
 * Related folders (#1689): each one an approved folder, other than the project's own, found by its
 * path. One that is no longer approved, or no longer there, is unavailable: shown so, and never
 * told to ChatGPT. Approval is the only access; naming a folder here grants nothing.
 */
export async function relatedFolderViews(project: LocalProject): Promise<RelatedFolderView[]> {
  const roots = getConfig().roots;
  return Promise.all((project.relatedFolders ?? []).map(async (folder): Promise<RelatedFolderView> => {
    const root = roots.find(entry => entry.remote ? entry.path === folder : samePath(entry.path, folder));
    if (!root) return { path: folder, name: null, virtual: null, available: false };
    const available = root.remote ? true : await fs.stat(root.path).then(stat => stat.isDirectory(), () => false);
    return { path: folder, name: root.name, virtual: available ? `/${root.name}` : null, available };
  }));
}

/** What a project chat's ChatGPT is told about related folders: the available ones, by their approved names. */
export async function relatedFolderContext(projectId: string | null | undefined): Promise<string[]> {
  if (!projectId) return [];
  const project = await getProject(projectId).catch(() => null);
  if (!project?.relatedFolders?.length) return [];
  return (await relatedFolderViews(project)).flatMap(view => view.available && view.virtual ? [view.virtual] : []);
}

/**
 * The person sets a project's related folders (#1689). Only approved folders other than the
 * project's own, each once (compared as the same folder, not as text), at most ten. Open chats of the
 * project tell ChatGPT the new list with the person's next message; nothing already sent changes.
 */
export function setRelatedFolders(projectId: string, folders: readonly string[]): Promise<LocalProject> {
  const operation = mutations.then(async () => {
    z.string().uuid().parse(projectId);
    z.array(z.string().min(1).max(32768)).max(MAX_RELATED_FOLDERS * 4).parse(folders);
    const projects = await listProjects();
    const project = projects.find(row => row.id === projectId);
    if (!project) throw new Error('Project not found');
    const roots = getConfig().roots;
    const chosen: string[] = [];
    const saved = project.relatedFolders ?? [];
    for (const folder of folders) {
      const root = roots.find(entry => entry.remote ? entry.path === folder : samePath(entry.path, folder));
      if (!root) {
        // A saved folder that lost its approval may stay while the person edits the list (removing
        // another one), shown as unavailable as before; it is never added anew (CodeRabbit on #2053).
        const kept = saved.find(other => other === folder);
        if (!kept) throw new Error('Choose a related folder from your approved folders');
        if (!chosen.includes(kept)) chosen.push(kept);
        continue;
      }
      if (root.remote ? root.path === project.path : samePath(root.path, project.path)) continue;
      if (chosen.some(other => root.remote ? other === root.path : samePath(other, root.path))) continue;
      chosen.push(root.path);
    }
    if (chosen.length > MAX_RELATED_FOLDERS) throw new Error('A project can have at most 10 related folders');
    const before = project.relatedFolders ?? [];
    if (before.length === chosen.length && before.every((folder, index) => folder === chosen[index])) return project;
    const { relatedFolders: _, ...without } = project;
    const updated: LocalProject = chosen.length ? { ...without, relatedFolders: chosen } : without;
    try {
      await writeDurableNow('projects', projects.map(row => row.id === projectId ? updated : row));
    } catch (error) {
      await writeDurableNow('projects', projects).catch(() => undefined);
      throw error;
    }
    let told = 0;
    // Chats used in the last 30 days: opening every old chat of a big project for this would cost
    // more than it helps; an older chat gets the list when it is moved, or from a new chat's opening.
    const since = Date.now() - 30 * 24 * 60 * 60_000;
    for (const session of await indexedSessions()) {
      if (session.projectId !== projectId || !session.conversationId || session.updatedAt < since) continue;
      if (await markProjectNote(session.id, projectId).catch(() => false)) told++;
    }
    logInfo(`projects: related folders of project ${projectId} set to ${chosen.length}; ${told} open chat(s) hear the change with their next message`);
    return updated;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}

/** #1797: whether this chat's project turned the secrets shield off. A chat without a project never has. */
export async function sessionSecretsShieldOff(sessionId: string): Promise<boolean> {
  const session = await getSession(sessionId);
  if (!session?.projectId) return false;
  return (await getProject(session.projectId))?.secretsShieldOff === true;
}

export async function getSessionProject(sessionId: string): Promise<{ virtual: string; real: string } | null> {
  const session = await getSession(sessionId);
  if (!session?.projectId) return null;
  const project = await getProject(session.projectId);
  if (!project) throw new Error('The session project is unavailable');
  return resolveProject(project);
}
/**
 * The person moves a main chat to a project, or out of one with `null` (#1919). Its sub-agent and
 * helper chats move with it: they follow their main chat and are never moved on their own. A
 * project whose folder is missing is allowed; its row already says so. Returns where it was.
 */
const chatMoves = new Map<string, Promise<unknown>>();
// One move at a time per chat: each reads the project and group it really replaces, so its Undo goes
// back there, not to where an overlapping move started (CodeRabbit on #1965).
function queueChatMove<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
  const move = (chatMoves.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(run);
  const settled = move.catch(() => undefined);
  chatMoves.set(sessionId, settled);
  void settled.then(() => { if (chatMoves.get(sessionId) === settled) chatMoves.delete(sessionId); });
  return move;
}
export function moveChatToProject(sessionId: string, projectId: string | null): Promise<{ from: string | null; moved: string[] }> {
  return queueChatMove(sessionId, () => moveChatNow(sessionId, projectId));
}
/**
 * The chat menu's and the drop's move: the chat's group place moves inside the same per-chat step
 * as its project, so an overlapping move never reads a group the other one is about to change.
 */
export function moveChatWithGroup(sessionId: string, projectId: string | null, requested?: string | null):
  Promise<{ from: string | null; fromGroup: string | null; moved: string[]; groups: ChatGroupsState }> {
  return queueChatMove(sessionId, async () => {
    const fromGroup = (await chatGroupsState()).members[sessionId] ?? null;
    const { from, moved } = await moveChatNow(sessionId, projectId);
    const groups = await placeMovedChat(sessionId, projectId, movedChatGroup(projectId, requested, from, fromGroup));
    return { from, fromGroup, moved, groups };
  });
}

async function moveChatNow(sessionId: string, projectId: string | null): Promise<{ from: string | null; moved: string[] }> {
  const session = await getSession(sessionId);
  if (!session) throw new Error('This chat no longer exists');
  if (session.origin?.kind === 'worker' || session.origin?.kind === 'helper') throw new Error('A sub-agent chat follows its main chat');
  if (projectId !== null) {
    const project = await getProject(projectId);
    if (!project || project.ungrouped) throw new Error('Project not found');
  }
  const from = session.projectId ?? null;
  // Every chat that descends from this one through its sub-agents and helpers, however deep.
  const all = await indexedSessions();
  const family = [session.id];
  for (let index = 0; index < family.length; index++) {
    for (const child of all) {
      if ((child.origin?.kind === 'worker' || child.origin?.kind === 'helper') && child.origin.fromSessionId === family[index] && !family.includes(child.id)) family.push(child.id);
    }
  }
  const stray = (id: string) => (all.find(entry => entry.id === id)?.projectId ?? null) !== projectId;
  if (from === projectId) {
    // Already there: a family move that stopped half way (a failed write, a restart) left
    // sub-agents behind. Moving the chat there again brings them along (CodeRabbit on #1965).
    const behind = family.slice(1).filter(stray);
    for (const id of behind) await moveSessionProject(id, projectId);
    if (behind.length) logInfo(`projects: chat ${sessionId} was already in ${projectId ? `project ${projectId}` : 'no project'}; ${behind.length} of its sub-agent chat(s) were not, and now follow it`);
    return { from, moved: behind };
  }
  // Sub-agents first, the main chat last: if a write fails, the main chat still shows where it was,
  // so the person's retry is a real move and finishes the family.
  for (const id of family.slice(1)) await moveSessionProject(id, projectId);
  await moveSessionProject(session.id, projectId);
  // A sub-agent whose origin was written while this ran missed the scan above: look again now that
  // the main chat shows its new project (a later one reads that project itself, see setSessionOrigin).
  for (const id of await strayDescendants(session.id, projectId)) { await moveSessionProject(id, projectId); family.push(id); }
  logInfo(`projects: the person moved chat ${sessionId}${family.length > 1 ? ` and its ${family.length - 1} sub-agent chat(s)` : ''} from ${from ? `project ${from}` : 'no project'} to ${projectId ? `project ${projectId}` : 'no project'}; its commands now run in ${projectId ? "that project's folder" : 'the folder it worked in before'}`);
  return { from, moved: family };
}

async function strayDescendants(sessionId: string, projectId: string | null): Promise<string[]> {
  const all = await indexedSessions();
  const family = [sessionId];
  for (let index = 0; index < family.length; index++) {
    for (const child of all) {
      if ((child.origin?.kind === 'worker' || child.origin?.kind === 'helper') && child.origin.fromSessionId === family[index] && !family.includes(child.id)) family.push(child.id);
    }
  }
  return family.slice(1).filter(id => (all.find(entry => entry.id === id)?.projectId ?? null) !== projectId);
}

/** The broker supplies an exact prime conversation; unrelated families are never consulted. */
export async function inheritSessionProject(sessionId: string, primeConversationId: string): Promise<void> {
  const prime = await findSessionByConversation(primeConversationId, { requireUnique: true });
  if (prime?.conversationId !== primeConversationId || !prime.projectId) return;
  await assignSessionProject(sessionId, prime.projectId);
}

/**
 * A chat the person started on chatgpt.com inside the native ChatGPT Project of a CoS project
 * (#1744) joins that project, as one started from the project's New chat does, so its commands
 * run in the project's folder rather than the first approved one. Only a chat with no project yet
 * that has not already worked in a folder, never a worker or helper (they follow their prime), and
 * only when exactly one listed project is linked to that ChatGPT Project.
 */
export async function bindChatToLinkedProject(sessionId: string, chatgptProjectId: string): Promise<'bound' | 'kept' | 'none' | 'ambiguous'> {
  if (!CHATGPT_PROJECT_ID.test(chatgptProjectId)) return 'none';
  const session = await getSession(sessionId);
  if (!session) return 'none';
  // A chat the person moved, or took out of its project, stays where they put it (#1919).
  if (session.projectId || session.projectChosen || session.origin?.kind === 'worker' || session.origin?.kind === 'helper') return 'kept';
  if (workspaceForChat(session.conversationId ?? null)) return 'kept';
  const linked = (await listProjects()).filter(project =>
    !project.ungrouped && project.chatgpt?.state === 'linked' && project.chatgpt.id === chatgptProjectId);
  if (linked.length !== 1) {
    if (linked.length > 1) logInfo(`projects: chat ${sessionId} is in ChatGPT Project ${chatgptProjectId}, which ${linked.length} projects are linked to; it stays outside them`);
    return linked.length ? 'ambiguous' : 'none';
  }
  await assignSessionProject(sessionId, linked[0]!.id);
  logInfo(`projects: chat ${sessionId} was started in ChatGPT Project ${chatgptProjectId}, so it joins project ${linked[0]!.id}`);
  return 'bound';
}

/** A page may hold an unarmed claim this long before the request is offered to another. */
export const PROJECT_CREATE_CLAIM_MS = 60_000;
/** An armed creation whose id has not come back by then may or may not exist in ChatGPT. */
export const PROJECT_CREATE_ARMED_MS = 60_000;

const linkListeners = new Set<() => void>();
/** Hears every committed change of a project's native ChatGPT Project link. */
export function onProjectLinkChange(listener: () => void): () => void {
  linkListeners.add(listener);
  return () => linkListeners.delete(listener);
}

function updateChatgptLink(match: (link: ChatgptProjectLink, project: LocalProject) => boolean,
  next: (link: ChatgptProjectLink, now: number) => ChatgptProjectLink | null, slot: ChatSlot = 1,
  accountHash?: string): Promise<LocalProject | null> {
  const operation = mutations.then(async () => {
    if (slot !== 1) {
      const proof = await chatgptAccountForSlot(slot);
      if (!proof || proof.accountHash !== accountHash) return null;
    }
    const projects = await listProjects();
    const project = projects.find(row => {
      const link = chatgptProjectLink(row, slot);
      return !!link && (slot === 1 || row.chatgptSlots?.[slot as 2 | 3]?.accountHash === accountHash) && match(link, row);
    });
    const current = project && chatgptProjectLink(project, slot);
    if (!project || !current) return null;
    const changed = next(current, Date.now());
    if (!changed) return null;
    let updated: LocalProject;
    if (slot === 1) updated = { ...project, chatgpt: changed };
    else updated = { ...project, chatgptSlots: { ...project.chatgptSlots,
      [slot]: { accountHash: accountHash!, link: changed } } };
    await writeDurableNow('projects', projects.map(row => row.id === project.id ? updated : row));
    // Every step, so a Project that never appeared shows where it stopped (#1759); ids only, no names.
    // A page reports the error text: one line, no control characters, so it can never split or forge a line.
    // eslint-disable-next-line no-control-regex
    const why = 'error' in changed ? `: ${changed.error.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)}` : '';
    logInfo(`projects: project ${project.id}'s slot ${slot} ChatGPT Project went from ${current.state} to ${changed.state}${why}`);
    for (const listener of linkListeners) { try { listener(); } catch { /* presentation only */ } }
    return updated;
  });
  mutations = operation.catch(() => undefined);
  return operation;
}
const forRequest = (id: string) => (link: ChatgptProjectLink) => 'requestId' in link && link.requestId === id;
const claimLapsed = (link: ChatgptProjectLink, now: number) => link.state === 'claimed' && now - link.updatedAt >= PROJECT_CREATE_CLAIM_MS;

/** Exact native Project link for a session, fenced by its local project and slot account. */
export async function chatgptProjectLinkForProject(projectId: string, slot: ChatSlot): Promise<{
  localProjectId: string; accountHash: string | null; link: ChatgptProjectLink | null
} | null> {
  const project = await getProject(projectId);
  if (!project || project.ungrouped) return null;
  if (slot === 1) return { localProjectId: project.id, accountHash: null, link: chatgptProjectLink(project, slot) ?? null };
  const proof = await chatgptAccountForSlot(slot);
  if (!proof) return { localProjectId: project.id, accountHash: null, link: null };
  const saved = project.chatgptSlots?.[slot];
  return { localProjectId: project.id, accountHash: proof.accountHash,
    link: saved?.accountHash === proof.accountHash ? saved.link : null };
}

export async function chatgptProjectLinkForSession(sessionId: string, slot: ChatSlot): Promise<{
  localProjectId: string; accountHash: string | null; link: ChatgptProjectLink | null
} | null> {
  const session = await getSession(sessionId);
  if (!session?.projectId) return null;
  return chatgptProjectLinkForProject(session.projectId, slot);
}

/** Ensure the session's local project has a native Project in this exact slot account. */
export async function ensureChatgptProjectForSession(sessionId: string, slot: ChatSlot): Promise<
  { state: 'none' } | { state: 'linked'; localProjectId: string; projectId: string; accountHash: string | null } |
  { state: 'pending'; localProjectId: string; requestId: string; accountHash: string | null }> {
  const binding = await chatgptProjectLinkForSession(sessionId, slot);
  if (!binding) return { state: 'none' };
  if (slot !== 1 && !binding.accountHash) throw new Error('The target slot account is not currently verified');
  if (binding.link?.state === 'linked') return { state: 'linked', localProjectId: binding.localProjectId,
    projectId: binding.link.id, accountHash: binding.accountHash };
  const project = await createChatgptProjectFor(binding.localProjectId, { slot });
  const link = chatgptProjectLink(project, slot);
  if (link?.state !== 'requested') throw new Error('The target ChatGPT Project is already being created or cannot be linked');
  return { state: 'pending', localProjectId: project.id, requestId: link.requestId, accountHash: binding.accountHash };
}

/**
 * Native ChatGPT Projects still to create, for the browser to pick up.
 *
 * An armed creation that outlived its window turns `uncertain` here, never back into a request:
 * its click may have created a Project whose id was lost, and only the person may ask again.
 * Null means unavailable, not completed: browser status must still deliver unrelated work while
 * the browser retains its existing project-create owner until this catalog can be read again.
 */
export async function pendingProjectCreates(slot: ChatSlot = 1): Promise<Array<{ id: string; projectId: string; name: string; state: 'requested' | 'claimed' | 'creating'; slot: ChatSlot; accountHash: string | null }> | null> {
  try {
    await expireArmedProjectCreates();
    const account = slot === 1 ? null : await chatgptAccountForSlot(slot);
    if (slot !== 1 && !account) return [];
    // In-progress ones are listed too, so the browser keeps the tab doing them; only `requested`
    // (or a claim that lapsed) is offered to a page again.
    return (await listProjects()).flatMap(project => {
      const link = chatgptProjectLink(project, slot);
      const accountHash = slot === 1 ? null : project.chatgptSlots?.[slot as 2 | 3]?.accountHash ?? null;
      if (slot !== 1 && accountHash !== account?.accountHash) return [];
      if (project.ungrouped || !link || !['requested', 'claimed', 'creating'].includes(link.state)) return [];
      const state = link.state === 'claimed' && claimLapsed(link, Date.now()) ? 'requested' : link.state as 'requested' | 'claimed' | 'creating';
      return [{ id: (link as { requestId: string }).requestId, projectId: project.id, name: project.name, state, slot, accountHash }];
    });
  } catch {
    // Catalog reads and failed durable writes already log their refusal without saved content.
    return null;
  }
}

let armedSweep: NodeJS.Timeout | null = null;
/**
 * Turns an armed creation that outlived its window `uncertain`, and keeps a timer for the next one.
 *
 * The app owns this clock: waiting for the browser's next status pass left a creation armed by a
 * page the app quit under `creating` with nothing on screen (measured 2026-10-10).
 */
export async function expireArmedProjectCreates(): Promise<void> {
  const now = Date.now();
  let next = Infinity;
  for (const project of await listProjects()) for (const slot of [1, 2, 3] as const) {
    const link = chatgptProjectLink(project, slot);
    if (link?.state !== 'creating') continue;
    const accountHash = slot === 1 ? undefined : project.chatgptSlots?.[slot]?.accountHash;
    if (now - link.updatedAt >= PROJECT_CREATE_ARMED_MS) {
      await updateChatgptLink(forRequest(link.requestId), (current, at) => current.state === 'creating' && current.updatedAt === link.updatedAt
        ? { state: 'uncertain', requestId: current.requestId, error: 'ChatGPT did not show the new Project in time', updatedAt: at } : null, slot, accountHash);
    } else next = Math.min(next, link.updatedAt + PROJECT_CREATE_ARMED_MS);
  }
  if (armedSweep) clearTimeout(armedSweep);
  armedSweep = null;
  if (Number.isFinite(next)) {
    armedSweep = setTimeout(() => { armedSweep = null; void expireArmedProjectCreates().catch(() => undefined); }, Math.max(0, next - Date.now()) + 50);
    armedSweep.unref?.();
  }
}

/** One page takes the request before touching ChatGPT; nothing exists remotely yet. */
export async function claimProjectCreate(id: string, owner: string, slot: ChatSlot = 1, accountHash?: string): Promise<boolean> {
  return !!await updateChatgptLink(forRequest(id), (link, now) =>
    link.state === 'requested' || (link.state === 'claimed' && (link.owner === owner || claimLapsed(link, now)))
      ? { state: 'claimed', requestId: id, owner, updatedAt: now } : null, slot, accountHash);
}

/** Written before the click that creates the Project: from here it may exist without our knowing its id. */
export async function armProjectCreate(id: string, owner: string, slot: ChatSlot = 1, accountHash?: string): Promise<boolean> {
  const armed = !!await updateChatgptLink(forRequest(id), (link, now) =>
    link.state === 'claimed' && link.owner === owner && !claimLapsed(link, now)
      ? { state: 'creating', requestId: id, owner, updatedAt: now } : null, slot, accountHash);
  if (armed) await expireArmedProjectCreates();
  return armed;
}

/** The id ChatGPT showed on the new Project's own page, from the page that created it. */
export async function completeProjectCreate(id: string, owner: string, chatgptId: string, slot: ChatSlot = 1, accountHash?: string): Promise<boolean> {
  if (!CHATGPT_PROJECT_ID.test(chatgptId)) return false;
  return !!await updateChatgptLink(forRequest(id), (link, now) =>
    link.state === 'creating' && link.owner === owner ? { state: 'linked', id: chatgptId, updatedAt: now } : null, slot, accountHash);
}

/** Before the click nothing was created and the request simply failed; after it, it is uncertain. */
export async function failProjectCreate(id: string, owner: string, error: string, slot: ChatSlot = 1, accountHash?: string): Promise<boolean> {
  const why = error.slice(0, 500) || 'unknown error';
  return !!await updateChatgptLink(forRequest(id), (link, now) =>
    link.state === 'claimed' && link.owner === owner ? { state: 'failed', requestId: id, error: why, updatedAt: now }
      : link.state === 'creating' && link.owner === owner ? { state: 'uncertain', requestId: id, error: why, updatedAt: now } : null, slot, accountHash);
}

/** The person asks again after a failed or uncertain creation; uncertain may leave a second Project. */
export async function retryProjectCreate(projectId: string, slot: ChatSlot = 1): Promise<LocalProject | null> {
  z.string().uuid().parse(projectId);
  const account = slot === 1 ? null : await chatgptAccountForSlot(slot);
  if (slot !== 1 && !account) return null;
  return updateChatgptLink((_link, project) => project.id === projectId, (link, now) =>
    link.state === 'failed' || link.state === 'uncertain' ? { state: 'requested', requestId: randomUUID(), updatedAt: now } : null,
    slot, account?.accountHash);
}

/**
 * ChatGPT no longer opens a linked Project: a new chat's tab for it landed on ChatGPT's home
 * (measured 2026-10-10: a deleted Project's page redirects there). The link becomes `failed`, so the
 * chat waiting for it says so and Retry creates a new Project; nothing is recreated on its own.
 */
export async function markProjectGone(projectId: string, chatgptId: string, slot: ChatSlot = 1, accountHash?: string): Promise<boolean> {
  return !!await updateChatgptLink((link, project) => project.id === projectId && link.state === 'linked' && link.id === chatgptId,
    (_link, now) => ({ state: 'failed', requestId: randomUUID(), error: 'ChatGPT no longer opens this Project', updatedAt: now }), slot, accountHash);
}
