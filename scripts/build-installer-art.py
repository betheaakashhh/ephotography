#!/usr/bin/env python3
"""
Builds the NSIS installer artwork for ePhotography Studio from build/icon.png.

  build/installerSidebar.bmp     164 x 314   welcome + finish pages
  build/uninstallerSidebar.bmp   164 x 314   uninstaller welcome + finish pages
  build/installerHeader.bmp      150 x  57   header band of the inner pages

NSIS needs 24-bit, uncompressed BMP files. Pillow writes exactly that for RGB images.
Dark neutral background, one muted emerald accent, no glow.

Usage:
  npm run installer:art
  python scripts/build-installer-art.py [--icon build/icon.png] [--out build] [--preview preview.png]

Exit codes: 0 ok, 2 icon missing/unreadable, 3 Pillow not installed.
"""
import argparse
import os
import sys

try:
    from PIL import Image, ImageDraw, ImageFilter, ImageFont
except ImportError:
    sys.stderr.write("Pillow is required:  pip install pillow\n")
    sys.exit(3)

# Palette (matches build/installer.nsh)
BG_TOP = (14, 19, 17)
BG_BOTTOM = (17, 24, 21)
HEADER_BG = (15, 20, 18)       # 0F1412 == MUI_BGCOLOR
LINE = (38, 48, 44)
EMERALD = (16, 185, 129)       # 10B981
EMERALD_MUTED = (70, 104, 92)  # uninstaller accent
TEXT = (230, 235, 232)
MUTED = (152, 165, 160)
DIM = (102, 114, 109)

BOLD_FONTS = [
    r"C:\Windows\Fonts\segoeuib.ttf",
    r"C:\Windows\Fonts\seguisb.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]
REGULAR_FONTS = [
    r"C:\Windows\Fonts\segoeui.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]


def load_font(candidates, size):
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                continue
    try:
        return ImageFont.load_default(size)
    except TypeError:  # very old Pillow
        return ImageFont.load_default()


def vertical_gradient(size, top, bottom):
    w, h = size
    img = Image.new("RGB", size, top)
    d = ImageDraw.Draw(img)
    for y in range(h):
        t = y / max(h - 1, 1)
        d.line([(0, y), (w, y)], fill=tuple(round(top[i] + (bottom[i] - top[i]) * t) for i in range(3)))
    return img


def load_icon(path, size):
    icon = Image.open(path).convert("RGBA")
    icon.thumbnail((size, size), Image.LANCZOS)
    return icon


def paste_with_shadow(base, icon, xy):
    """Soft, dark drop shadow (depth only, no glow) and the icon on top."""
    shadow = Image.new("RGBA", base.size, (0, 0, 0, 0))
    mask = icon.split()[3].point(lambda a: int(a * 0.5))
    shadow.paste(Image.new("RGBA", icon.size, (0, 0, 0, 255)), (xy[0], xy[1] + 4), mask)
    shadow = shadow.filter(ImageFilter.GaussianBlur(5))
    out = Image.alpha_composite(base.convert("RGBA"), shadow)
    out.alpha_composite(icon, xy)
    return out.convert("RGB")


def text_width(draw, text, font, spacing):
    return sum(draw.textlength(ch, font=font) for ch in text) + spacing * (len(text) - 1)


def draw_centered(draw, cx, y, text, font, fill, spacing=0.0):
    x = cx - text_width(draw, text, font, spacing) / 2
    for ch in text:
        draw.text((x, y), ch, font=font, fill=fill)
        x += draw.textlength(ch, font=font) + spacing


def make_sidebar(icon_path, accent):
    w, h = 164, 314
    img = vertical_gradient((w, h), BG_TOP, BG_BOTTOM)
    icon = load_icon(icon_path, 84)
    img = paste_with_shadow(img, icon, ((w - icon.width) // 2, 58))
    d = ImageDraw.Draw(img)

    d.rectangle([w // 2 - 14, 170, w // 2 + 13, 171], fill=accent)
    draw_centered(d, w // 2 - 1, 184, "ePhotography", load_font(BOLD_FONTS, 17), TEXT)
    draw_centered(d, w // 2 - 1, 208, "STUDIO", load_font(REGULAR_FONTS, 10), MUTED, spacing=3.0)

    small = load_font(REGULAR_FONTS, 10)
    draw_centered(d, w // 2 - 1, 268, "Offline passport", small, DIM)
    draw_centered(d, w // 2 - 1, 283, "photo studio", small, DIM)

    d.line([(w - 1, 0), (w - 1, h)], fill=LINE)  # separator against the page area
    return img


def make_header(icon_path):
    w, h = 150, 57
    img = Image.new("RGB", (w, h), HEADER_BG)
    icon = load_icon(icon_path, 34)
    img.paste(icon, (w - icon.width - 14, (h - icon.height) // 2), icon)
    return img


def save_bmp(img, path):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    img.convert("RGB").save(path, format="BMP")  # 24-bit, BI_RGB
    print("wrote", path, img.size)


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--icon", default=os.path.join(root, "build", "icon.png"))
    ap.add_argument("--out", default=os.path.join(root, "build"))
    ap.add_argument("--preview", help="optional PNG with all three images side by side")
    args = ap.parse_args()

    try:
        Image.open(args.icon).verify()
    except (OSError, FileNotFoundError) as exc:
        sys.stderr.write("Cannot read icon %s (%s)\n" % (args.icon, exc))
        sys.exit(2)

    sidebar = make_sidebar(args.icon, EMERALD)
    un_sidebar = make_sidebar(args.icon, EMERALD_MUTED)
    header = make_header(args.icon)

    save_bmp(sidebar, os.path.join(args.out, "installerSidebar.bmp"))
    save_bmp(un_sidebar, os.path.join(args.out, "uninstallerSidebar.bmp"))
    save_bmp(header, os.path.join(args.out, "installerHeader.bmp"))

    if args.preview:
        sheet = Image.new("RGB", (164 * 2 + 150 + 80, 314 + 40), (60, 64, 62))
        sheet.paste(sidebar, (20, 20))
        sheet.paste(un_sidebar, (20 + 164 + 20, 20))
        sheet.paste(header, (20 + 164 * 2 + 40, 20))
        sheet.save(args.preview)
        print("wrote", args.preview)


if __name__ == "__main__":
    main()
