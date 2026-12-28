"""One leaf of the Palantius doors (the left one; the page mirrors it). blender -b -P doors.py -- <out.png> <width> <samples>"""
import bpy, math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import stone
out, W, S = sys.argv[sys.argv.index('--') + 1:]; W, S = int(W), int(S)
bpy.ops.wm.read_factory_settings(use_empty=True); sc = bpy.context.scene; stone.setup(sc)
M = stone.marble('slab', .20, (.44, .12)); G = stone.G
def cube(x, z, w, h, y0, d, m, bev=.03):
    bpy.ops.mesh.primitive_cube_add(size=1, location=(x + w / 2, y0 - d / 2, z + h / 2)); o = bpy.context.object
    o.scale = (w, d, h); bpy.ops.object.transform_apply(scale=True)
    if bev: b = o.modifiers.new('b', 'BEVEL'); b.width = bev; b.segments = 4
    o.data.materials.append(m); return o
LW, LH = 10.0, 13.0                      # the seam is at x = 0, the leaf runs to the left
cube(-LW, 0, LW, LH, 0, .6, M, .05)
def frame(x, z, w, h, t, d, m, y=-.6, bev=.03):
    cube(x, z, w, t, y, d, m, bev); cube(x, z + h - t, w, t, y, d, m, bev); cube(x, z + t, t, h - 2 * t, y, d, m, bev); cube(x + w - t, z + t, t, h - 2 * t, y, d, m, bev)
frame(-LW + .35, .35, LW - .6, LH - .7, .10, .10, G)
frame(-LW + 1.75, 1.75, LW - 3.1, LH - 3.5, .09, .10, G)
def key(x, z, s, rot):                   # one turn of the key, facing along the border
    for (a, b, c, d) in ((0, 0, 1.0, .14), (0, .14, .14, .72), (0, .72, .74, .86), (.60, .30, .74, .72), (.30, .30, .60, .44)):
        if rot: a, b, c, d = b, 1 - c, d, 1 - a
        cube(x + a * s, z + b * s, (c - a) * s, (d - b) * s, -.6, .11, G, .015)
u = .92
nx = 8; ox = -LW + .75 + .02
for i in range(nx + 1):
    key(ox + i * 1.0, .62, u, 0); key(ox + i * 1.0, LH - .62 - u * .86, u, 0)
for i in range(11):
    key(-LW + .66, 1.62 + i * .905, u * .95, 1)
# upper and lower panels, and half of the sun shield across the seam
frame(-LW + 2.25, 2.25, LW - 4.1, 1.55, .22, .16, M); frame(-LW + 2.25, LH - 3.8, LW - 4.1, 1.55, .22, .16, M)
cz = LH / 2
def half_ring(r0, r1, y, d, m, n=120):
    v, f = [], []
    for i in range(n + 1):
        a = math.pi / 2 + math.pi * i / n
        for (r, yy) in ((r0, y), (r1, y), (r1, y - d), (r0, y - d)): v.append((math.cos(a) * r, yy, cz + math.sin(a) * r))
    for i in range(n):
        for k in range(4): a, b = i * 4 + k, i * 4 + (k + 1) % 4; f.append((a, b, b + 4, a + 4))
    f.append((0, 1, 2, 3)); f.append((n * 4 + 3, n * 4 + 2, n * 4 + 1, n * 4))
    o = stone.mesh('ring', v, f, m, autosmooth=30); b = o.modifiers.new('b', 'BEVEL'); b.width = .03; b.segments = 3; return o
half_ring(0, 3.05, -.6, .16, M); half_ring(2.80, 2.98, -.72, .12, G); half_ring(1.32, 1.46, -.72, .14, G); half_ring(0, 1.22, -.72, .22, M)
for i in range(12):
    a = math.pi / 2 + math.pi * (i + .5) / 12; r = 2.12
    o = cube(0, 0, .16, 1.02 if i % 2 else .74, -.74, .12, G, .04); o.location = (math.cos(a) * r, -.80, cz + math.sin(a) * r); o.rotation_euler = (0, math.pi / 2 - a, 0)
bpy.ops.mesh.primitive_torus_add(major_radius=.62, minor_radius=.085, major_segments=80, minor_segments=20, location=(-1.05 - 3.05, -1.0, cz), rotation=(math.pi / 2 - .18, 0, 0)); bpy.context.object.data.materials.append(G); bpy.context.object.data.shade_smooth()
bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24, radius=.26, location=(-4.1, -.72, cz + .62)); bpy.context.object.data.materials.append(M); bpy.context.object.data.shade_smooth()
tgt = bpy.data.objects.new('t', None); tgt.location = (-LW / 2, 0, LH / 2); sc.collection.objects.link(tgt)
def area(loc, size, power, col):
    l = bpy.data.lights.new('a', 'AREA'); l.size = size; l.energy = power; l.color = col; o = bpy.data.objects.new('a', l); sc.collection.objects.link(o); o.location = loc
    c = o.constraints.new('TRACK_TO'); c.target = tgt; c.track_axis = 'TRACK_NEGATIVE_Z'; c.up_axis = 'UP_Y'
area((4, -9, 21), 3.5, 4300, (1, .95, .85)); area((-16, -10, 6), 9, 900, (.86, 1, .90))
w = bpy.data.worlds.new('w'); sc.world = w; w.use_nodes = True; w.node_tree.nodes['Background'].inputs[0].default_value = (.93, .95, .88, 1); w.node_tree.nodes['Background'].inputs[1].default_value = .62
cam = bpy.data.cameras.new('c'); cam.type = 'ORTHO'; cam.sensor_fit = 'HORIZONTAL'; cam.ortho_scale = LW; o = bpy.data.objects.new('c', cam); sc.collection.objects.link(o); o.location = (-LW / 2, -30, LH / 2); o.rotation_euler = (math.pi / 2, 0, 0); sc.camera = o
r = sc.render; r.resolution_x = W; r.resolution_y = round(W * LH / LW); r.filepath = out; r.image_settings.file_format = 'PNG'
sc.view_settings.view_transform = 'Khronos PBR Neutral'; sc.view_settings.exposure = -.12
r.engine = 'CYCLES'; sc.cycles.samples = S; sc.cycles.use_denoising = True
p = bpy.context.preferences.addons['cycles'].preferences
try:
    p.compute_device_type = 'METAL'; p.get_devices(); [setattr(d, 'use', True) for d in p.devices]; sc.cycles.device = 'GPU'
except Exception as ex: print('cpu', ex)
bpy.ops.render.render(write_still=True)
