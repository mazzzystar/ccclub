// The recap's two images: the portrait poster people save and send on, and the
// landscape preview that chat apps show under a link. They are a piece of the
// recap's own page: its near-black ground, its heavy headline, and the year as
// a strip of its days, lit in one colour. What sets them apart from a
// screenshot is the ground, which is frosted and catches a little light.
// Layout only: what they say comes from recap-story.ts, and fonts, the colour
// and the ground from Art.
//
// No filters, masks or full-frame gradients in here: the renderer takes half a
// minute over what scripts/bake-grounds.py paints once.
import { svgEsc } from "./og-text.js";
import { fitEms, textEms } from "./og-cjk.js";
import type { OgText } from "./og-cjk.js";
import { LIGHT, YEAR_COLUMNS, headlineLines, qrTile, quantity, yearPaths } from "./recap-poster.js";
import type { Look } from "./recap-poster.js";
import type { PosterContent, YearFill } from "./recap-story.js";

/** What an image is drawn with. */
export interface Art {
  look: Look;
  /** Every string goes through its `fit`, which drops what the fonts at hand cannot draw. */
  text: OgText;
  /** The baked ground as a data URI, or "" to draw on the flat dark. */
  ground: string;
  /** Draw no ground at all: whoever shows the drawing lays one behind it. */
  bare?: boolean;
}

/** The page's own colours, from recap-view.ts. scripts/bake-grounds.py starts from the same ground. */
export const GROUND = "#1a1816";
const TEXT = "#f1ede7";
const SOFT = "#c9c2ba";
const MUTED = "#979088";
const FAINT = "#6d6660";
/**
 * Headlines and figures: Inter Bold, and for a character it lacks the renderer
 * takes the first font it was given that has it, whatever the list here says.
 * So the bold Chinese font has to be handed over before the regular one.
 */
const HEAVY = "Inter, 'Noto Sans SC'";
/** Everything small, in one face that has both scripts, so that nothing falls back. */
const BODY = "CCBody, Inter";

// ── Type ─────────────────────────────────────────────────────

interface Type {
  fill?: string;
  heavy?: boolean;
  tracking?: number;
  anchor?: "end";
}

const round = (n: number) => +n.toFixed(1);

function line(s: string, x: number, y: number, size: number, type: Type = {}): string {
  const { fill, heavy, tracking, anchor } = type;
  return `<text x="${round(x)}" y="${round(y)}" font-size="${round(size)}"${fill ? ` fill="${fill}"` : ""}${heavy ? ` font-family="${HEAVY}" font-weight="700"` : ""}${tracking ? ` letter-spacing="${round(tracking)}"` : ""}${anchor ? ` text-anchor="${anchor}"` : ""}>${svgEsc(s)}</text>`;
}

/** Inter Bold's advance widths in ems, each with the characters that have it. */
const HEAVY_WIDTHS: Array<[number, string]> = [
  [0.24, " "], [0.27, "ijl"], [0.28, "I"], [0.34, ",.:;!'"], [0.37, "t`|"], [0.38, "()[]"], [0.39, "/\\"], [0.4, "fr"],
  [0.43, "1"], [0.47, "-_{}"], [0.56, "?s\"*"], [0.57, "Lz"], [0.58, "kxa7JF"], [0.59, "c"], [0.6, "evyE"], [0.61, "o"],
  [0.62, "5hnu"], [0.63, "2bdpqg"], [0.65, "3P#69S$8R"], [0.66, "BZT"], [0.67, "&04"], [0.68, "+<=>~"],
  [0.72, "KD"], [0.73, "YUX"], [0.74, "C"], [0.75, "AHVG"], [0.77, "NOQ"], [0.85, "w"], [0.91, "m"], [0.93, "M"], [1.02, "%@"], [1.04, "W"],
];
const HEAVY_EMS = new Map(HEAVY_WIDTHS.flatMap(([ems, chars]) => [...chars].map((ch): [string, number] => [ch, ems])));

/** How wide a string sets in the heavy face, in ems. Chinese characters are square. */
function heavyEms(s: string): number {
  let ems = 0;
  for (const ch of s) ems += textEms(ch) === 1 ? 1 : HEAVY_EMS.get(ch) ?? 0.62;
  return ems;
}

/** The same for the regular face, which is narrower. */
function bodyEms(s: string): number {
  let ems = 0;
  for (const ch of s) {
    ems += textEms(ch) === 1 || /[·…]/.test(ch) ? 1 : /[mwMW@%]/.test(ch) ? 0.88 : /[A-Z]/.test(ch) ? 0.68
      : /[ijl.,:' ]/.test(ch) ? 0.28 : /[frt()-]/.test(ch) ? 0.37 : 0.59;
  }
  return ems;
}

/** The largest size, up to `max`, at which a string fits `width`, and the string cut to fit below `min`. */
function fitted(s: string, width: number, max: number, min: number, ems = bodyEms): { text: string; size: number } {
  const size = Math.max(min, Math.min(max, Math.floor(width / Math.max(ems(s), 0.01))));
  return { text: fitEms(s, width / size, ems), size };
}

/** What an image can draw of a string. The Chinese faces set a curly apostrophe as wide as a character. */
function drawable(art: Art, s: string, fallback: string): string {
  return art.text.fit(s.replace(/\u2019/g, "'"), fallback);
}

function sheet(width: number, height: number, art: Art, body: string): string {
  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" font-family="${BODY}" font-weight="400" fill="${TEXT}">
  ${art.bare ? "" : `<rect width="${width}" height="${height}" fill="${GROUND}"/>`}
  ${art.ground && !art.bare ? `<image width="${width}" height="${height}" preserveAspectRatio="none" image-rendering="optimizeSpeed" xlink:href="${art.ground}"/>` : ""}
  ${body}
</svg>`;
}

// ── The headline ─────────────────────────────────────────────

/** Heavy type is set tight, as on the page. */
const TIGHT = -0.03;

function headlineEms(s: string): number {
  return heavyEms(s) + TIGHT * [...s].length;
}

/**
 * The headline as large as the width allows, on two lines when it is long,
 * and where it ends. `top` is where its tallest letters begin.
 */
function headline(s: string, x: number, top: number, width: number, single: number, double: number): { svg: string; bottom: number } {
  let lines = headlineLines(s);
  const max = lines.length > 1 ? double : single;
  const smallest = Math.round(double * 0.42);
  // A long word that would have to be cut is parted instead.
  if (lines.some((part) => headlineEms(part) * smallest > width)) lines = headlineLines(s, true);
  const size = Math.min(...lines.map((part) => fitted(part, width, max, smallest, headlineEms).size));
  const first = top + size * 0.82;
  const svg = lines.map((part, i) =>
    // Heavy letters stand a little in from their own left edge; this puts their stems on the margin.
    line(fitEms(part, width / size, headlineEms), x - size * 0.04, first + i * size * 1.1, size, { heavy: true, tracking: size * TIGHT })).join("\n  ");
  return { svg, bottom: first + (lines.length - 1) * size * 1.1 + size * 0.2 };
}

// ── The year as a strip ──────────────────────────────────────

/** The day each month of 2026 begins on. */
const MONTH_STARTS = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];

/**
 * The page's year strip: weeks across, weekdays down, a square for each day.
 * Idle days and merely active ones are the ground's own light, and the days
 * that count are in the look's colour, stronger the more they count. Squares
 * are see-through, so the frost of the ground stays on them.
 */
function yearStrip(fill: YearFill, firstWeekday: number, x: number, y: number, width: number, tint: string, months: number): { svg: string; height: number } {
  const pitch = width / (YEAR_COLUMNS - 0.2);
  const days = [...yearPaths(fill, firstWeekday, 0.8)].map(([step, d]) => (step === "0"
    ? `<path d="${d}" fill-opacity="0.055"/>`
    : step === "1"
      ? `<path d="${d}" fill-opacity="0.2"/>`
      : `<path d="${d}" fill="${tint}" fill-opacity="${LIGHT[step]}"/>`)).join("");
  const height = 6.8 * pitch;
  const labels = months > 0
    ? MONTH_STARTS.map((start, month) =>
      line(String(month + 1), x + Math.floor((start + firstWeekday) / 7) * pitch, y + height + months * 1.75, months, { fill: FAINT })).join("")
    : "";
  return { svg: `<g transform="translate(${x} ${y}) scale(${pitch.toFixed(4)})">${days}</g>${labels}`, height };
}

// ── Facts ────────────────────────────────────────────────────

/** One size for all the labels, so that a long one does not look like an afterthought. */
function labelSize(art: Art, facts: PosterContent["facts"], width: number, max: number): number {
  return Math.min(...facts.map(([, label]) => fitted(drawable(art, label, ""), width, max, 15).size));
}

/**
 * A small label over a value: a heavy figure with its unit beside it, or a
 * name. The figure and the unit are separate elements at measured places. In
 * one element, a character its face lacks can make the renderer set the whole
 * run in another face, figure included.
 */
function fact(art: Art, [value, label]: [string, string], small: number, x: number, y: number, width: number, big: number): string {
  const shown = drawable(art, value, "—");
  const head = line(fitted(drawable(art, label, ""), width, small, small).text, x, y - big * 1.22, small, { fill: MUTED });
  const q = quantity(shown);
  if (!q) {
    const name = fitted(shown, width, big * 0.8, big * 0.44, heavyEms);
    return head + line(name.text, x, y - 1, name.size, { heavy: true });
  }
  const GAP = big * 0.18;
  const wide = (figure: number, unit: number) => {
    const beside = (s: string) => (s ? bodyEms(s) * unit + GAP : 0);
    const before = beside(q.before);
    const middle = headlineEms(q.figure) * figure;
    return { before, middle, all: before + middle + beside(q.after) };
  };
  const shrink = Math.min(1, width / wide(big, big * 0.5).all);
  const figure = Math.round(big * shrink);
  const unit = Math.round(big * 0.5 * shrink);
  const { before, middle } = wide(figure, unit);
  const side = (s: string, at: number) => (s ? line(s, at, y - 1, unit, { fill: SOFT }) : "");
  return head
    + side(q.before, x)
    + line(q.figure, x + before - (before ? 0 : figure * 0.04), y, figure, { heavy: true, tracking: figure * TIGHT })
    + side(q.after, x + before + middle + GAP);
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
export function posterSvg(poster: PosterContent, code: PosterCode, corner: string, firstWeekday: number, art: Art): string {
  const { tint } = art.look;
  const pad = 84;
  const width = POSTER_W - 2 * pad;
  const over = fitted(drawable(art, poster.over, "2026"), width, 34, 22);
  const title = headline(drawable(art, poster.headline, "2026"), pad, 268, width, 264, 132);
  const sentence = fitted(drawable(art, poster.line, ""), width, 36, 24);
  const strip = yearStrip(poster.fill, firstWeekday, pad, 716, width, tint, 18);
  const shown = poster.facts.slice(0, 6);
  // Two rows of three, or rows of two for a year with less to say.
  const across = shown.length % 3 ? 2 : 3;
  const column = width / across;
  const small = labelSize(art, shown, column - 28, 22);
  const facts = shown.map((entry, i) =>
    fact(art, entry, small, pad + column * (i % across), 1002 + Math.floor(i / across) * 114, column - 28, 46));
  const qrX = POSTER_W - pad - QR_SIZE;
  const qrY = POSTER_H - 58 - QR_SIZE;
  const middle = qrY + QR_SIZE / 2;
  const caption = drawable(art, code.caption[0], "ccclub");
  const name = fitted(drawable(art, code.caption[1], "ccclub"), qrX - pad - 40, 34, 24);
  const named = drawable(art, corner, "2026");
  return sheet(POSTER_W, POSTER_H, art, `${line("ccclub.dev", pad, 108, 22, { fill: MUTED, tracking: 1 })}
  <rect x="${POSTER_W - pad - 14}" y="93" width="14" height="14" fill="${tint}"/>
  ${line(named, POSTER_W - pad - 28, 108, 22, { fill: SOFT, tracking: 1, anchor: "end" })}
  ${line(over.text, pad, 236, over.size, { fill: SOFT })}
  ${title.svg}
  ${line(sentence.text, pad, title.bottom + 66, sentence.size, { fill: SOFT })}
  ${strip.svg}
  ${facts.join("\n  ")}
  <path d="M${pad} ${qrY - 32}H${POSTER_W - pad}" stroke="${TEXT}" stroke-opacity="0.12" stroke-width="1.5"/>
  ${line(caption, pad, middle - 14, 22, { fill: MUTED })}
  ${line(name.text, pad, middle + 32, name.size)}
  ${qrTile(code.url, qrX, qrY, QR_SIZE)}`);
}

/**
 * The poster for the reader's own browser to draw, in the faces it has, while
 * the picture is on its way: the same words in the same places, on no ground.
 * The page shows it under the picture, so the first screen is never empty.
 */
export function posterDraft(poster: PosterContent, code: PosterCode, corner: string, firstWeekday: number, look: Look): string {
  return posterSvg(poster, code, corner, firstWeekday, { look, text: { fonts: [], fit: (text, fallback) => text || fallback }, ground: "", bare: true });
}

// ── Link preview ─────────────────────────────────────────────

export const PREVIEW_W = 1200;
export const PREVIEW_H = 630;

/** The page's cover, as a picture: who, the headline, what the year came to, and the year itself. */
export function previewSvg(poster: PosterContent, firstWeekday: number, art: Art): string {
  const pad = 72;
  const width = PREVIEW_W - 2 * pad;
  const over = fitted(drawable(art, poster.over, "2026"), width, 30, 22);
  const title = headline(drawable(art, poster.headline, "2026"), pad, 150, width, 150, 96);
  const sentence = fitted(drawable(art, poster.line, ""), width, 30, 22);
  const stripY = 452;
  // The sentence gives way when a two-line headline has taken its room.
  const said = title.bottom + 52 <= stripY - 36 ? line(sentence.text, pad, title.bottom + 52, sentence.size, { fill: SOFT }) : "";
  return sheet(PREVIEW_W, PREVIEW_H, art, `${line(over.text, pad, 122, over.size, { fill: SOFT })}
  ${title.svg}
  ${said}
  ${yearStrip(poster.fill, firstWeekday, pad, stripY, width, art.look.tint, 0).svg}`);
}
