"""Builds the typeface the small text of the recap's images is set in, from an open-licence source.

  CCBody.ttf  Noto Sans SC Regular

It holds the 7,946 characters of Fontsource's `chinese-simplified` file: Latin,
kana and everyday Chinese. It is only unpacked and renamed: it gets a family of
its own with a single face, so the renderer never has to choose between
weights, and never takes the bold Chinese font for small text. Headlines are in
Inter Bold and NotoSansSC-Bold-subset.otf, which were here already.
Licence: public/fonts/OFL.txt.

Run with: python3 -I scripts/build-fonts.py <sources dir> public/fonts
Needs fontTools and brotli. The source, by the name it is read under:
  noto-sans-sc-400.woff2   @fontsource/noto-sans-sc   files/noto-sans-sc-chinese-simplified-400-normal.woff2
"""
import os
import sys

from fontTools.ttLib import TTFont

SRC, OUT = sys.argv[1], sys.argv[2]

for source, family in (("noto-sans-sc-400", "CCBody"),):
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
