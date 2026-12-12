export const EXPERIENCE_REFERENCE_PREFIX = '<!--codiscuss-experience:v1\n';
const END = '\n-->\n\n';

/** Keep quoted experience snapshots separate from the owner's words in stored message text. */
export function quote_experiences(items, text) {
  return EXPERIENCE_REFERENCE_PREFIX + JSON.stringify(items.map(({ id, text, candidate }) => ({ id, text, candidate: Boolean(candidate) })))
    .replace(/</g, '\\u003c') + END + text;
}

/** Only the versioned envelope is recognized; old messages and malformed headers stay unchanged. */
export function read_experience_reference(text) {
  const original = String(text || ''), end = original.indexOf(END, EXPERIENCE_REFERENCE_PREFIX.length);
  if (!original.startsWith(EXPERIENCE_REFERENCE_PREFIX) || end < 0) return null;
  try {
    const items = JSON.parse(original.slice(EXPERIENCE_REFERENCE_PREFIX.length, end));
    if (!Array.isArray(items) || !items.length || items.some(item => !item || typeof item.id !== 'string' ||
        !item.id || typeof item.text !== 'string' || typeof item.candidate !== 'boolean')) return null;
    return { items, text: original.slice(end + END.length) };
  } catch { return null; }
}
