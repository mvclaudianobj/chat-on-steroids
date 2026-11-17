import { expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  profile: { id: '11111111-1111-4111-8111-111111111111', name: 'server', type: 'ssh', host: 'outside.example', internalHost: 'inside.example', preferredAddress: 'external', port: 22, user: 'worker' },
  order: ['external', 'internal'] as Array<'external'|'internal'>,
  assertPeer: vi.fn(async()=>undefined),
  execute: vi.fn(async()=>({output:'',address:'internal'}))
}));
vi.mock('../src/main/remote/hosts.js', () => ({
  listRemoteHosts: async()=>[fixture.profile],
  hostAttemptOrder: ()=>fixture.order,
  endpointHost: (profile: typeof fixture.profile, address: 'external'|'internal') => ({...profile,host:address==='internal'?profile.internalHost:profile.host}),
  assertSameTrustedHost: fixture.assertPeer,
  retryableRemoteTransportError: (message:string) => /did not answer in time|refused the connection|was not found/i.test(message),
  executeRemoteHostWithAddress: fixture.execute
}));
import { remoteIdentity, resolveRemoteEndpoint, setSftpOpenerForTests, sftpFor } from '../src/main/remote/ssh.js';

const id='11111111-1111-4111-8111-111111111111';
it('keeps traditional project identity stable when its selected endpoint changes',()=>{
  expect(remoteIdentity({host:'worker@outside.example',port:22,path:'/srv/app',profileId:id}))
    .toBe(`profile:${id}:/srv/app`);
  expect(remoteIdentity({host:'worker@inside.example',port:22,path:'/srv/app',profileId:id}))
    .toBe(`profile:${id}:/srv/app`);
});

it('routes profile-bound SFTP to the alternate only after a transport failure and checks peer trust',async()=>{
  const seen:string[]=[];
  const client={closed:false} as import('../src/main/remote/sftp.js').SftpClient;
  setSftpOpenerForTests(async remote=>{
    seen.push(remote.host);
    if(seen.length===1) throw new Error('The server did not answer in time');
    return client;
  });
  await expect(sftpFor({host:'worker@outside.example',port:22,path:'/srv/app',profileId:id})).resolves.toBe(client);
  expect(seen).toEqual(['worker@outside.example','worker@inside.example']);
  expect(fixture.assertPeer).toHaveBeenCalledOnce();
  setSftpOpenerForTests(null);
});

it('does not route profile-bound SFTP around an SSH host-key failure',async()=>{
  const seen:string[]=[];
  setSftpOpenerForTests(async remote=>{seen.push(remote.host);throw new Error('SSH host key changed');});
  await expect(sftpFor({host:'worker@outside.example',port:22,path:'/srv/app',profileId:id})).rejects.toThrow(/host key changed/i);
  expect(seen).toEqual(['worker@outside.example']);
  setSftpOpenerForTests(null);
});

it('resolves the preferred or alternate endpoint immediately before terminal launch',async()=>{
  fixture.execute.mockResolvedValueOnce({output:'',address:'internal'});
  await expect(resolveRemoteEndpoint({host:'worker@outside.example',port:22,path:'/srv/app',profileId:id}))
    .resolves.toEqual({host:'worker@inside.example',port:22,path:'/srv/app',profileId:undefined});
});
