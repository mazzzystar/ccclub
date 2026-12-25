// The images of a recap: the portrait poster people save and send on, and the
// landscape preview that chat apps show under a link. Also the two drawings
// they share with the page, the year strip and the QR code.
import { encode } from "uqr";
import type { AgentSource } from "@ccclub/shared";
import { svgEsc } from "./og-text.js";
import { fitEms, textEms } from "./og-cjk.js";
import type { OgText } from "./og-cjk.js";
import type { PosterContent, YearFill } from "./recap-story.js";

/** One accent per recap, from its main agent. Agents without a colour of their own share the sand. */
const ACCENTS: Partial<Record<AgentSource, string>> = { claude: "#d97757", codex: "#7189f0", opencode: "#3fa877" };

export function accentOf(source: AgentSource): string {
  return ACCENTS[source] ?? "#c9a86a";
}

/** Near-black of the page, and what the poster is printed in. */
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

function posterYear(fill: YearFill, firstWeekday: number, x: number, y: number, width: number): string {
  const scale = width / (YEAR_COLUMNS - 0.18);
  const body = [...yearPaths(fill, firstWeekday, 0.82)]
    .map(([step, d]) => `<path d="${d}" fill-opacity="${LIGHT[step] ?? 0.13}"/>`).join("");
  return `<g transform="translate(${x} ${y}) scale(${scale.toFixed(4)})" fill="${INK}">${body}</g>`;
}

// ── QR ───────────────────────────────────────────────────────

/** Blank modules a scanner needs around the code. */
const QUIET = 4;

/** Dark modules on their own light ground, quiet zone included, filling `size` units. */
export function qrSvg(url: string, x: number, y: number, size: number): string {
  const { data, size: modules } = encode(url, { ecc: "M", border: 0 });
  let d = "";
  data.forEach((row, r) => {
    for (let c = 0; c < modules; c++) {
      if (!row[c]) continue;
      let run = 1;
      while (row[c + run]) run++;
      d += `M${c + QUIET} ${r + QUIET}h${run}v1h-${run}z`;
      c += run;
    }
  });
  const scale = size / (modules + 2 * QUIET);
  return `<g transform="translate(${x} ${y}) scale(${scale.toFixed(4)})"><path d="M0 0h${modules + 2 * QUIET}v${modules + 2 * QUIET}H0z" fill="${PAPER}"/><path d="${d}" fill="${INK}" shape-rendering="crispEdges"/></g>`;
}

// ── Type ─────────────────────────────────────────────────────

/** The largest size, up to `max`, at which a bold line fits `width`, and the line cut to fit below `min`. */
function fitLine(s: string, width: number, max: number, min: number): { text: string; size: number } {
  const size = Math.max(min, Math.min(max, Math.floor(width / textEms(s))));
  return { text: fitEms(s, width / size), size };
}

/**
 * A long headline on two lines, broken where they come out most even: at a
 * space or hyphen, or beside a CJK character. One line when it is short.
 * `anywhere` also breaks inside a word, for a place that cannot shrink one.
 */
export function headlineLines(s: string, anywhere = false): string[] {
  if (textEms(s) <= 6.5) return [s];
  const cjk = /[\u3000-\u30ff\u3400-\u9fff]/;
  const chars = [...s];
  let best = { lines: [s], ems: textEms(s) * 0.75 };
  for (let i = 1; i < chars.length; i++) {
    const breakable = anywhere || /[\s-]/.test(chars[i - 1]) || cjk.test(chars[i - 1]) || cjk.test(chars[i]);
    const lines = [chars.slice(0, i).join("").trim(), chars.slice(i).join("").trim()];
    const ems = Math.max(...lines.map(textEms));
    if (breakable && lines[0] && lines[1] && ems < best.ems) best = { lines, ems };
  }
  return best.lines;
}

function line(s: string, x: number, y: number, size: number, opts: { opacity?: number; tracking?: number; anchor?: string } = {}): string {
  return `<text x="${x}" y="${y}" font-size="${size}"${opts.opacity ? ` fill-opacity="${opts.opacity}"` : ""}${opts.tracking ? ` letter-spacing="${opts.tracking}"` : ""}${opts.anchor ? ` text-anchor="${opts.anchor}"` : ""}>${svgEsc(s)}</text>`;
}

/** Everything is bold: the CJK font has one weight, and two weights on one line look like a mistake. */
function sheet(width: number, height: number, ground: string, body: string): string {
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" font-family="Inter, 'Noto Sans SC'" font-weight="700" fill="${INK}">
  <rect width="${width}" height="${height}" fill="${ground}"/>
  ${body}
</svg>`;
}

const QUIETER = 0.72;

// ── Poster ───────────────────────────────────────────────────

export const POSTER_W = 1080;
export const POSTER_H = 1440;
const QR_SIZE = 248;

export interface PosterCode {
  url: string;
  /** Two short lines beside the code. */
  caption: [string, string];
}

/**
 * Printed on the accent colour, so that in a group's chat the posters show at
 * a glance who is in which camp.
 */
export function posterSvg(poster: PosterContent, code: PosterCode, firstWeekday: number, text: OgText): string {
  const pad = 72;
  const width = POSTER_W - 2 * pad;
  const over = fitLine(text.fit(poster.over, "2026"), width - 190, 48, 32);
  const headline = headlineLines(text.fit(poster.headline, "2026"));
  const size = Math.min(...headline.map((part) => fitLine(part, width, headline.length > 1 ? 136 : 264, 64).size));
  const sentence = fitLine(text.fit(poster.line, ""), width, 40, 28);
  // The headline stands on the sentence and the sentence on the strip,
  // whatever its size; the slack goes under the masthead.
  const base = 408 + size * 0.02;
  const column = width / 2;
  const facts = poster.facts.map(([value, label], i) => {
    const x = pad + (i % 2) * column;
    const y = 778 + Math.floor(i / 2) * 126;
    const big = fitLine(text.fit(value, "—"), column - 28, 58, 34);
    const small = fitLine(text.fit(label, ""), column - 28, 27, 22);
    return line(big.text, x, y, big.size, { tracking: -1.5 }) + line(small.text, x, y + 38, small.size, { opacity: QUIETER });
  });
  const qrX = POSTER_W - pad - QR_SIZE;
  const qrY = POSTER_H - pad - QR_SIZE;
  const second = fitLine(text.fit(code.caption[1], "ccclub"), qrX - pad - 36, 44, 28);
  return sheet(POSTER_W, POSTER_H, accentOf(poster.accent), `${line(over.text, pad, 112, over.size, { tracking: -0.5 })}
  ${line("ccclub.dev", POSTER_W - pad, 112, 28, { opacity: QUIETER, anchor: "end" })}
  ${headline.map((part, i) => line(fitEms(part, width / size), pad - size * 0.03, base - (headline.length - 1 - i) * size * 1.12, size, { tracking: -size * 0.035 })).join("\n  ")}
  ${line(sentence.text, pad, 496, sentence.size)}
  ${posterYear(poster.fill, firstWeekday, pad, 560, width)}
  ${facts.join("\n  ")}
  ${line(text.fit(code.caption[0], "ccclub"), qrX - 32, POSTER_H - pad - 60, 28, { opacity: QUIETER, anchor: "end" })}
  ${line(second.text, qrX - 32, POSTER_H - pad - 6, second.size, { anchor: "end", tracking: -0.5 })}
  ${qrSvg(code.url, qrX, qrY, QR_SIZE)}`);
}

// ── Link preview ─────────────────────────────────────────────

export const PREVIEW_W = 1200;
export const PREVIEW_H = 630;

export function previewSvg(poster: PosterContent, firstWeekday: number, text: OgText): string {
  const pad = 60;
  const width = PREVIEW_W - 2 * pad;
  const over = fitLine(text.fit(poster.over, "2026"), width, 38, 26);
  const headline = fitLine(text.fit(poster.headline, "2026"), width, 132, 56);
  const shown = poster.facts.slice(0, 4);
  const column = width / shown.length;
  const facts = shown.map(([value, label], i) => {
    const big = fitLine(text.fit(value, "—"), column - 24, 42, 26);
    const small = fitLine(text.fit(label, ""), column - 24, 21, 18);
    return line(big.text, pad + i * column, 536, big.size, { tracking: -1 }) + line(small.text, pad + i * column, 570, small.size, { opacity: QUIETER });
  });
  const base = 116 + headline.size;
  return sheet(PREVIEW_W, PREVIEW_H, accentOf(poster.accent), `${line(over.text, pad, 92, over.size)}
  ${line(headline.text, pad - headline.size * 0.03, base, headline.size, { tracking: -headline.size * 0.035 })}
  ${posterYear(poster.fill, firstWeekday, pad, 312, width)}
  ${facts.join("\n  ")}`);
}

/** Every string an image will draw, to decide which fonts it needs. */
export function posterStrings(poster: PosterContent, caption: string[] = []): string[] {
  return [poster.over, poster.headline, poster.line, ...poster.facts.flat(), ...caption];
}
