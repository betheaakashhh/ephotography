"""Synthetic head-and-shoulders scenes with a *known* alpha matte.

Why synthetic: scoring a cut-out needs the true matte, and hand-matting hair is hours of work per photo.
Here the matte is drawn first (a soft hair mass plus hundreds of thin, partly transparent strands and
long flyaways), then the photo is composed from it:  I = a*F + (1-a)*B.

It is a deliberately hard stress test (more loose hair than a normal photo), not a photo-realistic scene:
it exists to compare pipeline versions on the same input, not to predict absolute quality on your photos.
The scenes have the same geometry as the engine's crop (2.9 x 3.35 head heights, see
pipeline._roi_for_face), so the resolution limits are the real ones.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, Tuple

import cv2
import numpy as np

SS = 2  # supersampling for anti-aliased thin strands

HAIR = np.array([45, 32, 26], np.float32)
SKIN = np.array([205, 155, 130], np.float32)
CLOTH = np.array([50, 60, 105], np.float32)


@dataclass
class Scene:
    rgb: np.ndarray          # HxWx3 uint8 photo
    alpha: np.ndarray        # HxW float32 true matte
    strands: np.ndarray      # HxW float32 alpha of strands/flyaways only
    solid: np.ndarray        # HxW float32 alpha of the solid shapes (hair mass, face, shoulders)
    face: Dict               # the numbers pipeline code needs (box, cx, crownY, chinY)
    head: int
    bg: str
    seed: int


def _lowfreq(rng, h, w, scale, amp):
    """Smooth blotchy variation: mostly brightness (shared by the channels), a little colour."""
    sh, sw = max(2, h // scale), max(2, w // scale)
    lum = rng.normal(0, amp, (sh, sw, 1)).astype(np.float32)
    chroma = rng.normal(0, amp * 0.25, (sh, sw, 3)).astype(np.float32)
    return cv2.resize(lum + chroma, (w, h), interpolation=cv2.INTER_CUBIC)


def _background(rng, h, w, kind: str) -> np.ndarray:
    yy = np.linspace(0, 1, h, dtype=np.float32)[:, None, None]
    if kind == "plain":
        base = np.array([225, 228, 232], np.float32) + yy * np.array([-10, -8, -6], np.float32)
        bg = np.broadcast_to(base, (h, w, 3)).copy()
        bg += _lowfreq(rng, h, w, 64, 3)
    elif kind == "textured":
        xx = np.arange(w, dtype=np.float32)[None, :, None]
        stripe = (np.floor(xx / 70) % 2)
        bg = stripe * np.array([205, 208, 214], np.float32) + (1 - stripe) * np.array([140, 152, 170], np.float32)
        bg = np.broadcast_to(bg, (h, w, 3)).copy()
        bg += _lowfreq(rng, h, w, 48, 18)
    elif kind == "dark":  # background close to the hair colour: the hard case for edge snapping
        bg = np.broadcast_to(np.array([78, 66, 60], np.float32), (h, w, 3)).copy()
        bg += _lowfreq(rng, h, w, 40, 12)
    else:
        raise ValueError(kind)
    bg += rng.normal(0, 2.0, (h, w, 3)).astype(np.float32)
    return np.clip(bg, 0, 255)


def make_scene(head: int = 700, seed: int = 0, bg: str = "plain", strands: int = 150, flyaways: int = 30) -> Scene:
    rng = np.random.default_rng(seed)
    W, H = int(round(2.9 * head)), int(round(3.35 * head))
    w2, h2 = W * SS, H * SS
    cx, crown = W / 2 + rng.uniform(-0.04, 0.04) * head, 0.75 * head
    chin = crown + head
    cy = crown + 0.5 * head

    solid_ss = np.zeros((h2, w2), np.uint8)
    # hair mass (a little bigger than the face, shifted up), face, neck, shoulders
    hair_c = (int(cx * SS), int((cy - 0.04 * head) * SS))
    hair_ax = (int(0.43 * head * SS), int(0.54 * head * SS))
    cv2.ellipse(solid_ss, hair_c, hair_ax, 0, 0, 360, 255, -1, cv2.LINE_AA)
    face_ax = (int(0.35 * head * SS), int(0.47 * head * SS))
    cv2.ellipse(solid_ss, (int(cx * SS), int((cy + 0.04 * head) * SS)), face_ax, 0, 0, 360, 255, -1, cv2.LINE_AA)
    neck = np.array([[cx - 0.17 * head, chin - 0.15 * head], [cx + 0.17 * head, chin - 0.15 * head],
                     [cx + 0.2 * head, chin + 0.75 * head], [cx - 0.2 * head, chin + 0.75 * head]]) * SS
    cv2.fillConvexPoly(solid_ss, neck.astype(np.int32), 255, cv2.LINE_AA)
    sh = np.array([[cx - 0.22 * head, chin + 0.45 * head], [cx + 0.22 * head, chin + 0.45 * head],
                   [cx + 1.38 * head, chin + 0.95 * head], [cx + 1.45 * head, H], [cx - 1.45 * head, H],
                   [cx - 1.38 * head, chin + 0.95 * head]]) * SS
    cv2.fillConvexPoly(solid_ss, sh.astype(np.int32), 255, cv2.LINE_AA)
    solid_ss = cv2.GaussianBlur(solid_ss, (0, 0), 1.6 * SS / 2)  # soft real-world edge

    # strands and flyaways grow outward from the hair mass
    st_ss = np.zeros((h2, w2), np.uint8)

    def draw(n, lmin, lmax, opmin, opmax, thick):
        for _ in range(n):
            t = rng.uniform(0.9 * np.pi, 2.1 * np.pi)
            ax, ay = hair_ax[0] / SS, hair_ax[1] / SS
            p0 = np.array([hair_c[0] / SS + ax * np.cos(t) * 0.985, hair_c[1] / SS + ay * np.sin(t) * 0.985])
            nrm = np.array([np.cos(t) / ax, np.sin(t) / ay])
            nrm /= np.linalg.norm(nrm)
            ang = rng.uniform(-0.6, 0.6)
            d = np.array([nrm[0] * np.cos(ang) - nrm[1] * np.sin(ang), nrm[0] * np.sin(ang) + nrm[1] * np.cos(ang)])
            length = rng.uniform(lmin, lmax) * head
            p2 = p0 + d * length
            perp = np.array([-d[1], d[0]]) * rng.uniform(-0.12, 0.12) * length
            p1 = (p0 + p2) / 2 + perp
            s = np.linspace(0, 1, 18)[:, None]
            pts = ((1 - s) ** 2) * p0 + 2 * (1 - s) * s * p1 + (s ** 2) * p2
            col = int(255 * rng.uniform(opmin, opmax))
            cv2.polylines(st_ss, [np.round(pts * SS).astype(np.int32)], False, col, thick, cv2.LINE_AA)

    draw(strands, 0.03, 0.15, 0.30, 0.90, SS)          # ~1 px strands, partly transparent
    draw(strands // 4, 0.04, 0.14, 0.55, 1.0, 2 * SS)  # ~2 px clumps
    draw(flyaways, 0.15, 0.32, 0.22, 0.50, SS)         # long faint flyaways

    solid = cv2.resize(solid_ss, (W, H), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    strands_a = cv2.resize(st_ss, (W, H), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    alpha = np.maximum(solid, strands_a).astype(np.float32)

    # foreground colours
    F = np.broadcast_to(CLOTH, (H, W, 3)).copy()
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    neck_m = (np.abs(xx - cx) < 0.2 * head) & (yy < chin + 0.45 * head)
    F[neck_m] = SKIN
    hair_m = (((xx - hair_c[0] / SS) / (hair_ax[0] / SS)) ** 2 + ((yy - hair_c[1] / SS) / (hair_ax[1] / SS)) ** 2) < 1
    F[hair_m] = HAIR
    face_m = (((xx - cx) / (0.35 * head)) ** 2 + ((yy - (cy + 0.04 * head)) / (0.47 * head)) ** 2) < 1
    face_m &= yy > crown + 0.28 * head
    F[face_m] = SKIN
    F[(strands_a > 0.01) & (solid < 0.05)] = HAIR
    F += _lowfreq(rng, H, W, 32, 6) + rng.normal(0, 3.0, (H, W, 3)).astype(np.float32)
    F = np.clip(F, 0, 255)

    B = _background(rng, H, W, bg)
    img = alpha[..., None] * F + (1 - alpha[..., None]) * B
    img += rng.normal(0, 1.5, img.shape).astype(np.float32)  # sensor noise
    rgb = np.clip(img + 0.5, 0, 255).astype(np.uint8)

    face = {"box": [cx - 0.36 * head, crown + 0.2 * head, 0.72 * head, 0.8 * head], "cx": float(cx),
            "crownY": float(crown), "chinY": float(chin), "eyeY": float(crown + 0.42 * head),
            "mouthY": float(crown + 0.78 * head)}
    return Scene(rgb, alpha, strands_a, solid, face, head, bg, seed)
