"""Draws the app icons in static/icons. Run: python3 tools/make_icons.py"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).resolve().parent.parent / "static" / "icons"
TEAL, CREAM, SAGE = (30, 61, 66), (250, 247, 242), (214, 227, 216)
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf"

def icon(size: int, pad: float = 0.0) -> Image.Image:
    img = Image.new("RGB", (size, size), TEAL)
    d = ImageDraw.Draw(img)
    inner = size * (1 - pad)
    r = inner * 0.36
    cx = cy = size / 2
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=SAGE)
    font = ImageFont.truetype(FONT, int(inner * 0.46))
    d.text((cx, cy + inner * 0.01), "S", font=font, fill=TEAL, anchor="mm")
    return img

OUT.mkdir(parents=True, exist_ok=True)
icon(192).save(OUT / "icon-192.png")
icon(512).save(OUT / "icon-512.png")
icon(512, pad=0.2).save(OUT / "icon-maskable-512.png")
icon(180).save(OUT / "apple-touch-icon.png")
print("icons written to", OUT)
