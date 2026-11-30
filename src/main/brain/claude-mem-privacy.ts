const TAG = /<\s*(\/?)\s*private\b[^>]*>/gi;
const PARTIAL_OPEN = /<\s*private\b/i;

/** Remove nested private blocks. A malformed or unmatched tag fails closed to end-of-input. */
export function stripClaudeMemPrivateBlocks(value: string): { text: string; malformed: boolean } {
  let text = '';
  let cursor = 0;
  let depth = 0;
  let malformed = false;
  for (const match of value.matchAll(TAG)) {
    const index = match.index ?? 0;
    const end = index + match[0].length;
    const closing = Boolean(match[1]);
    if (depth === 0 && !closing) {
      text += value.slice(cursor, index);
      cursor = end;
      depth = 1;
    } else if (depth > 0 && !closing) depth++;
    else if (depth > 0) {
      depth--;
      if (depth === 0) { text += '[private content omitted]'; cursor = end; }
    } else {
      text += `${value.slice(cursor, index)}[private content omitted]`;
      return { text, malformed: true };
    }
  }
  if (depth > 0) return { text: `${text}[private content omitted]`, malformed: true };
  const tail = value.slice(cursor);
  const partial = PARTIAL_OPEN.exec(tail);
  if (partial) return { text: `${text}${tail.slice(0, partial.index)}[private content omitted]`, malformed: true };
  return { text: `${text}${tail}`, malformed };
}
