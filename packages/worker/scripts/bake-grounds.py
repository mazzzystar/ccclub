"""Bakes the ground of the recap's images for every look in src/recap-looks.json:
a dark field with soft light in one family of hue.

Light is added the way light adds (screen), so it glows instead of sitting on
top like paint. A little grain keeps the dark gradient from banding; more of it
makes the finished PNG heavier. As SVG gradients and filters this would cost the
Worker many seconds, so it is painted here once, at half size: the Worker scales
it up in whole pixels.

Run with: python3 scripts/bake-grounds.py public/recap [grain]
Needs numpy and Pillow. A look without a baked ground is drawn on its flat dark.
Raise DRAWING in src/recap.ts afterwards, or cached images keep the old ground.
"""
import json
import os
import sys

import numpy as np
from PIL import Image

LOOKS = os.path.join(os.path.dirname(__file__), "..", "src", "recap-looks.json")
SCALE = 0.5
GRAIN = 0.016

# Each light: its colour, then centre, radii, strength and falloff, in shares of
# the picture. Behind the ring first, then fainter ones towards the edges.
POSTER_LIGHTS = [
    ("glowB", (0.50, 0.33, 0.66, 0.38, 0.50, 2.0)),
    ("glowA", (0.50, 0.31, 0.36, 0.215, 0.62, 2.0)),
    ("glowB", (0.06, 0.62, 0.40, 0.22, 0.22, 2.0)),
    ("glowB", (0.98, 0.10, 0.36, 0.20, 0.20, 2.0)),
    ("glowB", (0.50, 1.08, 0.85, 0.16, 0.26, 2.0)),
]
WIDE_LIGHTS = [
    ("glowB", (0.26, 0.50, 0.44, 0.80, 0.50, 2.0)),
    ("glowA", (0.26, 0.48, 0.24, 0.46, 0.62, 2.0)),
    ("glowB", (0.98, 0.04, 0.40, 0.50, 0.20, 2.0)),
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


def screen(img, colour, alpha):
    light = colour[None, None, :] * alpha[..., None]
    return 1 - (1 - img) * (1 - light)


def ground(look, w, h, lights, grain, seed):
    y = np.linspace(0, 1, h, dtype=np.float32)[:, None, None]
    img = rgb(look["night"][0]) * (1 - y) + rgb(look["night"][1]) * y
    img = np.broadcast_to(img, (h, w, 3)).copy()
    for colour, (cx, cy, rx, ry, strength, power) in lights:
        img = screen(img, rgb(look[colour]), blob(w, h, cx, cy, rx, ry, power) * strength)
    # The corners fall away.
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    edge = np.clip((((xx / w - 0.5) / 0.75) ** 2 + ((yy / h - 0.5) / 0.75) ** 2), 0, 1) ** 1.6
    img = img * (1 - 0.42 * edge[..., None])
    n = np.random.default_rng(seed).normal(0, 1, (h, w)).astype(np.float32)[..., None]
    img = img + n * grain * (0.35 + img)  # a touch more grain where there is light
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
