declare module 'dbus-next' {
  export class Variant {
    constructor(signature: string, value: unknown);
    readonly signature: string;
    readonly value: unknown;
  }

  export interface ProxyObject {
    getInterface(name: string): unknown;
  }

  export interface MessageBus {
    getProxyObject(name: string, path: string): Promise<ProxyObject>;
    disconnect(): void;
  }

  export function sessionBus(): MessageBus;
}
