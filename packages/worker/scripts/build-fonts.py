"""Builds the two typefaces the recap's images are set in, from open-licence sources.

  CCSong.ttf  Noto Serif SC Light, for the title and the figures
  CCBody.ttf  Noto Sans SC Regular, for everything else

Both hold the 7,946 characters of Fontsource's `chinese-simplified` files:
Latin, kana and everyday Chinese. They are only unpacked and renamed: each gets
a family of its own with a single face, so the renderer never has to choose
between weights. Licence: public/fonts/OFL.txt.

Run with: python3 -I scripts/build-fonts.py <sources dir> public/fonts
Needs fontTools and brotli. The sources, by the names they are read under:
  noto-serif-sc-300.woff2  @fontsource/noto-serif-sc  files/noto-serif-sc-chinese-simplified-300-normal.woff2
  noto-sans-sc-400.woff2   @fontsource/noto-sans-sc   files/noto-sans-sc-chinese-simplified-400-normal.woff2
"""
import os
import sys

from fontTools.ttLib import TTFont

SRC, OUT = sys.argv[1], sys.argv[2]

for source, family in (("noto-serif-sc-300", "CCSong"), ("noto-sans-sc-400", "CCBody")):
    font = TTFont(f"{SRC}/{source}.woff2")
    font.flavor = None
    for record in font["name"].names:
        if record.nameID in (1, 4, 6, 16):
            record.string = family
        elif record.nameID in (2, 17):
            record.string = "Regular"
    path = f"{OUT}/{family}.ttf"
    font.save(path)
    print(path, os.path.getsize(path) // 1024, "KB")
