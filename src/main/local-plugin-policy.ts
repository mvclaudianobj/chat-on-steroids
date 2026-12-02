const EXCLUDED_DIRECTORIES = new Set([
  '.aws', '.git', '.gnupg', '.ssh', '.venv', 'logs', 'node_modules', 'vendor'
]);

/** Names that must never be exposed as Skills or copied from a local package. */
export function isExcludedLocalResource(name: string): boolean {
  const normalized = name.toLowerCase();
  return EXCLUDED_DIRECTORIES.has(normalized) || normalized.startsWith('credentials') || normalized.startsWith('.env') ||
    normalized === '.npmrc' || normalized === '.pypirc' || normalized === '.netrc' ||
    normalized === '.git-credentials' || normalized === 'id_rsa' || normalized === 'id_ed25519' ||
    normalized.endsWith('.log') || normalized.endsWith('.pem') || normalized.endsWith('.key') ||
    normalized.endsWith('.p12') || normalized.endsWith('.pfx');
}

export function isExcludedLocalDirectory(name: string): boolean {
  return isExcludedLocalResource(name);
}
