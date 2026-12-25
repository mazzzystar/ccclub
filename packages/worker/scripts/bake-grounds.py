"""Bakes the ground of the recap's images for every look in src/recap-looks.json.

Shading and film grain cost the Worker seconds when they are SVG gradients and
filters, so they are painted here once. Half size on purpose: the Worker scales
the picture up in hard pixels, which keeps the file small and the grain coarse
enough to survive being sent around.

Run with: python3 scripts/bake-grounds.py public/recap
Needs numpy and Pillow. A look without a baked ground is drawn on its flat colour.
Raise DRAWING in src/recap.ts afterwards, or cached images keep the old ground.
"""
import json
import os
import sys

import numpy as np
from PIL import Image

LOOKS = os.path.join(os.path.dirname(__file__), "..", "src", "recap-looks.json")
SHAPES = {"ground": (1080, 1440), "wide": (1200, 630)}
SCALE = 0.5
GRAIN = 0.35
SHADE = 0.12


def rgb(colour):
    return np.array([int(colour[i:i + 2], 16) for i in (1, 3, 5)], dtype=np.float32) / 255


def ground(base, width, height, seed):
    """One colour, a little darker towards the foot, under grain."""
    fall = np.linspace(0, 1, height, dtype=np.float32)[:, None, None] ** 2
    image = np.broadcast_to(rgb(base), (height, width, 3)) * (1 - SHADE * fall)
    noise = np.random.default_rng(seed).normal(0.5, 0.22, (height, width, 1)).clip(0, 1).astype(np.float32)
    lit = np.where(image < 0.5, 2 * image * noise, 1 - 2 * (1 - image) * (1 - noise))
    image = image + (lit - image) * GRAIN
    return Image.fromarray((image.clip(0, 1) * 255 + 0.5).astype(np.uint8), "RGB")


if __name__ == "__main__":
    out = sys.argv[1]
    os.makedirs(out, exist_ok=True)
    for i, look in enumerate(json.load(open(LOOKS))):
        for shape, (width, height) in SHAPES.items():
            path = os.path.join(out, f"{shape}-{look['key']}.jpg")
            ground(look["base"], int(width * SCALE), int(height * SCALE), i).save(path, quality=88, subsampling=0, optimize=True)
            print(path, os.path.getsize(path) // 1024, "KB")
