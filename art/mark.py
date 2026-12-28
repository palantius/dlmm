"""The mark, from the one picture it comes from (art/mark.webp): cuts the sun out of its bone ground and writes every size
the site uses, plus the opening's pictures from the renders of art/opening.py.
python3 art/mark.py [slab.png word.png]     (needs Pillow and numpy; run from anywhere)"""
import os, sys
import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter
HERE = os.path.dirname(os.path.abspath(__file__)); WEB = os.path.join(HERE, '..', 'web')
BONE = (247, 242, 221)
src = Image.open(os.path.join(HERE, 'mark.webp')).convert('RGB'); a = np.asarray(src).astype(float); H, W, _ = a.shape; bg = np.array(BONE, float)

# ---- the cut: enamel is known by its green; everything inside the ring belongs to the sun; the shadow is its own layer
CX, CY, R = 620.74, 610.39, 338.9                       # the ring's outer edge, fitted on the picture
yy, xx = np.mgrid[0:H, 0:W]; d = np.hypot(xx - CX, yy - CY)
green = a[..., 1] - a[..., 0]; al = np.clip((green - 8) / 46, 0, 1); al = np.where(d < R - 3, 1.0, al)
closed = Image.fromarray(((d > R + 12) * al * 255).astype('uint8')).filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.MinFilter(5))
al = np.where(d > R + 12, np.maximum(al, np.asarray(closed) / 255.), al); al = np.where(d > 500, 0, al)
q = al[..., None]; edge = ((al > .02) & (al < .98))[..., None]
c = np.where(edge, np.clip((a - bg * (1 - q)) / np.maximum(q, .05), 0, 255), a)   # take the bone back out of the soft edges
solid = np.dstack([c, al * 255]).round().astype('uint8')
sh = np.clip(1 - a.mean(-1) / bg.mean(), 0, 1) * (1 - np.clip(green / 10, 0, 1)); sh = np.where(d < R - 3, 0, sh); sh[sh < .012] = 0
sh = np.asarray(Image.fromarray((np.clip(sh * 1.6, 0, 1) * 255).astype('uint8')).filter(ImageFilter.GaussianBlur(2)))
shade = np.dstack([np.full((H, W), 64), np.full((H, W), 58), np.full((H, W), 34), sh]).astype('uint8')
def layer(where, shadow=True):
    o = Image.new('RGBA', (W, H))
    for arr in ([shade] if shadow else []) + [solid]:
        x = arr.copy(); x[..., 3] = (x[..., 3] * where).astype('uint8'); o.alpha_composite(Image.fromarray(x))
    h = 496; return o.crop(tuple(int(round(v)) for v in (CX - h, CY - h, CX + h, CY + h)))
every = np.ones((H, W)); inner = np.clip((R + 22 - d) / 4, 0, 1)
sun, lit, disc, rays = layer(every, False), layer(every), layer(inner), layer(1 - inner)
fit = lambda im, n: im.resize((n, n), Image.LANCZOS)
def save(im, path, **k):
    p = os.path.join(WEB, path); os.makedirs(os.path.dirname(p), exist_ok=True); im.save(p, **k); print(path, im.size, os.path.getsize(p))

# ---- small sizes: 24 rays turn to mush under 24 px, so the smallest icon has 12, thicker, in the same greens
def small(n):
    k = 16; s = n * k; o = Image.new('RGBA', (s, s)); dr = ImageDraw.Draw(o); m = s / 2
    for i in range(12):
        ray = Image.new('RGBA', (s, s)); w = s * .047; ImageDraw.Draw(ray).rounded_rectangle((m - w, s * .005, m + w, s * .135), w * .5, fill=(24, 140, 68, 255)); o.alpha_composite(ray.rotate(30 * i, Image.BICUBIC))
    dr.ellipse((m - s * .345,) * 2 + (m + s * .345,) * 2, fill=(20, 134, 63, 255)); dr.ellipse((m - s * .215,) * 2 + (m + s * .215,) * 2, fill=(247, 243, 224, 255)); return o.resize((n, n), Image.LANCZOS)

if len(sys.argv) < 2 or sys.argv[1] != '--opening-only':
    for n in (96, 256): save(fit(sun, n), f'brand/sun-{n}.webp', quality=92, method=6)
    save(fit(lit, 512), 'brand/sun-512.png', optimize=True); save(fit(lit, 640), 'brand/sun-hero.webp', quality=90, method=6)
    save(fit(sun, 32), 'favicon-32.png', optimize=True)
    fit(sun, 48).save(os.path.join(WEB, 'favicon.ico'), sizes=[(16, 16), (32, 32), (48, 48)], append_images=[small(16), fit(sun, 32)])
    # on phones the icon is the picture itself, bone ground and all
    def tile(n, room):
        t = Image.new('RGB', (1254, 1254), BONE); k = round(992 * room); s = fit(lit, k); t.paste(s, ((1254 - k) // 2,) * 2, s); return t.resize((n, n), Image.LANCZOS)
    save(tile(180, 1.12), 'apple-touch-icon.png', optimize=True); save(tile(192, 1.10), 'icon-192.png', optimize=True); save(tile(512, 1.10), 'icon-512.png', optimize=True); save(tile(512, .92), 'icon-maskable-512.png', optimize=True)

args = [x for x in sys.argv[1:] if not x.startswith('--')]
if args:
    slab = Image.open(args[0]).convert('RGB'); word = Image.open(args[1]).convert('RGBA')
    for n in (760, 1400): save(slab.resize((n, round(n * slab.height / slab.width)), Image.LANCZOS), f'img/open/slab-{n}.webp', quality=84, method=6)
    for n in (520, 992): save(fit(disc, n), f'img/open/disc-{n}.webp', quality=88, method=6); save(fit(rays, n), f'img/open/rays-{n}.webp', quality=88, method=6)
    # the letters: pulled to the ring's green, lighter where its light comes from, with the picture's soft shadow under them
    x = np.asarray(word).astype(float); hh, ww = x.shape[:2]; g = np.linspace(1.16, .90, hh)[:, None]
    lum = x[..., :3].mean(-1); wet = np.clip((lum - 150) / 90, 0, 1)[..., None]
    y = np.dstack([x[..., 0] * .58, x[..., 1] * 1.04, x[..., 2] * .92]) * g[..., None]; y = y * (1 - wet) + x[..., :3] * wet
    word = Image.fromarray(np.dstack([np.clip(y, 0, 255), x[..., 3]]).astype('uint8'))
    al_ = word.getchannel('A'); s = ImageChops.offset(al_, 7, 11).filter(ImageFilter.GaussianBlur(9)).point(lambda v: int(v * .42))
    o = Image.new('RGBA', word.size, (92, 80, 40, 0)); o.putalpha(s); o.alpha_composite(word)
    for n in (900, 1800): save(o.resize((n, round(n * o.height / o.width)), Image.LANCZOS), f'img/open/word-{n}.webp', quality=88, method=6)
    # where each letter stands, as parts of the picture's width (web/js/boot.js raises them one by one)
    col = np.asarray(al_).max(0) > 40; run = np.flatnonzero(np.diff(np.r_[0, col.astype(int), 0])); print('letters', [(round(p / ww, 4), round(q / ww, 4)) for p, q in zip(run[::2], run[1::2])])
