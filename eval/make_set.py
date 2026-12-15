"""生成合成评测集：用公开版权图片模拟"商家发货存档 + 买家售后图"，评测存档比对的检出、定位与误报。

用法：python3 eval/make_set.py [随机种子]   （需要 numpy、Pillow、scikit-image）
输出：eval/out/ 下的图片和 manifest.json（不入库，随时可重新生成）

底图：scikit-image 自带示例图（coffee、chelsea、camera 为 CC0；astronaut、rocket、coins 为公有领域；
stereo_motorcycle 为 Middlebury 立体视觉数据集，仅用于本地测试，不随项目分发）。
"""
import json, math, pathlib, random, sys
import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageOps
from skimage import data

OUT = pathlib.Path(__file__).parent / 'out'
OUT.mkdir(parents=True, exist_ok=True)

def rgb(a):
    return Image.fromarray(a).convert('RGB')

moto_l, moto_r, _ = data.stereo_motorcycle()
SCENES = {
    'coffee': rgb(data.coffee()), 'chelsea': rgb(data.chelsea()), 'astronaut': rgb(data.astronaut()),
    'rocket': rgb(data.rocket()), 'coins': rgb(data.coins()), 'camera': rgb(data.camera()), 'motorcycle': rgb(moto_l),
}

# ———— 篡改方式：返回 (篡改后的图, 改动区域掩码) ————
def crack(img, mask, rng):
    W, H = img.size
    layer = Image.new('RGBA', img.size, (0, 0, 0, 0)); d = ImageDraw.Draw(layer); md = ImageDraw.Draw(mask)
    L = rng.uniform(0.18, 0.3) * min(W, H); steps = 12; step = L / steps
    x, y = rng.uniform(0.3, 0.7) * W, rng.uniform(0.3, 0.7) * H; ang = rng.uniform(0, 2 * math.pi); width = rng.choice([2, 3])
    pts = [(x, y)]
    for _ in range(steps):
        ang += rng.uniform(-0.5, 0.5); x += step * math.cos(ang); y += step * math.sin(ang); pts.append((x, y))
    d.line([(px + 1, py + 1) for px, py in pts], fill=(255, 240, 230, 120), width=width + 1)
    d.line(pts, fill=(40, 20, 15, 235), width=width)
    md.line(pts, fill=255, width=width + 8)
    for i in range(2, len(pts) - 2, 4):
        bx, by = pts[i]; a = ang + rng.choice([-1, 1]) * rng.uniform(0.6, 1.2); br = [(bx, by)]
        for _ in range(4):
            a += rng.uniform(-0.4, 0.4); bx += 5 * math.cos(a); by += 5 * math.sin(a); br.append((bx, by))
        d.line(br, fill=(40, 20, 15, 200), width=1); md.line(br, fill=255, width=8)
    layer = layer.filter(ImageFilter.GaussianBlur(0.6))
    out = img.copy(); out.paste(layer, (0, 0), layer)
    return out

def blob_poly(cx, cy, r, rng, n=16):
    return [(cx + r * rng.uniform(0.6, 1.2) * math.cos(2 * math.pi * k / n), cy + r * rng.uniform(0.6, 1.2) * math.sin(2 * math.pi * k / n)) for k in range(n)]

def stain(img, mask, rng):
    """霉斑 / 污渍：不规则色块，带噪声纹理"""
    W, H = img.size; r = rng.uniform(0.05, 0.08) * min(W, H)
    cx, cy = rng.uniform(0.3, 0.7) * W, rng.uniform(0.3, 0.7) * H
    a = Image.new('L', img.size, 0); poly = blob_poly(cx, cy, r, rng)
    ImageDraw.Draw(a).polygon(poly, fill=170); ImageDraw.Draw(mask).polygon(poly, fill=255)
    noise = Image.fromarray((np.random.default_rng(rng.randrange(1 << 30)).random((H, W)) * 255).astype('uint8')).filter(ImageFilter.GaussianBlur(2))
    a = Image.fromarray((np.asarray(a, float) * (0.5 + np.asarray(noise, float) / 255)).clip(0, 255).astype('uint8')).filter(ImageFilter.GaussianBlur(1.5))
    color = rng.choice([(92, 74, 34), (70, 88, 44), (60, 52, 46)])
    out = img.copy(); out.paste(Image.new('RGB', img.size, color), (0, 0), a)
    return out

def patch(img, mask, rng):
    """局部挪移：把图中另一处的内容羽化后覆盖过来（模拟 AI 抹除或替换局部）"""
    W, H = img.size; s = int(rng.uniform(0.1, 0.14) * min(W, H))
    while True:
        sx, sy = rng.randint(0, W - s), rng.randint(0, H - s)
        dx, dy = rng.randint(int(0.2 * W), int(0.8 * W) - s), rng.randint(int(0.2 * H), int(0.8 * H) - s)
        if abs(sx - dx) > s or abs(sy - dy) > s: break
    m = Image.new('L', (s, s), 0); ImageDraw.Draw(m).ellipse((s * 0.08, s * 0.08, s * 0.92, s * 0.92), fill=255)
    m = m.filter(ImageFilter.GaussianBlur(s / 14))
    out = img.copy(); out.paste(img.crop((sx, sy, sx + s, sy + s)), (dx, dy), m)
    ImageDraw.Draw(mask).ellipse((dx + s * 0.08, dy + s * 0.08, dx + s * 0.92, dy + s * 0.92), fill=255)
    return out

def regen(img, mask, rng):
    """模拟 AI 局部重绘：区域内细节被平滑、重新加噪并轻微偏色"""
    W, H = img.size; s = rng.uniform(0.1, 0.15) * min(W, H)
    cx, cy = rng.uniform(0.3, 0.7) * W, rng.uniform(0.3, 0.7) * H
    box = (cx - s, cy - s * 0.8, cx + s, cy + s * 0.8)
    m = Image.new('L', img.size, 0); ImageDraw.Draw(m).ellipse(box, fill=255); ImageDraw.Draw(mask).ellipse(box, fill=255)
    m = m.filter(ImageFilter.GaussianBlur(s / 10))
    g = np.random.default_rng(rng.randrange(1 << 30))
    soft = np.asarray(img.filter(ImageFilter.GaussianBlur(s / 5)), float)
    soft = soft * np.array([1.06, 0.98, 0.94]) + g.normal(0, 5, soft.shape)
    out = img.copy(); out.paste(Image.fromarray(soft.clip(0, 255).astype('uint8')), (0, 0), m)
    return out

TAMPERS = {'crack': crack, 'stain': stain, 'patch': patch, 'regen': regen}

# ———— 买家侧的常见处理（图片和掩码做同样的几何变换） ————
def crop(img, mask, f, rng):
    W, H = img.size
    l, t, r, b = (int(rng.uniform(0, f) * W), int(rng.uniform(0, f) * H), int(rng.uniform(0, f) * W), int(rng.uniform(0, f) * H))
    box = (l, t, W - r, H - b)
    return img.crop(box), mask.crop(box)

def resize(img, mask, k):
    sz = (round(img.width * k), round(img.height * k))
    return img.resize(sz, Image.LANCZOS), mask.resize(sz, Image.NEAREST)

def post(img, mask, cond, rng):
    fmt, q = 'jpg', 90
    if cond == 'q75': q = 75
    elif cond == 'resize': img, mask = resize(img, mask, 0.6); q = 85
    elif cond == 'crop': img, mask = crop(img, mask, 0.12, rng); q = 85
    elif cond == 'color':
        img = ImageEnhance.Contrast(ImageEnhance.Brightness(ImageEnhance.Color(img).enhance(1.15)).enhance(1.08)).enhance(1.1); q = 85
    elif cond == 'combo': img, mask = crop(img, mask, 0.08, rng); img, mask = resize(img, mask, 0.75); q = 70
    elif cond == 'screenshot':   # 截图：缩小后上下加界面条，存为 PNG
        img, mask = resize(img, mask, 0.8); W, H = img.size; top, bot = int(H * 0.12), int(H * 0.1)
        c = Image.new('RGB', (W, H + top + bot), (246, 246, 246)); ImageDraw.Draw(c).rectangle((0, 0, W, top), fill=(255, 255, 255))
        c.paste(img, (0, top)); m = Image.new('L', c.size, 0); m.paste(mask, (0, top)); img, mask = c, m; fmt = 'png'
    elif cond == 'mirror': img, mask = ImageOps.mirror(img), ImageOps.mirror(mask)
    elif cond == 'rotate':
        a = rng.choice([-4, 4]); img = img.rotate(a, Image.BICUBIC); mask = mask.rotate(a, Image.NEAREST)
        W, H = img.size; box = (int(W * .06), int(H * .06), int(W * .94), int(H * .94)); img, mask = img.crop(box), mask.crop(box)
    elif cond == 'persp':
        W, H = img.size; e = 0.05
        quad = (rng.uniform(0, e) * W, rng.uniform(0, e) * H, rng.uniform(0, e) * W, H - rng.uniform(0, e) * H,
                W - rng.uniform(0, e) * W, H - rng.uniform(0, e) * H, W - rng.uniform(0, e) * W, rng.uniform(0, e) * H)
        img = img.transform((W, H), Image.QUAD, quad, Image.BICUBIC); mask = mask.transform((W, H), Image.QUAD, quad, Image.NEAREST)
    return img, mask, fmt, q

NORMAL = ['q90', 'q75', 'resize', 'crop', 'color', 'combo']
HARD = ['screenshot', 'mirror', 'rotate', 'persp']

def bbox(mask):
    b = mask.getbbox()
    if not b: return None
    W, H = mask.size
    return [b[0] / W, b[1] / H, (b[2] - b[0]) / W, (b[3] - b[1]) / H]

def save(img, name, fmt, q):
    p = OUT / f'{name}.{fmt}'
    if fmt == 'jpg': img.save(p, quality=q)
    else: img.save(p)
    return p.name

items = []
SEED = int(sys.argv[1]) if len(sys.argv) > 1 else 20261215
rng = random.Random(SEED)
n = 0
for scene, base in SCENES.items():
    arch = save(base, f'archive_{scene}', 'jpg', 92)          # 商家发货存档：手机直出 JPEG
    archive = Image.open(OUT / arch).convert('RGB')
    blank = Image.new('L', archive.size, 0)
    for tname, fn in TAMPERS.items():
        for rep in range(2):
            mask = blank.copy(); t = fn(archive, mask, rng)
            for cond in NORMAL + (HARD if rep == 0 else []):
                b, m, fmt, q = post(t, mask.copy(), cond, rng)
                n += 1; items.append({'id': n, 'kind': 'tampered', 'scene': scene, 'tamper': tname, 'cond': cond, 'hard': cond in HARD,
                                      'archive': arch, 'buyer': save(b, f'b{n:04d}', fmt, q), 'gt': bbox(m)})
    for cond in NORMAL + HARD:                                 # 未篡改，仅做买家侧处理
        b, _, fmt, q = post(archive, blank.copy(), cond, rng)
        n += 1; items.append({'id': n, 'kind': 'clean', 'scene': scene, 'tamper': None, 'cond': cond, 'hard': cond in HARD,
                              'archive': arch, 'buyer': save(b, f'b{n:04d}', fmt, q), 'gt': None})
    for other, ob in SCENES.items():                           # 完全不同的照片
        if other == scene: continue
        n += 1; items.append({'id': n, 'kind': 'other', 'scene': scene, 'tamper': None, 'cond': 'q90', 'hard': False,
                              'archive': arch, 'buyer': save(ob, f'b{n:04d}', 'jpg', 90), 'gt': None})
# 同一辆摩托车、另一台相机拍的真实照片（不同机位）
moto_arch = 'archive_motorcycle.jpg'
right = rgb(moto_r)
for cond in NORMAL:
    b, _, fmt, q = post(right, Image.new('L', right.size, 0), cond, rng)
    n += 1; items.append({'id': n, 'kind': 'reshot', 'scene': 'motorcycle', 'tamper': None, 'cond': cond, 'hard': False,
                          'archive': moto_arch, 'buyer': save(b, f'b{n:04d}', fmt, q), 'gt': None})

for i in items: i['seed'] = SEED
(OUT / 'manifest.json').write_text(json.dumps(items, ensure_ascii=False, indent=1), encoding='utf-8')
from collections import Counter
print(len(items), 'items', Counter((i['kind'], i['hard']) for i in items))
