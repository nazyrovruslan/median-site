"""Кадры лайтбокса «Переговорка» для прокрутки: 10 рендеров Blender (-20°…+20°) → 41 кадр через 1°.
Промежуточные кадры — оптический поток (DIS) в обе стороны + смешивание, альфа переносится тем же потоком.
usage: python3 -I lb_frames.py <keyframes_dir> <out_dir>"""
import sys, glob, os, re
import numpy as np, cv2
from PIL import Image

src, out = sys.argv[1], sys.argv[2]
os.makedirs(out + '/m', exist_ok=True)
files = sorted(glob.glob(src + '/*.png'))
keys = []
for f in files:
    ang = float(re.search(r'_([+-]?\d+\.\d)deg', f).group(1))
    raw = cv2.imread(f, cv2.IMREAD_UNCHANGED); im = raw.astype(np.float32) / np.iinfo(raw.dtype).max  # BGRA, рендеры 16 бит
    keys.append((ang, im))
keys.sort(key=lambda k: k[0])

# общая рамка по всем кадрам (+ поля под свечение)
X0, Y0, X1, Y1 = 350, 290, 1570, 812
dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_ULTRAFAST)
dis.setFinestScale(0); dis.setPatchSize(12); dis.setPatchStride(4); dis.setGradientDescentIterations(25)

def gray(im):
    pm = im[..., :3] * im[..., 3:4]  # премультипликация: фон = 0
    g = cv2.cvtColor(pm, cv2.COLOR_BGR2GRAY)
    return np.clip(g * 255 + im[..., 3] * 40, 0, 255).astype(np.uint8)  # силуэт тоже участвует

flows = {}
def flow(i, j):
    if (i, j) not in flows:
        flows[(i, j)] = dis.calc(gray(keys[i][1]), gray(keys[j][1]), None)
    return flows[(i, j)]

H, W = keys[0][1].shape[:2]
gx, gy = np.meshgrid(np.arange(W, dtype=np.float32), np.arange(H, dtype=np.float32))

def warp(im, fl, t):
    # обратное отображение: берём пиксель из im в точке x - t*flow(x)
    return cv2.remap(im, gx - t * fl[..., 0], gy - t * fl[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)

def premul(im):
    o = im.copy(); o[..., :3] *= o[..., 3:4]; return o

def frame(a):
    for i in range(len(keys) - 1):
        a0, a1 = keys[i][0], keys[i + 1][0]
        if a0 - 1e-6 <= a <= a1 + 1e-6:
            t = (a - a0) / (a1 - a0)
            if t < 1e-3: return keys[i][1]
            if t > 1 - 1e-3: return keys[i + 1][1]
            p0, p1 = premul(keys[i][1]), premul(keys[i + 1][1])
            f10, f01 = flow(i + 1, i), flow(i, i + 1)  # f10: куда уходит пиксель из 1 в 0
            # кадр t: из 0 — сдвиг на t вдоль потока 0→1 (приближение через поток 1→0 в точке x), из 1 — на (1-t)
            w0 = cv2.remap(p0, gx + t * f10[..., 0], gy + t * f10[..., 1], cv2.INTER_LINEAR)
            w1 = cv2.remap(p1, gx + (1 - t) * f01[..., 0], gy + (1 - t) * f01[..., 1], cv2.INTER_LINEAR)
            o = (1 - t) * w0 + t * w1
            al = np.clip(o[..., 3:4], 1e-4, 1)
            o[..., :3] = np.where(o[..., 3:4] > 1e-4, o[..., :3] / al, 0)
            return np.clip(o, 0, 1)
    raise ValueError(a)

for n, a in enumerate(range(-20, 21)):
    im = frame(float(a))[Y0:Y1, X0:X1]
    rgba = cv2.cvtColor((im * 255 + .5).astype(np.uint8), cv2.COLOR_BGRA2RGBA)
    pil = Image.fromarray(rgba, 'RGBA')
    pil.save(f'{out}/{n:02d}.webp', quality=80, method=6, alpha_quality=80)
    pil.resize((610, 261), Image.LANCZOS).save(f'{out}/m/{n:02d}.webp', quality=80, method=6, alpha_quality=80)
    print(n, a, flush=True)
