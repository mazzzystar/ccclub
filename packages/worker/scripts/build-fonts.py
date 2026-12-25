"""Builds the small Latin fonts the recap's images use, from open-licence sources.

  CCDisplay.ttf      Inter, the display cut at weight 800
  CCSerifItalic.ttf  Instrument Serif Italic

Each gets a family name of its own with a single plain face, so the renderer
never has to choose between faces. Licences: src/fonts/OFL.txt.

Run with: python3 -I scripts/build-fonts.py <sources dir> src/fonts
Needs fontTools. The sources, by the names they are read under:
  Inter-var.ttf               google/fonts  ofl/inter/Inter[opsz,wght].ttf
  InstrumentSerif-Italic.ttf  google/fonts  ofl/instrumentserif/InstrumentSerif-Italic.ttf
"""
import os
import sys

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

SRC, OUT = sys.argv[1], sys.argv[2]

LATIN = [*range(0x20, 0x7F), *range(0xA0, 0x100), 0x2013, 0x2014, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2026, 0x2192]


def rename(font, family, weight):
    for record in font["name"].names:
        if record.nameID in (1, 4, 16):
            record.string = family
        elif record.nameID in (2, 17):
            record.string = "Regular"
        elif record.nameID == 6:
            record.string = family
    font["OS/2"].usWeightClass = weight
    font["OS/2"].fsSelection = (font["OS/2"].fsSelection & ~0b100001) | 0b1000000
    font["head"].macStyle = 0


def cut(font, characters, path, features):
    options = subset.Options()
    options.layout_features = features
    options.name_IDs = ["*"]
    options.notdef_outline = True
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=characters)
    subsetter.subset(font)
    font.save(path)
    print(path, os.path.getsize(path) // 1024, "KB")


display = instancer.instantiateVariableFont(TTFont(f"{SRC}/Inter-var.ttf"), {"opsz": 32, "wght": 800})
rename(display, "CCDisplay", 800)
cut(display, LATIN, f"{OUT}/CCDisplay.ttf", ["kern", "liga", "tnum", "case"])

serif = TTFont(f"{SRC}/InstrumentSerif-Italic.ttf")
rename(serif, "CCSerifItalic", 400)
cut(serif, LATIN, f"{OUT}/CCSerifItalic.ttf", ["kern", "liga"])
