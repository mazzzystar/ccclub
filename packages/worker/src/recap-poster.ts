// What a recap's images are made of, whatever they look like: whose colour is
// whose, the year strip, the QR code, how a headline breaks. The layout itself
// is in recap-drawing.ts, and the page borrows some of these pieces too.
import { encode } from "uqr";
import type { AgentSource } from "@ccclub/shared";
import { hashCode } from "./og-text.js";
import { textEms } from "./og-cjk.js";
import looks from "./recap-looks.json";
import type { PosterContent, YearFill } from "./recap-story.js";

// ── Looks ────────────────────────────────────────────────────

/** A colour of light, named for the hours of the day it belongs to. scripts/bake-grounds.py reads the same list. */
export interface Look {
  key: string;
  /** The first of its hours; it lasts until another look's. */
  from: number;
  /** The dark it starts from, top and bottom. */
  night: string[];
  /** The light behind the ring, and its companion. */
  glowA: string;
  glowB: string;
  /** The strongest days of the year, and small highlights. */
  spark: string;
}

export const LOOKS: readonly Look[] = looks;

/** The look asked for, if there is one by that name. */
export function lookByKey(key: string | undefined): Look | undefined {
  return LOOKS.find((look) => look.key === key);
}

/** The look of an hour of the day: the one that began last. */
export function lookAt(hour: number): Look {
  const since = (look: Look) => (hour - look.from + 24) % 24;
  return LOOKS.reduce((best, look) => (since(look) < since(best) ? look : best));
}

/**
 * Whoever a recap is of has the look of the hour they code at most. Without
 * such an hour it is picked by their id, so that it at least stays the same.
 */
export function lookOf(id: string, hour: number | null): Look {
  return hour === null ? LOOKS[hashCode(id) % LOOKS.length] : lookAt(hour);
}

// ── The page's accent ────────────────────────────────────────

/** One accent per recap, from its main agent. Agents without a colour of their own share the sand. */
const ACCENTS: Partial<Record<AgentSource, string>> = { claude: "#d97757", codex: "#7189f0", opencode: "#3fa877" };

export function accentOf(source: AgentSource): string {
  return ACCENTS[source] ?? "#c9a86a";
}

/** What the page's code is printed in. */
const INK = "#1a1714";
const PAPER = "#f4efe8";

// ── Year strip ───────────────────────────────────────────────

/** Weeks across, weekdays down, in units of one day. `size` is how much of each unit is filled. */
export function yearPaths(fill: YearFill, firstWeekday: number, size: number): Map<string, string> {
  const paths = new Map<string, string>();
  for (let day = 0; day < fill.length; day++) {
    if (fill[day] === ".") continue;
    const slot = day + firstWeekday;
    paths.set(fill[day], `${paths.get(fill[day]) ?? ""}M${Math.floor(slot / 7)} ${slot % 7}h${size}v${size}h-${size}z`);
  }
  return paths;
}

export const YEAR_COLUMNS = 53;
/** How strongly each step of a lit day shows, from "2" to "5". */
export const LIGHT: Record<string, number> = { "2": 0.34, "3": 0.54, "4": 0.76, "5": 1 };

// ── QR ───────────────────────────────────────────────────────

/** Blank modules a scanner needs around the code. */
const QUIET = 4;

/** The dark modules as one path, set inside the quiet zone, and the modules across with it. */
function qrPath(url: string): { modules: number; d: string } {
  const { data, size } = encode(url, { ecc: "M", border: 0 });
  let d = "";
  data.forEach((row, r) => {
    for (let c = 0; c < size; c++) {
      if (!row[c]) continue;
      let run = 1;
      while (row[c + run]) run++;
      d += `M${c + QUIET} ${r + QUIET}h${run}v1h-${run}z`;
      c += run;
    }
  });
  return { modules: size + 2 * QUIET, d };
}

/** The code on the page's own light ground, quiet zone included, filling `size` units. */
export function qrSvg(url: string, x: number, y: number, size: number): string {
  const { modules, d } = qrPath(url);
  return `<g transform="translate(${x} ${y}) scale(${(size / modules).toFixed(4)})"><path d="M0 0h${modules}v${modules}H0z" fill="${PAPER}"/><path d="${d}" fill="${INK}" shape-rendering="crispEdges"/></g>`;
}

/**
 * The code on a white tile, for an image. Every module is a whole number of
 * pixels and starts on one: a module that falls between two is what a scanner
 * trips on.
 */
export function qrTile(url: string, x: number, y: number, size: number): string {
  const { modules, d } = qrPath(url);
  const px = Math.floor(size / modules);
  const inset = Math.floor((size - px * modules) / 2);
  return `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="${Math.round(size * 0.08)}" fill="#fffdf8"/><g transform="translate(${x + inset} ${y + inset}) scale(${px})"><path d="${d}" fill="#0b0a12" shape-rendering="crispEdges"/></g>`;
}

// ── Type ─────────────────────────────────────────────────────

/**
 * A long headline on two lines, broken where they come out most even: at a
 * space or hyphen, or beside a CJK character. One line when it is short.
 * `anywhere` also breaks inside a word, for a place that cannot shrink one.
 */
export function headlineLines(s: string, anywhere = false): string[] {
  if (textEms(s) <= 6.5) return [s];
  const cjk = /[\u3000-\u30ff\u3400-\u9fff]/;
  // What may not begin a line.
  const closing = /[、。，．：；！？）」』》…,.:;!?)\]]/;
  const chars = [...s];
  let best = { lines: [s], ems: textEms(s) * 0.75 };
  for (let i = 1; i < chars.length; i++) {
    const pause = /([、。，：；！？]|[,.] )$/.test(chars.slice(0, i).join(""));
    const breakable = !closing.test(chars[i]) && (anywhere || pause || /[\s-]/.test(chars[i - 1]) || cjk.test(chars[i - 1]) || cjk.test(chars[i]));
    const lines = [chars.slice(0, i).join("").trim(), chars.slice(i).join("").trim()];
    // A pause wins even when it leaves one line longer.
    const ems = Math.max(...lines.map(textEms)) * (pause ? 0.7 : 1);
    if (breakable && lines[0] && lines[1] && ems < best.ems) best = { lines, ems };
  }
  return best.lines;
}

/**
 * A figure and what it counts, or null for a name or a word: "313 天" and
 * "下午 3 点" are quantities, "gpt-5.5" is a word with digits in it. Units
 * stand apart from their figure, which is how a name like "虎王2号" is told
 * from one.
 */
export function quantity(value: string): { before: string; figure: string; after: string } | null {
  const m = value.match(/^(?:([^\d\w]*)\s)?(\d[\d.,]*(?:\s:\s\d[\d.,]*)?[KMBT%]?)(?:\s(\D*))?$/u);
  return m && { before: (m[1] ?? "").trim(), figure: m[2], after: (m[3] ?? "").trim() };
}

/** Every string an image will draw, to decide which fonts it needs. */
export function posterStrings(poster: PosterContent, caption: string[] = []): string[] {
  return [poster.over, poster.headline, poster.line, ...poster.facts.flat(), ...caption];
}
