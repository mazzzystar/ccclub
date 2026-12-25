// Fetches what the recap's images are drawn with: fonts and the baked ground.
import type { Fetcher } from "@cloudflare/workers-types";
import { fontFor, ogTextFor } from "./og-cjk.js";
import type { Art } from "./recap-drawing.js";
import type { Look } from "./recap-poster.js";
// @ts-expect-error font binary imported as data
import display from "./fonts/CCDisplay.ttf";
// @ts-expect-error font binary imported as data
import serifItalic from "./fonts/CCSerifItalic.ttf";

/** Small Latin faces for the images only, by the family names a drawing asks for. scripts/build-fonts.py makes them. */
const SMALL_FONTS: ArrayBuffer[] = [display, serifItalic];

export const SANS = "Inter, 'Noto Sans SC'";

/**
 * The headline's face. With a `path` to a CJK font among the static assets, it
 * is used for the headlines it can draw in full, and any other headline keeps
 * to the sans: two faces in one name look like a mistake.
 */
export const HEADLINE: { family: string; path: string } = { family: SANS, path: "" };

/** The same picture at two shapes, one file for each look. */
export type Ground = "ground" | "wide";

/** Grounds already fetched, as data URIs, for as long as the isolate lives. "" for a look that has none. */
const grounds = new Map<string, string>();

function dataUri(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/jpeg;base64,${btoa(binary)}`;
}

/** A look's baked ground, or "" when it cannot be had: the drawing then stands on the flat colour. */
export async function groundFor(look: Look, shape: Ground, assets: Fetcher | undefined): Promise<string> {
  if (!assets) return "";
  const path = `/recap/${shape}-${look.key}.jpg`;
  const kept = grounds.get(path);
  if (kept !== undefined) return kept;
  try {
    const res = await assets.fetch(`https://assets.local${path}`);
    // A missing file stays missing until the next deploy; any other failure may pass.
    if (!res.ok && res.status !== 404) return "";
    const uri = res.ok ? dataUri(new Uint8Array(await res.arrayBuffer())) : "";
    grounds.set(path, uri);
    return uri;
  } catch {
    return "";
  }
}

/** Everything for one image, and the fonts to hand the renderer. Never fails: each part has a plainer stand-in. */
export async function artFor(
  look: Look,
  shape: Ground,
  headline: string,
  strings: string[],
  assets: Fetcher | undefined,
  face = HEADLINE,
): Promise<{ art: Art; fonts: Uint8Array[] }> {
  const [text, ground, own] = await Promise.all([
    ogTextFor([headline, ...strings], assets),
    groundFor(look, shape, assets),
    face.path ? fontFor(headline, assets, face.path) : null,
  ]);
  return {
    art: { look, text, ground, headline: own ? face.family : SANS },
    fonts: [...SMALL_FONTS.map((font) => new Uint8Array(font)), ...text.fonts, ...(own ? [own] : [])],
  };
}
