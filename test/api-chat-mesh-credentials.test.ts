import { expect, it } from 'vitest';
import { resolveApiChatCredential } from '../src/main/api-chat/settings.js';

it('never forwards a saved CLIProxy key to any canonical Mesh loopback alias', () => {
  const aliases = [
    'http://127.0.0.1:9337/v1', 'http://localhost:9337/v1/',
    'http://localhost.:9337/v1', 'http://127.1:9337/v1',
    'http://2130706433:9337/v1', 'http://0x7f000001:9337/v1',
    'http://0177.0.0.1:9337/v1', 'http://[::1]:9337/v1/',
    'http://[::ffff:127.0.0.1]:9337/v1', 'http://mesh.localhost:9337/v1'
  ];
  for (const endpoint of aliases) {
    expect(resolveApiChatCredential(endpoint, 'cli-proxy-secret', 'ephemeral-mesh-token')).toBe('ephemeral-mesh-token');
    expect(() => resolveApiChatCredential(endpoint, 'cli-proxy-secret', null)).toThrow(/not running/);
  }
});

it('preserves the CLIProxy credential for non-Mesh endpoints only', () => {
  expect(resolveApiChatCredential('http://127.0.0.1:8317/v1', 'cli-proxy-secret', 'mesh-token')).toBe('cli-proxy-secret');
  expect(resolveApiChatCredential('https://proxy.example.com/v1', 'cli-proxy-secret', null)).toBe('cli-proxy-secret');
  expect(resolveApiChatCredential('https://proxy.example.com/v1', null, null)).toBeNull();
});

it('never leaks the CLIProxy key to malformed or alternate routes on the Mesh loopback port',()=>{
  for(const endpoint of [
    'http://localhost:9337/v1?redirect=https://attacker.invalid',
    'http://user:pass@127.0.0.1:9337/v1',
    'http://127.0.0.1:9337/admin',
    'http://[::1]:9337/v1#fragment'
  ]){
    expect(resolveApiChatCredential(endpoint,'cli-proxy-secret','mesh-token')).toBe('mesh-token');
  }
});
