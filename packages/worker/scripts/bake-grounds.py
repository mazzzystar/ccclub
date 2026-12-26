"""Bakes the ground of the recap's images for every look in src/recap-looks.json:
the page's own near-black, as a sheet of frosted glass. It is flat, light
catches two of its corners, and it has grain all over.

The light is almost white, with a little of the look's colour in it. As SVG
gradients and filters this would cost the Worker many seconds, so it is painted
here once, at half size: the Worker scales it up in whole pixels, which also
makes the grain coarse enough to read as frost rather than noise.

Run with: python3 scripts/bake-grounds.py public/recap [grain]
Needs numpy and Pillow. A look without a baked ground is drawn on the flat dark.
Raise DRAWING in src/recap.ts afterwards, or cached images keep the old ground.
More grain makes the finished PNG heavier: check a poster's size after changing it.
"""
import json
import os
import sys

import numpy as np
from PIL import Image

LOOKS = os.path.join(os.path.dirname(__file__), "..", "src", "recap-looks.json")
SCALE = 0.5
GRAIN = 0.042
# The page's ground and text colours; recap-drawing.ts has the same two.
BASE = "#1a1816"
PAPER = "#f1ede7"
# How much of the look's colour is in the light.
TINT = 0.3

# Each light: centre, radii, strength and falloff, in shares of the picture.
# One spills in over the top right corner, a fainter one over the bottom left.
POSTER_LIGHTS = [
    (1.10, -0.06, 0.50, 0.25, 0.46, 2.6),
    (-0.14, 1.07, 0.46, 0.17, 0.22, 2.6),
]
WIDE_LIGHTS = [
    (1.08, -0.12, 0.38, 0.52, 0.44, 2.6),
    (-0.10, 1.14, 0.30, 0.36, 0.20, 2.6),
]
# File name, size, lights, and where its grain's random numbers start.
SHAPES = [("night", (1080, 1440), POSTER_LIGHTS, 11), ("night-wide", (1200, 630), WIDE_LIGHTS, 31)]


def rgb(colour):
    return np.array([int(colour[i:i + 2], 16) for i in (1, 3, 5)], dtype=np.float32) / 255


def blob(w, h, cx, cy, rx, ry, power):
    """A soft light: 1 at its centre, falling off like a bell."""
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    d2 = ((x / w - cx) / rx) ** 2 + ((y / h - cy) / ry) ** 2
    return np.exp(-d2 ** (power / 2))


def ground(look, w, h, lights, grain, seed):
    img = np.broadcast_to(rgb(BASE), (h, w, 3)).copy()
    light = rgb(PAPER) * (1 - TINT) + rgb(look["tint"]) * TINT
    for cx, cy, rx, ry, strength, power in lights:
        # Light adds the way light does (screen), so it glows instead of sitting on top like paint.
        img = 1 - (1 - img) * (1 - light[None, None, :] * (blob(w, h, cx, cy, rx, ry, power) * strength)[..., None])
    # The same grain on all three channels, so it stays grey; a little more of it where there is light.
    n = np.random.default_rng(seed).normal(0, 1, (h, w)).astype(np.float32)[..., None]
    img = img + n * grain * (0.5 + 1.6 * img)
    return Image.fromarray((np.clip(img, 0, 1) * 255 + 0.5).astype(np.uint8), "RGB")


if __name__ == "__main__":
    out = sys.argv[1]
    grain = float(sys.argv[2]) if len(sys.argv) > 2 else GRAIN
    os.makedirs(out, exist_ok=True)
    for i, look in enumerate(json.load(open(LOOKS))):
        for name, (w, h), lights, seed in SHAPES:
            path = os.path.join(out, f"{name}-{look['key']}.jpg")
            ground(look, int(w * SCALE), int(h * SCALE), lights, grain, seed + i).save(path, quality=90, subsampling=0, optimize=True)
            print(path, os.path.getsize(path) // 1024, "KB")
