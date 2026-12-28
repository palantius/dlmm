"""The stone and the letters of the opening (web/js/boot.js, web/css/intro.css). The sun on the doors is the mark itself.
blender -b -P opening.py -- <out.png> <width> <samples> slab|word
  slab  one leaf of the doors, bone marble with an enamel border; its seam is the right edge, the page mirrors it
  word  PALANTIUS in the mark's green enamel, on nothing (art/cut.py lays its soft shadow)"""
import bpy, math, os, sys
from mathutils import Vector
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import stone
out, W, S, part = sys.argv[sys.argv.index('--') + 1:]; W, S = int(W), int(S)
bpy.ops.wm.read_factory_settings(use_empty=True); sc = bpy.context.scene; stone.setup(sc); r = sc.render

def enamel(name='enamel2'):                    # the green of the mark: lighter than the temple's, wet and round
    m = bpy.data.materials.new(name); m.use_nodes = True; b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = (.008, .185, .046, 1); b.inputs['Roughness'].default_value = .24
    b.inputs['Coat Weight'].default_value = .9; b.inputs['Coat Roughness'].default_value = .06
    b.inputs['Emission Color'].default_value = (.01, .42, .11, 1); b.inputs['Emission Strength'].default_value = .06; return m
E = enamel()
def cube(x, z, w, h, y0, d, m, bev=.03):
    bpy.ops.mesh.primitive_cube_add(size=1, location=(x + w / 2, y0 - d / 2, z + h / 2)); o = bpy.context.object
    o.scale = (w, d, h); bpy.ops.object.transform_apply(scale=True)
    if bev: b = o.modifiers.new('b', 'BEVEL'); b.width = bev; b.segments = 5
    o.data.materials.append(m); o.data.shade_smooth(); o.data.set_sharp_from_angle(angle=math.radians(40)); return o
def area(loc, tgt, size, power, col):
    l = bpy.data.lights.new('a', 'AREA'); l.size = size; l.energy = power; l.color = col; o = bpy.data.objects.new('a', l); sc.collection.objects.link(o); o.location = loc
    o.rotation_euler = (Vector(tgt) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
cam = bpy.data.cameras.new('c'); cam.type = 'ORTHO'; cam.sensor_fit = 'HORIZONTAL'; co = bpy.data.objects.new('c', cam); sc.collection.objects.link(co); co.rotation_euler = (math.pi / 2, 0, 0); sc.camera = co

if part == 'slab':
    LW, LH = 10.0, 13.0; M = stone.marble('slab', .17, (.30, .08))
    cube(-LW, 0, LW + 1, LH, 0, .6, M, 0)
    # two enamel lines run round the whole door: they cross the seam, so shut leaves read as one slab
    def border(i, t, d, m):
        cube(-LW + i, i, LW - i + 1, t, -.6, d, m, .035); cube(-LW + i, LH - i - t, LW - i + 1, t, -.6, d, m, .035); cube(-LW + i, i + t, t, LH - 2 * (i + t), -.6, d, m, .035)
    border(.34, .11, .11, E); border(1.72, .09, .10, E)
    border(1.98, .22, .13, M)                  # a marble fillet inside them
    def key(x, z, s, rot):
        for (a, b, c, d) in ((0, 0, 1.0, .14), (0, .14, .14, .72), (0, .72, .74, .86), (.60, .30, .74, .72), (.30, .30, .60, .44)):
            if rot: a, b, c, d = b, 1 - c, d, 1 - a
            cube(x + a * s, z + b * s, (c - a) * s, (d - b) * s, -.6, .12, E, .018)
    u = .92
    for i in range(10):
        key(-LW + .77 + i * 1.0, .62, u, 0); key(-LW + .77 + i * 1.0, LH - .62 - u * .86, u, 0)
    for i in range(11): key(-LW + .66, 1.62 + i * .905, u * .95, 1)
    area((-9, -10, 21), (-4, 0, 7), 4, 4300, (1, .96, .87)); area((8, -12, 3), (-4, 0, 6), 9, 900, (.88, 1, .91))
    bg, view = .70, -.02
    cam.ortho_scale = LW; co.location = (-LW / 2, -30, LH / 2); r.resolution_x = W; r.resolution_y = round(W * LH / LW)
else:
    f = bpy.data.fonts.load(os.path.join(HERE, '..', 'web', 'bot', 'assets', 'fonts', 'GFSDidot-Regular.ttf'))
    t = bpy.data.curves.new('w', 'FONT'); t.body = 'PALANTIUS'; t.font = f; t.size = 1.0; t.space_character = 1.30; t.align_x = 'CENTER'
    t.offset = -.006; t.extrude = 0; t.bevel_depth = .030; t.bevel_resolution = 10; t.resolution_u = 24
    o = bpy.data.objects.new('w', t); sc.collection.objects.link(o); o.rotation_euler = (math.pi / 2, 0, 0); o.location = (0, -.05, 0); t.materials.append(E)
    bpy.context.view_layer.update(); bb = [o.matrix_world @ Vector(c) for c in o.bound_box]
    x0, x1, z0, z1 = min(v.x for v in bb), max(v.x for v in bb), min(v.z for v in bb), max(v.z for v in bb)
    print('WORD', x0, x1, z0, z1)
    p = .12; w, h = x1 - x0 + 2 * p, z1 - z0 + 2 * p
    area((-4.2, -5.0, 5.2), (0, 0, .3), 1.5, 330, (1, .97, .90)); area((5, -5, -2), (0, 0, .3), 3, 60, (.86, 1, .90))
    bg, view = .80, .10
    cam.ortho_scale = w; co.location = ((x0 + x1) / 2, -30, (z0 + z1) / 2); r.resolution_x = W; r.resolution_y = round(W * h / w); r.film_transparent = True

w = bpy.data.worlds.new('w'); sc.world = w; w.use_nodes = True; w.node_tree.nodes['Background'].inputs[0].default_value = (.94, .95, .88, 1); w.node_tree.nodes['Background'].inputs[1].default_value = bg
r.filepath = out; r.image_settings.file_format = 'PNG'; r.image_settings.color_mode = 'RGBA'
sc.view_settings.view_transform = 'Khronos PBR Neutral'; sc.view_settings.exposure = view
r.engine = 'CYCLES'; sc.cycles.samples = S; sc.cycles.use_denoising = True
p = bpy.context.preferences.addons['cycles'].preferences
try:
    p.compute_device_type = 'METAL'; p.get_devices(); [setattr(d, 'use', True) for d in p.devices]; sc.cycles.device = 'GPU'
except Exception as ex: print('cpu', ex)
bpy.ops.render.render(write_still=True)
