// The recap's two images: the portrait poster people save and send on, and the
// landscape preview that chat apps show under a link. A dark field with soft
// light in one family of hue, the year as a ring of its days with the title
// inside, and the figures small beside it. Layout only: what they say comes
// from recap-story.ts, and fonts, colours and the ground from Art.
//
// No filters, masks or full-frame gradients in here: the renderer takes half a
// minute over what scripts/bake-grounds.py paints once.
import { svgEsc } from "./og-text.js";
import { fitEms, textEms } from "./og-cjk.js";
import type { OgText } from "./og-cjk.js";
import { headlineLines, qrTile, quantity } from "./recap-poster.js";
import type { Look } from "./recap-poster.js";
import type { PosterContent, YearFill } from "./recap-story.js";

/** What an image is drawn with. */
export interface Art {
  look: Look;
  /** Every string goes through its `fit`, which drops what the fonts at hand cannot draw. */
  text: OgText;
  /** The baked ground as a data URI, or "" to draw on the look's flat dark. */
  ground: string;
}

const LIT = "#fffdf8";
/** The title and the figures: a light serif. */
const SONG = "CCSong, CCBody, Inter";
const BODY = "CCBody, Inter";

// ── Type ─────────────────────────────────────────────────────

interface Type {
  opacity?: number;
  tracking?: number;
  anchor?: "middle" | "end";
  family?: string;
}

const round = (n: number) => +n.toFixed(1);

function line(s: string, x: number, y: number, size: number, type: Type = {}): string {
  const { opacity, tracking, anchor, family } = type;
  return `<text x="${round(x)}" y="${round(y)}" font-size="${size}"${opacity ? ` fill-opacity="${opacity}"` : ""}${tracking ? ` letter-spacing="${round(tracking)}"` : ""}${anchor ? ` text-anchor="${anchor}"` : ""}${family ? ` font-family="${family}"` : ""}>${svgEsc(s)}</text>`;
}

/** How wide a string sets in the sans, in ems. */
function sansEms(s: string): number {
  let ems = 0;
  for (const ch of s) {
    ems += textEms(ch) === 1 || /[·…]/.test(ch) ? 1 : /[mwMW@%]/.test(ch) ? 0.88 : /[A-Z]/.test(ch) ? 0.66
      : /[ijl.,:' ]/.test(ch) ? 0.28 : /[frt()-]/.test(ch) ? 0.36 : 0.57;
  }
  return ems;
}

/** The largest size, up to `max`, at which a string fits `width`, and the string cut to fit below `min`. */
function fitted(s: string, width: number, max: number, min: number, tracking = 0, ems = sansEms): { text: string; size: number } {
  const room = width - [...s].length * tracking;
  const size = Math.max(min, Math.min(max, Math.floor(room / ems(s))));
  return { text: fitEms(s, room / size, ems), size };
}

/** What an image can draw of a string. The faces set a curly apostrophe as wide as a Chinese character. */
function drawable(art: Art, s: string, fallback: string): string {
  return art.text.fit(s.replace(/\u2019/g, "'"), fallback);
}

function sheet(width: number, height: number, art: Art, body: string): string {
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" font-family="${BODY}" font-weight="400" fill="${LIT}">
  <rect width="${width}" height="${height}" fill="${art.look.night[0]}"/>
  ${art.ground && `<image width="${width}" height="${height}" preserveAspectRatio="none" image-rendering="optimizeSpeed" xlink:href="${art.ground}"/>`}
  ${body}
</svg>`;
}

// ── The year as a ring ───────────────────────────────────────

/** How far each step of a day's activity reaches out, on a ring of radius 248. */
const REACH: Record<string, number> = { "0": 5, "1": 13, "2": 23, "3": 35, "4": 49, "5": 64 };
const STRENGTH: Record<string, number> = { "0": 0.2, "1": 0.36, "2": 0.52, "3": 0.7, "4": 0.88 };
/** The day each month of 2026 begins on. */
const MONTH_STARTS = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];

/**
 * A stroke for each day, clockwise from the top, longer and brighter the more
 * was done. Days that have not come are dots. The months stand inside, like
 * the hours on a clock face.
 */
function yearRing(fill: YearFill, cx: number, cy: number, radius: number, spark: string): string {
  const scale = radius / 248;
  const angle = (day: number) => (day / fill.length) * Math.PI * 2 - Math.PI / 2;
  const at = (day: number, r: number) => `${(cx + Math.cos(angle(day)) * r).toFixed(1)} ${(cy + Math.sin(angle(day)) * r).toFixed(1)}`;
  const strokes = new Map<string, string>();
  let ahead = "";
  [...fill].forEach((step, i) => {
    const day = i + 0.5;
    if (step === ".") ahead += `M${at(day, radius + 1)}h0.01`;
    else strokes.set(step, `${strokes.get(step) ?? ""}M${at(day, radius)}L${at(day, radius + REACH[step] * scale)}`);
  });
  const days = [...strokes].map(([step, d]) => (step === "5"
    ? `<path d="${d}" stroke="${spark}" stroke-width="${round(3.4 * scale)}"/>`
    : `<path d="${d}" stroke-opacity="${STRENGTH[step]}"/>`)).join("");
  const months = MONTH_STARTS.map((start, month) => {
    const a = angle(start) + 0.045;
    const r = radius - 20;
    return line(String(month + 1), cx + Math.cos(a) * r, cy + Math.sin(a) * r + 6, 16, { anchor: "middle", opacity: 0.34, tracking: 0.5 });
  }).join("");
  // Faint circles around it, as if the light travelled.
  const echoes = [-44, 92, 132, 184, 250].map((d, i) =>
    `<circle cx="${cx}" cy="${cy}" r="${round(radius + d * scale)}" stroke-width="1.2" stroke-opacity="${[0.12, 0.09, 0.07, 0.05, 0.035][i]}"/>`).join("");
  return `<g fill="none" stroke="${LIT}" stroke-width="${round(2.6 * scale)}" stroke-linecap="round">${echoes}${days}<path d="${ahead}" stroke-opacity="0.3"/></g>${months}`;
}

/** The title as large as the inside of a ring allows, on two lines when it is long, and the baseline it starts from. */
function ringTitle(headline: string, cx: number, cy: number, radius: number): { svg: string; top: number } {
  const scale = radius / 248;
  const smallest = Math.round(34 * scale);
  const room = (count: number) => (count > 1 ? 380 : 420) * scale;
  let lines = headlineLines(headline);
  // A long word that would have to be cut is parted instead.
  if (lines.some((part) => textEms(part) * smallest * 1.02 > room(lines.length))) lines = headlineLines(headline, true);
  const width = room(lines.length) / 1.02;
  const size = Math.min(...lines.map((part) => fitted(part, width, (lines.length > 1 ? 96 : 190) * scale, smallest, 0, textEms).size));
  const leading = size * 1.16;
  const first = cy + 24 * scale - (lines.length * leading) / 2 + size * 0.9;
  const svg = lines.map((part, i) => line(fitEms(part, width / size), cx, first + i * leading, size, { anchor: "middle", family: SONG, tracking: size * 0.02 })).join("\n  ");
  return { svg: `<g font-weight="300">${svg}</g>`, top: first - size * 0.9 };
}

// ── Facts ────────────────────────────────────────────────────

/** How wide the serif's figures and the few marks among them set, in ems. */
const FIGURE_EMS: Record<string, number> = { "1": 0.472, ".": 0.325, ",": 0.325, ":": 0.325, " ": 0.258, K: 0.724, M: 0.97, B: 0.662, T: 0.652, "%": 0.914 };

function figureEms(s: string): number {
  return [...s].reduce((sum, ch) => sum + (FIGURE_EMS[ch] ?? 0.55), 0);
}

/** One size for all the labels, so that a long one does not look like an afterthought. */
function labelSize(art: Art, facts: PosterContent["facts"], width: number, max: number): number {
  return Math.min(...facts.map(([, label]) => fitted(drawable(art, label, ""), width, max, 16, 1.5).size));
}

/**
 * A small label over a value: a figure in the serif with its unit beside it,
 * or a name in the sans. The figure and the unit are separate elements at
 * measured places. In one element, a character its face lacks would make the
 * renderer set the whole run in another face, figure included.
 */
function fact(art: Art, [value, label]: [string, string], labelSize: number, x: number, y: number, width: number, centred: boolean): string {
  const shown = drawable(art, value, "—");
  const head = line(fitted(drawable(art, label, ""), width, labelSize, labelSize, 1.5).text, x, y - 58, labelSize, { anchor: centred ? "middle" : undefined, opacity: 0.55, tracking: 1.5 });
  const q = quantity(shown);
  if (!q) {
    const name = fitted(shown, width, 40, 22);
    return head + line(name.text, x, y - 3, name.size, { anchor: centred ? "middle" : undefined });
  }
  const GAP = 10;
  const wide = (figure: number, unit: number) => {
    const beside = (s: string) => (s ? sansEms(s) * unit + GAP : 0);
    const before = beside(q.before);
    const middle = figureEms(q.figure) * figure;
    return { before, middle, all: before + middle + beside(q.after) };
  };
  const shrink = Math.min(1, width / wide(54, 24).all);
  const figure = Math.round(54 * shrink);
  const unit = Math.round(24 * shrink);
  const { before, middle, all } = wide(figure, unit);
  const left = centred ? x - all / 2 : x;
  const side = (s: string, at: number) => (s ? line(s, at, y - 2, unit, { opacity: 0.72 }) : "");
  return head
    + side(q.before, left)
    + `<g font-weight="300">${line(q.figure, left + before, y, figure, { family: SONG })}</g>`
    + side(q.after, left + before + middle + GAP);
}

// ── Poster ───────────────────────────────────────────────────

export const POSTER_W = 1080;
export const POSTER_H = 1440;
const QR_SIZE = 188;

export interface PosterCode {
  url: string;
  /** Two short lines beside the code. */
  caption: [string, string];
}

/** `corner` names the look and the year. */
export function posterSvg(poster: PosterContent, code: PosterCode, corner: string, art: Art): string {
  const { look } = art;
  const pad = 84;
  const width = POSTER_W - 2 * pad;
  const cx = POSTER_W / 2;
  const cy = 446;
  const radius = 248;
  const title = ringTitle(drawable(art, poster.headline, "2026"), cx, cy, radius);
  const over = fitted(drawable(art, poster.over, "2026"), 360, 28, 20, 2);
  const sentence = fitted(drawable(art, poster.line, ""), width, 34, 24, 0.5);
  const shown = poster.facts.slice(0, 6);
  // Two rows of three, or rows of two for a year with less to say.
  const across = shown.length % 3 ? 2 : 3;
  const column = width / across;
  const small = labelSize(art, shown, column - 16, 22);
  const facts = shown.map((entry, i) =>
    fact(art, entry, small, pad + column * ((i % across) + 0.5), 1002 + Math.floor(i / across) * 122, column - 16, true));
  const qrX = POSTER_W - pad - QR_SIZE;
  const qrY = POSTER_H - 58 - QR_SIZE;
  const middle = qrY + QR_SIZE / 2;
  const caption = drawable(art, code.caption[0], "ccclub");
  const name = fitted(drawable(art, code.caption[1], "ccclub"), qrX - pad - 40, 34, 24);
  return sheet(POSTER_W, POSTER_H, art, `${line("ccclub.dev", pad, 100, 22, { opacity: 0.6, tracking: 3 })}
  ${line(drawable(art, corner, "2026"), POSTER_W - pad, 100, 22, { opacity: 0.6, tracking: 3, anchor: "end" })}
  ${yearRing(poster.fill, cx, cy, radius, look.spark)}
  ${line(over.text, cx, title.top - 30, over.size, { anchor: "middle", opacity: 0.72, tracking: 2 })}
  ${title.svg}
  ${line(sentence.text, cx, 852, sentence.size, { anchor: "middle", opacity: 0.92, tracking: 0.5 })}
  <path d="M${cx - 28} 892h56" stroke="${look.spark}" stroke-opacity="0.9" stroke-width="2" stroke-linecap="round"/>
  ${facts.join("\n  ")}
  <path d="M${pad} ${qrY - 32}H${POSTER_W - pad}" stroke="${LIT}" stroke-opacity="0.14" stroke-width="1.2"/>
  ${line(caption, pad, middle - 16, 22, { opacity: 0.55, tracking: 1.5 })}
  ${line(name.text, pad, middle + 32, name.size, { opacity: 0.95 })}
  ${qrTile(code.url, qrX, qrY, QR_SIZE)}`);
}

// ── Link preview ─────────────────────────────────────────────

export const PREVIEW_W = 1200;
export const PREVIEW_H = 630;

export function previewSvg(poster: PosterContent, art: Art): string {
  const { look } = art;
  const cx = 300;
  const cy = 310;
  const radius = 204;
  const x = 616;
  const width = PREVIEW_W - 60 - x;
  const over = fitted(drawable(art, poster.over, "2026"), width, 28, 20, 2);
  const said = drawable(art, poster.line, "");
  // One line if it can be read at the size a chat shows this, else two.
  const lines = sansEms(said) * 28 <= width ? [said] : headlineLines(said);
  const size = Math.min(...lines.map((part) => fitted(part, width, 36, 24).size));
  const column = width / 2;
  const top = lines.length > 1 ? 118 : 140;
  const rule = top + 60 + lines.length * size * 1.35;
  const shown = poster.facts.slice(0, 4);
  const small = labelSize(art, shown, column - 16, 20);
  const facts = shown.map((entry, i) =>
    fact(art, entry, small, x + (i % 2) * column, rule + 118 + Math.floor(i / 2) * 124, column - 16, false));
  return sheet(PREVIEW_W, PREVIEW_H, art, `${yearRing(poster.fill, cx, cy, radius, look.spark)}
  ${ringTitle(drawable(art, poster.headline, "2026"), cx, cy, radius).svg}
  ${line(over.text, x, top, over.size, { opacity: 0.72, tracking: 2 })}
  ${lines.map((part, i) => line(fitEms(part, width / size, sansEms), x, top + 24 + (i + 1) * size * 1.35, size, { opacity: 0.95 })).join("\n  ")}
  <path d="M${x + 1} ${round(rule)}h56" stroke="${look.spark}" stroke-opacity="0.9" stroke-width="2" stroke-linecap="round"/>
  ${facts.join("\n  ")}`);
}
