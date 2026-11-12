export function userDataCandidates(
  env?: NodeJS.ProcessEnv, home?: string, platform?: NodeJS.Platform
): string[];
export function findControlEndpoint(
  candidates: string[],
  read?: (file: string, encoding: 'utf8') => Promise<string>
): Promise<{ userData: string; endpoint: { protocol: number; port: number } }>;
export function callControl(name: string, args?: Record<string, unknown>): Promise<string>;
export function handleMcp(
  request: { jsonrpc?: string; id?: number | string; method?: string; params?: { name?: string; arguments?: unknown } },
  call?: (name: string, args?: Record<string, unknown>) => string | Promise<string>
): Promise<any> | null;
