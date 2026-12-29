import math
import os
from PIL import Image, ImageDraw, ImageFilter

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "public", "icons")
os.makedirs(OUT_DIR, exist_ok=True)


def lerp(a, b, t):
    return int(a + (b - a) * t)


def render_icon(size, maskable=False):
    scale = 4
    S = size * scale
    img = Image.new("RGBA", (S, S), (11, 15, 25, 255))

    # Background radial glow (Indigo + Cyan subtle ambient depth)
    bg_layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    px = bg_layer.load()
    # Use a low-res gradient upscaled smoothly for speed & silky quality
    G = 128
    grad = Image.new("RGBA", (G, G), (11, 15, 25, 255))
    gpx = grad.load()
    for y in range(G):
        for x in range(G):
            nx = x / (G - 1)
            ny = y / (G - 1)
            # Top-left cyan orb
            d1 = math.hypot(nx - 0.25, ny - 0.22)
            a1 = max(0.0, 1.0 - d1 / 0.65) ** 2.1
            # Bottom-right indigo/violet orb
            d2 = math.hypot(nx - 0.78, ny - 0.78)
            a2 = max(0.0, 1.0 - d2 / 0.72) ** 2.0
            r = 11 + int(a1 * 6 + a2 * 79)
            g = 15 + int(a1 * 120 + a2 * 45)
            b = 25 + int(a1 * 145 + a2 * 155)
            gpx[x, y] = (min(255, r), min(255, g), min(255, b), 255)
    grad = grad.resize((S, S), Image.BICUBIC)
    img.paste(grad, (0, 0))

    cx = S / 2
    cy = S / 2
    # Scale inner artwork down slightly for maskable safe-zone (center 80%)
    art_scale = 0.78 if maskable else 0.94

    # Soft center bloom
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gr = S * 0.26 * art_scale
    gd.ellipse((cx - gr, cy - gr, cx + gr, cy + gr), fill=(6, 182, 212, 95))
    gd.ellipse((cx - gr * 0.6, cy - gr * 0.6, cx + gr * 0.6, cy + gr * 0.6), fill=(139, 92, 246, 110))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=S * 0.08))
    img = Image.alpha_composite(img, glow)

    # Radar arcs with cyan -> violet gradient
    arc_layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ad = ImageDraw.Draw(arc_layer)

    ring_specs = [
        (0.37 * art_scale, 0.022 * art_scale, 130, 50, 200),
        (0.255 * art_scale, 0.028 * art_scale, 195, 25, 240),
        (0.145 * art_scale, 0.032 * art_scale, 235, 0, 260),
    ]

    for radius_f, width_f, alpha, gap_deg, sweep_deg in ring_specs:
        r = S * radius_f
        w = max(2, int(S * width_f))
        bbox = (cx - r, cy - r, cx + r, cy + r)
        # PIL draws arc strokes inward from bbox, so stroke centerline is r - w/2
        r_mid = r - w * 0.5
        steps = 64
        start_base = -130
        for i in range(steps):
            t0 = i / steps
            t1 = (i + 1) / steps
            a0 = start_base + t0 * sweep_deg
            a1 = start_base + t1 * sweep_deg + 1.2
            col = (
                lerp(6, 139, t0),
                lerp(182, 92, t0),
                lerp(212, 246, t0),
                alpha,
            )
            ad.arc(bbox, start=a0, end=a1, fill=col, width=w)
            if i == 0 or i == steps - 1:
                ang = math.radians(a0 if i == 0 else start_base + sweep_deg)
                ex = cx + r_mid * math.cos(ang)
                ey = cy + r_mid * math.sin(ang)
                cr = max(1.0, (w - 1) * 0.5)
                ad.ellipse((ex - cr, ey - cr, ex + cr, ey + cr), fill=col)

    # Diagonal subtle signal beam up-right ending cleanly at outer arc midpoint
    beam_r = S * 0.37 * art_scale - max(2, int(S * 0.022 * art_scale)) * 0.5
    bx = cx + beam_r * math.cos(math.radians(-42))
    by = cy + beam_r * math.sin(math.radians(-42))
    ad.line([(cx, cy), (bx, by)], fill=(56, 189, 248, 220), width=max(2, int(S * 0.022 * art_scale)))
    # Orbiting peer dot
    pr = S * 0.042 * art_scale
    ad.ellipse((bx - pr * 1.6, by - pr * 1.6, bx + pr * 1.6, by + pr * 1.6), fill=(6, 182, 212, 75))
    ad.ellipse((bx - pr, by - pr, bx + pr, by + pr), fill=(248, 250, 252, 255))

    # Central node core
    cr = S * 0.068 * art_scale
    ad.ellipse((cx - cr * 1.45, cy - cr * 1.45, cx + cr * 1.45, cy + cr * 1.45), fill=(6, 182, 212, 70))
    ad.ellipse((cx - cr, cy - cr, cx + cr, cy + cr), fill=(248, 250, 252, 255))
    inner_r = cr * 0.5
    ad.ellipse((cx - inner_r, cy - inner_r, cx + inner_r, cy + inner_r), fill=(6, 182, 212, 255))

    img = Image.alpha_composite(img, arc_layer)

    # Subtle outer rounded mask for standard (non-maskable) icons
    if not maskable:
        mask = Image.new("L", (S, S), 0)
        md = ImageDraw.Draw(mask)
        md.rounded_rectangle((0, 0, S, S), radius=int(S * 0.225), fill=255)
        out = Image.new("RGBA", (S, S), (0, 0, 0, 0))
        out.paste(img, (0, 0), mask)
        img = out

    return img.resize((size, size), Image.LANCZOS)


render_icon(512, maskable=False).save(os.path.join(OUT_DIR, "icon-512.png"))
render_icon(192, maskable=False).save(os.path.join(OUT_DIR, "icon-192.png"))
render_icon(512, maskable=True).save(os.path.join(OUT_DIR, "maskable-512.png"))
render_icon(180, maskable=True).save(os.path.join(OUT_DIR, "apple-touch-icon-180.png"))
render_icon(32, maskable=False).save(os.path.join(OUT_DIR, "favicon-32.png"))
print("Generated AirBeam PWA icons in", OUT_DIR)
