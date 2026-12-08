"""Offline Blender -> matte gouache sprite atlas for the ASNM hero cast (hero-cast-v1).

Run headless (Blender 5.2 LTS ships NumPy; ffmpeg does the PNG/WebP I/O):
  blender -b --factory-startup -P scripts/hero/build_cast_atlas.py -- \
      [--webp public/beta/art/hero-cast-v1.webp] [--json public/beta/art/hero-cast-v1.json] \
      [--sheet /path/hero-cast-v1-preview.png] [--samples 64] [--ss 2] [--quality 88]

What it does
  1. Rebuilds the strict 1:1 metric cast from scripts/hero/build_world.py (same builders, same numbers),
     with the doll faces removed (no eyes, no smile: clean matte skin + hair blocks).
  2. Renders every sprite orthographically at exactly 128 px/m (x SS supersampling), camera pitch -1.5 deg
     (the same downward tilt as buildCamera in public/beta/hero-world.js), film_transparent.
     Shader = Emission(albedo) x mix(0.84, 1.0, AO): flat white-balanced matte pigment, zero specular,
     zero sun shadow, zero sky tint. WebGL2 adds all lighting at runtime.
     Water clip: nothing below the waterline (web y < 0) is drawn; grounded sprites end exactly on the
     waterline / feet baseline, which is the bottom edge of their rect (anchor ay = 0).
  3. Gouache pass in NumPy: edge-preserving Kuwahara oil-dab smoothing, directional pigment dabs, a soft
     dry-brush tooth, organic 0.8-1.5 px brush-edge displacement, then box downsample to 128 px/m and a
     premultiply-safe colour bleed through every transparent pixel (no dark/bright mip halos).
  4. Shelf-packs everything (>= 8 px gaps) into one power-of-two RGBA atlas, encodes WebP with ffmpeg
     libwebp (lossy q88; libwebp's default alpha_quality is 100 and ffmpeg does not expose the flag),
     and writes the metric manifest (no `scale` key anywhere: 1 m is always 128 px).
  5. Optional inspection sheet decoded from the final WebP, over #111b38 night and #f4ead6 day.

Coordinates
  World (web) metres: +X right, +Y up, +Z into the screen. People face -X (toward the lake end),
  boat and skier face +X. Sprite pixel coordinates (pivot, shoulder, headPx) are continuous pixels from
  the rect's top-left corner (+y down, pixel centres at .5). Normalised anchors are bottom-up [0..1]
  inside the rect (u right, v up), so ay = 0 is the bottom edge = waterline / feet baseline.
"""

import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import zlib

import numpy as np

import bpy
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import build_world as bw  # noqa: E402  (strict 1:1 metric builders)

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []


def arg(name, default=None):
    return argv[argv.index(name) + 1] if name in argv else default


OUT_WEBP = arg("--webp", "public/beta/art/hero-cast-v1.webp")
OUT_JSON = arg("--json", "public/beta/art/hero-cast-v1.json")
SHEET = arg("--sheet", None)
SAMPLES = int(arg("--samples", "64"))
SS = int(arg("--ss", "2"))
QUALITY = float(arg("--quality", "88"))
KEEP_TMP = arg("--keep-tmp", None)

PX_PER_M = 128
PITCH_DEG = -1.5                       # camera looks 1.5 deg down (buildCamera)
P_RAD = math.radians(-PITCH_DEG)
COS_P, SIN_P = math.cos(P_RAD), math.sin(P_RAD)
MARGIN_PX = 5                          # transparent margin inside each rect (brush wobble + AA)
GAP_PX = 8                             # transparent gap between rects in the atlas (>= 6 required)
MAX_BYTES = 120 * 1024
SEED = 20261208
NIGHT = (0x11, 0x1B, 0x38)
DAY = (0xF4, 0xEA, 0xD6)

# ----------------------------------------------------------------------------
# 1. Cast geometry: build_world's builders, minus the doll faces
# ----------------------------------------------------------------------------
_head_kit = bw.head_kit


def matte_head_kit(hs, skin, hair, style="short", eyes=True, smile=False):
    """Same head, hair and nose silhouette; no eyes, no smile (editorial gouache, not a figurine)."""
    return _head_kit(hs, skin, hair, style, eyes=False, smile=False)


bw.head_kit = matte_head_kit

JACKET = {"person_a": ("coral", 1.0), "person_b": ("sun_gold", 0.80), "person_c": ("rose_coral", 1.0),
          "person_d": ("cream", 1.0)}
AO_DIST = {"boat": 0.45, "skier": 0.28, "dock": 0.40, "person": 0.26}

# key, mesh, parts (None = all), kind, extra
SPRITES = [
    ("boat", "boat", None, "boat"),
    ("skier", "skier", None, "skier"),
    ("dock", "dock", None, "dock"),
    ("p0_body", "person_a", (0, 1, 2), "body"),
    ("p0_armL", "person_a", (3,), "arm"),
    ("p0_armR", "person_a", (4,), "arm"),
    ("p1_body", "person_b", (0, 1, 2), "body"),
    ("p1_armL", "person_b", (3,), "arm"),
    ("p1_armR", "person_b", (4,), "arm"),
    ("p2_body", "person_c", (0, 1, 2), "body"),
    ("p2_armL", "person_c", (3,), "arm"),
    ("p2_armR", "person_c", (4,), "arm"),
    ("p3_body", "person_d", (0, 1, 2, 3), "body"),   # arm_l holds the grounded forearm crutch
    ("p3_armR", "person_d", (4,), "arm"),
]
PERSON_KEY = {"person_a": "p0", "person_b": "p1", "person_c": "p2", "person_d": "p3"}
PERSON_LABEL = {
    "p0": "Adult A, 1.72 m, coral-red jacket",
    "p1": "Kid B, 1.22 m, golden-yellow sweater",
    "p2": "Adult C in a sports wheelchair, 1.38 m crown, warm terracotta-coral sweater",
    "p3": "Adult D with a grounded forearm crutch, 1.66 m, warm cream pullover",
}


def screen(p):
    """Web metres -> orthographic screen metres (u right, v up) for the -1.5 deg pitched camera."""
    return p.x, p.y * COS_P + p.z * SIN_P


def collect(mb, parts, yaw, extra=None):
    """Triangles of the chosen parts, yawed about +Y. Returns (verts[web], tris[(a,b,c,pal)])."""
    R = Matrix.Rotation(yaw, 3, "Y")
    tris = [t[:4] for t in mb.triangles() if parts is None or t[4] in parts]
    allv = list(mb.V)
    if extra is not None:
        off = len(allv)
        allv += list(extra[0])
        tris += [(t[0] + off, t[1] + off, t[2] + off, t[3]) for t in extra[1]]
    used = sorted({i for t in tris for i in t[:3]})
    remap = {o: n for n, o in enumerate(used)}
    verts = [R @ allv[i] for i in used]
    return verts, [(remap[t[0]], remap[t[1]], remap[t[2]], t[3]) for t in tris]


def shoulder_cap(mb, pid, name):
    """Round sleeve-coloured cap at the shoulder pivot so a rotated arm sprite always reads as a joint."""
    pal_name, s = JACKET[name]
    piv = mb.parts[pid][1]
    tmp = bw.MeshBuilder("cap", 0, 999)
    tmp.add(bw.ellipsoid(piv, 0.062 * s, 0.062 * s, 0.062 * s, 8, 5, bw.P[pal_name]), 0, bw.ST_LIMB, 80.0)
    return tmp.V, tmp.triangles()


# ----------------------------------------------------------------------------
# 2. Blender: matte emission x AO render, orthographic, 128 px/m
# ----------------------------------------------------------------------------
LIN_PAL = [tuple(bw.srgb_to_lin(c) for c in bw.hex_rgb(h)) for _, h in bw.PALETTE]


def to_bl(v):
    """Web (x, y, z) -> Blender (x, z, y): a mirror so a Blender camera reproduces the WebGL view exactly
    (screen right = +X, depth = +Z). Triangle winding is flipped to keep normals outward."""
    return (v.x, v.z, v.y)


def setup_scene():
    for o in list(bpy.data.objects):
        bpy.data.objects.remove(o, do_unlink=True)
    scn = bpy.context.scene
    scn.render.engine = "CYCLES"
    scn.cycles.device = "CPU"
    scn.cycles.samples = SAMPLES
    scn.cycles.seed = 11
    scn.cycles.use_denoising = False
    for attr, val in (("use_adaptive_sampling", False), ("pixel_filter_type", "BLACKMAN_HARRIS"),
                      ("filter_width", 1.5), ("transparent_max_bounces", 16), ("max_bounces", 2)):
        try:
            setattr(scn.cycles, attr, val)
        except (AttributeError, TypeError):
            pass
    scn.render.film_transparent = True
    scn.render.resolution_percentage = 100
    scn.render.pixel_aspect_x = scn.render.pixel_aspect_y = 1.0
    scn.view_settings.view_transform = "Standard"
    scn.view_settings.look = "None"
    scn.view_settings.exposure = 0.0
    scn.view_settings.gamma = 1.0
    scn.display_settings.display_device = "sRGB"
    im = scn.render.image_settings
    im.file_format = "PNG"
    im.color_mode = "RGBA"
    im.color_depth = "16"
    if scn.world is None:
        scn.world = bpy.data.worlds.new("World")
    cam_data = bpy.data.cameras.new("cast_cam")
    cam_data.type = "ORTHO"
    cam_data.sensor_fit = "AUTO"
    cam_data.clip_start, cam_data.clip_end = 0.01, 400.0
    cam = bpy.data.objects.new("cast_cam", cam_data)
    scn.collection.objects.link(cam)
    scn.camera = cam
    cam.rotation_euler = (math.radians(90.0 + PITCH_DEG), 0.0, 0.0)   # 88.5 deg: looks +Y_b, tipped down
    return scn, cam


def matte_material(dist):
    mat = bpy.data.materials.new("gouache_%.2f" % dist)
    if bpy.app.version < (5, 0, 0):
        mat.use_nodes = True
    nt = mat.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    col = nt.nodes.new("ShaderNodeVertexColor")
    col.layer_name = "Col"
    ao = nt.nodes.new("ShaderNodeAmbientOcclusion")
    ao.samples = 24
    ao.inside = False
    ao.only_local = False
    ao.inputs["Distance"].default_value = dist
    k = nt.nodes.new("ShaderNodeMath")
    k.operation = "MULTIPLY_ADD"                      # strength = 0.84 + 0.16 * ao
    k.inputs[1].default_value = 0.16
    k.inputs[2].default_value = 0.84
    em = nt.nodes.new("ShaderNodeEmission")
    geo = nt.nodes.new("ShaderNodeNewGeometry")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    gt = nt.nodes.new("ShaderNodeMath")
    gt.operation = "GREATER_THAN"                     # web y (Blender Z) above the waterline
    gt.inputs[1].default_value = -1e-5
    tr = nt.nodes.new("ShaderNodeBsdfTransparent")
    mix = nt.nodes.new("ShaderNodeMixShader")
    L = nt.links.new
    L(col.outputs["Color"], em.inputs["Color"])
    L(ao.outputs["AO"], k.inputs[0])
    L(k.outputs[0], em.inputs["Strength"])
    L(geo.outputs["Position"], sep.inputs[0])
    L(sep.outputs["Z"], gt.inputs[0])
    L(gt.outputs[0], mix.inputs[0])
    L(tr.outputs[0], mix.inputs[1])
    L(em.outputs[0], mix.inputs[2])
    L(mix.outputs[0], out.inputs["Surface"])
    return mat


def make_object(name, verts, tris, mat):
    me = bpy.data.meshes.new(name)
    me.from_pydata([to_bl(v) for v in verts], [], [(a, c, b) for a, b, c, _ in tris])
    me.update()
    col = me.color_attributes.new("Col", "FLOAT_COLOR", "CORNER")
    buf = np.zeros((len(me.loops), 4), np.float32)
    for poly, t in zip(me.polygons, tris):
        c = LIN_PAL[t[3]]
        for li in poly.loop_indices:
            buf[li] = (c[0], c[1], c[2], 1.0)
    col.data.foreach_set("color", buf.ravel())
    try:
        me.shade_smooth()
        me.set_sharp_from_angle(angle=math.radians(50))
    except Exception:  # pragma: no cover - older API
        pass
    me.materials.append(mat)
    obj = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def ground_occluder():
    """Invisible ground plane at the feet: soft contact AO only, never seen by the camera."""
    me = bpy.data.meshes.new("ground")
    s = 6.0
    me.from_pydata([(-s, -s, 0), (s, -s, 0), (s, s, 0), (-s, s, 0)], [], [(0, 1, 2, 3)])
    o = bpy.data.objects.new("ground", me)
    bpy.context.scene.collection.objects.link(o)
    o.visible_camera = False
    return o


def frame_for(verts, grounded):
    """Pixel-aligned rect in screen metres. Grounded rects end exactly at the baseline (v = 0)."""
    us, vs = zip(*(screen(v) for v in verts))
    m = MARGIN_PX / PX_PER_M
    u0 = math.floor((min(us) - m) * PX_PER_M) / PX_PER_M
    u1 = math.ceil((max(us) + m) * PX_PER_M) / PX_PER_M
    v0 = 0.0 if grounded else math.floor((min(vs) - m) * PX_PER_M) / PX_PER_M
    v1 = math.ceil((max(vs) + m) * PX_PER_M) / PX_PER_M
    W, H = int(round((u1 - u0) * PX_PER_M)), int(round((v1 - v0) * PX_PER_M))
    return {"u0": u0, "v0": v0, "v1": v1, "W": W, "H": H, "umin": min(us), "umax": max(us), "vmax": max(vs)}


def to_px(fr, p):
    """Web point -> continuous pixel coords in the rect (top-left origin, +y down) at 128 px/m."""
    u, v = screen(p)
    return [(u - fr["u0"]) * PX_PER_M, (fr["v1"] - v) * PX_PER_M]


def to_uv(fr, p):
    u, v = screen(p)
    return [(u - fr["u0"]) * PX_PER_M / fr["W"], (v - fr["v0"]) * PX_PER_M / fr["H"]]


def render_sprite(scn, cam, key, verts, tris, dist, grounded, use_ground, tmp):
    fr = frame_for(verts, grounded)
    W, H = fr["W"] * SS, fr["H"] * SS
    ortho = max(fr["W"], fr["H"]) / PX_PER_M
    uc = fr["u0"] + fr["W"] / PX_PER_M / 2
    vc = fr["v1"] - fr["H"] / PX_PER_M / 2
    up_b = Vector((0.0, SIN_P, COS_P))         # camera up in Blender coords
    fwd_b = Vector((0.0, COS_P, -SIN_P))       # camera forward
    cam.location = Vector((uc, 0, 0)) + up_b * vc - fwd_b * 60.0
    cam.data.ortho_scale = ortho
    scn.render.resolution_x, scn.render.resolution_y = W, H
    obj = make_object(key, verts, tris, matte_material(dist))
    gnd = ground_occluder() if use_ground else None
    path = os.path.join(tmp, key + "_raw.png")
    scn.render.filepath = path
    bpy.ops.render.render(write_still=True)
    for o in (obj, gnd):
        if o is not None:
            me = o.data
            bpy.data.objects.remove(o, do_unlink=True)
            bpy.data.meshes.remove(me)
    img = read_png16(path, W, H)
    return img, fr


# ----------------------------------------------------------------------------
# ffmpeg I/O
# ----------------------------------------------------------------------------
def ff(*args, inp=None):
    r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"] + list(args), input=inp,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if r.returncode:
        raise RuntimeError("ffmpeg failed: %s" % r.stderr.decode()[-800:])
    return r.stdout


def read_png16(path, W, H):
    raw = ff("-i", path, "-f", "rawvideo", "-pix_fmt", "rgba64le", "-")
    a = np.frombuffer(raw, np.uint16).astype(np.float32) / 65535.0
    assert a.size == W * H * 4, (path, a.size, W, H)
    return a.reshape(H, W, 4)


def write_png8(path, rgba):
    h, w = rgba.shape[:2]
    data = np.clip(np.round(rgba * 255.0), 0, 255).astype(np.uint8).tobytes()
    ff("-f", "rawvideo", "-pix_fmt", "rgba", "-s", "%dx%d" % (w, h), "-i", "-", "-frames:v", "1", path, inp=data)


def read_rgba8(path):
    probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                            "stream=width,height", "-of", "csv=p=0", path], stdout=subprocess.PIPE, check=True)
    w, h = (int(x) for x in probe.stdout.decode().strip().split(","))
    raw = ff("-i", path, "-f", "rawvideo", "-pix_fmt", "rgba", "-")
    return np.frombuffer(raw, np.uint8).reshape(h, w, 4).astype(np.float32) / 255.0


# ----------------------------------------------------------------------------
# 3. Gouache pass (NumPy)
# ----------------------------------------------------------------------------
def box1d(a, r, axis):
    if r <= 0:
        return a
    pad = [(0, 0)] * a.ndim
    pad[axis] = (r + 1, r)
    c = np.cumsum(np.pad(a, pad, mode="edge"), axis=axis, dtype=np.float64)
    n = a.shape[axis]
    hi = np.take(c, np.arange(2 * r + 1, 2 * r + 1 + n), axis=axis)
    lo = np.take(c, np.arange(0, n), axis=axis)
    return ((hi - lo) / (2 * r + 1)).astype(np.float32)


def blur(a, ry, rx=None, passes=3):
    rx = ry if rx is None else rx
    for _ in range(passes):
        a = box1d(box1d(a, ry, 0), rx, 1)
    return a


def smooth_noise(rng, shape, r, passes=3):
    n = blur(rng.standard_normal(shape).astype(np.float32), r, r, passes)
    return (n - n.mean()) / (n.std() + 1e-8)


def shear_rows(a, k):
    h, w = a.shape
    idx = (np.arange(w)[None, :] + np.round(np.arange(h)[:, None] * k).astype(int)) % w
    return np.take_along_axis(a, idx, axis=1)


def stroke_field(rng, shape):
    """Directional pigment dabs: elongated noise at +/-28 deg, blended by a slow mask."""
    h, w = shape
    out = []
    for k in (0.42, -0.42):
        n = rng.standard_normal((h, w)).astype(np.float32)
        n = shear_rows(n, k)
        n = blur(n, SS, 5 * SS, 2)                    # broad flat dabs ~1.5 x 6 px, never threads
        out.append(shear_rows(n, -k))
    m = np.clip(smooth_noise(rng, shape, 14 * SS) * 0.5 + 0.5, 0, 1)
    f = out[0] * m + out[1] * (1 - m)
    return (f - f.mean()) / (f.std() + 1e-8)


def kuwahara(rgb, mask, r):
    """Weighted 4-quadrant Kuwahara on straight colour, opaque pixels only."""
    h, w = mask.shape
    L = rgb @ np.array([0.299, 0.587, 0.114], np.float32)
    chans = [rgb[..., i] * mask for i in range(3)] + [mask, L * mask, L * L * mask]

    def integral(c):
        p = np.pad(c, ((r + 1, r), (r + 1, r)), mode="constant").astype(np.float64)
        return p.cumsum(0).cumsum(1)
    I = [integral(c) for c in chans]
    s = r + 1
    best_var = np.full((h, w), np.inf)
    best = np.zeros((h, w, 3), np.float32)
    ys, xs = np.mgrid[0:h, 0:w]
    for oy, ox in ((-r, -r), (-r, 0), (0, -r), (0, 0)):
        y0, x0 = ys + oy + r, xs + ox + r        # top-left of the window in padded coords (+1 via cumsum)
        def S(Ic):
            return Ic[y0 + s, x0 + s] - Ic[y0, x0 + s] - Ic[y0 + s, x0] + Ic[y0, x0]
        sw = S(I[3])
        ok = sw > 0.5 * s * s
        sw_ = np.maximum(sw, 1e-6)
        mean = np.stack([S(I[i]) / sw_ for i in range(3)], -1)
        mL = S(I[4]) / sw_
        var = np.where(ok, S(I[5]) / sw_ - mL * mL, np.inf)
        take = var < best_var
        best_var = np.where(take, var, best_var)
        best[take] = mean[take]
    found = np.isfinite(best_var)
    out = rgb.copy()
    out[found] = best[found]
    return out


def bilinear(img, xs, ys):
    """Sample img (H,W,C) at float coords; outside is transparent (zeros)."""
    h, w = img.shape[:2]
    p = np.pad(img, ((2, 2), (2, 2), (0, 0)), mode="constant")
    x = np.clip(xs + 2, 0, w + 2.999)
    y = np.clip(ys + 2, 0, h + 2.999)
    x0, y0 = np.floor(x).astype(int), np.floor(y).astype(int)
    fx, fy = (x - x0)[..., None], (y - y0)[..., None]
    return ((p[y0, x0] * (1 - fx) + p[y0, x0 + 1] * fx) * (1 - fy)
            + (p[y0 + 1, x0] * (1 - fx) + p[y0 + 1, x0 + 1] * fx) * fy)


def gouache(img, key, grounded):
    """img: straight RGBA (sRGB-encoded) at SS x 128 px/m -> straight RGBA at 128 px/m."""
    rng = np.random.default_rng(SEED + zlib.crc32(key.encode()))
    h, w = img.shape[:2]
    rgb, a = img[..., :3].copy(), img[..., 3].copy()
    solid = (a > 0.985).astype(np.float32)
    # a) edge-preserving oil-dab smoothing (keeps the flat gouache blocks, rounds AO into dabs)
    k = kuwahara(rgb, solid, SS)
    rgb = np.where(solid[..., None] > 0, 0.5 * k + 0.5 * rgb, rgb)
    # b) directional pigment dabs (value + a whisper of warm/cool temperature), zero-mean
    st = np.clip(stroke_field(rng, (h, w)), -2.5, 2.5)
    temp = np.clip(smooth_noise(rng, (h, w), 5 * SS), -2.5, 2.5)
    rgb = rgb * (1.0 + 0.024 * st[..., None])
    rgb = rgb + 0.006 * temp[..., None] * np.array([1.0, 0.42, -0.62], np.float32)
    # c) soft dry-brush tooth (very fine, static, +/-1%)
    tooth = blur(rng.standard_normal((h, w)).astype(np.float32), 1, 1, 1)
    tooth /= tooth.std() + 1e-8
    rgb = rgb * (1.0 + 0.008 * np.clip(tooth, -2.5, 2.5)[..., None])
    rgb = np.clip(rgb, 0.0, 1.0)
    # d) organic bristle-edge displacement (smooth ~1 px wobble + a fine 0.3 px jitter), premultiplied
    dx = smooth_noise(rng, (h, w), 6 * SS) * (0.70 * SS) + smooth_noise(rng, (h, w), SS, 2) * (0.12 * SS)
    dy = smooth_noise(rng, (h, w), 6 * SS) * (0.70 * SS) + smooth_noise(rng, (h, w), SS, 2) * (0.12 * SS)
    if grounded:   # feet and waterline stay planted exactly on the baseline row
        ramp = np.clip((h - 1 - np.arange(h)) / (8.0 * SS), 0, 1)[:, None]
        dx, dy = dx * ramp, dy * ramp
    pm = np.concatenate([rgb * a[..., None], a[..., None]], -1)
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
    pm = bilinear(pm, xs + dx, ys + dy)
    # e) box downsample (premultiplied) to exactly 128 px/m
    H, W = h // SS, w // SS
    pm = pm[:H * SS, :W * SS].reshape(H, SS, W, SS, 4).mean((1, 3))
    a = np.clip(pm[..., 3], 0, 1)
    a[a < 1.0 / 512] = 0.0
    rgb = np.where(a[..., None] > 0, pm[..., :3] / np.maximum(a[..., None], 1e-6), 0.0)
    return np.concatenate([np.clip(rgb, 0, 1), a[..., None]], -1)


def dilate_fill(rgb, known, iters):
    rgb, known = rgb.copy(), known.copy()
    h, w = known.shape
    for _ in range(iters):
        if known.all():
            break
        pr = np.pad(rgb * known[..., None], ((1, 1), (1, 1), (0, 0)))
        pk = np.pad(known.astype(np.float32), 1)
        acc = np.zeros_like(rgb)
        cnt = np.zeros((h, w), np.float32)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if dy == 0 and dx == 0:
                    continue
                acc += pr[1 + dy:1 + dy + h, 1 + dx:1 + dx + w]
                cnt += pk[1 + dy:1 + dy + h, 1 + dx:1 + dx + w]
        new = (~known) & (cnt > 0)
        rgb[new] = acc[new] / cnt[new][:, None]
        known |= new
    return rgb, known


def pull_push(rgb, known):
    """Fill every unknown pixel with a smooth multi-scale average of the known colours."""
    levels = [(rgb * known[..., None], known.astype(np.float32))]
    while min(levels[-1][1].shape) > 1:
        c, wgt = levels[-1]
        h, w = wgt.shape
        hp, wp = h + (h & 1), w + (w & 1)
        c = np.pad(c, ((0, hp - h), (0, wp - w), (0, 0)))
        wgt = np.pad(wgt, ((0, hp - h), (0, wp - w)))
        levels.append((c.reshape(hp // 2, 2, wp // 2, 2, 3).sum((1, 3)), wgt.reshape(hp // 2, 2, wp // 2, 2).sum((1, 3))))
    filled = None
    for c, wgt in reversed(levels):
        cur = np.where(wgt[..., None] > 0, c / np.maximum(wgt[..., None], 1e-9), 0)
        if filled is not None:
            up = np.repeat(np.repeat(filled, 2, 0), 2, 1)[:wgt.shape[0], :wgt.shape[1]]
            cur = np.where(wgt[..., None] > 0, cur, up)
        filled = cur
    return np.where(known[..., None], rgb, filled)


def bleed(rgba):
    """Premultiply-safe colour bleed: every transparent pixel takes the colour of the nearest paint."""
    known = rgba[..., 3] > 0
    rgb, known2 = dilate_fill(rgba[..., :3], known, 6)
    rgb = pull_push(rgb, known2)
    return np.concatenate([rgb, rgba[..., 3:4]], -1)


# ----------------------------------------------------------------------------
# 4. Packing + manifest
# ----------------------------------------------------------------------------
def shelf_pack(sizes, W, H, grounded):
    """Shelf packer. A grounded rect's hard baseline is kept mid-way inside an 8 px WebP block
    ((y + h) % 8 == 4) so the transparent rows just under the feet / waterline share a block with
    paint and keep their bled colour (libwebp flattens fully transparent blocks in lossy mode)."""
    order = sorted(sizes, key=lambda k: (-sizes[k][1], -sizes[k][0]))
    x, y, shelf_h, pos = GAP_PX, GAP_PX, 0, {}
    for k in order:
        w, h = sizes[k]
        if x + w + GAP_PX > W:
            x, y, shelf_h = GAP_PX, y + shelf_h + GAP_PX, 0
        dy = (4 - (y + h)) % 8 if k in grounded else 0
        if x + w + GAP_PX > W or y + dy + h + GAP_PX > H:
            return None
        pos[k] = (x, y + dy)
        x += w + GAP_PX
        shelf_h = max(shelf_h, h + dy)
    return pos


def choose_atlas(sizes, grounded):
    cands = sorted({(w, h) for w in (256, 512, 1024, 2048, 4096) for h in (256, 512, 1024, 2048, 4096)
                    if max(w, h) <= 4 * min(w, h)}, key=lambda d: (d[0] * d[1], abs(math.log2(d[0] / d[1]))))
    for W, H in cands:
        pos = shelf_pack(sizes, W, H, grounded)
        if pos:
            return (W, H), pos
    raise RuntimeError("cast does not fit a 4096 atlas")


def r4(x):
    return round(float(x), 4)


def r2(x):
    return round(float(x), 2)


def has_scale_key(o):
    if isinstance(o, dict):
        return any(k == "scale" or has_scale_key(v) for k, v in o.items())
    if isinstance(o, list):
        return any(has_scale_key(v) for v in o)
    return False


def alpha_bounds(a, thr=0.5):
    ys, xs = np.nonzero(a > thr)
    return xs.min(), xs.max() + 1, ys.min(), ys.max() + 1


# ----------------------------------------------------------------------------
# 5. Inspection sheet
# ----------------------------------------------------------------------------
def crop(atlas, rect):
    x, y, w, h = rect
    return atlas[y:y + h, x:x + w]


def resize_straight(img, f):
    """Naive straight-alpha resample (stricter than premultiplied: exposes any un-bled edge colour)."""
    if f == 1:
        return img
    if f > 1:
        return np.repeat(np.repeat(img, int(f), 0), int(f), 1)
    n = int(round(1 / f))
    h, w = (img.shape[0] // n) * n, (img.shape[1] // n) * n
    return img[:h, :w].reshape(h // n, n, w // n, n, 4).mean((1, 3))


def rotate_about(img, piv, deg):
    """Rotate a straight RGBA sprite about pixel pivot; returns (img, new pivot). +deg = clockwise on screen."""
    h, w = img.shape[:2]
    R = int(math.ceil(math.hypot(max(piv[0], w - piv[0]), max(piv[1], h - piv[1])))) + 2
    ys, xs = np.mgrid[0:2 * R, 0:2 * R].astype(np.float32)
    t = math.radians(deg)
    X, Y = xs + 0.5 - R, ys + 0.5 - R
    sx = math.cos(t) * X + math.sin(t) * Y + piv[0] - 0.5
    sy = -math.sin(t) * X + math.cos(t) * Y + piv[1] - 0.5
    pm = np.concatenate([img[..., :3] * img[..., 3:4], img[..., 3:4]], -1)
    out = bilinear(pm, sx, sy)
    a = out[..., 3:4]
    rgb = np.where(a > 0, out[..., :3] / np.maximum(a, 1e-6), 0)
    return np.concatenate([rgb, a], -1), (R, R)


def over(canvas, spr, x, y):
    """Composite straight RGBA sprite onto an opaque RGB canvas with its top-left at (x, y) (ints)."""
    h, w = spr.shape[:2]
    H, W = canvas.shape[:2]
    x0, y0, x1, y1 = max(0, x), max(0, y), min(W, x + w), min(H, y + h)
    if x0 >= x1 or y0 >= y1:
        return
    s = spr[y0 - y:y1 - y, x0 - x:x1 - x]
    a = s[..., 3:4]
    canvas[y0:y1, x0:x1] = s[..., :3] * a + canvas[y0:y1, x0:x1] * (1 - a)


def line(canvas, p0, p1, rgb, width=1.2):
    x0, y0 = p0
    x1, y1 = p1
    xa, xb = int(max(0, min(x0, x1) - 3)), int(min(canvas.shape[1], max(x0, x1) + 3))
    ya, yb = int(max(0, min(y0, y1) - 3)), int(min(canvas.shape[0], max(y0, y1) + 3))
    ys, xs = np.mgrid[ya:yb, xa:xb].astype(np.float32) + 0.5
    dx, dy = x1 - x0, y1 - y0
    L2 = dx * dx + dy * dy
    t = np.clip(((xs - x0) * dx + (ys - y0) * dy) / L2, 0, 1)
    d = np.hypot(xs - (x0 + t * dx), ys - (y0 + t * dy))
    a = np.clip(width / 2 + 0.5 - d, 0, 1)[..., None]
    canvas[ya:yb, xa:xb] = np.array(rgb, np.float32) * a + canvas[ya:yb, xa:xb] * (1 - a)


def build_sheet(path, atlas, man):
    S = man["sprites"]

    def spr(k):
        return crop(atlas, S[k]["rect"])

    def friend(pk, f, wave):
        """Assemble one friend at factor f; returns (canvas RGBA, feet anchor px)."""
        body = S[pk + "_body"]
        bw_, bh = body["rect"][2], body["rect"][3]
        pad = 120
        cv = np.zeros((bh + 2 * pad, bw_ + 2 * pad, 4), np.float32)

        def put(img, x, y):
            h, w = img.shape[:2]
            a = img[..., 3:4]
            d = cv[y:y + h, x:x + w]
            out_a = a + d[..., 3:4] * (1 - a)
            out_rgb = (img[..., :3] * a + d[..., :3] * d[..., 3:4] * (1 - a)) / np.maximum(out_a, 1e-6)
            cv[y:y + h, x:x + w] = np.concatenate([out_rgb, out_a], -1)
        arms = sorted(body["arms"], key=lambda k: S[k]["layer"] != "behind")
        behind = [k for k in arms if S[k]["layer"] == "behind"]
        front = [k for k in arms if S[k]["layer"] == "front"]

        def put_arm(k):
            a = S[k]
            img, piv = spr(k), a["pivot"]
            if wave:
                img, piv = rotate_about(img, piv, wave if a["layer"] == "front" else wave + 22)
            sh = body["shoulders"][k]
            put(img, int(round(pad + sh[0] - piv[0])), int(round(pad + sh[1] - piv[1])))
        for k in behind:
            put_arm(k)
        put(spr(pk + "_body"), pad, pad)
        for k in front:
            put_arm(k)
        ax = pad + body["anchor"][0] * bw_
        ay = pad + bh
        x0, x1, y0, y1 = alpha_bounds(cv[..., 3], 0.004)
        x0, y0 = max(0, x0 - 4), max(0, y0 - 4)
        x1, y1 = min(cv.shape[1], x1 + 4), max(y1, ay)
        return resize_straight(cv[y0:y1, x0:x1], f), ((ax - x0) * f, (ay - y0) * f)

    rows = []
    for bg in (NIGHT, DAY):
        bgc = np.array(bg, np.float32) / 255.0
        # --- overview at 64 px/m: skier - tow line - boat - dock with all four friends on their seats
        f = 0.5
        Wm = 22.5
        cv = np.ones((250, int(Wm * PX_PER_M * f), 3), np.float32) * bgc
        wl = 205                                    # waterline row
        sk, bt, dk = S["skier"], S["boat"], S["dock"]
        x_sk = 30
        skimg = resize_straight(spr("skier"), f)
        over(cv, skimg, x_sk, wl - skimg.shape[0])
        hand = (x_sk + sk["anchors"]["handle"][0] * sk["rect"][2] * f, wl - sk["anchors"]["handle"][1] * sk["rect"][3] * f)
        btimg = resize_straight(spr("boat"), f)
        x_bt = int(hand[0] + 5.6 * PX_PER_M * f - bt["anchors"]["pylon"][0] * bt["rect"][2] * f)
        pyl = (x_bt + bt["anchors"]["pylon"][0] * bt["rect"][2] * f, wl - bt["anchors"]["pylon"][1] * bt["rect"][3] * f)
        line(cv, hand, pyl, (0.93, 0.89, 0.78), 1.0)
        over(cv, btimg, x_bt, wl - btimg.shape[0])
        dimg = resize_straight(spr("dock"), f)
        x_dk = x_bt + btimg.shape[1] + int(1.2 * PX_PER_M * f)
        over(cv, dimg, x_dk, wl - dimg.shape[0])
        for seat in sorted(man["dockSeats"], key=lambda s: -s["pos"][2]):
            img, (fx, fy) = friend(seat["sprite"], f, 0)
            px = x_dk + seat["uv"][0] * dk["rect"][2] * f
            py = wl - seat["uv"][1] * dk["rect"][3] * f
            over(cv, img, int(round(px - fx)), int(round(py - fy)))
        rows.append(cv)
        # --- close-ups at 2x (true pixels): skier, boat 1x, friends at rest and waving
        sk2 = resize_straight(spr("skier"), 2)
        bt1 = spr("boat")
        h = max(sk2.shape[0], bt1.shape[0]) + 40
        cv2 = np.ones((h, 60 + sk2.shape[1] + 60 + bt1.shape[1] + 60, 3), np.float32) * bgc
        over(cv2, sk2, 60, h - 20 - sk2.shape[0])
        over(cv2, bt1, 60 + sk2.shape[1] + 60, h - 20 - bt1.shape[0])
        rows.append(cv2)
        imgs = [friend(pk, 2, wave) for wave in (0, 150) for pk in ("p0", "p1", "p2", "p3")]
        gap = 10
        hh = max(i[0].shape[0] for i in imgs)
        cv3 = np.ones((hh, sum(i[0].shape[1] for i in imgs) + gap * 9, 3), np.float32) * bgc
        x = gap
        for img, (fx, fy) in imgs:
            over(cv3, img, x, hh - img.shape[0])
            x += img.shape[1] + gap
        rows.append(cv3)
    Wmax = max(r.shape[1] for r in rows)
    sheet = []
    for i, r in enumerate(rows):
        bgc = r[0, 0]
        if r.shape[1] < Wmax:
            r = np.concatenate([r, np.ones((r.shape[0], Wmax - r.shape[1], 3), np.float32) * bgc], 1)
        sheet.append(r)
        if i == 2:
            sheet.append(np.ones((6, Wmax, 3), np.float32) * 0.5)
    out = np.concatenate(sheet, 0)
    write_png8(path, np.concatenate([out, np.ones(out.shape[:2] + (1,), np.float32)], -1))
    return out.shape


# ----------------------------------------------------------------------------
# main
# ----------------------------------------------------------------------------
def main():
    tmp = KEEP_TMP or tempfile.mkdtemp(prefix="hero-cast-")
    os.makedirs(tmp, exist_ok=True)
    meshes, anchors = bw.build_all()
    by = {m.name: m for m in meshes}
    seat_of = {s["name"]: s for s in anchors["dockSeats"]}
    scn, cam = setup_scene()

    sprites, frames, info = {}, {}, {}
    for key, mesh, parts, kind in SPRITES:
        mb = by[mesh]
        yaw = seat_of[mesh]["yaw"] if mesh in seat_of else 0.0
        extra = None
        if kind == "arm":
            extra = shoulder_cap(mb, parts[0], mesh)
        verts, tris = collect(mb, parts, yaw, extra)
        grounded = kind != "arm"
        dist = AO_DIST["person" if mesh.startswith("person") else mesh]
        img, fr = render_sprite(scn, cam, key, verts, tris, dist, grounded, mesh.startswith("person") and grounded, tmp)
        # sanity: the Blender camera frame must match the analytic projection (alpha bbox vs vertex bbox)
        x0, x1, y0, y1 = alpha_bounds(img[..., 3], 0.02)
        ex0 = (fr["umin"] - fr["u0"]) * PX_PER_M * SS
        ex1 = (fr["umax"] - fr["u0"]) * PX_PER_M * SS
        assert abs(x0 - ex0) <= 2.5 * SS and abs(x1 - ex1) <= 2.5 * SS, (key, x0, ex0, x1, ex1)
        paint = gouache(img, key, grounded)
        assert paint.shape[:2] == (fr["H"], fr["W"]), (key, paint.shape, fr)
        sprites[key] = paint
        frames[key] = fr
        R = Matrix.Rotation(yaw, 3, "Y")
        info[key] = {"mesh": mesh, "parts": parts, "kind": kind, "yaw": yaw, "R": R, "mb": mb}
        print("rendered %-8s %4dx%-4d px (%.3f x %.3f m)" % (key, fr["W"], fr["H"], fr["W"] / PX_PER_M,
                                                          fr["H"] / PX_PER_M))

    # ---- pack
    sizes = {k: (frames[k]["W"], frames[k]["H"]) for k in sprites}
    (AW, AH), pos = choose_atlas(sizes, {k for k, _, _, kind in SPRITES if kind != "arm"})
    atlas = np.zeros((AH, AW, 4), np.float32)
    for k, (x, y) in pos.items():
        w, h = sizes[k]
        atlas[y:y + h, x:x + w] = sprites[k]
    atlas = bleed(atlas)
    png = os.path.join(tmp, "atlas.png")
    write_png8(png, atlas)
    os.makedirs(os.path.dirname(os.path.abspath(OUT_WEBP)), exist_ok=True)
    ff("-i", png, "-c:v", "libwebp", "-lossless", "0", "-quality", "%g" % QUALITY, "-preset", "drawing",
       "-pix_fmt", "bgra", "-frames:v", "1", OUT_WEBP)
    nbytes = os.path.getsize(OUT_WEBP)

    # ---- manifest
    S = {}
    for key, mesh, parts, kind in SPRITES:
        fr, (x, y), inf = frames[key], pos[key], info[key]
        R, mb = inf["R"], inf["mb"]
        e = {"rect": [x, y, fr["W"], fr["H"]]}
        if kind == "arm":
            piv = R @ mb.parts[parts[0]][1]
            e["anchor"] = [r4(c) for c in to_uv(fr, piv)]
            e["pivot"] = [r2(c) for c in to_px(fr, piv)]
        else:
            e["anchor"] = [r4((0.0 - fr["u0"]) * PX_PER_M / fr["W"]), 0.0]
        e["metric"] = {"widthM": r4(fr["W"] / PX_PER_M), "heightM": r4(fr["H"] / PX_PER_M)}
        S[key] = e
        if key == "boat":
            pts = {"pylon": anchors["boatTowPylon"], "stern": anchors["boatStern"], "bow": anchors["boatBow"]}
            e["anchors"] = {n: [r4(c) for c in to_uv(fr, Vector(p))] for n, p in pts.items()}
            e["anchorsWorld"] = {n: [r4(c) for c in p] for n, p in pts.items()}
            e["label"] = "Classic compact ski runabout, 5.20 m overall (4.86 m hull + teak swim platform), 1.24 m centre pylon, driver + spotter"
        elif key == "skier":
            pts = {"handle": anchors["skierHandle"], "tail": anchors["skierTail"]}
            e["anchors"] = {n: [r4(c) for c in to_uv(fr, Vector(p))] for n, p in pts.items()}
            e["anchorsWorld"] = {n: [r4(c) for c in p] for n, p in pts.items()}
            e["label"] = "Adaptive water sit-skier on a 1.82 m ski, low coral cage, yellow PFD, tow handle"
        elif key == "dock":
            e["anchors"] = {"plankTopV": r4(bw.DOCK_TOP * COS_P * PX_PER_M / fr["H"])}
            e["label"] = "6.00 m weathered cedar pier, 6 pilings, X-bracing, coral life ring (no people)"
        elif kind == "body":
            pk = key.split("_")[0]
            e["label"] = PERSON_LABEL[pk]
            e["yaw"] = r4(inf["yaw"])
            head = [R @ mb.V[i] for t in mb.triangles() if t[4] == 2 for i in t[:3]]
            hp = [to_px(fr, p) for p in head]
            hx = [p[0] for p in hp]
            hy = [p[1] for p in hp]
            e["headPx"] = [r2((min(hx) + max(hx)) / 2), r2((min(hy) + max(hy)) / 2), r2(max(hx) - min(hx))]
            e["arms"], e["shoulders"] = [], {}
            for k2, m2, p2, kd2 in SPRITES:
                if kd2 == "arm" and m2 == mesh:
                    piv = R @ mb.parts[p2[0]][1]
                    e["arms"].append(k2)
                    e["shoulders"][k2] = [r2(c) for c in to_px(fr, piv)]
    for key, mesh, parts, kind in SPRITES:
        if kind == "arm":
            body = PERSON_KEY[mesh] + "_body"
            S[key]["body"] = body
            S[key]["shoulder"] = S[body]["shoulders"][key]
            S[key]["layer"] = "front" if parts[0] == 3 else "behind"   # arm_l is on the camera side (-Z)
            S[key]["side"] = "left(-Z, camera side)" if parts[0] == 3 else "right(+Z, far side)"

    dk = frames["dock"]
    seats = []
    for s in anchors["dockSeats"]:
        p = Vector(s["pos"])
        seats.append({"sprite": PERSON_KEY[s["name"]], "name": s["name"], "pos": [r4(c) for c in s["pos"]],
                      "yaw": r4(s["yaw"]), "uv": [r4(c) for c in to_uv(dk, p)]})

    # ---- measured metric summary from the encoded atlas (alpha > 0.5)
    dec = read_rgba8(OUT_WEBP)
    assert dec.shape[:2] == (AH, AW)

    def measured(k):
        x, y, w, h = S[k]["rect"]
        a = dec[y:y + h, x:x + w, 3]
        x0, x1, y0, y1 = alpha_bounds(a)
        return (x1 - x0) / PX_PER_M, (h - y0) / PX_PER_M, (x0, x1, y0, y1)
    bw_m, bh_m, _ = measured("boat")
    sw_m, sh_m, _ = measured("skier")
    dw_m, dh_m, _ = measured("dock")
    heights = {pk: measured(pk + "_body")[1] for pk in ("p0", "p1", "p2", "p3")}
    planks = [v for v in by["dock"].V if bw.DOCK_TOP - 0.06 < v.y < bw.DOCK_TOP + 0.01]
    deck_len = max(v.x for v in planks) - min(v.x for v in planks)
    metric = {
        "boatOverallM": r4(bw_m), "boatHeightAboveWaterM": r4(bh_m),
        "skierLengthM": r4(sw_m), "skierHeightAboveWaterM": r4(sh_m),
        "dockDeckLengthM": r4(deck_len), "dockOverallM": r4(dw_m), "dockHeightAboveWaterM": r4(dh_m),
        "dockOverallNote": "the coral life ring hangs ~0.12 m past the lake (-X) end of the 6.00 m deck",
        "personHeightsM": {k: r4(v) for k, v in heights.items()},
        "adultHeadWidthPx": {k: S[k + "_body"]["headPx"][2] for k in ("p0", "p2", "p3")},
        "pylonHeightM": r4(anchors["boatTowPylon"][1]),
        "note": "measured from the encoded atlas alpha (> 0.5) at 128 px/m; heights include the -1.5 deg pitch (cos = 0.99966)",
    }
    tol = 3.5 / PX_PER_M
    assert abs(bw_m - (bw.HULL_X1 - bw.PLATFORM_AFT)) <= tol, ("boat", bw_m)
    for k in S:   # every painted silhouette spans exactly its 1:1 geometry (brush wobble stays sub-3.5 px)
        mw = measured(k)[0]
        gw = frames[k]["umax"] - frames[k]["umin"]
        assert abs(mw - gw) <= tol, (k, "alpha width %.4f m vs geometry %.4f m" % (mw, gw))
    assert abs(deck_len - 6.0) <= 0.03, ("dock deck", deck_len)
    assert abs(sw_m - 1.82 * math.cos(bw.SKI_PITCH)) <= tol, ("skier", sw_m)
    for pk, target in (("p0", 1.72), ("p1", 1.22), ("p2", 1.38), ("p3", 1.66)):
        assert abs(heights[pk] - target) <= tol, (pk, heights[pk], target)
    hw = list(metric["adultHeadWidthPx"].values())
    assert max(hw) - min(hw) <= 4.0, ("adult head parity", hw)

    man = {
        "version": 1,
        "generator": "scripts/hero/build_cast_atlas.py (Blender %s, Cycles matte emission x AO, NumPy gouache pass)"
                     % bpy.app.version_string,
        "image": os.path.basename(OUT_WEBP),
        "bytes": nbytes,
        "pxPerMeter": PX_PER_M,
        "atlas": [AW, AH],
        "camera": {"projection": "orthographic", "pitchDeg": PITCH_DEG, "matches": "buildCamera pitch"},
        "conventions": {
            "world": "metres, +X right, +Y up, +Z into the screen; people face -X, boat and skier face +X",
            "rect": "[x, y, w, h] in atlas pixels, top-left origin",
            "anchor": "[u, v] normalised inside the rect, bottom-up; v = 0 is the rect bottom = waterline / feet baseline",
            "px": "pivot, shoulder, headPx: continuous pixels from the rect top-left (+y down, pixel centres at .5)",
            "arms": "draw 'behind' arms before the body and 'front' arms after it; rotate each arm about its pivot "
                    "and place the pivot on the body's shoulder",
            "alpha": "straight (unpremultiplied); RGB is bled through every transparent pixel, so premultiplied or "
                     "straight sampling and mipmaps are halo-free",
        },
        "dockPlankTopY": bw.DOCK_TOP,
        "dockSeats": seats,
        "wheelchairRollStart": [r4(c) for c in anchors["wheelchairRollStart"]],
        "sprites": S,
        "metric": metric,
    }
    assert not has_scale_key(man), "manifest must not carry a scale key"
    with open(OUT_JSON, "w") as fh:
        json.dump(man, fh, indent=1)
        fh.write("\n")

    # ---- halo audit on the decoded WebP: straight-alpha bilinear sample halfway between every painted pixel
    # (a > 0.5) and its transparent neighbour, vs the ideal (paint colour at that coverage). Background-independent.
    lum = np.array([0.2126, 0.7152, 0.0722], np.float32)
    devs = []
    for A, B in ((dec[:, :-1], dec[:, 1:]), (dec[:-1], dec[1:])):
        m = ((A[..., 3] > 0.5) & (B[..., 3] == 0)) | ((B[..., 3] > 0.5) & (A[..., 3] == 0))
        mid = (A + B) / 2
        src = np.where(A[..., 3:4] > 0.5, A[..., :3], B[..., :3])
        devs.append(np.abs(((mid[..., :3] - src) * mid[..., 3:4]) @ lum)[m])
    dev = np.concatenate(devs)
    audit = {"boundarySamples": int(dev.size), "lumaErrP95": round(float(np.percentile(dev, 95)), 4),
             "lumaErrP99": round(float(np.percentile(dev, 99)), 4), "lumaErrMax": round(float(dev.max()), 4)}
    assert audit["lumaErrP99"] <= 0.07 and audit["lumaErrMax"] <= 0.10, ("edge halo", audit)
    print("\n=== hero-cast-v1 ===")
    print("atlas %dx%d  webp %d bytes (%.1f KB, budget %d KB)" % (AW, AH, nbytes, nbytes / 1024, MAX_BYTES // 1024))
    for k in S:
        print("  %-8s rect %-22s anchor %s" % (k, S[k]["rect"], S[k]["anchor"]))
    print("metric:", json.dumps(metric))
    print("halo audit (straight bilinear at paint/transparent boundaries, luma error 0..1):", json.dumps(audit))
    assert nbytes <= MAX_BYTES, "webp too large: %d > %d" % (nbytes, MAX_BYTES)
    if SHEET:
        shp = build_sheet(SHEET, dec, man)
        print("sheet: %s (%dx%d)" % (SHEET, shp[1], shp[0]))
    if not KEEP_TMP:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
