import { expect, it } from 'vitest';

const { userDataCandidates, findControlEndpoint, handleMcp, callControl } =
  await import('../plugins_ext/chat-marks-control/server.mjs');

it('prefers the Chat Marks XDG profile before either historical identity', () => {
  expect(userDataCandidates({}, '/home/fixture', 'linux')).toEqual([
    '/home/fixture/.config/chatmarks', '/home/fixture/.config/ChatMarks',
    '/home/fixture/.config/chat-on-steroids', '/home/fixture/.config/Chat On Steroids'
  ]);
  expect(userDataCandidates({ CHAT_MARKS_USERDATA: '/tmp/synthetic-marks' }, '/home/fixture', 'linux'))
    .toEqual(['/tmp/synthetic-marks']);
  expect(userDataCandidates({ XDG_CONFIG_HOME: '/tmp/xdg' }, '/home/fixture', 'linux')[0]).toBe('/tmp/xdg/chatmarks');
});

it('falls back only when the earlier endpoint is absent or incompatible', async () => {
  const queried: string[] = [];
  const result = await findControlEndpoint(['/fixture/new', '/fixture/legacy'], async (file: string) => {
    queried.push(file);
    if (file.startsWith('/fixture/new')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return JSON.stringify({ protocol: 1, port: 53127 });
  });
  expect(result.userData).toBe('/fixture/legacy');
  expect(queried).toHaveLength(2);
});

it('serves MCP initialize/list and never sends a tool error with secret details', async () => {
  const initialize = await handleMcp({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  expect(initialize.result.serverInfo.name).toBe('chat-marks-control');
  const listed = await handleMcp({ id: 2, method: 'tools/list' });
  expect(listed.result.tools).toHaveLength(5);
  const renameTool = listed.result.tools.find((tool: { name: string }) => tool.name === 'chat_marks_rename_session');
  expect(renameTool.inputSchema.required).toEqual(['sessionId', 'title']);
  await expect(callControl('chat_marks_rename_session', { sessionId: 'invalid', title: 'Rename' }))
    .rejects.toThrow('Invalid rename request');
  await expect(callControl('chat_marks_read_control', { resource: 'vault' }))
    .rejects.toThrow('Invalid control resource');
  await expect(callControl('chat_marks_read_control', { resource: 'company-config', token: 'bad' }))
    .rejects.toThrow('Invalid control resource');
  const failed = await handleMcp({ id: 3, method: 'tools/call', params: { name: 'chat_marks_status' } },
    () => { throw new Error('synthetic bearer-secret-must-not-escape'); });
  expect(JSON.stringify(failed)).not.toContain('bearer-secret-must-not-escape');
  expect(failed.result.isError).toBe(true);
});
