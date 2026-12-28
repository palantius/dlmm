"""The opening of palantius.app: a colossal doorway in bone marble, and one leaf of its green enamel doors.
blender -b -P portal.py -- <out.png> <width> <samples> portal|leaf
The page puts the leaves (mirrored) behind the doorway's transparent opening and swings them (css/intro.css). Units: the
opening is 11 x 16 with its sill at z = 0; the camera stands 40 away, level with the opening's middle (z = 8)."""
import bpy, math, os, sys
from mathutils import Vector
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import stone
out, W, S, part = sys.argv[sys.argv.index('--') + 1:]; W, S = int(W), int(S)
bpy.ops.wm.read_factory_settings(use_empty=True); sc = bpy.context.scene; stone.setup(sc); stone.Q = .7
G = stone.G; M = stone.marble('wall', .30, (.42, .10)); C = stone.marble('shaft', .62, (.40, .12)); stone.M = C
def metal(name, col, rough, met=1.0, coat=0.0):
    m = bpy.data.materials.new(name); m.use_nodes = True; b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = (*col, 1); b.inputs['Metallic'].default_value = met; b.inputs['Roughness'].default_value = rough; b.inputs['Coat Weight'].default_value = coat; return m
B = metal('brass', (.86, .76, .50), .24)                       # pale brass, close to bone
D = metal('leaf', (.010, .115, .052), .24, .55, .7)            # the doors' body: deep green under a clear coat
K = metal('leaf2', (.016, .200, .090), .20, .45, .9)           # their raised frames
def cube(x0, z0, w, h, y0, d, m, bev=.03):                     # y0 is the back, d comes toward the camera
    bpy.ops.mesh.primitive_cube_add(size=1, location=(x0 + w / 2, y0 - d / 2, z0 + h / 2)); o = bpy.context.object
    o.scale = (w, d, h); bpy.ops.object.transform_apply(scale=True)
    if bev: b = o.modifiers.new('b', 'BEVEL'); b.width = bev; b.segments = 4
    o.data.materials.append(m); return o
def frame(x, z, w, h, t, y, d, m, bev=.03):
    cube(x, z, w, t, y, d, m, bev); cube(x, z + h - t, w, t, y, d, m, bev); cube(x, z + t, t, h - 2 * t, y, d, m, bev); cube(x + w - t, z + t, t, h - 2 * t, y, d, m, bev)
def key(x, z, s, y, d, m, rot=False, bev=.012):                # one turn of the Greek key
    for (a, b, c, e) in ((0, 0, 1.0, .14), (0, .14, .14, .86), (.14, .72, .76, .86), (.62, .30, .76, .72), (.32, .30, .62, .44)):
        if rot: a, b, c, e = b, 1 - c, e, 1 - a
        cube(x + a * s, z + b * s, (c - a) * s, (e - b) * s, y, d, m, bev)
def sphere(x, y, z, r, m, sy=1.0):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=40, ring_count=20, radius=r, location=(x, y, z)); o = bpy.context.object; o.scale = (1, sy, 1); o.data.materials.append(m); o.data.shade_smooth(); return o
def torus(x, y, z, R, r, m, rot=(math.pi / 2, 0, 0)):
    bpy.ops.mesh.primitive_torus_add(major_radius=R, minor_radius=r, major_segments=96, minor_segments=20, location=(x, y, z), rotation=rot); o = bpy.context.object; o.data.materials.append(m); o.data.shade_smooth(); return o
def area(loc, tgt, size, power, col):
    l = bpy.data.lights.new('a', 'AREA'); l.size = size; l.energy = power; l.color = col; o = bpy.data.objects.new('a', l); sc.collection.objects.link(o); o.location = loc
    o.rotation_euler = (Vector(tgt) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
r = sc.render

if part == 'leaf':
    LW, LH = 5.5, 16.0; ox = -LW
    cube(ox, 0, LW, LH, 0, .5, D, .03)
    frame(ox + .10, .10, LW - .14, LH - .20, .34, -.5, .20, K, .05); frame(ox + .52, .52, LW - .98, LH - 1.04, .06, -.5, .16, B, .02)
    # rails with their studs, and the key inlaid in bone between them
    rails = (4.55, 10.50)
    for z in rails:
        cube(ox + .58, z, LW - 1.10, .95, -.5, .22, K, .05)
        n = 5; s = (LW - 1.46) / n
        for i in range(n): key(ox + .76 + i * s, z + .14, s * .80, -.72, .07, C)
    for z in (.92, 14.62):
        n = 5; s = (LW - 1.46) / n
        for i in range(n): sphere(ox + .76 + s * (i + .5), -.56, z + .16, .15, B, .7)
    # two coffered panels, one inside the other, with a boss at each corner
    for (z, h) in ((1.45, 2.95), (11.60, 2.85)):
        frame(ox + .80, z, LW - 1.54, h, .20, -.5, .24, K, .06); frame(ox + 1.16, z + .36, LW - 2.26, h - .72, .07, -.5, .14, B, .02)
        cube(ox + 1.42, z + .62, LW - 2.78, h - 1.24, -.5, .20, K, .10)
        cx, cz = ox + .80 + (LW - 1.54) / 2, z + h / 2
        torus(cx, -.74, cz, .46, .07, B); sphere(cx, -.72, cz, .28, C, .55)
        for sx in (-1, 1):
            for sz in (-1, 1): sphere(cx + sx * (LW - 1.86) / 2, -.76, cz + sz * (h - .32) / 2, .12, B, .7)
    # half of the sun shield, across the seam
    cz = 8.0
    def half(r0, r1, y, d, m, n=140):
        v, f = [], []
        for i in range(n + 1):
            a = math.pi / 2 + math.pi * i / n
            for (q, yy) in ((r0, y), (r1, y), (r1, y - d), (r0, y - d)): v.append((math.cos(a) * q, yy, cz + math.sin(a) * q))
        for i in range(n):
            for k in range(4): a, b = i * 4 + k, i * 4 + (k + 1) % 4; f.append((a, b, b + 4, a + 4))
        f.append((0, 1, 2, 3)); f.append((n * 4 + 3, n * 4 + 2, n * 4 + 1, n * 4))
        o = stone.mesh('ring', v, f, m, autosmooth=30); b = o.modifiers.new('b', 'BEVEL'); b.width = .025; b.segments = 3
    half(0, 2.30, -.5, .16, K); half(2.12, 2.30, -.66, .14, B); half(1.02, 1.14, -.66, .16, B); half(0, .94, -.66, .20, C)
    for i in range(12):
        a = math.pi / 2 + math.pi * (i + .5) / 12; q = 1.62; o = cube(0, 0, .15, .84 if i % 2 else .58, 0, .12, C if i % 2 else B, .04); o.location = (math.cos(a) * q, -.72, cz + math.sin(a) * q); o.rotation_euler = (0, math.pi / 2 - a, 0)
    # the ring to pull it by, on its lion's boss
    sphere(-3.42, -.62, cz + .55, .26, B, .8); torus(-3.42, -.92, cz + .02, .50, .075, B, (math.pi / 2 - .16, 0, 0))
    area((3, -11, 19), (-2.7, 0, 8), 3.0, 2300, (1, .96, .86)); area((-11, -9, 9), (-2.7, 0, 8), 5, 700, (.80, 1, .88)); area((-2.7, -9, -4), (-2.7, 0, 5), 4, 260, (.7, 1, .82))
    bg, view = .75, -.05
    cam = bpy.data.cameras.new('c'); cam.type = 'ORTHO'; cam.sensor_fit = 'HORIZONTAL'; cam.ortho_scale = LW; o = bpy.data.objects.new('c', cam); o.location = (-LW / 2, -30, LH / 2); r.resolution_x = W; r.resolution_y = round(W * LH / LW)
else:
    OW, OH, RD = 5.5, 16.0, 2.5                                # half the opening, its height, the depth of the reveal
    X, TOP = 30, 33
    # the wall, in courses
    course = 2.0
    for sx in (-1, 1): cube(OW if sx > 0 else -X, 0, X - OW, TOP, RD, RD, M, 0)
    cube(-OW - .05, OH, 2 * OW + .1, TOP - OH, RD, RD, M, 0)
    j = metal('joint', (.33, .37, .30), .9, 0)
    for i in range(1, 16):
        z = i * course
        for sx in (-1, 1): cube(7.6 if sx > 0 else -X, z, X - 7.6, .035, 0, .012, j, 0)
        for k in range(8):
            x = 8.9 + k * 3.4 + (1.7 if i % 2 else 0)
            for sx in (-1, 1): cube(sx * x, z - course, .035, course, 0, .012, j, 0)
    # the door case: three steps of marble, an enamel line between them, the key climbing both jambs
    for sx in (-1, 1):
        a = lambda w0, w1: (sx * w0 if sx > 0 else -w1)
        cube(a(OW, OW + .22), 0, .22, OH + .22, RD - .02, RD + .28, G, .04)
        cube(a(OW + .22, OW + 1.34), 0, 1.12, OH + .22, 0, .42, M, .05); cube(a(OW + 1.34, OW + 1.46), 0, .12, OH + 2.5, 0, .50, G, .03); cube(a(OW + 1.46, OW + 1.86), 0, .40, OH + 2.5, 0, .72, M, .06)
        n = 17; s = (OH + .1) / n
        for i in range(n): key(a(OW + .22, OW + 1.34) + .20, .08 + i * s, .74, -.42, .10, G, True)
    cube(-OW - .22, OH, 2 * OW + .44, .22, RD - .02, RD + .28, G, .04)
    cube(-OW - 1.34, OH + .22, 2 * OW + 2.68, 1.90, 0, .46, M, .05); cube(-OW - 1.46, OH + 2.12, 2 * OW + 2.92, .14, 0, .56, G, .03); cube(-OW - 1.86, OH + 2.26, 2 * OW + 3.72, .36, 0, .95, M, .06)
    font = bpy.data.fonts.load(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'web', 'bot', 'assets', 'fonts', 'GFSDidot-Regular.ttf'))
    t = bpy.data.curves.new('name', 'FONT'); t.body = 'PALANTIUS'; t.font = font; t.size = 1.62; t.space_character = 1.34; t.extrude = .07; t.bevel_depth = .022; t.bevel_resolution = 3; t.offset = .012; t.align_x = 'CENTER'
    o = bpy.data.objects.new('name', t); sc.collection.objects.link(o); o.rotation_euler = (math.pi / 2, 0, 0); o.location = (.1, -.50, OH + .64); t.materials.append(G)
    # two pairs of colossal columns carry the entablature
    cs = .868; proto = stone.column(); ct = 21.69 * cs
    for i, x in enumerate((-19.4, -10.1, 10.1, 19.4)):
        e = bpy.data.objects.new('col', None); sc.collection.objects.link(e); e.location = (x, -3.0, 0); e.scale = (cs,) * 3
        for p in proto:
            q = p if i == 0 else p.copy()
            if i: sc.collection.objects.link(q)
            q.parent = e
    F = -3.0 + 1.3                                             # face plane the entablature hangs from
    cube(-X, ct, 2 * X, .9, 0, 4.4, M, .05); cube(-X, ct + .9, 2 * X, .9, 0, 4.6, M, .05); cube(-X, ct + 1.8, 2 * X, .22, 0, 4.9, G, .04)
    cube(-X, ct + 2.02, 2 * X, 1.9, 0, 4.4, M, .02)
    s = 1.62
    for i in range(-15, 16): key(i * s - .7, ct + 2.24, 1.44, -4.4, .16, G)
    cube(-X, ct + 3.92, 2 * X, .22, 0, 4.9, G, .04)
    for i in range(-24, 25): cube(i * 1.05 - .29, ct + 4.14, .58, .62, 0, 5.0, M, .04)
    cube(-X, ct + 4.76, 2 * X, .75, 0, 5.8, M, .06); cube(-X, ct + 5.51, 2 * X, .2, 0, 6.0, G, .04)
    pz, hw, ph = ct + 5.7, 15.5, 6.2                           # a pediment over the door, with the sun shield
    v = [(-hw, -3.6, pz), (hw, -3.6, pz), (0, -3.6, pz + ph)]; stone.mesh('tri', v, [(0, 1, 2)], M, smooth=False)
    ang, L = math.atan2(ph, hw), math.hypot(ph, hw)
    for sx in (-1, 1):
        for (off, th, m, ex) in ((0, .5, M, 1.4), (.5, .16, G, 1.7), (.66, .34, M, 2.0)):
            o = cube(-L / 2 - .4, -th / 2, L + .8, th, (3.6 + ex) / 2, 3.6 + ex, m, .04); o.rotation_euler = (0, sx * ang, 0); d = off + th / 2 - .3
            o.location = (sx * hw / 2 + sx * math.sin(ang) * d, -(3.6 + ex) / 2, pz + ph / 2 + math.cos(ang) * d)
    torus(0, -3.8, pz + 2.35, 1.55, .17, G); sphere(0, -3.7, pz + 2.35, 1.2, C, .35)
    for i in range(20):
        a = 2 * math.pi * i / 20; o = cube(0, 0, .13, .46, 0, .16, G, .03); o.location = (math.cos(a) * 2.02, -3.75, pz + 2.35 + math.sin(a) * 2.02); o.rotation_euler = (0, math.pi / 2 - a, 0)
    # the sill and the stair down from it
    cube(-X, -1, 2 * X, 1, RD, RD + 5.4, M, .05)
    for i in range(9):
        cube(-X, -2 - i, 2 * X, 1, 0, 5.4 + (i + 1) * 1.5, M, .05); cube(-X, -1.30 - i, 2 * X, .13, 0, 5.43 + (i + 1) * 1.5, G, .02)
    area((-20, -34, 40), (0, 0, 9), 7, 21000, (1, .955, .86)); area((26, -30, 12), (0, 0, 9), 16, 5200, (.82, 1, .90))
    bg, view = .55, -.18
    UW, UH = 48.0, 39.0; cam = bpy.data.cameras.new('c'); cam.sensor_fit = 'HORIZONTAL'; cam.angle = 2 * math.atan(UW / 2 / 40); cam.shift_y = (11.5 - 8) / UW
    o = bpy.data.objects.new('c', cam); o.location = (0, -40, 8); r.resolution_x = W; r.resolution_y = round(W * UH / UW); r.film_transparent = True

sc.collection.objects.link(o); o.rotation_euler = (math.pi / 2, 0, 0); sc.camera = o
w = bpy.data.worlds.new('w'); sc.world = w; w.use_nodes = True; w.node_tree.nodes['Background'].inputs[0].default_value = (.92, .95, .88, 1); w.node_tree.nodes['Background'].inputs[1].default_value = bg
r.filepath = out; r.image_settings.file_format = 'PNG'; r.image_settings.color_mode = 'RGBA'
sc.view_settings.view_transform = 'Khronos PBR Neutral'; sc.view_settings.exposure = view
r.engine = 'CYCLES'; sc.cycles.samples = S; sc.cycles.use_denoising = True
p = bpy.context.preferences.addons['cycles'].preferences
try:
    p.compute_device_type = 'METAL'; p.get_devices(); [setattr(d, 'use', True) for d in p.devices]; sc.cycles.device = 'GPU'
except Exception as ex: print('cpu', ex)
bpy.ops.render.render(write_still=True)
