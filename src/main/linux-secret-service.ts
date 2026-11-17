import { sessionBus, Variant, type MessageBus } from 'dbus-next';

const SERVICE = 'org.freedesktop.secrets';
const ROOT = '/org/freedesktop/secrets';
const SERVICE_IFACE = 'org.freedesktop.Secret.Service';
const COLLECTION_IFACE = 'org.freedesktop.Secret.Collection';
const ITEM_IFACE = 'org.freedesktop.Secret.Item';
const SESSION_IFACE = 'org.freedesktop.Secret.Session';
const PROPERTIES_IFACE = 'org.freedesktop.DBus.Properties';
const SAFE_STORAGE_LABEL = 'chatmarks Safe Storage';

type Properties = { GetAll: (interfaceName: string) => Promise<Record<string, Variant>> };
type SecretService = {
  OpenSession: (algorithm: string, input: Variant) => Promise<[Variant, string]>;
  GetSecrets: (items: string[], session: string) => Promise<Record<string, [string, Buffer, Buffer, string]>>;
};
type SecretSession = { Close: () => Promise<void> };

export interface UnlockedSafeStorageItem {
  keyringLabel: string;
  secret: Buffer;
}

function value<T>(properties: Record<string, Variant>, name: string): T | undefined {
  const item = properties[name];
  return item && item.value !== undefined ? item.value as T : undefined;
}

async function properties(bus: MessageBus, path: string): Promise<Properties> {
  const object = await bus.getProxyObject(SERVICE, path);
  return object.getInterface(PROPERTIES_IFACE) as unknown as Properties;
}

/**
 * Reads only exact Safe Storage items from already-unlocked Secret Service
 * collections. It never calls Unlock, CreateItem, SearchItems-with-unlock or
 * any API that could prompt for, or change, a keyring password.
 */
export async function readUnlockedSafeStorageItemsFromBus(bus: MessageBus): Promise<UnlockedSafeStorageItem[]> {
  const root = await properties(bus, ROOT);
  const serviceProperties = await root.GetAll(SERVICE_IFACE);
  const collectionPaths = value<string[]>(serviceProperties, 'Collections') ?? [];
  const matches: Array<{ path: string; keyringLabel: string }> = [];

  for (const collectionPath of collectionPaths) {
    // A deleted, broken or inaccessible collection must not prevent reading
    // other already-unlocked collections. Never Unlock or prompt for access.
    try {
      const collectionProperties = await properties(bus, collectionPath);
      const collection = await collectionProperties.GetAll(COLLECTION_IFACE);
      if (value<boolean>(collection, 'Locked') !== false) continue;
      const keyringLabel = value<string>(collection, 'Label');
      if (!keyringLabel) continue;
      const itemPaths = value<string[]>(collection, 'Items') ?? [];
      for (const itemPath of itemPaths) {
        try {
          const itemProperties = await properties(bus, itemPath);
          const item = await itemProperties.GetAll(ITEM_IFACE);
          if (value<boolean>(item, 'Locked') !== false) continue;
          if (value<string>(item, 'Label') !== SAFE_STORAGE_LABEL) continue;
          matches.push({ path: itemPath, keyringLabel });
        } catch {
          // A single inaccessible item cannot hide the valid items beside it.
        }
      }
    } catch {
      // Preserve matches already found, then inspect the next collection.
    }
  }

  if (!matches.length) return [];
  const serviceObject = await bus.getProxyObject(SERVICE, ROOT);
  const service = serviceObject.getInterface(SERVICE_IFACE) as unknown as SecretService;
  const [, sessionPath] = await service.OpenSession('plain', new Variant('s', ''));
  if (!sessionPath) throw new Error('Secret Service session unavailable');

  try {
    const secrets = await service.GetSecrets(matches.map(item => item.path), sessionPath);
    const result: UnlockedSafeStorageItem[] = [];
    try {
      for (const match of matches) {
        const secret = secrets[match.path]?.[2];
        if (!Buffer.isBuffer(secret) || secret.length === 0) continue;
        result.push({ keyringLabel: match.keyringLabel, secret: Buffer.from(secret) });
      }
      return result;
    } finally {
      // dbus-next's decoded `ay` values are Buffers too; clear the bus response
      // copy as well as the copies returned to the caller when its work ends.
      for (const secret of Object.values(secrets)) secret[2]?.fill(0);
    }
  } finally {
    try {
      const sessionObject = await bus.getProxyObject(SERVICE, sessionPath);
      await (sessionObject.getInterface(SESSION_IFACE) as unknown as SecretSession).Close();
    } catch {
      // Closing a D-Bus session is best effort; its lifetime is still bound to this bus.
    }
  }
}

/** Production entry point; tests inject a fake D-Bus client into the function above. */
export async function readUnlockedSafeStorageItems(): Promise<UnlockedSafeStorageItem[]> {
  if (process.platform !== 'linux') return [];
  const bus = sessionBus();
  try {
    return await readUnlockedSafeStorageItemsFromBus(bus);
  } finally {
    bus.disconnect();
  }
}
