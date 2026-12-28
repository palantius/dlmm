"""Palantius pillar: an Ionic column in bone marble with green veins and an enamel ring.
Run: blender -b -P pillar.py -- <out.png> <width> <samples>"""
import bpy, math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import stone
out, width, samples = sys.argv[sys.argv.index('--') + 1:]
width, samples = int(width), int(samples)
bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene

stone.setup(sc); stone.column()

# light: broad key from the page side, cool fill, green bounce
def area(loc, size, power, col):
    l = bpy.data.lights.new('a', 'AREA'); l.size = size; l.energy = power; l.color = col
    o = bpy.data.objects.new('a', l); sc.collection.objects.link(o); o.location = loc
    c = o.constraints.new('TRACK_TO'); c.target = tgt; c.track_axis = 'TRACK_NEGATIVE_Z'; c.up_axis = 'UP_Y'
tgt = bpy.data.objects.new('t', None); tgt.location = (0, 0, 11); sc.collection.objects.link(tgt)
area((13, -12, 19), 9, 5200, (1, .965, .89)); area((-13, -9, 8), 12, 850, (.80, .95, .86)); area((9, 7, 5), 8, 1500, (.55, 1, .70))
w = bpy.data.worlds.new('w'); sc.world = w; w.use_nodes = True
w.node_tree.nodes['Background'].inputs[0].default_value = (.95, .96, .92, 1); w.node_tree.nodes['Background'].inputs[1].default_value = .42

zt, zb, hw = 21.85, -.12, 2.5
cam = bpy.data.cameras.new('c'); cam.type = 'ORTHO'; o = bpy.data.objects.new('c', cam); sc.collection.objects.link(o)
o.location = (0, -40, (zt + zb) / 2); o.rotation_euler = (math.pi / 2, 0, 0); cam.ortho_scale = zt - zb; sc.camera = o
r = sc.render; r.resolution_x = width; r.resolution_y = round(width * (zt - zb) / (2 * hw)); r.film_transparent = True
r.image_settings.file_format = 'PNG'; r.image_settings.color_mode = 'RGBA'; r.filepath = out
sc.view_settings.view_transform = 'Khronos PBR Neutral'; sc.view_settings.exposure = -.28
r.engine = 'CYCLES'; sc.cycles.samples = samples; sc.cycles.use_denoising = True
p = bpy.context.preferences.addons['cycles'].preferences
try:
    p.compute_device_type = 'METAL'; p.get_devices()
    for d in p.devices: d.use = True
    sc.cycles.device = 'GPU'
except Exception as ex: print('cpu', ex)
bpy.ops.render.render(write_still=True)
