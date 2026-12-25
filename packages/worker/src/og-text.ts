// Pure text/color helpers for OG rendering — importable from tests and
// pure modules without dragging in the resvg wasm asset chain.

export const AVATAR_COLORS = [
  "#c45c5c", "#d4845a", "#d4a03e", "#8aaa5a", "#5aad7d",
  "#4a9b8a", "#4a8aaa", "#5a7aaa", "#7a6aaa", "#9a5aaa",
  "#aa5a8a", "#c46a7a",
];

export function hashCode(str: string): number {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export function getColor(userId: string): string {
  return AVATAR_COLORS[hashCode(userId) % AVATAR_COLORS.length];
}

export function svgEsc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function htmlEsc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * JSON for the inside of a `<script>` element. JSON.stringify leaves `<`
 * alone, so a member name containing `</script>` would end the element and
 * run whatever follows; the \u escapes are the same JSON to a parser.
 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const UNSAFE_URL_CHARS = /[\s"'<>`\\\u0000-\u001f\u007f]/;

/**
 * A member-supplied link or image address, or "" when it is not an absolute
 * https URL free of the characters that could close an HTML attribute.
 */
export function safeHttpsUrl(value: unknown, maxLength = 500): string {
  if (typeof value !== "string") return "";
  const url = value.trim();
  if (!url || url.length > maxLength || UNSAFE_URL_CHARS.test(url)) return "";
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname ? url : "";
  } catch {
    return "";
  }
}

/**
 * A display or group name as it will be stored: control characters (which
 * would reach other members' terminals) become spaces, ends are trimmed.
 * Null when what is left is empty, too long, or was not text to begin with.
 */
export function cleanName(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim();
  return name && name.length <= maxLength ? name : null;
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

export function sanitizeCode(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

// Strip non-Latin chars for OG images (Inter font only covers Latin/Cyrillic/Greek)
export function latinOnly(s: string): string {
  return s.replace(/[^\u0000-\u024F\u1E00-\u1EFF\u0400-\u04FF\u0370-\u03FF\d\s\p{P}]/gu, "").trim();
}

