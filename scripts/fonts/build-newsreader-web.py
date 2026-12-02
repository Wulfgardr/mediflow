import argparse
import io
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont


FONTS = Path(__file__).resolve().parents[2] / "app" / "fonts"
SOURCE = FONTS / "Newsreader-Variable.ttf"
LATIN = FONTS / "Newsreader-Variable-Latin.woff2"


def build():
    font = TTFont(SOURCE, recalcTimestamp=False)
    latin = subset.parse_unicodes(
        "U+0020-036F, U+1E00-1EFF, U+2000-209F, U+20AC, U+2122, U+2200-22FF, U+27E8-27E9, U+FB00-FB04"
    )
    options = subset.Options()
    options.layout_features = ["*"]
    options.name_IDs = ["*"]
    options.name_languages = ["*"]
    options.name_legacy = True
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=latin)
    subsetter.subset(font)
    font.flavor = "woff2"
    output = io.BytesIO()
    font.save(output)
    return output.getvalue()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build with fonttools==4.61.1 and brotli==1.2.0")
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    data = build()
    if args.verify:
        if LATIN.read_bytes() != data:
            raise SystemExit("Committed Newsreader Latin differs from the generated font")
    else:
        LATIN.write_bytes(data)
