// Chinese and Japanese text in OG images.
//
// The bundled Inter covers Latin, Greek and Cyrillic only. The CJK font is
// 2.6 MB, several times the size of both Inter files, so it is a static asset
// fetched when a string on the image needs it rather than part of the script
// every request has to start. Nothing leaves the Worker to render a name.
//
// public/fonts/NotoSansSC-Bold-subset.otf is Noto Sans SC Bold (SIL OFL 1.1,
// licence alongside it) cut down to 11,103 characters: the 8,105 of China's
// general-use table, which includes the rare ones people are named with, the
// 5,401 common Traditional ones of Big5, the everyday kanji of JIS level 1,
// kana, and CJK punctuation. One weight, because a second would double it.
import { latinOnly } from "./og-text.js";

export const CJK_FONT_PATH = "/fonts/NotoSansSC-Bold-subset.otf";

const CJK = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** Whether any of these strings has a character Inter cannot draw but the CJK font might. */
export function needsCjk(strings: string[]): boolean {
  return strings.some((s) => CJK.test(s));
}

/** The code points a font maps, from its format 4 `cmap` subtable; empty when it has none. */
export function fontCoverage(font: Uint8Array): Set<number> {
  const covered = new Set<number>();
  try {
    const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
    let cmap = 0;
    for (let i = 0; i < view.getUint16(4); i++) {
      const record = 12 + i * 16;
      if (view.getUint32(record) === 0x636d6170 /* "cmap" */) cmap = view.getUint32(record + 8);
    }
    if (!cmap) return covered;
    for (let i = 0; i < view.getUint16(cmap + 2); i++) {
      const table = cmap + view.getUint32(cmap + 4 + i * 8 + 4);
      if (view.getUint16(table) !== 4) continue;
      const segments = view.getUint16(table + 6) / 2;
      const ends = table + 14;
      const starts = ends + segments * 2 + 2;
      const deltas = starts + segments * 2;
      const offsets = deltas + segments * 2;
      for (let s = 0; s < segments; s++) {
        const end = view.getUint16(ends + s * 2);
        const start = view.getUint16(starts + s * 2);
        const delta = view.getUint16(deltas + s * 2);
        const offset = view.getUint16(offsets + s * 2);
        for (let code = start; code <= end && code !== 0xffff; code++) {
          const glyph = offset === 0
            ? (code + delta) & 0xffff
            : view.getUint16(offsets + s * 2 + offset + (code - start) * 2);
          if (glyph !== 0) covered.add(code);
        }
      }
      break;
    }
  } catch {
    // A truncated or unexpected file covers nothing; callers fall back to Latin.
    covered.clear();
  }
  return covered;
}

/** How to draw member-supplied text on one image, and the fonts that takes. */
export interface OgText {
  fonts: Uint8Array[];
  /** The string with undrawable characters dropped, or `fallback` when nothing is left. */
  fit(text: string, fallback: string): string;
}

export const LATIN_TEXT: OgText = {
  fonts: [],
  fit: (text, fallback) => latinOnly(text) || fallback,
};

interface CjkFont {
  font: Uint8Array;
  covered: Set<number>;
}

/** A CJK font from the static assets, or null when it cannot be read. */
async function loadCjkFont(assets: Fetcher, path: string): Promise<CjkFont | null> {
  try {
    // The host is ignored by the assets binding; only the path is looked up.
    const res = await assets.fetch(`https://assets.local${path}`);
    if (!res.ok) return null;
    const font = new Uint8Array(await res.arrayBuffer());
    const covered = fontCoverage(font);
    return covered.size > 0 ? { font, covered } : null;
  } catch {
    return null;
  }
}

/** Draws with these fonts, and with Inter where they have no character of their own. */
function textWith(faces: CjkFont[]): OgText {
  return {
    fonts: faces.map(({ font }) => font),
    fit(text, fallback) {
      const kept = [...text].filter((ch) => covers(faces, ch) || latinOnly(ch) || /\s/.test(ch));
      return kept.join("").replace(/\s+/g, " ").trim() || fallback;
    },
  };
}

function covers(faces: CjkFont[], ch: string): boolean {
  return faces.some(({ covered }) => covered.has(ch.codePointAt(0)!));
}

/**
 * Pick the fonts for the strings an image will show. Without the CJK font —
 * no string needs it, or the asset could not be read — text falls back to
 * Latin only, which is what every other OG image does.
 */
export async function ogTextFor(strings: string[], assets: Fetcher | undefined): Promise<OgText> {
  if (!assets || !needsCjk(strings)) return LATIN_TEXT;
  const loaded = await loadCjkFont(assets, CJK_FONT_PATH);
  return loaded ? textWith([loaded]) : LATIN_TEXT;
}

/**
 * The same for an image set in faces of its own, whatever the language. The
 * font above has more characters than they do, and joins them only for a
 * string with one they lack. Latin only when none of them could be read.
 */
export async function ogTextIn(paths: string[], strings: string[], assets: Fetcher | undefined): Promise<OgText> {
  if (!assets) return LATIN_TEXT;
  const faces = (await Promise.all(paths.map((path) => loadCjkFont(assets, path)))).filter((face) => face !== null);
  if (!paths.includes(CJK_FONT_PATH) && [...strings.join("")].some((ch) => needsCjk([ch]) && !covers(faces, ch))) {
    const wider = await loadCjkFont(assets, CJK_FONT_PATH);
    if (wider) faces.push(wider);
  }
  return faces.length > 0 ? textWith(faces) : LATIN_TEXT;
}

/** Roughly how wide a string sets in bold, in ems: CJK characters are square. */
export function textEms(s: string): number {
  let ems = 0;
  for (const ch of s) ems += CJK.test(ch) ? 1 : /[A-Z@mw%]/.test(ch) ? 0.76 : /[ilj.,:;'|! ]/.test(ch) ? 0.3 : 0.59;
  return ems;
}

/** Cut a string to a width in ems, ending in an ellipsis when anything was lost. `ems` measures a face that is not bold. */
export function fitEms(s: string, maxEms: number, ems = textEms): string {
  if (ems(s) <= maxEms) return s;
  let out = "";
  for (const ch of s) {
    if (ems(out + ch) > maxEms - 0.8) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}
