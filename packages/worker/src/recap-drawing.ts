// The recap's two images: the portrait poster people save and send on, and the
// landscape preview that chat apps show under a link. Layout only: what they
// say comes from recap-story.ts, and fonts, colours and the ground from Art.
import { svgEsc } from "./og-text.js";
import { fitEms, textEms } from "./og-cjk.js";
import type { OgText } from "./og-cjk.js";
import { SANS } from "./recap-art.js";
import { INK, LIGHT, YEAR_COLUMNS, headlineLines, qrTile, yearPaths } from "./recap-poster.js";
import type { Look } from "./recap-poster.js";
import type { PosterContent, YearFill } from "./recap-story.js";

/** What an image is drawn with. */
export interface Art {
  look: Look;
  /** Every string goes through its `fit`, which drops what the fonts at hand cannot draw. */
  text: OgText;
  /** The baked ground as a data URI, or "" to draw on the look's flat colour. */
  ground: string;
  /** The `font-family` of the headline, which may have a face of its own. */
  headline: string;
}

function posterYear(fill: YearFill, firstWeekday: number, x: number, y: number, width: number): string {
  const scale = width / (YEAR_COLUMNS - 0.18);
  const body = [...yearPaths(fill, firstWeekday, 0.82)]
    .map(([step, d]) => `<path d="${d}" fill-opacity="${LIGHT[step] ?? 0.13}"/>`).join("");
  return `<g transform="translate(${x} ${y}) scale(${scale.toFixed(4)})" fill="${INK}">${body}</g>`;
}

// ── Type ─────────────────────────────────────────────────────

/** The largest size, up to `max`, at which a bold line fits `width`, and the line cut to fit below `min`. */
function fitLine(s: string, width: number, max: number, min: number): { text: string; size: number } {
  const size = Math.max(min, Math.min(max, Math.floor(width / textEms(s))));
  return { text: fitEms(s, width / size), size };
}

function line(s: string, x: number, y: number, size: number, opts: { opacity?: number; tracking?: number; anchor?: string; family?: string } = {}): string {
  return `<text x="${x}" y="${y}" font-size="${size}"${opts.opacity ? ` fill-opacity="${opts.opacity}"` : ""}${opts.tracking ? ` letter-spacing="${opts.tracking}"` : ""}${opts.anchor ? ` text-anchor="${opts.anchor}"` : ""}${opts.family ? ` font-family="${opts.family}"` : ""}>${svgEsc(s)}</text>`;
}

/** Everything is bold: the CJK font has one weight, and two weights on one line look like a mistake. */
function sheet(width: number, height: number, art: Art, body: string): string {
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" font-family="${SANS}" font-weight="700" fill="${INK}">
  <rect width="${width}" height="${height}" fill="${art.look.base}"/>
  ${art.ground && `<image width="${width}" height="${height}" preserveAspectRatio="none" image-rendering="optimizeSpeed" xlink:href="${art.ground}"/>`}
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

export function posterSvg(poster: PosterContent, code: PosterCode, firstWeekday: number, art: Art): string {
  const { text } = art;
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
  return sheet(POSTER_W, POSTER_H, art, `${line(over.text, pad, 112, over.size, { tracking: -0.5 })}
  ${line("ccclub.dev", POSTER_W - pad, 112, 28, { opacity: QUIETER, anchor: "end" })}
  ${headline.map((part, i) => line(fitEms(part, width / size), pad - size * 0.03, base - (headline.length - 1 - i) * size * 1.12, size, { tracking: -size * 0.035, family: art.headline })).join("\n  ")}
  ${line(sentence.text, pad, 496, sentence.size)}
  ${posterYear(poster.fill, firstWeekday, pad, 560, width)}
  ${facts.join("\n  ")}
  ${line(text.fit(code.caption[0], "ccclub"), qrX - 32, POSTER_H - pad - 60, 28, { opacity: QUIETER, anchor: "end" })}
  ${line(second.text, qrX - 32, POSTER_H - pad - 6, second.size, { anchor: "end", tracking: -0.5 })}
  ${qrTile(code.url, qrX, qrY, QR_SIZE, INK)}`);
}

// ── Link preview ─────────────────────────────────────────────

export const PREVIEW_W = 1200;
export const PREVIEW_H = 630;

export function previewSvg(poster: PosterContent, firstWeekday: number, art: Art): string {
  const { text } = art;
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
  return sheet(PREVIEW_W, PREVIEW_H, art, `${line(over.text, pad, 92, over.size)}
  ${line(headline.text, pad - headline.size * 0.03, base, headline.size, { tracking: -headline.size * 0.035, family: art.headline })}
  ${posterYear(poster.fill, firstWeekday, pad, 312, width)}
  ${facts.join("\n  ")}`);
}

