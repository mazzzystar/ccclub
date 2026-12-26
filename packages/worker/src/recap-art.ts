// Fetches what the recap's images are drawn with: fonts and the baked ground.
import type { Fetcher } from "@cloudflare/workers-types";
import { CJK_FONT_PATH, ogTextIn } from "./og-cjk.js";
import type { Art } from "./recap-drawing.js";
import type { Look } from "./recap-poster.js";

/**
 * The Chinese faces recap-drawing.ts needs: the bold one for headlines and
 * figures, then the regular one for everything small (scripts/build-fonts.py
 * makes it). The order is part of the drawing: for a character the headline's
 * own font lacks, the renderer takes the first of these that has it.
 */
export const FACE_PATHS = [CJK_FONT_PATH, "/fonts/CCBody.ttf"];

/** The same light at two shapes, one file for each look. */
export type Ground = "night" | "night-wide";

/** Grounds already fetched, as data URIs, for as long as the isolate lives. "" for a look that has none. */
const grounds = new Map<string, string>();

function dataUri(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/jpeg;base64,${btoa(binary)}`;
}

/** Where a look's baked ground is served from. */
export function groundPath(look: Look, shape: Ground): string {
  return `/recap/${shape}-${look.key}.jpg`;
}

/** A look's baked ground, or "" when it cannot be had: the drawing then stands on the flat dark. */
export async function groundFor(look: Look, shape: Ground, assets: Fetcher | undefined): Promise<string> {
  if (!assets) return "";
  const path = groundPath(look, shape);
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

/** Everything for one image that shows these strings. Never fails: each part has a plainer stand-in. */
export async function artFor(look: Look, shape: Ground, strings: string[], assets: Fetcher | undefined): Promise<Art> {
  const [text, ground] = await Promise.all([ogTextIn(FACE_PATHS, strings, assets), groundFor(look, shape, assets)]);
  return { look, text, ground };
}
