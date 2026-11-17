/** Parse a leading app slash command without treating its arguments as part of the name. */
export function typedAppCommand(text: string): { name: string; argument: string; prefix: string } | null {
  const match = /^\s*\/([\p{L}][\p{L}-]*)(?=\s|$)/u.exec(text);
  if (!match) return null;
  const raw = match[1]!;
  const normalized = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const name = normalized === 'controlar-maquina' ? 'controlar-maquina' : normalized;
  return { name, argument: text.slice(match[0].length).trim(), prefix: match[0] };
}
