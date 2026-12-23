"""从正式档图标派生 Dev 档图标：底部加 DEV 色带，便于一眼区分两档。
可复现：每次从仓库正式图标重新生成，不手工改二进制。
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ICONS = Path(__file__).resolve().parents[1] / "src-tauri" / "icons"
BAND = (11, 92, 222, 255)  # 蓝色 DEV 带
WHITE = (255, 255, 255, 255)


def dev_band(image: Image.Image) -> Image.Image:
    im = image.convert("RGBA")
    w, h = im.size
    bh = max(10, round(h * 0.20))
    band = Image.new("RGBA", (w, bh), BAND)
    draw = ImageDraw.Draw(band)
    text = "DEV"
    try:
        font = ImageFont.truetype("arialbd.ttf", max(9, int(bh * 0.72)))
    except OSError:
        font = ImageFont.load_default()
    box = draw.textbbox((0, 0), text, font=font)
    tw, th = box[2] - box[0], box[3] - box[1]
    draw.text(((w - tw) / 2, (bh - th) / 2 - box[1]), text, fill=WHITE, font=font)
    im.alpha_composite(band, (0, h - bh))
    return im


def main():
    for name in ("icon.png", "128x128.png", "128x128@2x.png", "32x32.png"):
        src = ICONS / name
        if not src.exists():
            continue
        out = ICONS / (src.stem + "-dev" + src.suffix)
        dev_band(Image.open(src)).save(out)
        print(f"wrote {out.name}")

    ico = Image.open(ICONS / "icon.png")
    sizes = [s for s in (16, 32, 48, 64, 128, 256) if s <= ico.width]
    frames = [dev_band(ico.resize((s, s), Image.LANCZOS)).convert("RGBA") for s in sizes]
    frames[0].save(ICONS / "icon-dev.ico", format="ICO", sizes=[(s, s) for s in sizes],
                   append_images=frames[1:])
    print("wrote icon-dev.ico")


if __name__ == "__main__":
    main()
