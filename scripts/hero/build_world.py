"""Deterministic Blender pipeline for the ASNM hero world (ASNW v1 binary).

Run headless:
  blender -b --factory-startup -P scripts/hero/build_world.py -- \
      --out public/beta/art/hero-world-v1.bin \
      [--preview /path/preview.png] [--detail /path/detail.png] [--no-bake] [--samples 256] [--pv-samples 128]

Budget: raw .bin <= 120 KB and <= 6,200 triangles (asserted below; mirrored in test/hero-world.test.js).

Everything is modelled in WebGL2 coordinates (Y-up, right-handed):
  +X = screen right, +Y = up, +Z = into the screen (away from the camera).
Blender objects (used only for the Cycles AO bake and the preview render) get
those coordinates converted with web (x, y, z) -> blender (x, -z, y), a proper
rotation, so the triangle winding (CCW, outward) is the same in both spaces.

Binary layout (little-endian):
  0..3 "ASNW" | 4..5 u16 version=1 | 6..7 u16 meshCount | 8..11 u32 jsonLen
  12..12+jsonLen  UTF-8 JSON manifest padded with spaces to a multiple of 4
  payload (byte offsets in the manifest are relative to payload start):
    per mesh: vCount * 12-byte vertices, then iCount u16 indices (padded to 4)
    vertex: i16 x,y,z (SNORM over [bbMin,bbMax]) | i8 octX, octY | u8 palette
            | u8 partId | u8 ao (85..255) | u8 strokeTag
"""

import json
import math
import os
import random
import struct
import sys

import bpy
from mathutils import Matrix, Vector

# ----------------------------------------------------------------------------
# CLI
# ----------------------------------------------------------------------------
argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []


def arg(name, default=None, flag=False):
    if name in argv:
        if flag:
            return True
        return argv[argv.index(name) + 1]
    return False if flag else default


OUT = arg("--out", "public/beta/art/hero-world-v1.bin")
PREVIEW = arg("--preview", None)
DETAIL = arg("--detail", None)      # optional second 4-tile sheet (boat close-up, crowd + flowers lineup)
NO_BAKE = arg("--no-bake", flag=True)
BAKE_SAMPLES = int(arg("--samples", "256"))
PV_SAMPLES = int(arg("--pv-samples", "128"))
SEED = 20261208
MAX_BYTES = 120 * 1024   # raw .bin budget (test/hero-world.test.js mirrors this)
MAX_TRIS = 6200

# ----------------------------------------------------------------------------
# Palette (sRGB). Index = paletteIdx in the vertex stream.
# ----------------------------------------------------------------------------
PALETTE = [
    ("plank_cedar", "CCA06B"),     # 0  dock planks (warm) + teak swim platform
    ("plank_light", "DDB886"),     # 1  dock planks (light)
    ("timber", "7B5F40"),          # 2
    ("piling_wet", "4D3D2D"),      # 3
    ("coral", "FF5C39"),           # 4  brand coral
    ("cream", "F4EEDC"),           # 5
    ("denim", "51648F"),           # 6
    ("skin_warm", "F2CCA6"),       # 7
    ("hair_brown", "3A2B22"),      # 8
    ("sun_gold", "FFD026"),        # 9  PFD life vest, kid jacket, hull pinstripe
    ("navy_pants", "26354D"),      # 10
    ("skin_medium", "C68E63"),     # 11
    ("hair_dark", "2A1F1A"),       # 12
    ("pine", "114B4F"),            # 13
    ("skin_rich", "7A4E32"),       # 14
    ("auburn", "6B3A28"),          # 15
    ("hull_navy", "1E3256"),       # 16
    ("deck_ivory", "FAF6EB"),      # 17
    ("windshield", "A8CDD6"),      # 18
    ("aluminum", "DCE4E8"),        # 19 sit-ski frame, tow tower, push-rims
    ("charcoal", "2B303A"),        # 20 bucket seat, chair frame
    ("ski_cream", "FFFBF0"),       # 21
    ("wetsuit", "1B2D4E"),         # 22 deep athletic navy wetsuit (clean silhouette against water & ski)
    ("helmet", "24385E"),          # 23
    ("lupine", "6E5BB5"),          # 24
    ("stem", "3E6334"),            # 25
    ("rose", "D97BA6"),            # 26
    ("buttercup", "F3C63A"),       # 27
    ("rose_coral", "E86A50"),      # 28 boat spotter shirt
    ("teal", "0E6B70"),            # 29 sit-ski edge strip, boat driver jacket
    ("leaf", "557A3C"),            # 30
    ("ink", "20242C"),             # 31 tires, shoes, eyes
]
P = {n: i for i, (n, _) in enumerate(PALETTE)}
assert len(PALETTE) <= 32


def hex_rgb(h):
    return tuple(int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))


def srgb_to_lin(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


# Stroke tags (detail hint for the paint pass)
ST_FOCAL = 220   # faces, hands, hair, flowers, life ring
ST_LIMB = 200
ST_CLOTH = 170
ST_DETAIL = 180  # windshield, pylon, chair frame
ST_PLANK = 128
ST_HULL = 128
ST_TIMBER = 96
ST_BROAD = 64

# ----------------------------------------------------------------------------
# Geometry kit (web coordinates)
# ----------------------------------------------------------------------------
TAU = math.tau


def V(x, y, z):
    return Vector((float(x), float(y), float(z)))


def rot(rx=0.0, ry=0.0, rz=0.0):
    """R = Rz @ Ry @ Rx (right-handed, radians)."""
    return (Matrix.Rotation(rz, 3, "Z") @ Matrix.Rotation(ry, 3, "Y")
            @ Matrix.Rotation(rx, 3, "X"))


def frame_for(d):
    d = d.normalized()
    h = V(0, 1, 0) if abs(d.y) < 0.92 else V(1, 0, 0)
    u = d.cross(h).normalized()
    v = d.cross(u).normalized()
    return u, v


def ring(c, u, v, ru, rv, n, phase=0.0):
    return [c + u * (ru * math.cos(phase + TAU * i / n)) + v * (rv * math.sin(phase + TAU * i / n))
            for i in range(n)]


class Prim:
    def __init__(self, verts, faces, pals, closed=True, refs=None):
        self.v = list(verts)
        self.f = [tuple(f) for f in faces]
        self.pal = list(pals)
        self.closed = closed
        self.refs = refs


def _pal_of(pal, i, k):
    return pal(i, k) if callable(pal) else pal


def loft(rings, pal=0, cap0=True, cap1=True, cap_pal=None, closed=None):
    verts, starts = [], []
    for r in rings:
        starts.append(len(verts))
        verts.extend(r)
    centers = [sum(r, Vector()) / len(r) for r in rings]
    faces, pals, refs = [], [], []
    for i in range(len(rings) - 1):
        a, b = rings[i], rings[i + 1]
        sa, sb = starts[i], starts[i + 1]
        ref = (centers[i] + centers[i + 1]) * 0.5
        if len(a) == 1:
            n = len(b)
            for k in range(n):
                faces.append((sa, sb + (k + 1) % n, sb + k))
                pals.append(_pal_of(pal, i, k)); refs.append(ref)
        elif len(b) == 1:
            n = len(a)
            for k in range(n):
                faces.append((sa + k, sa + (k + 1) % n, sb))
                pals.append(_pal_of(pal, i, k)); refs.append(ref)
        else:
            n = len(a)
            for k in range(n):
                k1 = (k + 1) % n
                faces.append((sa + k, sa + k1, sb + k1, sb + k))
                pals.append(_pal_of(pal, i, k)); refs.append(ref)
    cp0, cp1 = (cap_pal if isinstance(cap_pal, tuple) else (cap_pal, cap_pal))
    if cap0 and len(rings[0]) > 2:
        faces.append(tuple(reversed(range(starts[0], starts[0] + len(rings[0])))))
        pals.append(cp0 if cp0 is not None else _pal_of(pal, 0, 0)); refs.append(centers[0])
    if cap1 and len(rings[-1]) > 2:
        faces.append(tuple(range(starts[-1], starts[-1] + len(rings[-1]))))
        pals.append(cp1 if cp1 is not None else _pal_of(pal, len(rings) - 2, 0)); refs.append(centers[-1])
    if closed is None:
        closed = (cap0 or len(rings[0]) == 1) and (cap1 or len(rings[-1]) == 1)
    return Prim(verts, faces, pals, closed, refs)


def cylinder(p0, p1, r0, r1, n, pal, phase=0.0, caps=True, frame=None):
    d = p1 - p0
    u, v = frame if frame else frame_for(d)
    return loft([ring(p0, u, v, r0, r0, n, phase), ring(p1, u, v, r1, r1, n, phase)], pal, caps, caps)


def tube(points, radii, n, pal, caps=False, phase=0.0):
    """Swept tube along a polyline with parallel-transported frames."""
    if not isinstance(radii, (list, tuple)):
        radii = [radii] * len(points)
    tangents = []
    for i in range(len(points)):
        a = points[max(0, i - 1)]
        b = points[min(len(points) - 1, i + 1)]
        tangents.append((b - a).normalized())
    u, _ = frame_for(tangents[0])
    rings = []
    for i, p in enumerate(points):
        t = tangents[i]
        u = (u - t * u.dot(t)).normalized()
        v = t.cross(u).normalized()
        rings.append(ring(p, u, v, radii[i], radii[i], n, phase))
    return loft(rings, pal, caps, caps)


def ellipsoid(c, rx, ry, rz, segs, rings, pal, R=None, keep=None, phase=0.0, floor=None):
    """Poles along local Y. keep = number of latitude bands kept from the top (dome, open).
    pal may be callable(band_j, seg_k); floor clamps world-space y (flat soles)."""
    R = R or Matrix.Identity(3)
    bands = keep if keep else rings
    pts = [V(0, ry, 0)]
    for j in range(1, bands):
        th = math.pi * j / rings
        y = ry * math.cos(th)
        s = math.sin(th)
        pts.extend(V(rx * s * math.cos(phase + TAU * k / segs), y, rz * s * math.sin(phase + TAU * k / segs))
                   for k in range(segs))
    if keep:
        th = math.pi * keep / rings
        y = ry * math.cos(th); s = math.sin(th)
        pts.extend(V(rx * s * math.cos(phase + TAU * k / segs), y, rz * s * math.sin(phase + TAU * k / segs))
                   for k in range(segs))
    else:
        pts.append(V(0, -ry, 0))
    verts = [R @ p + c for p in pts]
    if floor is not None:
        verts = [V(p.x, max(p.y, floor), p.z) for p in verts]
    faces, fp = [], []
    nb = keep if keep else rings - 1  # number of vertex rings below the top pole
    for k in range(segs):
        faces.append((0, 1 + (k + 1) % segs, 1 + k)); fp.append(_pal_of(pal, 0, k))
    for j in range(nb - 1):
        a = 1 + j * segs
        b = a + segs
        for k in range(segs):
            k1 = (k + 1) % segs
            faces.append((a + k, a + k1, b + k1, b + k)); fp.append(_pal_of(pal, j + 1, k))
    if not keep:
        last = len(verts) - 1
        a = 1 + (nb - 1) * segs
        for k in range(segs):
            faces.append((a + k, a + (k + 1) % segs, last)); fp.append(_pal_of(pal, nb, k))
    return Prim(verts, faces, fp, closed=not keep, refs=[c] * len(faces))


def box(c, sx, sy, sz, pal, R=None):
    R = R or Matrix.Identity(3)
    hx, hy, hz = sx / 2, sy / 2, sz / 2
    pts = [V(x, y, z) for x in (-hx, hx) for y in (-hy, hy) for z in (-hz, hz)]
    verts = [R @ p + c for p in pts]
    faces = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
    return Prim(verts, faces, [pal] * 6, True)


def beam(p0, p1, w, h, pal, up=None):
    """Rectangular beam between two points (w across, h along `up`)."""
    d = (p1 - p0).normalized()
    up = up or V(0, 1, 0)
    if abs(d.dot(up.normalized())) > 0.95:
        up = V(1, 0, 0)
    side = d.cross(up).normalized()
    upv = side.cross(d).normalized()
    def rect(p):
        return [p + side * (w / 2) * sx + upv * (h / 2) * sy for sx, sy in ((1, 1), (-1, 1), (-1, -1), (1, -1))]
    return loft([rect(p0), rect(p1)], pal, True, True)


def chamfer_profile(c, u, v, hu, hv, ch):
    """8-point chamfered rectangle around c in the (u, v) plane."""
    return [c + u * a + v * b for a, b in (
        (hu, hv - ch), (hu - ch, hv), (-hu + ch, hv), (-hu, hv - ch),
        (-hu, -hv + ch), (-hu + ch, -hv), (hu - ch, -hv), (hu, -hv + ch))]


def chamfer_box(c, sx, sy, sz, ch, pal, R=None, top_only=False):
    """Chamfered box extruded along local Z (top_only: bevel just the two upper edges)."""
    R = R or Matrix.Identity(3)
    u, v, w = R @ V(1, 0, 0), R @ V(0, 1, 0), R @ V(0, 0, 1)
    def prof(cc):
        pts = chamfer_profile(cc, u, v, sx / 2, sy / 2, ch)
        if top_only:
            hu, hv = sx / 2, sy / 2
            pts = pts[:4] + [cc - u * hu - v * hv, cc + u * hu - v * hv]
        return pts
    return loft([prof(c - w * (sz / 2)), prof(c + w * (sz / 2))], pal, True, True)


def torus(c, R_, r, nM, nm, pal, Rm=None):
    """Torus around local Z axis. pal may be callable(major_i, minor_k)."""
    Rm = Rm or Matrix.Identity(3)
    verts = []
    for i in range(nM):
        a = TAU * i / nM
        cen = V(math.cos(a) * R_, math.sin(a) * R_, 0)
        out = V(math.cos(a), math.sin(a), 0)
        for k in range(nm):
            b = TAU * k / nm
            verts.append(Rm @ (cen + out * (r * math.cos(b)) + V(0, 0, r * math.sin(b))) + c)
    faces, pals = [], []
    for i in range(nM):
        i1 = (i + 1) % nM
        for k in range(nm):
            k1 = (k + 1) % nm
            faces.append((i * nm + k, i1 * nm + k, i1 * nm + k1, i * nm + k1))
            pals.append(_pal_of(pal, i, k))
    return Prim(verts, faces, pals, True)


def annulus(c, n_axis, u, v, r0, r1, n, pal, phase=0.0):
    """Single-sided flat ring facing +n_axis."""
    a = ring(c, u, v, r1, r1, n, phase)
    b = ring(c, u, v, r0, r0, n, phase)
    verts = a + b
    faces = [(k, (k + 1) % n, n + (k + 1) % n, n + k) for k in range(n)]
    ref = c - n_axis * 0.05
    return Prim(verts, faces, [pal] * n, closed=False, refs=[ref] * n)


def leaf(base, tip, width, pal, normal_hint=None):
    """Double-sided thin diamond leaf (two separate shells so normals don't cancel)."""
    d = tip - base
    side = d.cross(normal_hint or V(0, 1, 0))
    if side.length < 1e-6:
        side = d.cross(V(1, 0, 0))
    side = side.normalized() * (width / 2)
    mid = base + d * 0.45
    nrm = side.cross(d).normalized()
    lift = nrm * 0.004
    q = [base, mid + side, tip, mid - side]
    p1 = Prim([x + lift for x in q], [(0, 1, 2, 3)], [pal], closed=False, refs=[mid - nrm])
    p2 = Prim([x - lift for x in q], [(0, 3, 2, 1)], [pal], closed=False, refs=[mid + nrm])
    return [p1, p2]


def tetra_nose(tip, base_c, r, pal):
    d = (tip - base_c).normalized()
    u, v = frame_for(d)
    b = ring(base_c, u, v, r, r * 0.8, 3, 0.5)
    return loft([b, [tip]], pal, True, False)


def xf(prims, R=None, t=None):
    """Copy of a prim (or list) under v -> R v + t. Closed prims are re-oriented by volume, open ones by refs."""
    R = R or Matrix.Identity(3)
    t = t if t is not None else V(0, 0, 0)
    if isinstance(prims, list):
        return [xf(p, R, t) for p in prims]
    refs = [R @ r + t for r in prims.refs] if prims.refs else None
    return Prim([R @ v + t for v in prims.v], prims.f, prims.pal, prims.closed, refs)


def sring(c, u, v, ru, rv, n, e=2.4, phase=0.0):
    """Superellipse ring (e > 2 squares it off: chunky vests, cushions, torsos)."""
    pts = []
    for i in range(n):
        a = phase + TAU * i / n
        ca, sa = math.cos(a), math.sin(a)
        x = math.copysign(abs(ca) ** (2.0 / e), ca)
        y = math.copysign(abs(sa) ** (2.0 / e), sa)
        pts.append(c + u * (ru * x) + v * (rv * y))
    return pts


def sweep(path, prof, pal, side=None, caps=True, cap_pal=None):
    """Sweep a 2D profile along a planar path. prof(i) -> [(a, b)]: a along `side`, b along t x side."""
    side = side or V(0, 0, 1)
    rings = []
    for i, p in enumerate(path):
        t = (path[min(len(path) - 1, i + 1)] - path[max(0, i - 1)]).normalized()
        n = t.cross(side).normalized()
        rings.append([p + side * a + n * b for a, b in prof(i)])
    return loft(rings, pal, caps, caps, cap_pal=cap_pal)


def basis(xa, ya, za):
    """Rotation matrix whose columns are the given local axes."""
    return Matrix((tuple(xa), tuple(ya), tuple(za))).transposed()


def helix(p0, p1, radius, turns, per_turn, r_wire, pal):
    d = p1 - p0
    u, v = frame_for(d)
    n = int(turns * per_turn) + 1
    pts = []
    for i in range(n):
        t = i / (n - 1)
        a = TAU * turns * t
        pts.append(p0 + d * t + u * (radius * math.cos(a)) + v * (radius * math.sin(a)))
    return tube(pts, r_wire, 3, pal, caps=False)


# ----------------------------------------------------------------------------
# Mesh builder
# ----------------------------------------------------------------------------
def tri_fan(f):
    return [(f[0], f[i], f[i + 1]) for i in range(1, len(f) - 1)]


def signed_volume(verts, faces):
    vol = 0.0
    for f in faces:
        for a, b, c in tri_fan(f):
            vol += verts[a].dot(verts[b].cross(verts[c]))
    return vol / 6.0


def poly_normal(verts, f):
    n = Vector()
    for a, b, c in tri_fan(f):
        n += (verts[b] - verts[a]).cross(verts[c] - verts[a])
    return n


class MeshBuilder:
    def __init__(self, name, region, tri_cap):
        self.name, self.region, self.tri_cap = name, region, tri_cap
        self.V = []
        self.F = []  # (indices, pal, part, stroke, smoothDeg, primId)
        self.parts = {}
        self.nprims = 0

    def part(self, pid, name, pivot):
        self.parts[pid] = (name, Vector(pivot))

    def add(self, prim, part=0, stroke=128, smooth=50.0):
        if isinstance(prim, list):
            for p in prim:
                self.add(p, part, stroke, smooth)
            return
        faces = prim.f
        if prim.closed:
            if signed_volume(prim.v, faces) < 0:
                faces = [tuple(reversed(f)) for f in faces]
        else:
            vote = 0.0
            for f, ref in zip(faces, prim.refs):
                n = poly_normal(prim.v, f)
                fc = sum((prim.v[i] for i in f), Vector()) / len(f)
                vote += math.copysign(1.0, n.dot(fc - ref)) if n.length > 1e-12 else 0.0
            if vote < 0:
                faces = [tuple(reversed(f)) for f in faces]
        off = len(self.V)
        self.V.extend(Vector(v) for v in prim.v)
        st = stroke
        for f, pal in zip(faces, prim.pal):
            s = st(pal) if callable(st) else st
            self.F.append((tuple(i + off for i in f), pal, part, s, smooth, self.nprims))
        self.nprims += 1

    def translate(self, t):
        self.V = [v + t for v in self.V]
        self.parts = {k: (n, p + t) for k, (n, p) in self.parts.items()}

    def triangles(self):
        tris = []
        for idx, pal, part, stroke, smooth, pid in self.F:
            for a, b, c in tri_fan(idx):
                n = (self.V[b] - self.V[a]).cross(self.V[c] - self.V[a])
                if n.length < 1e-9:
                    continue
                tris.append((a, b, c, pal, part, stroke, smooth, pid))
        return tris


# ----------------------------------------------------------------------------
# Small solvers
# ----------------------------------------------------------------------------
def ik2(a, c, l1, l2, pole):
    """Two-bone IK. Returns (joint, reachable end); the joint bends toward `pole`."""
    d = c - a
    L = max(1e-6, min(d.length, (l1 + l2) * 0.999))
    dn = d.normalized()
    x = (l1 * l1 - l2 * l2 + L * L) / (2 * L)
    h = math.sqrt(max(0.0, l1 * l1 - x * x))
    p = pole - dn * pole.dot(dn)
    p = p.normalized() if p.length > 1e-9 else frame_for(dn)[0]
    return a + dn * x + p * h, a + dn * L


# ----------------------------------------------------------------------------
# DOCK: Lauderdale pier, strict 1:1 metres
# ----------------------------------------------------------------------------
DOCK_TOP = 0.56                  # plank top above the waterline (manifest dockPlankTopY)
DOCK_X0, DOCK_X1 = -3.0, 3.0     # 6.0 m pier along X (+X = shore end, -X = lake end)
DOCK_W = 1.83                    # deck width along Z (= plank length)
DOCK_PLANKS = 20
PLANK_W, PLANK_T = 0.29, 0.045
PILING_X = (-2.86, 0.0, 2.86)
PILING_R = 0.09                  # 0.18 m diameter
PILING_Z = DOCK_W / 2 + PILING_R  # paired pilings hug the outside of the deck edges
PILING_TOP = DOCK_TOP + 0.28     # proud of the deck
X_, Y_, Z_ = V(1, 0, 0), V(0, 1, 0), V(0, 0, 1)


def add_cleat(mb, c, yaw=0.0):
    """Mooring cleat: chamfered foot + horn bar tapering at both ends (long axis local X)."""
    R = rot(0, yaw, 0)
    alu = P["aluminum"]
    mb.add(xf(box(V(0, 0.017, 0), 0.075, 0.034, 0.05, alu), R, c), 0, ST_DETAIL, 1.0)
    horn = [ring(V(-0.11, 0.050, 0), Y_, Z_, 0.008, 0.008, 4), ring(V(-0.045, 0.056, 0), Y_, Z_, 0.017, 0.017, 4),
            ring(V(0.045, 0.056, 0), Y_, Z_, 0.017, 0.017, 4), ring(V(0.11, 0.050, 0), Y_, Z_, 0.008, 0.008, 4)]
    mb.add(xf(loft(horn, alu), R, c), 0, ST_DETAIL, 70.0)


def plank(c, sx, sy, sz, pal, R):
    """Open box without the (never visible) underside: top + 4 sides."""
    hx, hy, hz = sx / 2, sy / 2, sz / 2
    pts = [R @ V(x, y, z) + c for x in (-hx, hx) for y in (-hy, hy) for z in (-hz, hz)]
    faces = [(2, 3, 7, 6), (0, 4, 5, 1), (0, 1, 3, 2), (4, 6, 7, 5), (1, 5, 7, 3), (0, 2, 6, 4)]
    faces = [f for f in faces if f != (0, 4, 5, 1)]   # drop the bottom
    return Prim(pts, faces, [pal] * len(faces), closed=False, refs=[c] * len(faces))


def build_dock(rng):
    mb = MeshBuilder("dock", 3, 1200)
    mb.part(0, "dock", (0, 0, 0))
    # 20 cedar planks, 0.29 m wide with ~1 cm gaps, two-tone so individual boards read
    pitch = (DOCK_X1 - DOCK_X0 - PLANK_W) / (DOCK_PLANKS - 1)
    for i in range(DOCK_PLANKS):
        cx = DOCK_X0 + PLANK_W / 2 + i * pitch + rng.uniform(-0.002, 0.002)
        L = DOCK_W * (1 + rng.uniform(-0.008, 0.008))
        cz = rng.uniform(-0.010, 0.010)
        yaw = math.radians(rng.uniform(-0.25, 0.25))
        roll = math.radians(rng.uniform(-0.6, 0.6))
        light = (i % 2 == 1) != (rng.random() < 0.2)
        pal = P["plank_light"] if light else P["plank_cedar"]
        mb.add(plank(V(cx, DOCK_TOP - PLANK_T / 2, cz), PLANK_W, PLANK_T, L, pal, rot(0, yaw, roll)), 0, ST_PLANK, 50.0)
    # twin longitudinal stringers under the planks
    str_y = DOCK_TOP - PLANK_T - 0.06
    for z in (-0.62, 0.62):
        mb.add(box(V(0, str_y, z), DOCK_X1 - DOCK_X0 - 0.06, 0.12, 0.10, P["timber"]), 0, ST_TIMBER, 1.0)
    # pile caps (cross beams) + paired chamfered pilings, proud of the deck, plunging to -1.4 m
    cap_y = str_y - 0.06 - 0.065
    for xi, px in enumerate(PILING_X):
        mb.add(box(V(px, cap_y, 0), 0.13, 0.13, 2 * PILING_Z + 0.20, P["timber"]), 0, ST_TIMBER, 1.0)
        for z in (-PILING_Z, PILING_Z):
            r = PILING_R + rng.uniform(-0.003, 0.003)
            ns = 6 if z < 0 else 5
            c = lambda y, px=px, z=z: V(px, y, z)
            rings = [
                ring(c(-1.4), X_, Z_, r * 0.94, r * 0.94, ns, 0.39),
                ring(c(0.10), X_, Z_, r, r, ns, 0.39),
                ring(c(PILING_TOP - 0.035), X_, Z_, r * 0.97, r * 0.97, ns, 0.39),
                ring(c(PILING_TOP), X_, Z_, r * 0.62, r * 0.62, ns, 0.39),   # chamfered cap
            ]
            segpal = [P["piling_wet"], P["timber"], P["plank_cedar"]]
            mb.add(loft(rings, lambda i, k, sp=segpal: sp[i], cap0=False, cap_pal=P["plank_cedar"]), 0, ST_TIMBER, 80.0)
    # diagonal X cross-bracing between the piling bays on the camera-facing side
    zf = -PILING_Z - PILING_R - 0.03
    for a, b in ((PILING_X[0], PILING_X[1]), (PILING_X[1], PILING_X[2])):
        mb.add(beam(V(a + 0.08, -0.34, zf), V(b - 0.08, cap_y - 0.03, zf), 0.045, 0.10, P["timber"], V(0, 0, 1)),
               0, ST_TIMBER, 1.0)
        mb.add(beam(V(a + 0.08, cap_y - 0.03, zf - 0.045), V(b - 0.08, -0.34, zf - 0.045), 0.045, 0.10,
                    P["timber"], V(0, 0, 1)), 0, ST_TIMBER, 1.0)
    # silver mooring cleats: one on the lake edge (line drooping to the water), one by the rope coil
    add_cleat(mb, V(-1.55, DOCK_TOP, -0.80), 0.0)
    add_cleat(mb, V(2.45, DOCK_TOP, 0.80), 0.0)
    line = [V(-1.49, DOCK_TOP + 0.05, -0.80), V(-1.43, DOCK_TOP + 0.03, -0.92), V(-1.38, DOCK_TOP - 0.12, -1.00),
            V(-1.28, 0.16, -1.08), V(-1.16, -0.02, -1.15)]
    mb.add(tube(line, 0.013, 3, P["cream"], caps=False), 0, ST_FOCAL, 80.0)
    # coiled cream dock rope (two stacked loops) + tail to the back cleat
    cc = V(2.10, DOCK_TOP, 0.58)
    for r, rr, y in ((0.145, 0.021, 0.021), (0.098, 0.020, 0.058)):
        mb.add(torus(cc + V(0, y, 0), r, rr, 8, 3, P["cream"], rot(math.pi / 2, 0, 0)), 0, ST_FOCAL, 95.0)
    tail = [cc + V(0.14, 0.02, 0.04), cc + V(0.24, 0.03, 0.10), V(2.38, DOCK_TOP + 0.05, 0.80)]
    mb.add(tube(tail, 0.018, 4, P["cream"], caps=False), 0, ST_FOCAL, 70.0)
    # signature striped coral-and-cream life ring on the lakeward front piling, facing the camera
    lx = PILING_X[0]
    ring_c = V(lx, 0.30, -PILING_Z - PILING_R - 0.062)
    band = lambda i, k: P["cream"] if (i // 2) % 2 == 1 else P["coral"]
    mb.add(torus(ring_c, 0.205, 0.056, 12, 4, band, rot(0, 0, math.pi / 12)), 0, ST_FOCAL, 95.0)
    mb.add(cylinder(V(lx, 0.47, -PILING_Z - 0.06), V(lx, 0.47, -PILING_Z - 0.17), 0.016, 0.016, 5, P["timber"]),
           0, ST_FOCAL, 50.0)
    return mb


# ----------------------------------------------------------------------------
# PEOPLE: one shared adult kit (strict 1:1 metres; every adult uses exactly these numbers)
# ----------------------------------------------------------------------------
ADULT_HEAD_R = 0.128                 # vertical semi-axis -> 0.256 m head
ADULT_HEAD_HS = ADULT_HEAD_R / 0.122  # head_kit scale (rx 0.111, ry 0.128, rz 0.103)
ADULT_NECK_GAP = 0.055               # shoulder line -> bottom of head
ADULT_SH_TO_HEADC = ADULT_NECK_GAP + ADULT_HEAD_R
ADULT_TORSO_H = 0.52                 # hip joint -> shoulder line along the spine
ADULT_SHOULDER_W = 0.40              # arm pivots at +/-0.20
ADULT_UPPER_ARM = 0.29
ADULT_FOREARM = 0.255
ADULT_THIGH = 0.39
ADULT_SHIN = 0.39
ADULT_ANKLE_Y = 0.09
ADULT_SEAT_TO_HIP = 0.09             # seat surface -> hip joint when seated
KID_HEAD_R = 0.11                    # person_b: ~0.22 m head
CHILD_K = 0.684                      # person_b: lengths x CHILD_K (legs then fine-tuned to 1.22 m)
HEADS = {}                           # (mesh, part) -> head ry actually used (asserted at build time)
TORSOS = {}                          # mesh -> torso length actually used


def arm_points(pivot, side, upper, fore, flex, abd, elbow):
    d1 = V(-math.sin(flex), -math.cos(flex) * math.cos(abd), side * math.sin(abd)).normalized()
    f2 = flex + elbow
    d2 = V(-math.sin(f2), -math.cos(f2) * math.cos(abd * 0.6), side * math.sin(abd * 0.6)).normalized()
    e = pivot + d1 * upper
    w = e + d2 * fore
    return e, w, d2


def add_arm(mb, pid, name, pivot, elbow, wrist, fdir, sleeve, skin, s, n=6, hand=True, register=True, hseg=5,
            short=False):
    """Arm tube (+ hand). short=True: short sleeve ending mid upper arm, bare forearm."""
    if register:
        mb.part(pid, name, pivot)
    start = pivot + (elbow - pivot).normalized() * -0.02
    if short:
        hem = start + (elbow - start) * 0.5
        mb.add(tube([start, hem, elbow, wrist], [0.066 * s, 0.062 * s, 0.050 * s, 0.042 * s], n,
                    lambda i, k: sleeve if i == 0 else skin), pid, ST_LIMB, 70.0)
    else:
        mb.add(tube([start, elbow, wrist], [0.064 * s, 0.054 * s, 0.045 * s], n, sleeve), pid, ST_LIMB, 70.0)
    if hand:
        hc = wrist + fdir * 0.052 * s
        q = V(0, 1, 0).rotation_difference(fdir).to_matrix()
        mb.add(ellipsoid(hc, 0.042 * s, 0.056 * s, 0.034 * s, hseg, 3, skin, q), pid, ST_FOCAL, 80.0)
    return wrist + fdir * 0.052 * s


def shoe2(pos, s, pal):
    """Rounded toe-forward (-X) shoe with a flat sole exactly on pos.y."""
    c = pos + V(-0.035 * s, 0.044 * s, 0)
    return ellipsoid(c, 0.064 * s, 0.132 * s, 0.058 * s, 6, 3, pal, R=Matrix.Rotation(math.pi / 2, 3, "Z"),
                     floor=pos.y)


def head_kit(hs, skin, hair, style="short", eyes=True, smile=False):
    """Head centred at the origin, facing -X. Returns [(prim, stroke, smoothDeg)]. One LOD for every head."""
    out = []
    rx, ry, rz = 0.106 * hs, 0.122 * hs, 0.098 * hs
    hseg, xs = 7, 5
    out.append((ellipsoid(V(0, 0, 0), rx, ry, rz, hseg, 5, skin, phase=math.pi / hseg), ST_FOCAL, 80.0))
    out.append((tetra_nose(V(-rx - 0.017 * hs, -0.026 * hs, 0), V(-rx * 0.86, -0.010 * hs, 0), 0.017 * hs, skin),
                ST_FOCAL, 30.0))
    surf = lambda y, z: -rx * math.sqrt(max(0.0, 1 - (y / ry) ** 2 - (z / rz) ** 2))
    if eyes:
        for sz in (1, -1):
            y, z = 0.016 * hs, sz * 0.042 * hs
            out.append((ellipsoid(V(surf(y, z) + 0.002 * hs, y, z), 0.010 * hs, 0.015 * hs, 0.010 * hs, 4, 2, P["ink"]),
                        ST_FOCAL, 60.0))
    if smile:   # subtle warm smile arc (corners up)
        pts = []
        for zz, yy in ((-0.036, -0.047), (-0.018, -0.057), (0.0, -0.061), (0.018, -0.057), (0.036, -0.047)):
            y, z = yy * hs, zz * hs
            pts.append(V(surf(y, z) - 0.001 * hs, y, z))
        out.append((tube(pts, 0.0055 * hs, 3, P["auburn"], caps=True), ST_FOCAL, 60.0))
    tilt = {"short": -0.42, "long": -0.50, "crop": -0.34, "puffs": -0.40, "swept": -0.58}[style]
    sc = 1.045 if style == "crop" else 1.065
    out.append((ellipsoid(V(0.010 * hs, 0.012 * hs, 0), rx * sc, ry * sc, rz * 1.09, hseg, 6, hair,
                          rot(0, 0, tilt), keep=3, phase=math.pi / hseg), ST_FOCAL, 75.0))
    if style == "short":    # side-swept fringe
        out.append((ellipsoid(V(-rx * 0.60, ry * 0.78, -rz * 0.22), 0.055 * hs, 0.034 * hs, 0.075 * hs, xs, 3, hair,
                              rot(0.35, 0, 0.45)), ST_FOCAL, 75.0))
    elif style == "long":   # bun + hair falling to the nape
        out.append((ellipsoid(V(rx * 1.00, 0.04 * hs, 0), 0.054 * hs, 0.052 * hs, 0.052 * hs, xs, 3, hair),
                    ST_FOCAL, 75.0))
        out.append((ellipsoid(V(rx * 0.62, -ry * 0.42, 0), 0.050 * hs, 0.090 * hs, 0.085 * hs, xs, 3, hair),
                    ST_FOCAL, 75.0))
    elif style == "puffs":  # two pigtail puffs (kid)
        for sz in (1, -1):
            out.append((ellipsoid(V(rx * 0.25, ry * 0.55, sz * rz * 1.02), 0.048 * hs, 0.048 * hs, 0.044 * hs, 5, 3,
                                  hair), ST_FOCAL, 75.0))
    elif style == "swept":  # wind-swept: fringe brushed back + a short tuft trailing aft (local +X = back)
        out.append((ellipsoid(V(rx * 0.10, ry * 0.86, 0), 0.090 * hs, 0.038 * hs, 0.080 * hs, xs, 3, hair,
                              rot(0, 0, -0.30)), ST_FOCAL, 75.0))
        out.append((ellipsoid(V(rx * 0.80, ry * 0.40, 0), 0.050 * hs, 0.032 * hs, 0.070 * hs, xs, 3, hair,
                              rot(0, 0, -0.55)), ST_FOCAL, 75.0))
    return out


def add_kit(mb, pid, kit, R=None, t=None):
    for prim, st, sm in kit:
        mb.add(xf(prim, R, t), pid, st, sm)


def add_head(mb, pid, neck_base, head_c, skin, hair, style, R=None, hs=ADULT_HEAD_HS, neck_r=0.048, smile=False):
    """Neck + full-detail head in its own part (so tests can measure every head from the .bin)."""
    ry = 0.122 * hs
    mb.add(cylinder(neck_base - V(0, 0.02, 0), head_c - V(0, ry * 0.55, 0), neck_r, neck_r * 0.95, 6, skin,
                    caps=False), pid, ST_FOCAL, 70.0)
    add_kit(mb, pid, head_kit(hs, skin, hair, style, smile=smile), R, head_c)
    HEADS[(mb.name, pid)] = ry


TORSO_R = ((-0.06, 0.114, 0.168), (0.30, 0.104, 0.156), (0.80, 0.123, 0.188))


def torso_prim(hip, up, ax, s, pal, tl=ADULT_TORSO_H, n=8):
    """Gently tapered jacket with rounded shoulders along `up` (ax = front/back axis, Z = sides)."""
    ph = math.pi / n
    rings = [sring(hip + up * (f * tl), ax, Z_, rx * s, rz * s, n, 2.4, ph) for f, rx, rz in TORSO_R]
    sh = hip + up * tl
    rings.append(sring(sh + up * (0.030 * s) + ax * 0.004, ax, Z_, 0.090 * s, 0.140 * s, n, 2.2, ph))
    rings.append(ring(sh + up * (0.060 * s) + ax * 0.006, ax, Z_, 0.052 * s, 0.058 * s, n, ph))
    return loft(rings, pal)


def seated_frame(face, lean_back):
    """face=+1 looks along +X, -1 along -X. lean_back > 0 tips the spine away from the face direction."""
    fwd = V(face, 0, 0)
    up = (Y_ * math.cos(lean_back) - fwd * math.sin(lean_back)).normalized()
    ax = V(up.y, -up.x, 0)
    return fwd, up, ax


def add_seated_core(mb, hip, face, lean_back, C, hair_style, body_part, head_part, head_yaw=0.0, n=8):
    """Shared seated adult: pelvis + torso (body_part) and neck + head (head_part). Returns (sh, up, head_c)."""
    fwd, up, ax = seated_frame(face, lean_back)
    mb.add(ellipsoid(hip + V(0, -0.01, 0), 0.115, 0.085, 0.158, 6, 3, C["pants"]), body_part, ST_CLOTH, 70.0)
    mb.add(torso_prim(hip, up, ax, 1.0, C["jacket"], ADULT_TORSO_H, n), body_part, ST_CLOTH, 60.0)
    TORSOS[mb.name] = ADULT_TORSO_H
    sh = hip + up * ADULT_TORSO_H
    head_c = sh + fwd * 0.03 + V(0, ADULT_SH_TO_HEADC, 0)
    R = rot(0, (math.pi if face == 1 else 0.0) + head_yaw, 0)
    add_head(mb, head_part, sh, head_c, C["skin"], C["hair"], hair_style, R)
    return sh, up, head_c


def add_leg(mb, pid, hip, knee, ankle, pal, s=1.0, n=5):
    mb.add(tube([hip, knee, ankle], [0.084 * s, 0.066 * s, 0.052 * s], n, pal), pid, ST_LIMB, 70.0)


def build_standing(name, leg_delta, C, arms, hair_style="short", crutch=False, child=False):
    mb = MeshBuilder(name, 4, 560)
    k = CHILD_K if child else 1.0
    s = 0.80 if child else 1.0
    hs = (KID_HEAD_R if child else ADULT_HEAD_R) / 0.122
    head_ry = 0.122 * hs
    ankle_y = ADULT_ANKLE_Y * k
    knee_y = ankle_y + ADULT_SHIN * k + leg_delta * 0.5
    hip_y = knee_y + ADULT_THIGH * k + leg_delta * 0.5
    tl = ADULT_TORSO_H * k
    sh_y = hip_y + tl
    head_c = sh_y + ADULT_NECK_GAP * k + head_ry
    # part 0: legs + pelvis + shoes
    mb.part(0, "legs", (0, 0, 0))
    for side in (1, -1):
        z = side * 0.084 * s
        mb.add(tube([V(0, hip_y + 0.02, z), V(-0.018 * s, knee_y, z * 1.02), V(0.0, ankle_y, z)],
                    [0.080 * s, 0.066 * s, 0.054 * s], 5, C["pants"]), 0, ST_LIMB, 75.0)
        mb.add(shoe2(V(-0.01 * s, 0.0, z), s, C["shoe"]), 0, ST_LIMB, 80.0)
    mb.add(ellipsoid(V(0, hip_y - 0.03 * s, 0), 0.106 * s, 0.10 * s, 0.162 * s, 6, 3, C["pants"]), 0, ST_CLOTH, 70.0)
    # part 1: torso
    mb.part(1, "torso", (0, hip_y, 0))
    mb.add(torso_prim(V(0, hip_y, 0), Y_, X_, s, C["jacket"], tl), 1, ST_CLOTH, 60.0)
    TORSOS[name] = tl
    # part 2: head (+ neck)
    mb.part(2, "head", (0, sh_y + 0.03 * s, 0))
    add_head(mb, 2, V(0, sh_y, 0), V(0, head_c, 0), C["skin"], C["hair"], hair_style, hs=hs, neck_r=0.048 * s)
    # arms: 3 = arm_l on -Z (camera side), 4 = arm_r on +Z
    hands = {}
    for pid, side, nm in ((3, -1, "arm_l"), (4, 1, "arm_r")):
        flex, abd, elb = arms[nm]
        piv = V(0.0, sh_y, side * (ADULT_SHOULDER_W / 2) * s)
        e, wr, fd = arm_points(piv, side, ADULT_UPPER_ARM * k, ADULT_FOREARM * k, flex, abd, elb)
        hands[nm] = add_arm(mb, pid, nm, piv, e, wr, fd, C["jacket"], C["skin"], s, n=5)
    if crutch:
        h = hands["arm_l"]
        grip = h + V(0.0, 0.0, -0.035)
        foot = V(grip.x - 0.05, 0.0, grip.z - 0.05)
        alu, pine = P["aluminum"], P["pine"]
        shaft = loft([ring(foot, X_, Z_, 0.02, 0.02, 5), ring(foot + V(0.004, 0.075, 0), X_, Z_, 0.018, 0.018, 5),
                      ring(grip, X_, Z_, 0.014, 0.014, 5)],
                     lambda i, k: P["ink"] if i == 0 else alu, cap0=True, cap1=False, closed=False)
        shaft.refs = [foot + (grip - foot) * 0.5] * len(shaft.f)
        mb.add(shaft, 3, ST_DETAIL, 60.0)
        mb.add(beam(grip + V(0.05, 0, 0), grip + V(-0.08, 0, 0), 0.03, 0.028, pine), 3, ST_DETAIL, 1.0)
        cuff = grip + V(0.10, 0.17, 0.005)
        mb.add(cylinder(grip, cuff, 0.013, 0.013, 5, alu, caps=False), 3, ST_DETAIL, 60.0)
        mb.add(cylinder(cuff + V(-0.02, -0.03, 0), cuff + V(0.02, 0.03, 0), 0.05, 0.05, 6, pine, caps=False),
               3, ST_DETAIL, 60.0)
    return mb


def make_standing(name, target_h, *args, **kw):
    """Same kit for everyone: only the legs flex so the figure stands exactly target_h tall."""
    delta = 0.0
    for _ in range(5):
        mb = build_standing(name, delta, *args, **kw)
        h = max(v.y for v in mb.V) - min(v.y for v in mb.V)
        if abs(h - target_h) < 2e-4:
            break
        delta += target_h - h
    mb.leg_delta = delta
    return mb


def add_sport_wheel(mb, c, fwd, up, nax, r_out, near):
    """Cambered sports wheel: charcoal tire, silver rim, outboard silver push-rim; near wheel adds disc, spokes, hub."""
    alu, ink, char = P["aluminum"], P["ink"], P["charcoal"]
    tr = 0.027
    Rm = basis(fwd, up, nax)
    nseg = 12 if near else 9
    mb.add(torus(c, r_out - tr, tr, nseg, 4 if near else 3, ink, Rm), 0, ST_DETAIL, 80.0)
    mb.add(torus(c + nax * 0.052, r_out - 0.052, 0.012, 10 if near else 8, 3, alu, Rm), 0, ST_DETAIL, 80.0)
    if near:
        mb.add(annulus(c + nax * 0.006, nax, fwd, up, r_out - 2 * tr - 0.022, r_out - tr * 1.4, 12, alu),
               0, ST_DETAIL, 5.0)
        mb.add(annulus(c + nax * 0.002, nax, fwd, up, 0.040, r_out - 2 * tr - 0.020, 10, char), 0, ST_DETAIL, 5.0)
        for i in range(4):   # crisp silver spokes (8 visible spoke lines)
            a = math.pi * i / 4 + 0.2
            d = fwd * math.cos(a) + up * math.sin(a)
            r_in = r_out - 2 * tr - 0.02
            mb.add(cylinder(c - d * r_in + nax * 0.012, c + d * r_in + nax * 0.012, 0.0055, 0.0055, 3, alu,
                            caps=False), 0, ST_DETAIL, 80.0)
        mb.add(cylinder(c - nax * 0.01, c + nax * 0.05, 0.034, 0.030, 6, alu), 0, ST_DETAIL, 50.0)


WHEEL_R = 0.305          # 0.61 m sport wheels
WHEEL_CAMBER = math.radians(12)
CHAIR_SEAT_FRONT = 0.50  # seat top at the front edge (rear dumps to ~0.43)


def build_wheelchair_person(C):
    mb = MeshBuilder("person_c", 4, 980)
    axle_x = 0.12
    tr = 0.027
    axle_y = (WHEEL_R - tr) * math.cos(WHEEL_CAMBER) + tr
    axle = V(axle_x, axle_y, 0)
    mb.part(0, "chair_frame", (axle_x, axle_y, 0))
    alu, ink, char = P["aluminum"], P["ink"], P["charcoal"]
    wheels = {}
    for side in (1, -1):   # side -1 (-Z) is the camera side
        o = V(0, 0, side)
        up = V(0, math.cos(WHEEL_CAMBER), 0) - o * math.sin(WHEEL_CAMBER)
        nax = o * math.cos(WHEEL_CAMBER) + V(0, math.sin(WHEEL_CAMBER), 0)
        c = axle + o * 0.315
        add_sport_wheel(mb, c, X_, up, nax, WHEEL_R, near=(side == -1))
        wheels[side] = (c, up, nax)
    # axle tube, frame rails, footrest, casters
    mb.add(cylinder(axle + V(0, 0, -0.30), axle + V(0, 0, 0.30), 0.018, 0.018, 5, char, caps=False), 0, ST_DETAIL, 50.0)
    for side in (1, -1):
        z = side * 0.19
        mb.add(tube([V(axle_x + 0.03, 0.40, z), V(-0.18, 0.43, z), V(-0.31, 0.12, z * 0.88)], 0.017, 5, char,
                    caps=False), 0, ST_DETAIL, 40.0)
        cc = V(-0.27, 0.045, side * 0.17)
        mb.add(cylinder(cc - V(0, 0, 0.014), cc + V(0, 0, 0.014), 0.045, 0.045, 5, ink, phase=-math.pi / 2,
                        frame=(V(1, 0, 0), V(0, 1, 0))), 0, ST_DETAIL, 50.0)
        mb.add(cylinder(cc, V(-0.25, 0.20, side * 0.175), 0.008, 0.008, 3, alu, caps=False), 0, ST_DETAIL, 50.0)
    mb.add(chamfer_box(V(-0.31, 0.113, 0), 0.11, 0.025, 0.36, 0.008, alu), 0, ST_DETAIL, 50.0)
    seat_tilt = 0.17
    seat_c = V(-0.07, 0.465 - 0.025, 0)
    mb.add(box(seat_c, 0.42, 0.05, 0.40, char, rot(0, 0, -seat_tilt)), 0, ST_DETAIL, 1.0)
    mb.add(box(V(0.17, 0.60, 0), 0.045, 0.24, 0.38, char, rot(0, 0, -0.16)), 0, ST_DETAIL, 1.0)
    # seated body from the shared kit: hip = seat + 0.09, thigh 0.39, shin 0.39
    hip_x = 0.04
    seat_y = 0.465 - (hip_x - seat_c.x) * math.sin(seat_tilt)
    hip = V(hip_x, seat_y + ADULT_SEAT_TO_HIP, 0)
    knee = hip + V(-0.386, 0.06, 0).normalized() * ADULT_THIGH
    ankle = knee + V(math.sin(0.21), -math.cos(0.21), 0) * ADULT_SHIN
    for side in (1, -1):
        z = side * 0.09
        add_leg(mb, 0, V(hip.x + 0.02, hip.y, z), V(knee.x, knee.y, z), V(ankle.x, ankle.y, z * 0.95), C["pants"])
        mb.add(shoe2(V(ankle.x - 0.01, ankle.y - ADULT_ANKLE_Y, z * 0.95), 1.0, C["shoe"]), 0, ST_LIMB, 80.0)
    mb.part(1, "torso", tuple(hip))
    mb.part(2, "head", tuple(hip + V(-0.03, ADULT_TORSO_H + 0.03, 0)))
    sh, up, head_c = add_seated_core(mb, hip, -1, -0.06, C, "crop", 1, 2)
    mb.parts[2] = ("head", sh + V(0, 0.03, 0))
    # arms from the shared kit, hands on the push-rims (ready to roll)
    for pid, side, nm in ((3, -1, "arm_l"), (4, 1, "arm_r")):
        c, wup, nax = wheels[side]
        rim_c, rim_r, a = c + nax * 0.052, WHEEL_R - 0.052, math.radians(105)
        grip = rim_c + X_ * (rim_r * math.cos(a)) + wup * (rim_r * math.sin(a))
        piv = sh + Z_ * (side * ADULT_SHOULDER_W / 2) - up * 0.01
        wrist_t = grip + V(0.0, 0.05, side * 0.01)
        e, wr = ik2(piv, wrist_t, ADULT_UPPER_ARM, ADULT_FOREARM, V(1, 0, side * 0.6))
        add_arm(mb, pid, nm, piv, e, wr, (grip - wr).normalized(), C["jacket"], C["skin"], 1.0, n=5)
    return mb


# ----------------------------------------------------------------------------
# BOAT: classic compact lake ski boat (Correct Craft Mustang / MasterCraft 17 class), strict 1:1
# ----------------------------------------------------------------------------
HULL = [  # x, halfBeam, gunwaleY, keelY, chineY, cockpitOpen      hull 4.86 m, beam 2.24 m
    (-2.280, 0.940, 0.590, -0.220, -0.075, False),
    (-2.180, 1.055, 0.598, -0.270, -0.100, False),
    (-1.820, 1.110, 0.614, -0.328, -0.126, False),
    (-1.720, 1.115, 0.618, -0.336, -0.132, True),
    (-0.680, 1.120, 0.640, -0.350, -0.140, True),
    (0.920, 1.100, 0.672, -0.338, -0.126, True),
    (1.060, 1.080, 0.682, -0.328, -0.118, False),
    (1.480, 0.990, 0.712, -0.280, -0.086, False),
    (1.900, 0.815, 0.752, -0.190, -0.022, False),
    (2.240, 0.575, 0.790, -0.070, 0.082, False),
    (2.460, 0.315, 0.816, 0.085, 0.212, False),
    (2.580, 0.036, 0.830, 0.288, 0.386, False),
]
HULL_X0, HULL_X1 = HULL[0][0], HULL[-1][0]
PLATFORM_AFT = HULL_X0 - 0.34    # compact teak swim platform -> 5.20 m overall
FLOOR_Y = 0.14
SEAT_TOP = 0.54
PYLON_X, PYLON_TOP = -0.05, 1.24  # tournament centre ski pylon (NOT a wake tower)
DRIVER_HIP = V(0.42, SEAT_TOP + ADULT_SEAT_TO_HIP, 0.56)     # starboard helm (+Z, far side)
SPOTTER_HIP = V(-0.58, SEAT_TOP + ADULT_SEAT_TO_HIP, -0.56)  # port observer seat (-Z, camera side), 1.0 m aft
WHEEL_C = V(0.84, 0.92, 0.56)
WHEEL_RING_R = 0.18               # 0.36 m steering wheel


def gunwale_at(x):
    for a, b in zip(HULL, HULL[1:]):
        if a[0] <= x <= b[0]:
            return a[2] + (b[2] - a[2]) * (x - a[0]) / (b[0] - a[0])
    return HULL[0][2] if x < HULL[0][0] else HULL[-1][2]


def hull_ring(x, B, G, keel, chine, open_):
    t = (x - HULL_X0) / (HULL_X1 - HULL_X0)
    inner = min(0.12, B * 0.45)
    s1 = G - (0.114 - 0.042 * t)          # stripe top sweeps up toward the bow
    s2 = s1 - (0.117 - 0.065 * t)         # ...and tapers
    pin = s2 - 0.026
    lo = chine + 0.045
    s1, s2, pin = max(s1, lo + 0.065), max(s2, lo + 0.04), max(pin, lo + 0.016)

    def zf(y):  # flared topsides: full beam up high, tucking in toward the chine
        u = max(0.0, min(1.0, (y - chine) / max(1e-3, G - chine)))
        return B * (0.84 + 0.16 * u ** 0.55)
    near = [V(x, G + 0.010, -(B - min(0.045, B * 0.3))), V(x, G - 0.020, -B),
            V(x, s1, -zf(s1)), V(x, s2, -zf(s2)), V(x, pin, -zf(pin)),
            V(x, chine, -B * 0.84)]   # straight deadrise to the keel below (all underwater)
    far = [V(p.x, p.y, -p.z) for p in reversed(near)]
    if open_:
        dk = [V(x, G + 0.004, B - inner), V(x, FLOOR_Y, B - inner), V(x, FLOOR_Y, -(B - inner)),
              V(x, G + 0.004, -(B - inner))]
    else:
        crown = 0.06 * min(1.0, B / 0.65)
        dk = [V(x, G + 0.004, B - inner), V(x, G + crown, (B - inner) * 0.4), V(x, G + crown, -(B - inner) * 0.4),
              V(x, G + 0.004, -(B - inner))]
    return near + [V(x, keel, 0)] + far + dk


def build_boat():
    mb = MeshBuilder("boat", 5, 1700)
    mb.part(0, "hull", (0, 0, 0))
    rings = [hull_ring(*s) for s in HULL]
    opens = [s[5] for s in HULL]
    navy, coral, ivory, char = P["hull_navy"], P["coral"], P["deck_ivory"], P["charcoal"]
    alu, gold = P["aluminum"], P["sun_gold"]
    band_pal = {0: alu, 2: coral, 3: gold, 8: gold, 9: coral, 11: alu}

    def hp(i, k):
        if k in band_pal:
            return band_pal[k]
        if k <= 10:
            return navy
        if k == 14 and opens[i] and opens[i + 1]:
            return char
        return ivory
    strokes = lambda pal: ST_BROAD if pal in (ivory, char) else ST_HULL
    mb.add(loft(rings, hp, True, True, cap_pal=(navy, navy)), 0, strokes, 38.0)
    # compact teak swim platform (two boards) -> 5.20 m overall
    bw = 0.14
    for j in range(2):
        px = PLATFORM_AFT + bw / 2 + j * (HULL_X0 - 0.02 - PLATFORM_AFT - bw)
        mb.add(chamfer_box(V(px, 0.15, 0), bw, 0.05, 1.76 - 0.05 * (1 - j), 0.012,
                           P["plank_light"] if j % 2 else P["plank_cedar"], top_only=True), 0, ST_TIMBER, 50.0)
    # raked smoked-teal wrap-around windshield with an aluminium frame (top ~1.10 m)
    sec = []
    for i in range(5):
        t = -1 + 2 * i / 4
        z = t * 0.99
        x = 1.26 - 0.42 * t * t
        G = gunwale_at(x) + 0.004
        top = 1.12 - 0.05 * t * t
        sec.append([V(x, G - 0.01, z), V(x - 0.25, top, z * 0.95), V(x - 0.268, top - 0.012, z * 0.95),
                    V(x - 0.025, G - 0.01, z)])
    mb.add(loft(sec, P["windshield"]), 0, ST_DETAIL, 30.0)
    mb.add(tube([s[1] + V(-0.006, 0.008, 0) for s in sec], 0.014, 4, alu, caps=True), 0, ST_DETAIL, 60.0)
    for i in (1, 3):
        mb.add(cylinder(sec[i][0] + V(0.004, 0.0, 0), sec[i][1] + V(-0.004, 0.0, 0), 0.013, 0.013, 4, alu,
                        caps=False), 0, ST_DETAIL, 50.0)
    # dash + 0.36 m steering wheel at the starboard helm
    mb.add(chamfer_box(V(1.00, 0.62, DRIVER_HIP.z), 0.22, 0.22, 0.52, 0.03, char), 0, ST_DETAIL, 50.0)
    wn = V(-0.6, 0.8, 0).normalized()
    wu = Z_.cross(wn).normalized()      # points down/aft; -wu is the top of the wheel
    mb.add(torus(WHEEL_C, WHEEL_RING_R, 0.016, 10, 3, P["ink"], basis(wu, Z_, wn)), 0, ST_DETAIL, 80.0)
    mb.add(cylinder(WHEEL_C + wn * 0.01, V(0.94, 0.70, DRIVER_HIP.z), 0.020, 0.024, 5, alu), 0, ST_DETAIL, 50.0)
    # cushioned ivory seats: driver (faces bow), rear-facing observer seat, centre engine box, rear bench
    sh_ = SEAT_TOP - FLOOR_Y
    mb.add(chamfer_box(V(DRIVER_HIP.x, FLOOR_Y + sh_ / 2, DRIVER_HIP.z), 0.48, sh_, 0.50, 0.035, ivory,
                       top_only=True), 0, ST_BROAD, 50.0)
    mb.add(box(V(DRIVER_HIP.x - 0.27, 0.78, DRIVER_HIP.z), 0.10, 0.46, 0.50, ivory, rot(0, 0, 0.12)),
           0, ST_BROAD, 50.0)
    mb.add(chamfer_box(V(SPOTTER_HIP.x, FLOOR_Y + sh_ / 2, SPOTTER_HIP.z), 0.48, sh_, 0.50, 0.035, ivory,
                       top_only=True), 0, ST_BROAD, 50.0)
    mb.add(box(V(SPOTTER_HIP.x + 0.27, 0.78, SPOTTER_HIP.z), 0.10, 0.46, 0.50, ivory, rot(0, 0, -0.12)),
           0, ST_BROAD, 50.0)
    box_top = 0.52
    mb.add(chamfer_box(V(-0.36, (FLOOR_Y + box_top) / 2, 0), 0.98, box_top - FLOOR_Y, 0.56, 0.04, ivory,
                       top_only=True), 0, ST_BROAD, 50.0)
    mb.add(chamfer_box(V(-1.46, FLOOR_Y + sh_ / 2, 0), 0.42, sh_, 1.82, 0.035, ivory, top_only=True), 0, ST_BROAD, 50.0)
    mb.add(box(V(-1.69, 0.65, 0), 0.10, 0.28, 1.82, ivory, rot(0, 0, 0.15)), 0, ST_BROAD, 50.0)
    # brushed-aluminium tournament centre pylon rising from the engine box, angled brace, coral tow ring
    mb.add(cylinder(V(PYLON_X, box_top, 0), V(PYLON_X, box_top + 0.05, 0), 0.06, 0.05, 6, alu), 0, ST_DETAIL, 50.0)
    mb.add(cylinder(V(PYLON_X, box_top - 0.02, 0), V(PYLON_X, PYLON_TOP - 0.03, 0), 0.0325, 0.0325, 6, alu),
           0, ST_DETAIL, 70.0)
    mb.add(cylinder(V(PYLON_X - 0.01, 0.97, 0), V(PYLON_X - 0.40, box_top + 0.005, 0), 0.014, 0.014, 5, alu,
                    caps=False), 0, ST_DETAIL, 60.0)
    mb.add(ellipsoid(V(PYLON_X, PYLON_TOP - 0.03, 0), 0.044, 0.03, 0.044, 6, 3, coral), 0, ST_FOCAL, 70.0)
    mb.add(torus(V(PYLON_X, PYLON_TOP - 0.07, 0), 0.052, 0.011, 6, 3, coral, rot(math.pi / 2, 0, 0)), 0, ST_FOCAL, 80.0)
    tow = [PYLON_X, PYLON_TOP, 0.0]
    # crew from the shared adult kit: bodies part 1, driver head part 2, spotter head part 3
    mb.part(1, "crew", (-0.08, SEAT_TOP, 0))
    # driver at the starboard helm, facing the bow, both hands on the wheel (warm cream pops over turquoise lake!)
    Cd = dict(jacket=P["cream"], pants=P["navy_pants"], skin=P["skin_warm"], hair=P["hair_brown"])
    sh, up, hc = add_seated_core(mb, DRIVER_HIP, 1, 0.10, Cd, "short", 1, 2, n=6)
    mb.part(2, "driver_head", tuple(sh + V(0, 0.03, 0)))
    for side in (1, -1):
        piv = sh + Z_ * (side * ADULT_SHOULDER_W / 2) - up * 0.02
        grip = WHEEL_C - wu * (WHEEL_RING_R * 0.77) + Z_ * (side * WHEEL_RING_R * 0.64)
        wrist_t = grip - (grip - piv).normalized() * 0.05
        e, wr = ik2(piv, wrist_t, ADULT_UPPER_ARM, ADULT_FOREARM, V(0, -1, side * 0.7))
        add_arm(mb, 1, "crew", piv, e, wr, (grip - wr).normalized(), Cd["jacket"], Cd["skin"], 1.0, n=5,
                register=False, hseg=5)
    # spotter on the port observer seat, turned aft watching the skier: flag LOW across the gunwale
    # (a raised flag means "skier down"), free hand up in a cheer / thumbs-up
    Cs = dict(jacket=P["rose_coral"], pants=P["denim"], skin=P["skin_medium"], hair=P["hair_dark"])
    sh, up, hc = add_seated_core(mb, SPOTTER_HIP, -1, 0.12, Cs, "long", 1, 3, head_yaw=-0.22, n=6)
    mb.part(3, "spotter_head", tuple(sh + V(0, 0.03, 0)))
    # inboard (+Z) hand in a lower encouraging fist-pump / thumbs-up well clear of the tow rope and card
    piv = sh + Z_ * (ADULT_SHOULDER_W / 2) - up * 0.02
    e, wr = ik2(piv, sh + V(-0.22, 0.10, 0.24), ADULT_UPPER_ARM, ADULT_FOREARM, V(0.3, -0.7, 1))
    fd = (wr - e).normalized()
    add_arm(mb, 1, "crew", piv, e, wr, fd, Cs["jacket"], Cs["skin"], 1.0, n=5, register=False, hseg=5)
    hcen = wr + fd * 0.052
    mb.add(ellipsoid(hcen + V(-0.026, 0.042, 0), 0.013, 0.028, 0.013, 4, 3, Cs["skin"]), 1, ST_FOCAL, 70.0)  # thumb up
    # camera-side (-Z) hand rests on the gunwale holding the stowed safety flag LOW along the rail
    # (never raised while towing: a raised orange flag means "skier down")
    gz = -(HULL[4][1] - 0.03)                 # just inside the outer edge of the gunwale cap
    gy = gunwale_at(SPOTTER_HIP.x) + 0.018
    grip = V(SPOTTER_HIP.x - 0.22, gy + 0.03, gz + 0.03)
    piv = sh + Z_ * (-ADULT_SHOULDER_W / 2) - up * 0.02
    wrist_t = grip - (grip - piv).normalized() * 0.05
    e, wr = ik2(piv, wrist_t, ADULT_UPPER_ARM, ADULT_FOREARM, V(0.4, -0.3, -1))
    add_arm(mb, 1, "crew", piv, e, wr, (grip - wr).normalized(), Cs["jacket"], Cs["skin"], 1.0, n=5,
            register=False, hseg=5)
    s0, s1 = V(SPOTTER_HIP.x + 0.02, gy, gz), V(SPOTTER_HIP.x - 0.56, gy, gz)
    mb.add(cylinder(s0, s1, 0.009, 0.009, 4, P["ink"]), 1, ST_DETAIL, 50.0)
    # neatly furled orange pennant resting along the rail (avoids reading as a flat square pasted on the hull)
    mb.add(cylinder(V(s1.x + 0.16, gy + 0.004, gz - 0.012), V(s1.x - 0.01, gy + 0.002, gz - 0.014),
                    0.022, 0.014, 5, coral), 1, ST_FOCAL, 50.0)
    return mb, tow


# ----------------------------------------------------------------------------
# SIT-SKIER (the hero): unmistakable adaptive WATER sit-ski — sleek upturned navy-railed ski,
# open aluminum strut & shock air gap, high curved C-bucket seat, full navy wetsuit legs, coral PFD
# ----------------------------------------------------------------------------
SKI = [  # board frame: x, base y, half width   (1.82 m long, 0.42 m wide, 0.185 m upturned nose rocker)
    (-0.96, 0.008, 0.180), (-0.93, 0.000, 0.204), (-0.70, 0.000, 0.210), (-0.25, 0.000, 0.210),
    (0.20, 0.000, 0.210), (0.45, 0.006, 0.208), (0.58, 0.018, 0.202), (0.66, 0.038, 0.194),
    (0.74, 0.078, 0.180), (0.80, 0.125, 0.164), (0.86, 0.185, 0.142)]
SKI_T = 0.058
SKI_NOSE_X = 0.64                # vivid coral upturned shovel tip from here
SKI_PITCH = math.radians(5.0)    # planing gently nose-up
SKI_PIVOT = (-0.93, 0.0)         # tail base point that lands on y = SKI_TAIL_Y
SKI_TAIL_Y = -0.02
SEAT_PAN_Y = 0.175               # raised bucket seat pan leaving clear ~7.5 cm air/water gap above ski!
SKIER_HIP = V(-0.22, 0.245, 0)
SKIER_LEAN = math.radians(18.5)
SKIER_HANDLE = V(0.16, 0.50, 0)


def ski_xf(p):
    """Board frame -> world: pitch 5 deg nose-up about the tail, tail base at y = -0.02."""
    dx, dy = p.x - SKI_PIVOT[0], p.y - SKI_PIVOT[1]
    c, s = math.cos(SKI_PITCH), math.sin(SKI_PITCH)
    return V(SKI_PIVOT[0] + dx * c - dy * s, SKI_PIVOT[1] + dx * s + dy * c + SKI_TAIL_Y, p.z)


def ski_base(xb):
    for a, b in zip(SKI, SKI[1:]):
        if a[0] <= xb <= b[0]:
            return a[1] + (b[1] - a[1]) * (xb - a[0]) / (b[0] - a[0])
    return SKI[0][1] if xb < SKI[0][0] else SKI[-1][1]


def deck_y(xw):
    """World y of the deck top at world x (centreline)."""
    xb = SKI_PIVOT[0] + (xw - SKI_PIVOT[0]) / math.cos(SKI_PITCH)
    for _ in range(3):
        xb += xw - ski_xf(V(xb, ski_base(xb) + SKI_T, 0)).x
    return ski_xf(V(xb, ski_base(xb) + SKI_T, 0)).y


def ski_point(i, zf, tf):
    x, b, w = SKI[i]
    a, c = SKI[max(0, i - 1)], SKI[min(len(SKI) - 1, i + 1)]
    tx, ty = c[0] - a[0], c[1] - a[1]
    L = math.hypot(tx, ty)
    nx, ny = -ty / L, tx / L
    return ski_xf(V(x + nx * SKI_T * tf, b + ny * SKI_T * tf, zf * w))


def build_skier():
    mb = MeshBuilder("skier", 5, 1400)
    mb.part(0, "sitski_legs", (0, 0, 0))
    cream, coral, navy, char, alu = P["ski_cream"], P["coral"], P["hull_navy"], P["charcoal"], P["aluminum"]
    suit, pfd, skin, ink = P["wetsuit"], P["coral"], P["skin_warm"], P["ink"]
    deck_n = V(-math.sin(SKI_PITCH), math.cos(SKI_PITCH), 0)
    ski_dir = V(math.cos(SKI_PITCH), math.sin(SKI_PITCH), 0)
    # --- 1.82 m adaptive water ski: bold dark-navy side rails, crisp cream top deck, upturned coral shovel nose
    prof = ((-0.93, 1.0), (-1.0, 0.68), (-0.975, 0.14), (-0.80, 0.0), (0.80, 0.0), (0.975, 0.14), (1.0, 0.68),
            (0.93, 1.0))
    rings = [[ski_point(i, zf, tf) for zf, tf in prof] for i in range(len(SKI))]

    def sp(i, k):
        # High-contrast coral upturned shovel nose; bold dark navy visible side rails & hull; cream top deck!
        if SKI[i][0] >= SKI_NOSE_X:
            return coral
        if k in (1, 2, 3, 4, 5, 6):
            return navy
        return cream
    mb.add(loft(rings, sp, cap_pal=(navy, coral)), 0, ST_HULL, 40.0)

    # --- Open aluminum suspension struts + shock absorber under raised bucket seat (clear air gap = NOT a jet ski!)
    for sz in (1, -1):
        z = sz * 0.155
        mb.add(cylinder(V(-0.33, deck_y(-0.33) - 0.005, z), V(-0.36, SEAT_PAN_Y + 0.01, z), 0.016, 0.016, 5, alu),
               0, ST_DETAIL, 55.0)
        mb.add(cylinder(V(-0.04, deck_y(-0.04) - 0.005, z), V(-0.08, SEAT_PAN_Y + 0.01, z), 0.016, 0.016, 5, alu),
               0, ST_DETAIL, 55.0)
    # central diagonal shock strut inside the open gap
    mb.add(cylinder(V(-0.27, deck_y(-0.27) - 0.005, 0.0), V(-0.11, SEAT_PAN_Y, 0.0), 0.018, 0.018, 5, char),
           0, ST_DETAIL, 55.0)

    # --- High curved C-shaped charcoal bucket seat perched on struts (backrest rises to mid-back y ~0.48!)
    up_l = V(-math.sin(SKIER_LEAN), math.cos(SKIER_LEAN), 0)
    path = [
        V(0.01, SEAT_PAN_Y + 0.02, 0),
        V(-0.08, SEAT_PAN_Y, 0),
        V(-0.29, SEAT_PAN_Y, 0),
        V(-0.39, SEAT_PAN_Y + 0.03, 0),
        V(-0.44, SEAT_PAN_Y + 0.13, 0),
        V(-0.48, SEAT_PAN_Y + 0.24, 0),
        V(-0.51, SEAT_PAN_Y + 0.31, 0),
    ]
    Wt = (0.18, 0.20, 0.205, 0.205, 0.20, 0.19, 0.175)
    Ht = (0.04, 0.085, 0.095, 0.085, 0.065, 0.045, 0.025)

    def bprof(i):
        W, h, t = Wt[i], Ht[i], 0.032
        return [(-W, h), (-W, 0.0), (-W + 0.06, -t), (W - 0.06, -t), (W, 0.0), (W, h),
                (W - t, h + 0.012), (W - t - 0.03, 0.0), (-W + t + 0.03, 0.0), (-W + t, h + 0.012)]
    mb.add(sweep(path, bprof, char), 0, ST_DETAIL, 55.0)

    # --- Low open graphite side cage rails (stays below knee height, clean adaptive sit-ski silhouette)
    cz = 0.225
    for sz in (1, -1):
        z = sz * cz
        hoop = [V(-0.43, SEAT_PAN_Y + 0.08, z), V(-0.06, SEAT_PAN_Y + 0.08, z),
                V(0.14, deck_y(0.14) + 0.02, z), V(0.42, deck_y(0.42) - 0.005, z)]
        mb.add(tube(hoop, 0.012, 4, char, caps=True, phase=math.pi / 4), 0, ST_DETAIL, 60.0)

    # --- Full-length deep-navy wetsuit legs stretched cleanly forward along ski (ZERO pale V-triangle!)
    hip_l = []
    knees = []
    for sz in (1, -1):
        z = sz * 0.09
        h0 = V(SKIER_HIP.x + 0.03, SKIER_HIP.y, z)
        ax_ = 0.46
        ank_t = V(ax_, deck_y(ax_) + 0.060, sz * 0.085)
        kn, ank = ik2(h0, ank_t, ADULT_THIGH, ADULT_SHIN, V(0.12, 1.0, 0))
        knees.append(kn)
        hem = h0 + (kn - h0) * 0.55
        mb.add(tube([h0, hem, kn, ank], [0.084, 0.075, 0.060, 0.048], 6, suit), 0, ST_LIMB, 70.0)
        fc = V(ank.x + 0.055, 0, ank.z)
        fc.y = deck_y(fc.x) + 0.032
        mb.add(ellipsoid(fc, 0.034, 0.112, 0.048, 6, 3, char, Y_.rotation_difference(ski_dir).to_matrix()),
               0, ST_LIMB, 80.0)
        hip_l.append(h0)
    sx = 0.50   # black binding strap across both booties (leaves 36 cm of clear upturned ski nose ahead!)
    st_c = V(sx, deck_y(sx) + 0.062, 0)
    mb.add(beam(st_c - V(0, 0, 0.16), st_c + V(0, 0, 0.16), 0.055, 0.020, ink, up=deck_n), 0, ST_DETAIL, 1.0)
    mb.add(ellipsoid(SKIER_HIP, 0.13, 0.08, 0.165, 6, 3, suit), 0, ST_CLOTH, 70.0)
    # --- upper body (part 1) reclined 18.5 deg: signature brand-coral PFD with two charcoal straps/buckles
    mb.part(1, "upper_body", tuple(SKIER_HIP))
    up = up_l
    fw = V(math.cos(SKIER_LEAN), math.sin(SKIER_LEAN), 0)
    tl = ADULT_TORSO_H
    TORSOS["skier"] = tl
    T = ((-0.06, 0.125, 0.155, 2.3), (0.14, 0.118, 0.150, 2.3), (0.16, 0.152, 0.182, 2.8), (0.50, 0.160, 0.190, 2.8),
         (0.84, 0.152, 0.200, 2.8), (0.98, 0.118, 0.160, 2.6), (1.06, 0.074, 0.088, 2.2))
    rr = [sring(SKIER_HIP + up * (f * tl), fw, Z_, rd, rw, 8, e, math.pi / 8) for f, rd, rw, e in T]
    mb.add(loft(rr, lambda i, k: suit if i == 0 else pfd, cap_pal=(suit, pfd)), 1, ST_CLOTH, 50.0)
    for f in (0.34, 0.62):
        c0, c1 = SKIER_HIP + up * ((f - 0.035) * tl), SKIER_HIP + up * ((f + 0.035) * tl)
        band = loft([sring(c0, fw, Z_, 0.166, 0.196, 8, 2.8, math.pi / 8),
                     sring(c1, fw, Z_, 0.166, 0.197, 8, 2.8, math.pi / 8)], char, False, False)
        mb.add(band, 1, ST_DETAIL, 50.0)
        mb.add(box(SKIER_HIP + up * (f * tl) + fw * 0.169, 0.02, 0.055, 0.075, ink, basis(fw, up, Z_)), 1, ST_DETAIL, 1.0)
    sh = SKIER_HIP + up * tl
    # --- head (part 2): upright facing the boat (+X), dark swept hair/helmet cap
    head_c = sh + V(0.03, ADULT_SH_TO_HEADC, 0)
    mb.part(2, "head", tuple(sh + V(0, 0.03, 0)))
    add_head(mb, 2, sh, head_c, skin, P["helmet"], "swept", rot(0, math.pi, 0), smile=False)
    # --- arms (part 1): navy wetsuit sleeves reaching nearly straight forward to the tow handle
    hx, hy = SKIER_HANDLE.x, SKIER_HANDLE.y
    for sz in (1, -1):
        piv = sh + Z_ * (sz * ADULT_SHOULDER_W / 2) - up * 0.02
        grip = V(hx, hy, sz * 0.165)
        wrist_t = grip - V(0.052, 0.0, 0.0)
        e, wr = ik2(piv, wrist_t, ADULT_UPPER_ARM, ADULT_FOREARM, V(0, -0.45, sz * 1.0))
        add_arm(mb, 1, "arm", piv, e, wr, (grip - wr).normalized(), suit, skin, 1.0, n=6, register=False,
                hseg=6, short=False)
    # tow handle: dark ink bar across fists + subtle ink V bridle (no pale silver triangle!)
    hb = [ring(V(hx, hy, zz), X_, Y_, 0.022, 0.022, 6) for zz in (-0.235, -0.205, 0.205, 0.235)]
    mb.add(loft(hb, ink), 1, ST_FOCAL, 50.0)
    apex = V(hx + 0.26, hy + 0.018, 0)
    for sz in (1, -1):
        mb.add(cylinder(V(hx + 0.012, hy, sz * 0.22), apex, 0.007, 0.007, 4, ink, caps=False), 1, ST_DETAIL, 60.0)
    tail = ski_xf(V(SKI[0][0], SKI[0][1], 0))
    anchors = {"skierHandle": [round(apex.x, 4), round(apex.y, 4), 0.0], "skierTail": [round(tail.x, 4), 0.0, 0.0]}
    mb.knees = knees
    return mb, anchors


# ----------------------------------------------------------------------------
# WILDFLOWERS
# ----------------------------------------------------------------------------
def stem(base, top, r=0.011, n=3):
    return cylinder(base, top, r, r * 0.8, n, P["stem"], caps=False)


def blossom(c, axis, r, h, pal, n=5, cup=0.0):
    u, v = frame_for(axis)
    rim = ring(c + axis * (h * 0.5 + cup), u, v, r, r, n, 0.3)
    return loft([[c - axis * (h * 0.4)], rim, [c + axis * h * 0.5]], pal, False, False, closed=True)


def build_flower(kind):
    mb = MeshBuilder("flower_" + kind, 6, 65)
    mb.part(0, "plant", (0, 0, 0))
    S = lambda p: mb.add(p, 0, ST_LIMB, 50.0)
    F = lambda p: mb.add(p, 0, ST_FOCAL, 85.0)
    if kind == "lupine":
        S(stem(V(0, 0, 0), V(0.01, 0.22, 0), 0.013, 4))
        spire = []
        for y, r in ((0.19, 0.036), (0.25, 0.05), (0.31, 0.047), (0.37, 0.039), (0.43, 0.027)):
            spire.append(ring(V(0.01 + (y - 0.2) * 0.04, y, 0), V(1, 0, 0), V(0, 0, 1), r, r, 5, y * 9))
        spire.append([V(0.022, 0.50, 0)])
        F(loft(spire, lambda i, k: P["lupine"] if (i + k) % 3 else P["rose"], True, False))
        for p in leaf(V(0, 0.03, 0), V(-0.14, 0.11, -0.05), 0.06, P["leaf"]) + \
                leaf(V(0, 0.05, 0), V(0.13, 0.13, 0.06), 0.055, P["leaf"]):
            S(p)
    elif kind in ("rose", "buttercup", "cream"):
        pal = {"rose": P["rose"], "buttercup": P["buttercup"], "cream": P["cream"]}[kind]
        tops = {"rose": [(0.0, 0.36, 0.0), (-0.07, 0.29, -0.04), (0.06, 0.25, 0.05)],
                "buttercup": [(0.0, 0.32, 0.0), (-0.06, 0.25, 0.03), (0.07, 0.22, -0.04)],
                "cream": [(0.0, 0.36, 0.0), (-0.07, 0.30, 0.03), (0.06, 0.25, -0.04)]}[kind]
        for i, (x, y, z) in enumerate(tops):
            t = V(x, y, z)
            S(stem(V(x * 0.15, 0, z * 0.15), t, 0.010))
            # Tilt blossom axis ~30 deg toward camera (-Z) so we see the face, not an edge!
            axis = (V(x * 1.4, 0.86, z * 1.4 - 0.50)).normalized()
            if kind == "cream":
                F(blossom(t, axis, 0.058 - i * 0.008, 0.065, pal, 5, cup=0.028))
                if i == 0:
                    F(loft([ring(t + axis * 0.025, *frame_for(axis), 0.022, 0.022, 3), [t + axis * 0.055]],
                           P["buttercup"], True, False))
            elif kind == "buttercup":
                F(blossom(t, axis, 0.048 - i * 0.004, 0.050, pal, 5, cup=0.022))
            else:
                F(blossom(t, axis, 0.056 - i * 0.006, 0.055, pal, 5, cup=0.018))
        for p in leaf(V(0, 0.02, 0), V(-0.13, 0.10, -0.04), 0.055, P["leaf"]):
            S(p)
    elif kind == "poppy":
        for (x, y, z), r in (((0.0, 0.38, 0.0), 0.064), ((-0.07, 0.29, 0.04), 0.052)):
            t = V(x, y, z)
            S(stem(V(x * 0.1, 0, z * 0.1), t, 0.010))
            axis = V(x * 1.1, 0.86, z * 1.1 - 0.50).normalized()
            F(blossom(t, axis, r, 0.085, P["coral"], 5, cup=0.045))
            F(loft([ring(t + axis * 0.028, *frame_for(axis), 0.022, 0.022, 3), [t + axis * 0.06]],
                   P["hair_dark"], True, False))
        S(stem(V(0.01, 0, 0), V(0.06, 0.23, -0.03), 0.009))
        F(loft([ring(V(0.06, 0.225, -0.03), V(1, 0, 0), V(0, 0, 1), 0.020, 0.020, 3), [V(0.066, 0.28, -0.03)]],
               P["stem"], True, False))
        for p in leaf(V(0, 0.02, 0), V(0.13, 0.09, 0.04), 0.055, P["leaf"]):
            S(p)
    return mb


# ----------------------------------------------------------------------------
# Assemble the cast
# ----------------------------------------------------------------------------
def ground(mb):
    """Shift so minY == 0 exactly (feet / wheels / stem base)."""
    miny = min(v.y for v in mb.V)
    mb.translate(V(0, -miny, 0))
    if 0 in mb.parts and mb.parts[0][0] in ("legs", "plant"):
        mb.parts[0] = (mb.parts[0][0], V(0, 0, 0))


def build_all():
    rng = random.Random(SEED)
    meshes = [build_dock(rng)]
    common_arms = {"arm_l": (0.14, 0.17, 0.32), "arm_r": (0.10, 0.20, 0.42)}
    a = make_standing("person_a", 1.72,
                      dict(jacket=P["coral"], pants=P["denim"], skin=P["skin_warm"], hair=P["hair_brown"],
                           shoe=P["ink"]), common_arms, "short")
    b = make_standing("person_b", 1.22,
                      dict(jacket=P["sun_gold"], pants=P["navy_pants"], skin=P["skin_medium"], hair=P["hair_dark"],
                           shoe=P["coral"]), {"arm_l": (0.22, 0.26, 0.55), "arm_r": (0.18, 0.24, 0.6)}, "puffs",
                      child=True)
    c = build_wheelchair_person(dict(jacket=P["rose_coral"], pants=P["navy_pants"], skin=P["skin_rich"],
                                     hair=P["hair_dark"], shoe=P["ink"]))
    d = make_standing("person_d", 1.66,
                      dict(jacket=P["cream"], pants=P["denim"], skin=P["skin_medium"], hair=P["auburn"],
                           shoe=P["timber"]), {"arm_l": (0.34, 0.22, 0.42), "arm_r": (0.12, 0.18, 0.40)},
                      "long", crutch=True)
    for m in (a, b, c, d):
        ground(m)
    meshes += [a, b, c, d]
    boat, tow = build_boat()
    skier, sk_anchors = build_skier()
    meshes += [boat, skier]
    for k in ("lupine", "rose", "buttercup", "poppy", "cream"):
        f = build_flower(k)
        ground(f)
        meshes.append(f)
    # bow waterline: where the keel crosses y=0 near the bow
    bow_x = HULL[-1][0]
    for s0, s1 in zip(HULL, HULL[1:]):
        if s0[0] > 1.0 and s0[3] <= 0 < s1[3]:
            bow_x = s0[0] + (s1[0] - s0[0]) * (-s0[3]) / (s1[3] - s0[3])
    # well-spaced seats along the 6.0 m pier; the wheelchair rolls in from the shore (+X) end
    seats = [
        {"name": "person_a", "pos": [-2.05, DOCK_TOP, -0.28], "yaw": -0.30},
        {"name": "person_b", "pos": [-1.05, DOCK_TOP, -0.48], "yaw": -0.38},
        {"name": "person_c", "pos": [0.20, DOCK_TOP, -0.22], "yaw": -0.22},
        {"name": "person_d", "pos": [1.80, DOCK_TOP, 0.36], "yaw": -0.34},
    ]
    anchors = {
        "boatTowPylon": tow,
        "boatStern": [HULL_X0, 0.0, 0.0],
        "boatBow": [round(bow_x, 4), 0.0, 0.0],
        "skierHandle": sk_anchors["skierHandle"],
        "skierTail": sk_anchors["skierTail"],
        "dockSeats": seats,
        "wheelchairRollStart": [2.55, DOCK_TOP, seats[2]["pos"][2]],
    }
    return meshes, anchors


# ----------------------------------------------------------------------------
# Blender helpers: AO bake + preview
# ----------------------------------------------------------------------------
def w2b(v):
    return Vector((v[0], -v[2], v[1]))


def clear_scene():
    for o in list(bpy.data.objects):
        bpy.data.objects.remove(o, do_unlink=True)
    for m in list(bpy.data.meshes):
        bpy.data.meshes.remove(m)


def make_bl_mesh(mb, tris):
    me = bpy.data.meshes.new(mb.name)
    me.from_pydata([tuple(w2b(v)) for v in mb.V], [], [(t[0], t[1], t[2]) for t in tris])
    me.update()
    return me


def ensure_world():
    scn = bpy.context.scene
    if scn.world is None:
        scn.world = bpy.data.worlds.new("World")
    return scn.world


def setup_cycles(samples):
    scn = bpy.context.scene
    scn.render.engine = "CYCLES"
    scn.cycles.device = "CPU"
    scn.cycles.samples = samples
    scn.cycles.seed = 7
    scn.cycles.use_denoising = False
    try:
        scn.cycles.use_adaptive_sampling = False
    except AttributeError:
        pass


AO_SETTINGS = {  # name prefix -> (ao distance, ground plane)
    "dock": (0.40, False), "person": (0.26, True), "boat": (0.45, False),
    "skier": (0.28, False), "flower": (0.07, True),
}


def bake_ao(mb, me):
    """Cycles AO bake into a point-domain float colour attribute; returns per-vertex [0,1]."""
    key = next(k for k in AO_SETTINGS if mb.name.startswith(k))
    dist, use_ground = AO_SETTINGS[key]
    scn = bpy.context.scene
    world = ensure_world()
    world.light_settings.distance = dist
    obj = bpy.data.objects.new(mb.name + "_bake", me)
    scn.collection.objects.link(obj)
    mat = bpy.data.materials.get("bake_mat") or bpy.data.materials.new("bake_mat")
    if not me.materials:
        me.materials.append(mat)
    gobj = None
    if use_ground:
        gme = bpy.data.meshes.new("ground")
        s = 4.0
        gme.from_pydata([(-s, -s, 0), (s, -s, 0), (s, s, 0), (-s, s, 0)], [], [(0, 1, 2, 3)])
        gobj = bpy.data.objects.new("ground", gme)
        scn.collection.objects.link(gobj)
    attr = me.color_attributes.new("AO", "FLOAT_COLOR", "POINT")
    me.color_attributes.active_color = attr
    for o in scn.objects:
        o.select_set(False)
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    scn.render.bake.target = "VERTEX_COLORS"
    bpy.ops.object.bake(type="AO", target="VERTEX_COLORS")
    vals = [d.color[0] for d in me.color_attributes["AO"].data]
    scn.collection.objects.unlink(obj)
    bpy.data.objects.remove(obj)
    if gobj:
        gm = gobj.data
        bpy.data.objects.remove(gobj)
        bpy.data.meshes.remove(gm)
    return vals


def bvh_ao(mb, tris, dist):
    """Fallback AO (only if the Cycles bake is unavailable)."""
    from mathutils.bvhtree import BVHTree
    tree = BVHTree.FromPolygons([tuple(v) for v in mb.V], [(t[0], t[1], t[2]) for t in tris])
    nsum = [Vector() for _ in mb.V]
    for t in tris:
        n = (mb.V[t[1]] - mb.V[t[0]]).cross(mb.V[t[2]] - mb.V[t[0]])
        for i in t[:3]:
            nsum[i] += n
    dirs = []
    N = 48
    for i in range(N):
        z = (i + 0.5) / N
        r = math.sqrt(1 - z * z)
        a = i * 2.39996
        dirs.append(Vector((r * math.cos(a), r * math.sin(a), z)))
    out = []
    for i, p in enumerate(mb.V):
        n = nsum[i].normalized() if nsum[i].length > 0 else V(0, 1, 0)
        u, v = frame_for(n)
        hit = 0
        for d in dirs:
            w = (u * d.x + v * d.y + n * d.z).normalized()
            loc, _, _, _ = tree.ray_cast(p + n * 1e-3, w, dist)
            if loc is not None:
                hit += 1
        out.append(1 - hit / N)
    return out


# ----------------------------------------------------------------------------
# Encoding
# ----------------------------------------------------------------------------
def oct_encode(n):
    nx, ny, nz = n
    s = abs(nx) + abs(ny) + abs(nz)
    ox, oy = nx / s, ny / s
    if nz < 0:
        ox, oy = ((1 - abs(oy)) * (1 if ox >= 0 else -1), (1 - abs(ox)) * (1 if oy >= 0 else -1))
    q = lambda f: max(-127, min(127, int(round(f * 127))))
    return q(ox), q(oy)


def oct_decode(ix, iy):
    x, y = ix / 127.0, iy / 127.0
    z = 1 - abs(x) - abs(y)
    if z < 0:
        x, y = (1 - abs(y)) * (1 if x >= 0 else -1), (1 - abs(x)) * (1 if y >= 0 else -1)
    n = Vector((x, y, z))
    return n.normalized() if n.length > 0 else n


def encode_mesh(mb, tris, ao):
    """Auto-smooth: split each vertex's fan across sharp edges (dihedral > smoothDeg)."""
    V_ = mb.V
    inc = [[] for _ in V_]
    tn = []
    edge_tris = {}
    for ti, t in enumerate(tris):
        n = (V_[t[1]] - V_[t[0]]).cross(V_[t[2]] - V_[t[0]])
        tn.append((n.normalized(), n.length))
        for i in t[:3]:
            inc[i].append(ti)
        for e0, e1 in ((t[0], t[1]), (t[1], t[2]), (t[2], t[0])):
            edge_tris.setdefault((min(e0, e1), max(e0, e1)), []).append(ti)
    corner_n = {}
    for vi, tl in enumerate(inc):
        if not tl:
            continue
        parent = {t: t for t in tl}

        def find(x):
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x
        for t in tl:
            for w in tris[t][:3]:
                if w == vi:
                    continue
                for s2 in edge_tris.get((min(vi, w), max(vi, w)), ()):
                    if s2 == t or s2 not in parent:
                        continue
                    lim = math.cos(math.radians(max(1.0, min(tris[t][6], tris[s2][6]))))
                    if tn[t][0].dot(tn[s2][0]) >= lim:
                        parent[find(t)] = find(s2)
        groups = {}
        for t in tl:
            groups.setdefault(find(t), []).append(t)
        for g in groups.values():
            acc = Vector()
            for t in g:
                acc += tn[t][0] * tn[t][1]
            for t in g:
                n = acc.normalized() if acc.length > 1e-12 else tn[t][0]
                if n.dot(tn[t][0]) < 0.2:
                    n = tn[t][0]
                corner_n[(t, vi)] = n
    mb.corner_n = corner_n   # reused by the preview so it shades exactly like the site
    keymap, verts, idx = {}, [], []
    for ti, t in enumerate(tris):
        a, b, c, pal, part, stroke, smooth, pid = t
        for vi in (a, b, c):
            ox, oy = oct_encode(corner_n[(ti, vi)])
            aob = max(85, min(255, int(round(85 + 170 * max(0.0, min(1.0, ao[vi]))))))
            key = (vi, ox, oy, pal, part, stroke)
            if key not in keymap:
                keymap[key] = len(verts)
                verts.append((V_[vi], ox, oy, pal, part, aob, stroke))
            idx.append(keymap[key])
    used = {i for t in tris for i in t[:3]}
    xs = [V_[i] for i in used]
    bmin = [min(p[k] for p in xs) for k in range(3)]
    bmax = [max(p[k] for p in xs) for k in range(3)]
    for k in range(3):
        if bmax[k] - bmin[k] < 1e-4:
            bmax[k] = bmin[k] + 1e-4
    bmin = [round(x, 5) for x in bmin]
    bmax = [round(x, 5) for x in bmax]
    vb = bytearray()
    for p, ox, oy, pal, part, aob, stroke in verts:
        q = []
        for k in range(3):
            t = (p[k] - bmin[k]) / (bmax[k] - bmin[k])
            q.append(max(-32767, min(32767, int(round((t * 2 - 1) * 32767)))))
        vb += struct.pack("<hhhbbBBBB", q[0], q[1], q[2], ox, oy, pal, part, aob, stroke)
    ib = struct.pack("<%dH" % len(idx), *idx)
    assert len(verts) < 65536
    return vb, ib, len(verts), len(idx), bmin, bmax, verts, idx


# ----------------------------------------------------------------------------
# Preview
# ----------------------------------------------------------------------------
def preview_material():
    mat = bpy.data.materials.new("pv_col")
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
    vc = nt.nodes.new("ShaderNodeVertexColor")
    vc.layer_name = "Col"
    nt.links.new(vc.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = 0.78
    return mat


def solid_material(name, rgb, rough=0.6):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*rgb, 1)
    bsdf.inputs["Roughness"].default_value = rough
    return mat


def add_plane(name, x0, x1, z0, z1, y, mat):
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(w2b(V(x0, y, z0))), tuple(w2b(V(x1, y, z0))), tuple(w2b(V(x1, y, z1))),
                    tuple(w2b(V(x0, y, z1)))], [], [(0, 3, 2, 1)])
    me.materials.append(mat)
    o = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(o)
    return o


BOAT_PV = V(-7.6, 0, 2.6)
ROPE_PV = 5.6   # preview tow line, pylon -> handle (same artistic compression the site uses)


def render_preview(path, meshes, bl_meshes, aos, anchors):
    scn = bpy.context.scene
    lin_pal = [tuple(srgb_to_lin(c) for c in hex_rgb(h)) for _, h in PALETTE]
    mat = preview_material()
    for mb, (me, tris) in zip(meshes, bl_meshes):
        ao = aos[mb.name]
        col = me.color_attributes.new("Col", "FLOAT_COLOR", "CORNER")
        for poly, t in zip(me.polygons, tris):
            for li, vi in zip(poly.loop_indices, poly.vertices):
                c = lin_pal[t[3]]
                a = (85 + 170 * max(0, min(1, ao[vi]))) / 255.0
                col.data[li].color = (c[0] * a, c[1] * a, c[2] * a, 1)
        me.materials.clear()
        me.materials.append(mat)
        cn = getattr(mb, "corner_n", None)
        if cn:
            loops = [None] * len(me.loops)
            for ti, poly in enumerate(me.polygons):
                for li, vi in zip(poly.loop_indices, poly.vertices):
                    n = cn[(ti, vi)]
                    loops[li] = tuple(w2b(n))
            me.shade_smooth()
            me.normals_split_custom_set(loops)
    by = {mb.name: me for mb, (me, _) in zip(meshes, bl_meshes)}

    def place(name, pos, yaw=0.0):
        o = bpy.data.objects.new(name + "_pv", by[name])
        o.location = w2b(pos)
        o.rotation_euler = (0, 0, yaw)
        scn.collection.objects.link(o)
        return o
    place("dock", V(0, 0, 0))
    for s in anchors["dockSeats"]:
        place(s["name"], V(*s["pos"]), s["yaw"])
    # boat + skier at 1:1 on one tow line (same Z, ROPE_PV from pylon to handle)
    boat_pos = BOAT_PV
    a = boat_pos + V(*anchors["boatTowPylon"])
    hl = V(*anchors["skierHandle"])
    skier_pos = V(a.x - ROPE_PV - hl.x, 0.0, boat_pos.z)
    place("boat", boat_pos)
    place("skier", skier_pos)
    b = skier_pos + hl
    rope = cylinder(a, b, 0.008, 0.008, 4, 0)
    rme = bpy.data.meshes.new("rope")
    rme.from_pydata([tuple(w2b(v)) for v in rope.v], [], rope.f)
    rme.materials.append(solid_material("rope", (0.9, 0.85, 0.7)))
    ro = bpy.data.objects.new("rope", rme)
    scn.collection.objects.link(ro)
    # 2 m scale pole (0.5 m coral / cream bands) in the rope gap, for the 1:1 side elevation
    pole_x = skier_pos.x + 2.4
    for j in range(4):
        seg = cylinder(V(pole_x, j * 0.5, boat_pos.z - 1.6), V(pole_x, (j + 1) * 0.5, boat_pos.z - 1.6), 0.03, 0.03, 8, 0)
        sme = bpy.data.meshes.new("pole%d" % j)
        sme.from_pydata([tuple(w2b(v)) for v in seg.v], [], seg.f)
        sme.materials.append(solid_material("pole%d" % j, (0.95, 0.25, 0.12) if j % 2 == 0 else (0.92, 0.88, 0.78)))
        so = bpy.data.objects.new("pole%d" % j, sme)
        scn.collection.objects.link(so)
    # lineup meadow: four people + five wildflowers
    for i, n in enumerate(("person_a", "person_b", "person_c", "person_d")):
        place(n, V(9.4 + i * 1.05, 0, 0.2), -0.75)
    for i, k in enumerate(("lupine", "rose", "buttercup", "poppy", "cream")):
        place("flower_" + k, V(9.55 + i * 0.68, 0, -1.05), 0.0)
    water = solid_material("water", (0.06, 0.20, 0.27), 0.25)
    meadow = solid_material("meadow", (0.20, 0.33, 0.12), 0.9)
    add_plane("water", -24, 6.5, -8, 14, 0.0, water)
    add_plane("meadow", 6.5, 16, -8, 14, 0.0, meadow)
    # light + world
    world = ensure_world()
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs[0].default_value = (0.55, 0.70, 0.90, 1)
    bg.inputs[1].default_value = 0.9
    sun_d = bpy.data.lights.new("sun", "SUN")
    sun_d.energy = 3.6
    sun_d.angle = math.radians(3)
    sun = bpy.data.objects.new("sun", sun_d)
    scn.collection.objects.link(sun)
    to_light = w2b(V(-0.55, 0.9, -0.75)).normalized()
    sun.rotation_euler = (-to_light).to_track_quat("-Z", "Y").to_euler()
    cam_d = bpy.data.cameras.new("cam")
    cam = bpy.data.objects.new("cam", cam_d)
    scn.collection.objects.link(cam)
    scn.camera = cam
    scn.render.resolution_percentage = 100
    scn.cycles.samples = PV_SAMPLES
    scn.cycles.use_denoising = True
    scn.render.image_settings.file_format = "PNG"
    try:
        scn.view_settings.view_transform = "Standard"
    except TypeError:
        pass
    sk, bt = skier_pos, boat_pos
    mid_x = (sk.x + anchors["skierTail"][0] + bt.x + HULL_X1) / 2
    span = (bt.x + HULL_X1) - (sk.x + anchors["skierTail"][0])
    sheets = {path: [  # (eye, target, lens | ("ortho", scale))
        (sk + V(1.75, 1.0, -2.55), sk + V(-0.03, 0.47, 0.0), 50),                       # sit-skier close-up
        (V(mid_x, 2.2, bt.z - 40.0), V(mid_x, 0.95, bt.z), ("ortho", span * 1.06)),     # 1:1 side elevation
        (V(0.7, 2.2, -7.4), V(0.0, 0.95, 0.0), 30),                                     # dock + 4 people
        (V(-6.0, 6.8, -22.0), V(-6.0, 0.5, 2.0), 28),                                   # wide scene
    ]}
    if DETAIL:
        sheets[DETAIL] = [  # boat 3/4 close, sit-skier rear 3/4, crowd + flowers lineup, sit-skier side
            (bt + V(3.2, 3.0, -6.2), bt + V(-0.3, 0.8, 0.0), 32),
            (sk + V(-2.4, 1.4, -2.4), sk + V(0.0, 0.5, 0.0), 42),
            (V(11.0, 1.25, -4.4), V(11.0, 0.62, -0.2), 40),
            (sk + V(0.0, 0.6, -4.0), sk + V(-0.05, 0.5, 0.0), 45),
        ]
    W, H = 1200, 800
    scn.render.resolution_x, scn.render.resolution_y = W, H
    import numpy as np
    for out_path, shots in sheets.items():
        tmpdir = os.path.dirname(os.path.abspath(out_path))
        tiles = []
        for i, (eye, tgt, lens) in enumerate(shots):
            cam.location = w2b(eye)
            cam.rotation_euler = (w2b(tgt) - w2b(eye)).to_track_quat("-Z", "Y").to_euler()
            if isinstance(lens, tuple):
                cam_d.type = "ORTHO"
                cam_d.ortho_scale = lens[1]
            else:
                cam_d.type = "PERSP"
                cam_d.lens = lens
            fp = os.path.join(tmpdir, ".hero_tile_%d.png" % i)
            scn.render.filepath = fp
            bpy.ops.render.render(write_still=True)
            tiles.append(fp)
        sheet = np.ones((H * 2 + 12, W * 2 + 12, 4), dtype=np.float32)
        for i, fp in enumerate(tiles):
            img = bpy.data.images.load(fp)
            px = np.array(img.pixels[:], dtype=np.float32).reshape(H, W, 4)
            r, c = i // 2, i % 2
            y0 = (1 - r) * (H + 12)
            sheet[y0:y0 + H, c * (W + 12):c * (W + 12) + W] = px[:, ::-1]  # mirror: the site views +X to the right from -Z
            bpy.data.images.remove(img)
            os.remove(fp)
        out = bpy.data.images.new("sheet", W * 2 + 12, H * 2 + 12, alpha=False)
        out.pixels = sheet.ravel()
        out.filepath_raw = out_path
        out.file_format = "PNG"
        out.save()
        bpy.data.images.remove(out)


# ----------------------------------------------------------------------------
# Main
# ----------------------------------------------------------------------------
def main():
    clear_scene()
    setup_cycles(BAKE_SAMPLES)
    meshes, anchors = build_all()
    entries, payload, bl_meshes, aos = [], bytearray(), [], {}
    ao_source = "cycles"
    report, over = [], []
    for mb in meshes:
        tris = mb.triangles()
        ntri = len(tris)
        if ntri > mb.tri_cap:
            over.append("%s has %d tris > cap %d" % (mb.name, ntri, mb.tri_cap))
        me = make_bl_mesh(mb, tris)
        if NO_BAKE:
            ao = [1.0] * len(mb.V); ao_source = "none"
        else:
            try:
                ao = bake_ao(mb, me)
            except Exception as e:  # pragma: no cover - fallback path
                print("Cycles bake failed for %s (%s); using BVH AO" % (mb.name, e))
                ao_source = "bvh-fallback"
                ao = bvh_ao(mb, tris, AO_SETTINGS[next(k for k in AO_SETTINGS if mb.name.startswith(k))][0])
        aos[mb.name] = ao
        bl_meshes.append((me, tris))
        vb, ib, vc, ic, bmin, bmax, verts, idx = encode_mesh(mb, tris, ao)
        v_off = len(payload)
        payload += vb
        i_off = len(payload)
        payload += ib
        while len(payload) % 4:
            payload += b"\x00"
        parts = [{"id": pid, "name": n, "pivot": [round(c, 4) for c in piv]}
                 for pid, (n, piv) in sorted(mb.parts.items())]
        entries.append({"name": mb.name, "region": mb.region, "vByteOffset": v_off, "vCount": vc,
                        "iByteOffset": i_off, "iCount": ic, "bbMin": bmin, "bbMax": bmax, "parts": parts})
        report.append((mb.name, ntri, vc, sum(1 for a in ao if a < 0.6)))
    manifest = {
        "version": 1,
        "generator": "scripts/hero/build_world.py (Blender %s)" % bpy.app.version_string,
        "units": "meters (strict 1:1: one shared adult kit, real boat / sit-ski / pier dimensions)",
        "axes": "+X right, +Y up, +Z into screen; people face -X; boat and skier face +X",
        "yawConvention": "radians, right-handed rotation about +Y (x-axis -> (cos, 0, -sin)); negative yaw turns a -X-facing figure toward the camera (-Z)",
        "aoSource": ao_source,
        "dockPlankTopY": DOCK_TOP,
        "palette": [[round(c, 4) for c in hex_rgb(h)] for _, h in PALETTE],
        "paletteNames": [n for n, _ in PALETTE],
        "anchors": anchors,
        "meshes": entries,
    }
    js = json.dumps(manifest, separators=(",", ":")).encode("utf-8")
    while len(js) % 4:
        js += b" "
    blob = b"ASNW" + struct.pack("<HHI", 1, len(entries), len(js)) + js + bytes(payload)
    os.makedirs(os.path.dirname(os.path.abspath(OUT)), exist_ok=True)
    with open(OUT, "wb") as fh:
        fh.write(blob)
    dec, man = verify(OUT, meshes)
    total = sum(r[1] for r in report)
    print("\n=== hero-world-v1.bin ===")
    print("file: %s  bytes: %d (%.1f KB, budget %d)  json: %d  tris: %d (budget %d)  ao: %s" %
          (OUT, len(blob), len(blob) / 1024, MAX_BYTES, len(js), total, MAX_TRIS, ao_source))
    for name, ntri, vc, dark in report:
        print("  %-18s tris %4d  verts %4d" % (name, ntri, vc))
    print("anchors:", json.dumps(anchors))
    assert not over, "; ".join(over)
    assert len(blob) <= MAX_BYTES, "file too large: %d > %d" % (len(blob), MAX_BYTES)
    assert total <= MAX_TRIS, "too many triangles: %d > %d" % (total, MAX_TRIS)
    assert_metric(dec, man, meshes)
    if PREVIEW:
        render_preview(PREVIEW, meshes, bl_meshes, aos, anchors)
        print("preview:", PREVIEW)


def verify(path, meshes):
    """Decode the written .bin independently; returns ({name: [(pos, palName, part)]}, manifest)."""
    data = open(path, "rb").read()
    assert data[:4] == b"ASNW"
    ver, count, jlen = struct.unpack_from("<HHI", data, 4)
    assert ver == 1 and jlen % 4 == 0
    man = json.loads(data[12:12 + jlen].decode("utf-8"))
    assert len(man["meshes"]) == count
    names = man["paletteNames"]
    base = 12 + jlen
    dec = {}
    for m in man["meshes"]:
        vc, ic = m["vCount"], m["iCount"]
        assert m["vByteOffset"] % 4 == 0 and m["iByteOffset"] % 4 == 0
        assert m["iByteOffset"] == m["vByteOffset"] + vc * 12
        assert base + m["iByteOffset"] + ic * 2 <= len(data)
        bmin, bmax = m["bbMin"], m["bbMax"]
        pos, nrm, rows = [], [], []
        for i in range(vc):
            x, y, z, ox, oy, pi, part, ao, st = struct.unpack_from("<hhhbbBBBB", data, base + m["vByteOffset"] + i * 12)
            p = [bmin[k] + (bmax[k] - bmin[k]) * ((max(-1.0, q / 32767.0)) * 0.5 + 0.5) for k, q in enumerate((x, y, z))]
            pos.append(Vector(p))
            n = oct_decode(ox, oy)
            assert abs(n.length - 1) < 1e-3, "degenerate normal in %s" % m["name"]
            nrm.append(n)
            assert pi < len(man["palette"]) and 85 <= ao <= 255 and part < 8
            assert part in {p_["id"] for p_ in m["parts"]}, "%s vertex part %d undeclared" % (m["name"], part)
            rows.append((pos[-1], names[pi], part))
        dec[m["name"]] = rows
        idx = struct.unpack_from("<%dH" % ic, data, base + m["iByteOffset"])
        assert ic % 3 == 0 and max(idx) < vc
        agree = 0
        for t in range(0, ic, 3):
            a, b, c = pos[idx[t]], pos[idx[t + 1]], pos[idx[t + 2]]
            fn = (b - a).cross(c - a)
            avg = nrm[idx[t]] + nrm[idx[t + 1]] + nrm[idx[t + 2]]
            agree += 1 if fn.dot(avg) > 0 else 0
        frac = agree / (ic / 3)
        assert frac > 0.995, "%s winding/normal agreement %.3f" % (m["name"], frac)
        if m["name"].startswith("person_"):
            ids = {p_["id"] for p_ in m["parts"]}
            assert ids >= {0, 1, 2, 3, 4}, m["name"]
            miny = min(p.y for p in pos)
            assert abs(miny) <= 0.002, "%s minY %.5f" % (m["name"], miny)
        if m["name"].startswith("flower_"):
            assert abs(min(p.y for p in pos)) <= 0.002
    print("verify: OK (%d meshes decode cleanly)" % count)
    return dec, man


def assert_metric(dec, man, meshes):
    """Strict 1:1 guardrails, measured from the DECODED .bin vertices (build fails on drift)."""
    ext = lambda vals: max(vals) - min(vals)
    def head(mesh, part):
        rows = [r for r in dec[mesh] if r[2] == part]
        skin = [r[0] for r in rows if r[1].startswith("skin")]
        assert skin, "%s part %d has no skin" % (mesh, part)
        return {"skinZ": ext([p.z for p in skin]), "skinX": ext([p.x for p in skin]),
                "skinY": ext([p.y for p in skin]), "allZ": ext([r[0].z for r in rows]),
                "allX": ext([r[0].x for r in rows])}
    # 1. shared adult kit: every adult built from the same constants, every adult head the same size
    for (mesh, part), ry in HEADS.items():
        if mesh != "person_b":
            assert abs(ry - ADULT_HEAD_R) < 1e-9, (mesh, part, ry)
    for mesh, tl in TORSOS.items():
        if mesh != "person_b":
            assert abs(tl - ADULT_TORSO_H) < 1e-9, (mesh, tl)
    want = [("person_a", 2), ("person_c", 2), ("person_d", 2), ("skier", 2), ("boat", 2), ("boat", 3)]
    for key in want:
        assert key in HEADS, "missing head part %s" % (key,)
    ref = head("person_a", 2)
    rows = []
    for mesh, part in want:
        h = head(mesh, part)
        for k in ("skinZ", "allZ", "skinX", "skinY"):
            assert abs(h[k] / ref[k] - 1) <= 0.08, "%s:%d head %s %.4f vs person_a %.4f" % (mesh, part, k, h[k], ref[k])
        rows.append("  head %-9s part %d  skin W(z) %.4f  X %.4f  H %.4f | whole-part W(z) %.4f X %.4f" %
                    (mesh, part, h["skinZ"], h["skinX"], h["skinY"], h["allZ"], h["allX"]))
    kid = head("person_b", 2)
    rows.append("  head person_b  part 2  skin W(z) %.4f  H %.4f (kid)" % (kid["skinZ"], kid["skinY"]))
    bb = lambda m: ([min(r[0][k] for r in dec[m]) for k in range(3)], [max(r[0][k] for r in dec[m]) for k in range(3)])
    # 2. people heights (minY == 0 checked in verify)
    hts = {m: bb(m)[1][1] - bb(m)[0][1] for m in ("person_a", "person_b", "person_c", "person_d")}
    assert abs(hts["person_a"] - 1.72) <= 0.01, hts
    assert abs(hts["person_d"] - 1.66) <= 0.01, hts
    assert abs(hts["person_b"] - 1.22) <= 0.01, hts
    assert 1.36 <= hts["person_c"] <= 1.44, hts
    # 3. sit-skier
    smin, smax = bb("skier")
    ski_len = smax[0] - smin[0]
    sk_h = smax[1] - smin[1]
    assert 1.68 <= ski_len <= 1.96, "skier length %.3f" % ski_len
    assert 0.95 <= sk_h <= 1.12 and 0.95 <= smax[1] <= 1.12, "skier height %.3f / crown %.3f" % (sk_h, smax[1])
    seat = [r[0].y for r in dec["skier"] if r[1] == "charcoal" and r[2] == 0 and r[0].x < 0.02 and abs(r[0].z) < 0.17]
    assert SEAT_PAN_Y <= 0.16 and min(seat) <= 0.16, "sit-ski seat on stilts (%.3f)" % min(seat)
    a = man["anchors"]
    assert 0.50 <= a["skierHandle"][1] <= 0.62, a["skierHandle"]
    knee_y = min(k.y for k in meshes[[m.name for m in meshes].index("skier")].knees)
    assert 0.40 <= knee_y <= 0.52, "knees %.3f" % knee_y
    # 4. boat
    hx = [r[0].x for r in dec["boat"] if r[1] == "hull_navy"]
    hull = ext(hx)
    bmin, bmax = bb("boat")
    loa = bmax[0] - bmin[0]
    beam = ext([r[0].z for r in dec["boat"] if r[1] == "hull_navy"])
    assert 5.80 <= hull <= 6.10, "hull length %.3f" % hull
    assert loa <= 6.60, "overall length %.3f" % loa
    assert 2.20 <= beam <= 2.40, "beam %.3f" % beam
    assert a["boatTowPylon"][1] <= 1.45, a["boatTowPylon"]
    pyl = max(r[0].y for r in dec["boat"] if r[1] == "coral" and abs(r[0].x - PYLON_X) < 0.08 and abs(r[0].z) < 0.08)
    assert abs(pyl - a["boatTowPylon"][1]) <= 0.003, "pylon apex %.4f vs anchor" % pyl
    ratio = hull / ski_len
    assert 3.0 <= ratio <= 3.8, "hull/ski %.3f" % ratio
    crown = {}
    for part, nm in ((2, "driver"), (3, "spotter")):
        crown[nm] = max(r[0].y for r in dec["boat"] if r[2] == part)
    # 5. dock
    assert 0.50 <= man["dockPlankTopY"] <= 0.62
    dmin, dmax = bb("dock")
    planks = [r[0] for r in dec["dock"] if r[1] in ("plank_cedar", "plank_light")
              and DOCK_TOP - 0.06 < r[0].y < DOCK_TOP + 0.01]
    dock_len, dock_w = ext([p.x for p in planks]), ext([p.z for p in planks])
    assert abs(dock_len - 6.0) <= 0.03 and abs(dock_w - 1.83) <= 0.04, (dock_len, dock_w)
    print("\n=== 1:1 metric assertions: PASS ===")
    print("\n".join(rows))
    print("  heights: person_a %.3f  person_d %.3f  person_b %.3f  person_c crown %.3f" %
          (hts["person_a"], hts["person_d"], hts["person_b"], hts["person_c"]))
    print("  skier: length %.3f (x %.3f..%.3f)  height %.3f (y %.3f..%.3f)  seat-shell low %.3f  pan %.3f  knees %.3f  handle %s"
          % (ski_len, smin[0], smax[0], sk_h, smin[1], smax[1], min(seat), SEAT_PAN_Y, knee_y, a["skierHandle"]))
    print("  boat: hull %.3f  overall %.3f (x %.3f..%.3f)  beam %.3f  pylon %.3f  hull/ski %.3f  driver crown %.3f  spotter crown %.3f"
          % (hull, loa, bmin[0], bmax[0], beam, a["boatTowPylon"][1], ratio, crown["driver"], crown["spotter"]))
    print("  boat freeboard: stern %.3f  mid %.3f  bow %.3f   max y %.3f" % (gunwale_at(HULL_X0), gunwale_at(0.0),
                                                                          gunwale_at(HULL_X1), bmax[1]))
    print("  dock: planks %.3f x %.3f  plank top %.3f  pilings top %.3f  y %.3f..%.3f" %
          (dock_len, dock_w, man["dockPlankTopY"], PILING_TOP, dmin[1], dmax[1]))


if __name__ == "__main__":
    main()
