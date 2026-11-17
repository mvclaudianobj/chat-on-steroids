import { expect, it, vi } from 'vitest';
import { Variant, type MessageBus } from 'dbus-next';
import { readUnlockedSafeStorageItemsFromBus } from '../src/main/linux-secret-service.js';

const ROOT = '/org/freedesktop/secrets';
const SERVICE_IFACE = 'org.freedesktop.Secret.Service';
const COLLECTION_IFACE = 'org.freedesktop.Secret.Collection';
const ITEM_IFACE = 'org.freedesktop.Secret.Item';
const SESSION_IFACE = 'org.freedesktop.Secret.Session';
const PROPERTIES_IFACE = 'org.freedesktop.DBus.Properties';

function variantProperties(values: Record<string, unknown>): Record<string, Variant> {
  return Object.fromEntries(Object.entries(values).map(([key, item]) => [key, new Variant(
    Array.isArray(item) ? 'ao' : typeof item === 'boolean' ? 'b' : 's', item
  )]));
}

it('reads only exact Safe Storage items from unlocked collections and never unlocks anything', async () => {
  const collectionData: Record<string, Record<string, unknown>> = {
    '/collection/login_1': { Locked: false, Label: 'login_1', Items: ['/collection/login_1/item0', '/collection/login_1/item1'] },
    '/collection/login_2': { Locked: false, Label: 'login_2', Items: ['/collection/login_2/item0', '/collection/login_2/item1'] },
    '/collection/login_3': { Locked: true, Label: 'login_3', Items: ['/collection/login_3/item0'] }
  };
  const itemData: Record<string, Record<string, unknown>> = {
    '/collection/login_1/item0': { Locked: false, Label: 'chatmarks Safe Storage' },
    '/collection/login_1/item1': { Locked: false, Label: 'Other application secret' },
    '/collection/login_2/item0': { Locked: false, Label: 'chatmarks Safe Storage' },
    '/collection/login_2/item1': { Locked: true, Label: 'chatmarks Safe Storage' },
    '/collection/login_3/item0': { Locked: false, Label: 'chatmarks Safe Storage' }
  };
  const service = {
    OpenSession: vi.fn(async () => [new Variant('s', ''), '/session/test']),
    GetSecrets: vi.fn(async (paths: string[]) => Object.fromEntries(paths.map(path => [path,
      ['/session/test', Buffer.alloc(0), Buffer.from(path.includes('login_1') ? 'key-from-login-1' : 'key-from-login-2'), 'text/plain']
    ])))
  };
  const session = { Close: vi.fn(async () => undefined) };
  const bus = {
    getProxyObject: vi.fn(async (_service: string, path: string) => ({
      getInterface: (name: string) => {
        if (name === PROPERTIES_IFACE) return {
          GetAll: async (interfaceName: string) => {
            if (path === ROOT && interfaceName === SERVICE_IFACE)
              return variantProperties({ Collections: Object.keys(collectionData) });
            if (collectionData[path] && interfaceName === COLLECTION_IFACE) return variantProperties(collectionData[path]!);
            if (itemData[path] && interfaceName === ITEM_IFACE) return variantProperties(itemData[path]!);
            throw new Error('Unexpected property lookup');
          }
        };
        if (path === ROOT && name === SERVICE_IFACE) return service;
        if (path === '/session/test' && name === SESSION_IFACE) return session;
        throw new Error('Unexpected D-Bus interface');
      }
    }))
  };

  const result = await readUnlockedSafeStorageItemsFromBus(bus as unknown as MessageBus);

  expect(result.map(item => item.keyringLabel)).toEqual(['login_1', 'login_2']);
  expect(result.map(item => item.secret.toString('utf8'))).toEqual(['key-from-login-1', 'key-from-login-2']);
  expect(service.OpenSession).toHaveBeenCalledOnce();
  expect(service.GetSecrets).toHaveBeenCalledWith(['/collection/login_1/item0', '/collection/login_2/item0'], '/session/test');
  expect(session.Close).toHaveBeenCalledOnce();
  expect(bus.getProxyObject.mock.calls.some(([, path]) => path === '/collection/login_3/item0')).toBe(false);
});

it('does not open a Secret Service session when no unlocked collection has the exact item label', async () => {
  const service = { OpenSession: vi.fn(), GetSecrets: vi.fn() };
  const bus = {
    getProxyObject: async (_service: string, path: string) => ({
      getInterface: (name: string) => {
        if (name === PROPERTIES_IFACE) return {
          GetAll: async (interfaceName: string) => {
            if (path === ROOT && interfaceName === SERVICE_IFACE) return variantProperties({ Collections: ['/collection/locked'] });
            if (interfaceName === COLLECTION_IFACE) return variantProperties({ Locked: true, Label: 'locked', Items: [] });
            throw new Error('Unexpected property lookup');
          }
        };
        if (path === ROOT && name === SERVICE_IFACE) return service;
        throw new Error('Unexpected D-Bus interface');
      }
    })
  };
  expect(await readUnlockedSafeStorageItemsFromBus(bus as unknown as MessageBus)).toEqual([]);
  expect(service.OpenSession).not.toHaveBeenCalled();
  expect(service.GetSecrets).not.toHaveBeenCalled();
});

it('isolates a broken collection and a broken item without hiding another unlocked Safe Storage item', async () => {
  const service = {
    OpenSession: vi.fn(async () => [new Variant('s', ''), '/session/recovery']),
    GetSecrets: vi.fn(async (paths: string[]) => Object.fromEntries(paths.map(item => [
      item, ['/session/recovery', Buffer.alloc(0), Buffer.from('synthetic-keyring-secret'), 'text/plain']
    ])))
  };
  const session = { Close: vi.fn(async () => undefined) };
  const bus = {
    getProxyObject: vi.fn(async (_service: string, objectPath: string) => ({
      getInterface: (name: string) => {
        if (name === PROPERTIES_IFACE) return {
          GetAll: async (iface: string) => {
            if (objectPath === ROOT && iface === SERVICE_IFACE) {
              return variantProperties({ Collections: ['/collection/broken', '/collection/login', '/collection/locked'] });
            }
            if (objectPath === '/collection/broken') throw new Error('Collection removed');
            if (objectPath === '/collection/login' && iface === COLLECTION_IFACE) {
              return variantProperties({ Locked: false, Label: 'login', Items: [
                '/collection/login/item-broken', '/collection/login/item-good'
              ] });
            }
            if (objectPath === '/collection/login/item-broken') throw new Error('Item disappeared');
            if (objectPath === '/collection/login/item-good' && iface === ITEM_IFACE) {
              return variantProperties({ Locked: false, Label: 'chatmarks Safe Storage' });
            }
            if (objectPath === '/collection/locked' && iface === COLLECTION_IFACE) {
              return variantProperties({ Locked: true, Label: 'locked', Items: ['/collection/locked/item'] });
            }
            throw new Error('Unexpected D-Bus path');
          }
        };
        if (objectPath === ROOT && name === SERVICE_IFACE) return service;
        if (objectPath === '/session/recovery' && name === SESSION_IFACE) return session;
        throw new Error('Unexpected interface');
      }
    }))
  };
  const recovered = await readUnlockedSafeStorageItemsFromBus(bus as unknown as MessageBus);
  expect(recovered.map(item => item.keyringLabel)).toEqual(['login']);
  expect(recovered.map(item => item.secret.toString('utf8'))).toEqual(['synthetic-keyring-secret']);
  expect(service.GetSecrets).toHaveBeenCalledWith(['/collection/login/item-good'], '/session/recovery');
  expect(session.Close).toHaveBeenCalledOnce();
  expect(bus.getProxyObject.mock.calls.some(([, p]) => p === '/collection/locked/item')).toBe(false);
  expect(bus.getProxyObject.mock.calls.some(([, p]) => p === '/org/freedesktop/secrets/Unlock')).toBe(false);
  for (const item of recovered) item.secret.fill(0);
});

it('returns no matches without opening a session when every collection fails independently', async () => {
  const service = { OpenSession: vi.fn() };
  const bus = {
    getProxyObject: vi.fn(async (_service: string, objectPath: string) => ({
      getInterface: (name: string) => {
        if (name === PROPERTIES_IFACE) return {
          GetAll: async (iface: string) => {
            if (objectPath === ROOT && iface === SERVICE_IFACE) {
              return variantProperties({ Collections: ['/collection/missing1', '/collection/missing2'] });
            }
            throw new Error('Collection unavailable');
          }
        };
        if (objectPath === ROOT && name === SERVICE_IFACE) return service;
        throw new Error('Unexpected interface');
      }
    }))
  };
  expect(await readUnlockedSafeStorageItemsFromBus(bus as unknown as MessageBus)).toEqual([]);
  expect(service.OpenSession).not.toHaveBeenCalled();
});
