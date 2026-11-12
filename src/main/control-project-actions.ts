/** Local project and group actions delegate to the same owners as the app menus. */
import { z } from 'zod';
import { updateConfig } from './config.js';
import { chatGroupsState, createChatGroup, renameChatGroup, deleteChatGroup } from './chat-groups.js';
import { confirmControlMutation } from './control-native-consent.js';
import { RequestError } from './control-request-error.js';
import { addProject, getProject, listProjects, moveChatWithGroup, removeProject, renameProject } from './projects.js';
import { archiveSessionLocally } from './session/local-archive.js';
import { readSession } from './session/read-model.js';
import { readyForWake } from './worker-archive.js';
import { logInfo } from './logger.js';

const uuid = z.string().uuid();
const sessionId = /^[0-9a-z-]{8,64}$/;
const projectRoute = /^\/v1\/projects\/([0-9a-f-]{36})\/(rename|remove|groups)$/;
const groupRoute = /^\/v1\/groups\/([0-9a-f-]{36})\/(rename|remove)$/;
const sessionRoute = /^\/v1\/sessions\/([0-9a-z-]{8,64})\/(move|unarchive|pin)$/;
const text = z.string().trim().min(1).max(160);
const empty = z.object({}).strict();

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const answer = schema.safeParse(raw ?? {});
  if (!answer.success) throw new RequestError(400, 'invalid_body');
  return answer.data;
}

export function isProjectActionPath(route: string): boolean {
  return route === '/v1/projects' || /^\/v1\/projects\/[^/]+\/(rename|remove|groups)$/.test(route) ||
    /^\/v1\/groups\/[^/]+\/(rename|remove)$/.test(route) ||
    /^\/v1\/sessions\/[^/]+\/(move|unarchive|pin)$/.test(route);
}

const exposed = (project: Awaited<ReturnType<typeof getProject>>) => project && ({
  id: project.id, name: project.name, color: project.color ?? null, ungrouped: project.ungrouped === true
});

export async function serveProjectRead(route: string, query: URLSearchParams): Promise<unknown | undefined> {
  if (route !== '/v1/projects' && !/^\/v1\/projects\/[0-9a-f-]{36}\/groups$/.test(route)) return undefined;
  if (query.size) throw new RequestError(400, 'invalid_query');
  if (route === '/v1/projects') return { projects: (await listProjects()).map(exposed) };
  const id = route.split('/')[3]!;
  const project = await getProject(id);
  if (!project || project.ungrouped) throw new RequestError(404, 'project_not_found');
  return { groups: (await chatGroupsState()).groups.filter(row => row.projectId === id).map(({ id, name }) => ({ id, name })) };
}

/** Applied after the listener's opt-in, rate-limit and body checks. */
export async function serveProjectAction(route: string, raw: unknown, allowed: () => void): Promise<{ status: number; body: unknown } | undefined> {
  if (route === '/v1/projects') {
    const { path } = parse(z.object({ path: z.string().min(1).max(4096) }).strict(), raw);
    allowed();
    // addProject resolves against already-approved roots. This route never approves a new root.
    const project = await addProject(path, { chatgpt: 'later' }).catch(() => { throw new RequestError(409, 'project_path_unavailable'); });
    logInfo('control API: project registered ' + project.id);
    return { status: 200, body: { project: exposed(project) } };
  }
  const project = projectRoute.exec(route);
  if (project) {
    const id = parse(uuid, project[1]);
    const row = await getProject(id);
    if (!row) throw new RequestError(404, 'project_not_found');
    if (project[2] === 'rename') {
      const { name } = parse(z.object({ name: text }).strict(), raw);
      allowed();
      const updated = await renameProject(id, name);
      logInfo('control API: project renamed ' + id);
      return { status: 200, body: { project: exposed(updated) } };
    }
    if (project[2] === 'remove') {
      parse(empty, raw);
      if (!row.ungrouped) await confirmControlMutation('Remove this local project grouping?');
      allowed();
      const removed = await removeProject(id);
      logInfo('control API: project grouping removed ' + id);
      return { status: 200, body: { project: exposed(removed) } };
    }
    const { name } = parse(z.object({ name: text }).strict(), raw);
    if (row.ungrouped) throw new RequestError(404, 'project_not_found');
    const existing = (await chatGroupsState()).groups.find(group => group.projectId === id && group.name === name);
    if (existing) return { status: 200, body: { group: { id: existing.id, name: existing.name }, replayed: true } };
    allowed();
    const created = await createChatGroup(id, name, projectId => projectId === id);
    logInfo('control API: group created ' + created.group.id);
    return { status: 201, body: { group: { id: created.group.id, name: created.group.name }, replayed: false } };
  }
  const group = groupRoute.exec(route);
  if (group) {
    const id = parse(uuid, group[1]);
    const current = (await chatGroupsState()).groups.find(row => row.id === id);
    if (!current) throw new RequestError(404, 'group_not_found');
    if (group[2] === 'rename') {
      const { name } = parse(z.object({ name: text }).strict(), raw);
      allowed();
      const changed = await renameChatGroup(id, name);
      logInfo('control API: group renamed ' + id);
      return { status: 200, body: { group: changed.groups.find(row => row.id === id) } };
    }
    parse(empty, raw);
    await confirmControlMutation('Delete this chat group?');
    allowed();
    await deleteChatGroup(id);
    logInfo('control API: group removed ' + id);
    return { status: 200, body: { groupId: id, removed: true } };
  }
  const session = sessionRoute.exec(route);
  if (!session) return undefined;
  const id = session[1]!;
  if (!sessionId.test(id)) throw new RequestError(400, 'invalid_body');
  const row = await readSession(id);
  if (!row) throw new RequestError(404, 'session_not_found');
  if (row.origin?.kind === 'worker' || row.origin?.kind === 'helper') throw new RequestError(409, 'session_not_controllable');
  if (session[2] === 'move') {
    const { projectId, groupId } = parse(z.object({ projectId: uuid.nullable(), groupId: uuid.nullable().optional() }).strict(), raw);
    allowed();
    const moved = await moveChatWithGroup(id, projectId, groupId).catch(() => { throw new RequestError(409, 'move_refused'); });
    logInfo('control API: session moved ' + id);
    return { status: 200, body: { sessionId: id, projectId, from: moved.from, moved: moved.moved } };
  }
  if (session[2] === 'unarchive') {
    parse(empty, raw);
    if (!row.archivedAt) return { status: 200, body: { sessionId: id, archived: false, replayed: true } };
    allowed();
    const opened = await archiveSessionLocally(id, false, allowed);
    if (opened.conversationId) readyForWake(opened.conversationId);
    logInfo('control API: session unarchived ' + id);
    return { status: 200, body: { sessionId: id, archived: Boolean(opened.archivedAt), replayed: false } };
  }
  const { pinned } = parse(z.object({ pinned: z.boolean() }).strict(), raw);
  allowed();
  await updateConfig(config => {
    const pins = config.ui.archiveRetentionPins ?? [];
    const selected = new Set(pins);
    if (pinned) selected.add(id); else selected.delete(id);
    if (selected.size > 500) throw new RequestError(409, 'pin_limit');
    return { ...config, ui: { ...config.ui, archiveRetentionPins: [...selected], archiveRetentionPinsReady: true } };
  });
  logInfo('control API: session retention pin changed ' + id);
  return { status: 200, body: { sessionId: id, pinned } };
}
