"""The Palantius vista: a colossal Ionic gate on a stair, green mountains and pale haze behind it.
Run: blender -b -P gate.py -- <out.png> <width> <height> <samples> [wide|tall]"""
import bpy, math, os, random, sys
from mathutils import Vector, noise
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import stone
out, W, H, S = sys.argv[sys.argv.index('--') + 1:][:4]
shape = (sys.argv[sys.argv.index('--') + 1:] + ['wide'])[4]
W, H, S = int(W), int(H), int(S)
bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene; stone.setup(sc); stone.Q = .3
G = stone.G
M = stone.marble('wall', .16, (.42, .10)); C = stone.marble('shaft', .5, (.34, .08)); stone.M = C
HAZE = (.80, .87, .77)

def mat(name, build, rough=.8, k=None):
    """Principled surface that fades into the haze with distance from the camera."""
    m = bpy.data.materials.new(name); m.use_nodes = True; nt = m.node_tree; b = nt.nodes['Principled BSDF']
    b.inputs['Roughness'].default_value = rough
    c = build(nt); 
    if hasattr(c, 'node'): nt.links.new(c, b.inputs['Base Color'])
    else: b.inputs['Base Color'].default_value = (*c, 1)
    return haze(m, k) if k else m

def haze(m, k, base=0.0, low=60.0):
    nt = m.node_tree; o = next(n for n in nt.nodes if n.type == 'OUTPUT_MATERIAL'); src = o.inputs['Surface'].links[0].from_socket
    cd = nt.nodes.new('ShaderNodeCameraData'); ge = nt.nodes.new('ShaderNodeNewGeometry'); se = nt.nodes.new('ShaderNodeSeparateXYZ')
    nt.links.new(ge.outputs['Position'], se.inputs[0])
    def op(kind, a, b):
        n = nt.nodes.new('ShaderNodeMath'); n.operation = kind
        for i, v in enumerate((a, b)):
            if v is None: continue
            if hasattr(v, 'node'): nt.links.new(v, n.inputs[i])
            else: n.inputs[i].default_value = v
        return n.outputs[0]
    hz = op('EXPONENT', op('DIVIDE', op('MULTIPLY', se.outputs[2], -1.0), low), None)      # thicker near the valley floor
    dens = op('ADD', op('MULTIPLY', op('MINIMUM', hz, 1.6), .75), .25)
    f = op('SUBTRACT', 1.0, op('EXPONENT', op('MULTIPLY', op('DIVIDE', cd.outputs['View Distance'], -k), dens), None))
    f = op('MINIMUM', f, .97)
    e = nt.nodes.new('ShaderNodeEmission'); e.inputs[0].default_value = (*HAZE, 1); e.inputs[1].default_value = 1.0
    x = nt.nodes.new('ShaderNodeMixShader'); nt.links.new(f, x.inputs[0]); nt.links.new(src, x.inputs[1]); nt.links.new(e.outputs[0], x.inputs[2]); nt.links.new(x.outputs[0], o.inputs['Surface'])
    return m

haze(M, 2600); haze(C, 2600); haze(G, 2600)

# ---- ground and mountains
def rock(nt, green, stonec, snow_lo, snow_hi):
    bt = nt.nodes.new('ShaderNodeTexNoise'); bt.inputs['Scale'].default_value = .030; bt.inputs['Detail'].default_value = 14; bt.inputs['Roughness'].default_value = .66
    bp = nt.nodes.new('ShaderNodeBump'); bp.inputs['Strength'].default_value = .9; bp.inputs['Distance'].default_value = 26; g0 = nt.nodes.new('ShaderNodeNewGeometry')
    nt.links.new(g0.outputs['Position'], bt.inputs['Vector']); nt.links.new(bt.outputs[0], bp.inputs['Height']); nt.links.new(bp.outputs[0], nt.nodes['Principled BSDF'].inputs['Normal'])
    ge = nt.nodes.new('ShaderNodeNewGeometry'); s = nt.nodes.new('ShaderNodeSeparateXYZ'); nt.links.new(ge.outputs['Normal'], s.inputs[0])
    n = nt.nodes.new('ShaderNodeTexNoise'); n.inputs['Scale'].default_value = .06; n.inputs['Detail'].default_value = 10
    nt.links.new(ge.outputs['Position'], n.inputs['Vector'])
    a = nt.nodes.new('ShaderNodeMath'); a.operation = 'MULTIPLY_ADD'; a.inputs[1].default_value = .5; a.inputs[2].default_value = -.25; nt.links.new(n.outputs[0], a.inputs[0])
    b = nt.nodes.new('ShaderNodeMath'); b.operation = 'ADD'; nt.links.new(s.outputs[2], b.inputs[0]); nt.links.new(a.outputs[0], b.inputs[1])
    r = stone.ramp(nt, [(.50, stonec), (.66, tuple(.45 * x + .55 * y for x, y in zip(stonec, green))), (.80, green)]); nt.links.new(b.outputs[0], r.inputs[0])
    p = nt.nodes.new('ShaderNodeSeparateXYZ'); nt.links.new(ge.outputs['Position'], p.inputs[0])
    q = nt.nodes.new('ShaderNodeMath'); q.operation = 'MULTIPLY_ADD'; q.inputs[1].default_value = 1 / (snow_hi - snow_lo); q.inputs[2].default_value = -snow_lo / (snow_hi - snow_lo); nt.links.new(p.outputs[2], q.inputs[0])
    q2 = nt.nodes.new('ShaderNodeMath'); q2.operation = 'ADD'; q2.use_clamp = True; nt.links.new(q.outputs[0], q2.inputs[0]); nt.links.new(a.outputs[0], q2.inputs[1])
    x = nt.nodes.new('ShaderNodeMix'); x.data_type = 'RGBA'; nt.links.new(q2.outputs[0], x.inputs[0]); nt.links.new(r.outputs[0], x.inputs[6]); x.inputs[7].default_value = (.86, .85, .78, 1)
    return x.outputs[2]

def terrain(name, x0, x1, y0, y1, nx, ny, height, m):
    v, f = [], []
    for j in range(ny + 1):
        for i in range(nx + 1):
            x, y = x0 + (x1 - x0) * i / nx, y0 + (y1 - y0) * j / ny
            v.append((x, y, height(x, y)))
    for j in range(ny):
        for i in range(nx):
            a = j * (nx + 1) + i; f.append((a, a + 1, a + nx + 2, a + nx + 1))
    me = bpy.data.meshes.new(name); me.from_pydata(v, [], f); me.update(); me.shade_smooth()
    o = bpy.data.objects.new(name, me); sc.collection.objects.link(o); me.materials.append(m); return o

def ridge(x, y, seed, sx, amp):
    p = Vector((x / sx + seed, y / sx, seed * .37)); w = noise.noise_vector(p * 1.3) * .35
    r = noise.ridged_multi_fractal(p + w, .92, 2.05, 9, 1.0, 2.1)
    return amp * max(0, r / 2.6)

g = lambda x, c, w: math.exp(-((x - c) / w) ** 2)
def near(x, y):
    side = min(1, max(0, (abs(x) - 95) / 190)); side = side * side * (3 - 2 * side)
    back = min(1, max(0, (y - 40) / 260))
    return -6 + side * (12 + 60 * back + ridge(x, y, 3.1, 170, 46)) + ridge(x, y, 8.0, 60, 3) * side
def mid(x, y):
    t = (y - 420) / 420; env = math.sin(math.pi * min(1, max(0, t))) ** .8
    saddle = .30 + .85 * min(1, (abs(x) / 420) ** 1.3)
    return -10 + env * saddle * (70 + ridge(x, y, 5.7, 330, 210))
def far(x, y):
    t = (y - 1050) / 1100; env = math.sin(math.pi * min(1, max(0, t))) ** .9
    peak = .52 + .75 * g(x, -620, 420) + .62 * g(x, 700, 380) + .42 * g(x, 60, 260)
    return -10 + env * peak * (170 + ridge(x, y, 11.4, 620, 420))
terrain('near', -620, 620, -260, 430, 520, 300, near, mat('near', lambda nt: rock(nt, (.022, .085, .030), (.42, .42, .33), 400, 500), .9, 1500))
terrain('mid', -1300, 1300, 420, 840, 760, 200, mid, mat('mid', lambda nt: rock(nt, (.022, .115, .045), (.44, .46, .37), 205, 330), .9, 1900))
terrain('far', -2600, 2600, 1050, 2150, 900, 260, far, mat('far', lambda nt: rock(nt, (.035, .16, .07), (.52, .54, .45), 330, 560), .9, 2500))

# ---- the gate
def cube(x, y, z, w, d, h, m=M, bev=.12):
    bpy.ops.mesh.primitive_cube_add(size=1, location=(x, y, z + h / 2)); o = bpy.context.object
    o.scale = (w, d, h); bpy.ops.object.transform_apply(scale=True)
    if bev: b = o.modifiers.new('b', 'BEVEL'); b.width = bev; b.segments = 2
    o.data.materials.append(m); return o

parts = stone.column()
dg = bpy.context.evaluated_depsgraph_get()
bpy.ops.object.select_all(action='DESELECT')
for o in parts: o.select_set(True)
bpy.context.view_layer.objects.active = parts[-1]
bpy.ops.object.convert(target='MESH'); bpy.ops.object.join(); col = bpy.context.object
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
def put(x, y, z, s):
    o = bpy.data.objects.new('col', col.data); sc.collection.objects.link(o); o.location = (x, y, z); o.scale = (s, s, s); return o

steps, rise = 14, .9
for i in range(steps):                                            # the great stair, wider at the foot
    cube(0, 13 - (steps - i) * .0, i * rise, 96 + (steps - i) * 3.0, 36 + (steps - i) * 3.4, rise, bev=.06)
    cube(0, 11 - (38 + (steps - i) * 3.4) / 2 + 1.0 + 1.9, i * rise + rise - .16, 96 + (steps - i) * 3.0 + .1, .5, .17, G, 0)
base = steps * rise
CS = 2.05; CH = 21.69 * CS                                        # column scale and height
xs = [-36, -24.4, -11.6, 11.6, 24.4, 36]
for x in xs: put(x, 0, base, CS); put(x, 22, base, CS)
top = base + CH
def band(z, h, w, d, m=M, y=11): return cube(0, y, z, w, d, h, m, .08)
band(top, 1.9, 80, 30); band(top + 1.9, 1.9, 81, 31); band(top + 3.8, .55, 82.4, 32.4, G); band(top + 4.35, 4.4, 80.6, 30.6)
fz = top + 4.35                                                   # Greek key, raised on the frieze
def key(u0, z0, s, y):
    t = .16 * s
    for (a, b, c, d) in ((0, 0, 1, .16), (0, 0, .16, 1), (0, .84, .8, 1), (.64, .32, .8, 1), (.32, .32, .8, .48), (1, 0, 1.16, .16)):
        cube(u0 + (a + c) / 2 * s, y, z0 + b * s, (c - a) * s, .35, (d - b) * s, G, 0)
n = 24; s = 78 / n / 1.0
for i in range(n): key(-39 + i * s, fz + .62, s * .97, -4.42)
band(fz + 4.4, .5, 82, 32, G)
for i in range(56): cube(-40.5 + i * 81 / 55, -5.1, fz + 4.9, .85, 1.2, 1.25, bev=.04)
band(fz + 4.9, 1.25, 81, 31); band(fz + 6.15, 1.5, 87, 37); band(fz + 7.65, .5, 88, 38, G)
pz, ph, hw = fz + 8.15, 17.5, 44
def tri(y0, y1, w, h, z, m):
    v = [(-w, y0, z), (w, y0, z), (0, y0, z + h), (-w, y1, z), (w, y1, z), (0, y1, z + h)]
    return stone.mesh('tri', v, [(0, 1, 2), (5, 4, 3), (0, 3, 4, 1), (1, 4, 5, 2), (2, 5, 3, 0)], m, smooth=False)
tri(-3.6, 26, hw - 3.4, ph - 1.6, pz, M)
ang = math.atan2(ph, hw); L = math.hypot(ph, hw)
for sx in (-1, 1):
    for (off, th, m, ex) in ((0, 1.5, M, 0), (1.5, .42, G, .3), (1.92, .75, M, .7)):
        o = cube(0, 0, 0, L + 2.4, 37 + ex, th, m, .06); o.rotation_euler = (0, sx * ang, 0)
        o.location = (sx * hw / 2 + sx * math.sin(ang) * (off + th / 2 - .75), 11, pz + ph / 2 + math.cos(ang) * (off + th / 2 - .75))
bpy.ops.mesh.primitive_torus_add(major_radius=4.6, minor_radius=.55, major_segments=96, location=(0, -3.9, pz + 6.1), rotation=(math.pi / 2, 0, 0)); bpy.context.object.data.materials.append(G); bpy.context.object.data.shade_smooth()
bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32, radius=3.7, location=(0, -3.6, pz + 6.1)); o = bpy.context.object; o.scale = (1, .28, 1); o.data.materials.append(M); o.data.shade_smooth()
for i in range(24):                                               # sun rays round the shield
    a = 2 * math.pi * i / 24; o = cube(0, 0, 0, .32, .4, 1.2, G, 0); o.location = (math.cos(a) * 6.0, -3.9, pz + 6.1 + math.sin(a) * 6.0); o.rotation_euler = (0, math.pi / 2 - a, 0)
for x, h in ((0, 5.5), (-hw - .5, 4.2), (hw + .5, 4.2)):          # palmettes on the roof
    z = pz + (ph + 2.2 if x == 0 else 1.2); cube(x, -4, z, 2.6, 2.6, 1.0)
    for k in range(-3, 4):
        a = k * .34; o = cube(0, 0, 0, .62, .5, h * (1 - .07 * abs(k)), M, .2); o.rotation_euler = (0, a, 0); r = h * .52; o.location = (x + math.sin(a) * r, -4, z + 1 + math.cos(a) * r)

# the wall behind the columns, with the tall doorway standing open
dw, dh = 8.2, CH * .86
for sx in (-1, 1): cube(sx * (dw + (39 - dw) / 2), 15, base, 39 - dw, 5, CH)
cube(0, 15, base + dh, dw * 2 + .1, 5, CH - dh)
for sx in (-1, 1): cube(sx * (dw + .7), 12.2, base, 1.4, 1.2, dh + 1.4, G, .05); cube(sx * (dw + 2.0), 12.0, base, 1.3, 1.0, dh + 2.8, M, .05)
cube(0, 12.2, base + dh, dw * 2 + 2.8, 1.2, 1.4, G, .05); cube(0, 11.7, base + dh + 1.4, dw * 2 + 7.0, 2.0, 1.4)
leaf = bpy.data.materials.new('leaf'); leaf.use_nodes = True; lb = leaf.node_tree.nodes['Principled BSDF']; lb.inputs['Base Color'].default_value = (.02, .10, .05, 1); lb.inputs['Metallic'].default_value = .85; lb.inputs['Roughness'].default_value = .38; haze(leaf, 1500)
for sx in (-1, 1):
    a = math.radians(66); o = cube(0, 0, base, dw, .6, dh - .2, leaf, .05)
    o.location.x = sx * (dw - math.cos(a) * dw / 2); o.location.y = 17.5 + math.sin(a) * dw / 2; o.rotation_euler = (0, 0, -sx * a)
    for k in range(5):
        for h in (0, 1):
            r = cube(0, 0, base + 1.6 + k * dh / 5.15, dw * .36, .9, dh / 5.15 - 1.6, G, .05); u = (h - .5) * dw * .46
            r.location.x = o.location.x + math.cos(-sx * a) * u; r.location.y = o.location.y + math.sin(-sx * a) * u; r.rotation_euler = (0, 0, -sx * a)

# low wings either side, so the gate closes the pass
for sx in (-1, 1):
    for i in range(6): put(sx * (57 + i * 9.4), 16, base - 6.3, 1.12)
    zt = base - 6.3 + 21.69 * 1.12; xc = sx * 81
    cube(xc, 19, 0, 60, 13, base - 6.3); cube(xc, 24, base - 6.3, 58, 2, 24.3)
    cube(xc, 18, zt, 58, 9, 2.2); cube(xc, 18, zt + 2.2, 59, 10, .4, G, .04); cube(xc, 18, zt + 2.6, 58, 9, 2.0); cube(xc, 18, zt + 4.6, 61, 12, 1.0)

# paved way up to the stair
pave = mat('pave', lambda nt: (.62, .60, .52), .7, 1500)
cube(0, -150, -1.2, 46, 260, 1.4, pave, 0)
seam = mat('seam', lambda nt: (.34, .37, .29), .9, 1700)
for i in range(26): cube(0, -24 - i * 9.6, .2, 46, .16, .03, seam, 0)
for i in range(26):
    for x in ((-15.3, 0, 15.3) if i % 2 else (-7.6, 7.6)): cube(x, -28.8 - i * 9.6, .2, .16, 9.6, .03, seam, 0)
for sx in (-1, 1):
    cube(sx * 20.4, -150, .2, .55, 260, .05, G, 0)
    cube(sx * 24, -150, -1.2, 2.2, 260, 2.6)
    for i in range(7):
        y = -40 - i * 26; cube(sx * 24, y, 1.0, 4.4, 4.4, 4.0); put(sx * 24, y, 5.0, .52)
        zb = 5.0 + 21.69 * .52
        for prof, m in (([(.5, 0), (.62, .15), (.38, .5), (.42, .8), (1.1, 1.15), (1.75, 1.75), (1.95, 2.3), (1.75, 2.34), (1.5, 1.9)], M), ([(1.72, 1.72), (1.93, 1.9), (1.93, 2.02), (1.8, 2.1)], G)):
            o = stone.lathe('bowl', prof, m, 48); o.location = (sx * 24, y, zb)

# cypresses, for scale
random.seed(4)
leafm = mat('cyp', lambda nt: (.012, .050, .020), .95, 1700)
def cyp(seed):
    v, f, seg, rows = [], [], 56, 90; q0 = Vector((seed * 9.1, seed * 3.3, 0))
    for j in range(rows + 1):
        t = j / rows; r = .105 * (min(1, t / .10) ** .6) * (max(0, 1 - ((t - .12) / .88 if t > .12 else 0)) ** .62)
        for i in range(seg):
            a = 2 * math.pi * i / seg; q = q0 + Vector((math.cos(a) * 1.4, math.sin(a) * 1.4, t * 9))
            k = r * (1 + .42 * noise.noise(q * 1.5) + .34 * noise.noise(q * 4.2) + .26 * abs(noise.noise(q * 11)))
            v.append((k * math.cos(a), k * math.sin(a), t + .012 * noise.noise(q * 9)))
    for j in range(rows):
        for i in range(seg): f.append((j * seg + i, j * seg + (i + 1) % seg, (j + 1) * seg + (i + 1) % seg, (j + 1) * seg + i))
    me = bpy.data.meshes.new('cyp'); me.from_pydata(v, [], f); me.materials.append(leafm); me.shade_smooth(); return me
kinds = [cyp(i + 1) for i in range(5)]
def tree(x, y, h):
    o = bpy.data.objects.new('t', random.choice(kinds)); sc.collection.objects.link(o); o.location = (x, y, near(x, y) - 1); o.scale = (h * 1.1, h * 1.1, h); o.rotation_euler = (0, 0, random.random() * 6)
for i in range(420):
    x = random.choice((-1, 1)) * (58 + abs(random.gauss(0, 1)) * 130); y = random.uniform(-150, 260)
    if abs(x) < 118 and -30 < y < 60: continue
    tree(x, y, random.uniform(20, 38))
for sx in (-1, 1):
    for i in range(8): tree(sx * (35 + random.random() * 4), -40 - i * 24 - 12, random.uniform(21, 28))

# sun, sky and camera
sun = bpy.data.lights.new('sun', 'SUN'); sun.energy = 5.2; sun.angle = .02; sun.color = (1, .93, .78)
o = bpy.data.objects.new('sun', sun); sc.collection.objects.link(o); o.rotation_euler = (math.radians(56), 0, math.radians(-50))
w = bpy.data.worlds.new('w'); sc.world = w; w.use_nodes = True; nt = w.node_tree; bg = nt.nodes['Background']
tc = nt.nodes.new('ShaderNodeTexCoord'); sp = nt.nodes.new('ShaderNodeSeparateXYZ'); nt.links.new(tc.outputs['Generated'], sp.inputs[0])
r = stone.ramp(nt, [(0, HAZE), (.10, (.86, .905, .82)), (.30, (.93, .93, .865)), (.8, (.95, .94, .885))]); nt.links.new(sp.outputs[2], r.inputs[0]); nt.links.new(r.outputs[0], bg.inputs[0]); bg.inputs[1].default_value = .80
lp = nt.nodes.new('ShaderNodeLightPath'); b2 = nt.nodes.new('ShaderNodeBackground'); nt.links.new(r.outputs[0], b2.inputs[0]); b2.inputs[1].default_value = 1.12; mx = nt.nodes.new('ShaderNodeMixShader'); nt.links.new(lp.outputs['Is Camera Ray'], mx.inputs[0]); nt.links.new(bg.outputs[0], mx.inputs[1]); nt.links.new(b2.outputs[0], mx.inputs[2]); nt.links.new(mx.outputs[0], nt.nodes['World Output'].inputs[0])
cam = bpy.data.cameras.new('c'); co = bpy.data.objects.new('c', cam); sc.collection.objects.link(co); sc.camera = co; cam.clip_end = 9000
if shape == 'tall': co.location = (0, -262, 13); cam.lens_unit = 'FOV'; cam.sensor_fit = 'HORIZONTAL'; cam.angle = math.radians(29); aim, cam.shift_y = 34, .52
else: co.location = (0, -214, 9); cam.sensor_fit = 'HORIZONTAL'; cam.lens_unit = 'FOV'; cam.angle = math.radians(50); aim, cam.shift_y = 20, .20
co.rotation_euler = (math.pi / 2, 0, 0)
rr = sc.render; rr.resolution_x, rr.resolution_y = W, H; rr.image_settings.file_format = 'PNG'; rr.filepath = out
sc.view_settings.view_transform = 'Khronos PBR Neutral'; sc.view_settings.exposure = -.12
rr.engine = 'CYCLES'; sc.cycles.samples = S; sc.cycles.use_denoising = True; sc.cycles.max_bounces = 6
p = bpy.context.preferences.addons['cycles'].preferences
try:
    p.compute_device_type = 'METAL'; p.get_devices()
    for d in p.devices: d.use = True
    sc.cycles.device = 'GPU'
except Exception as ex: print('cpu', ex)
bpy.data.objects.remove(col) if False else setattr(col, 'hide_render', True)
if shape != 'scenes': bpy.ops.render.render(write_still=True)
else:                                                             # eight pictures for the PnL cards and the forum; out is a folder
    SCENES = {'gate': ((-104, -176, 13), (-26, 0, 42), 54), 'pillar': ((9, -121, 8), (17.5, -92, 14), 46), 'peaks': ((-60, 40, 118), (-330, 1100, 175), 52),
              'stair': ((-20, -66, 3.2), (4, 0, 27), 62), 'doors': ((-17, -26, 19), (-6, 16, 35), 60), 'sun': ((-34, -62, 60), (-13, 0, 77), 46),
              'cypress': ((30, -205, 13), (50, -100, 25), 50), 'colonnade': ((-62, -22, 17), (-8, 6, 36), 58), 'beyond': ((0, 60, 96), (0, 1100, 150), 66)}
    only = os.environ.get('SCENES', '').split(',') if os.environ.get('SCENES') else list(SCENES)
    cam.shift_y = 0
    for n in only:
        at, to, fov = SCENES[n]; co.location = at; cam.angle = math.radians(fov)
        co.rotation_euler = (Vector(to) - Vector(at)).to_track_quat('-Z', 'Y').to_euler(); rr.filepath = os.path.join(out, n + '.png')
        bpy.ops.render.render(write_still=True)
