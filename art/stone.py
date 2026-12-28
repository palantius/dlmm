"""Shared Palantius stonework: bone marble, green enamel, and the Ionic column every render uses."""
import bpy, math

sc = None
M = G = None
Q = 1.0  # detail: 1 for the close pillar, lower for columns seen from far away

def ramp(nt, stops):
    r = nt.nodes.new('ShaderNodeValToRGB')
    e = r.color_ramp.elements
    e[0].position, e[0].color = stops[0][0], (*stops[0][1], 1)
    e[1].position, e[1].color = stops[-1][0], (*stops[-1][1], 1)
    for p, c in stops[1:-1]:
        x = e.new(p); x.color = (*c, 1)
    return r

def marble(name='marble', k=1.0, veins=(.86, .5)):
    """k scales the pattern (lower = larger, for big walls); veins sets how strong the two vein layers are."""
    m = bpy.data.materials.new(name); m.use_nodes = True
    nt = m.node_tree; b = nt.nodes['Principled BSDF']
    co = nt.nodes.new('ShaderNodeTexCoord'); mp = nt.nodes.new('ShaderNodeMapping')
    mp.inputs['Scale'].default_value = (.42 * k, .42 * k, .26 * k); mp.inputs['Rotation'].default_value = (.5, .62, .3)
    nt.links.new(co.outputs['Object'], mp.inputs['Vector'])
    def vein(scale, dist, lo, hi):
        n = nt.nodes.new('ShaderNodeTexNoise')
        n.inputs['Scale'].default_value = scale; n.inputs['Detail'].default_value = 12
        n.inputs['Roughness'].default_value = .58; n.inputs['Distortion'].default_value = dist
        nt.links.new(mp.outputs['Vector'], n.inputs['Vector'])
        s = nt.nodes.new('ShaderNodeMath'); s.operation = 'SUBTRACT'; s.inputs[1].default_value = .5
        a = nt.nodes.new('ShaderNodeMath'); a.operation = 'ABSOLUTE'
        nt.links.new(n.outputs[0], s.inputs[0]); nt.links.new(s.outputs[0], a.inputs[0])
        r = ramp(nt, [(0, lo), (.012, tuple((x + y) / 2 for x, y in zip(lo, hi))), (.05, hi)])
        nt.links.new(a.outputs[0], r.inputs[0]); return r
    v1 = vein(1.15, 1.7, (.10, .17, .13), (1, 1, 1)); v2 = vein(3.1, 1.1, (.55, .60, .53), (1, 1, 1))
    cloud = nt.nodes.new('ShaderNodeTexNoise'); cloud.inputs['Scale'].default_value = .8; cloud.inputs['Detail'].default_value = 5
    nt.links.new(mp.outputs['Vector'], cloud.inputs['Vector'])
    base = ramp(nt, [(.3, (.70, .66, .56)), (.55, (.86, .82, .72)), (.75, (.92, .89, .81))])
    nt.links.new(cloud.outputs[0], base.inputs[0])
    prev = base.outputs[0]
    for v, f in ((v1, veins[0]), (v2, veins[1])):
        x = nt.nodes.new('ShaderNodeMix'); x.data_type = 'RGBA'; x.blend_type = 'MULTIPLY'; x.inputs[0].default_value = f
        nt.links.new(prev, x.inputs[6]); nt.links.new(v.outputs[0], x.inputs[7]); prev = x.outputs[2]
    nt.links.new(prev, b.inputs['Base Color'])
    b.inputs['Roughness'].default_value = .34
    b.inputs['Subsurface Weight'].default_value = .06; b.inputs['Subsurface Radius'].default_value = (.12, .1, .07)
    return m

def enamel():
    m = bpy.data.materials.new('enamel'); m.use_nodes = True; b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = (.006, .20, .075, 1); b.inputs['Roughness'].default_value = .16
    b.inputs['Coat Weight'].default_value = .8; b.inputs['Emission Color'].default_value = (.01, .5, .17, 1); b.inputs['Emission Strength'].default_value = .10
    return m

def setup(scene):
    global sc, M, G
    sc = scene; M, G = marble(veins=(.60, .28)), enamel()

def mesh(name, verts, faces, mat, smooth=True, autosmooth=35):
    me = bpy.data.meshes.new(name); me.from_pydata(verts, [], faces); me.update()
    o = bpy.data.objects.new(name, me); sc.collection.objects.link(o); me.materials.append(mat)
    if smooth:
        me.shade_smooth(); me.set_sharp_from_angle(angle=math.radians(autosmooth))
    return o

def lathe(name, prof, mat, seg=160, flute=None):
    v, f = [], []
    for r, z in prof:
        for i in range(seg):
            a = 2 * math.pi * i / seg
            v.append((r * math.cos(a), r * math.sin(a), z))
    n = len(prof)
    for j in range(n - 1):
        for i in range(seg):
            k = (i + 1) % seg
            f.append((j * seg + i, j * seg + k, (j + 1) * seg + k, (j + 1) * seg + i))
    f.append(tuple(range(seg - 1, -1, -1))); f.append(tuple((n - 1) * seg + i for i in range(seg)))
    return mesh(name, v, f, mat)

def torus(R, r, z, k=1.0, n=14):
    return [(R + r * math.cos(t), z + r * k * math.sin(t)) for t in [(-math.pi / 2) + math.pi * i / n for i in range(n + 1)]]

def box(w, d, h, z, mat, bev=.035):
    bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, z + h / 2)); o = bpy.context.object
    o.scale = (w, d, h); bpy.ops.object.transform_apply(scale=True)
    b = o.modifiers.new('b', 'BEVEL'); b.width = bev; b.segments = 4; o.data.materials.append(mat); return o

def column():
    """One column standing on the origin, 21.69 units tall. Returns its objects."""
    before = set(sc.collection.objects)
    # base: plinth, two rolls and a hollow, with a green line between them
    H0 = 0
    box(3.5, 3.5, .62, H0, M)
    lathe('base', [(1.0, .60)] + torus(1.36, .27, .89) + [(1.40, 1.17), (1.40, 1.22)] + [(1.40 - .17 * math.sin(math.pi * i / 12) - .1 * i / 12, 1.22 + .34 * i / 12) for i in range(13)] + [(1.33, 1.58)] + torus(1.18, .19, 1.79) + [(1.2, 2.0), (1.2, 2.06), (1.0, 2.08)], M)
    lathe('line0', torus(1.37, .055, 1.19), G)

    # shaft: 24 flutes with flat fillets between them, rounded at both ends
    Z0, Z1, seg, rows = 2.06, 19.4, 24 * 18, max(40, int(150 * Q))
    rb, rt = 1.08, .92
    v, f = [], []
    for j in range(rows + 1):
        t = j / rows; z = Z0 + (Z1 - Z0) * t
        r = rb + (rt - rb) * t + .035 * math.sin(math.pi * t)
        r += .12 * math.exp(-(z - Z0) / .09) + .08 * math.exp(-(Z1 - z) / .08)
        e = min(1, max(0, min(z - Z0 - .32, Z1 - z - .3) / .26)); depth = math.sqrt(1 - (1 - e) ** 2) if e > 0 else 0
        for i in range(seg):
            u = (i % 18) / 18; w = (u - .11) / .78
            c = math.sqrt(max(0, 1 - (2 * w - 1) ** 2)) if 0 < w < 1 else 0
            a = 2 * math.pi * i / seg; rr = r - .105 * c * depth
            v.append((rr * math.cos(a), rr * math.sin(a), z))
    for j in range(rows):
        for i in range(seg):
            k = (i + 1) % seg; f.append((j * seg + i, j * seg + k, (j + 1) * seg + k, (j + 1) * seg + i))
    mesh('shaft', v, f, M, autosmooth=48)

    # neck: beads, the enamel ring, egg moulding
    lathe('neck', torus(1.0, .06, 19.45) + [(.98, 19.52), (.98, 19.98)] + torus(1.0, .05, 20.03), M)
    lathe('ring', torus(1.0, .13, 19.75, 1.25), G)
    lathe('echinus', [(.98, 20.06)] + [(1.0 + .42 * math.sin(math.pi / 2 * i / 12), 20.06 + .42 * i / 12) for i in range(13)] + [(1.3, 20.52)], M)
    for i in range(22):
        a = 2 * math.pi * i / 22
        bpy.ops.mesh.primitive_uv_sphere_add(segments=20, ring_count=12, radius=.13, location=(1.29 * math.cos(a), 1.29 * math.sin(a), 20.27)); o = bpy.context.object
        o.scale = (.75, .75, 1.35); o.data.materials.append(M); o.data.shade_smooth()

    # volutes: a tapering spiral band over a disc, joined by the sagging cushion between them
    ZC, XC = 20.18, 1.42
    def spiral(sx, y):
        c = bpy.data.curves.new('vol', 'CURVE'); c.dimensions = '3D'; c.bevel_depth = .085; c.bevel_resolution = 6; c.use_fill_caps = True
        turns, n = 2.75, 170
        s = c.splines.new('POLY'); s.points.add(n - 1)
        for i in range(n):
            t = i / (n - 1); a = math.pi / 2 - turns * 2 * math.pi * t; r = .84 * math.exp(-1.95 * t)
            s.points[i].co = (sx * (XC + r * math.cos(a)), y, ZC + r * math.sin(a), 1); s.points[i].radius = 1.05 - .62 * t
        o = bpy.data.objects.new('vol', c); sc.collection.objects.link(o); c.materials.append(M)
    for y in (-1.12, 1.12):
        for sx in (-1, 1):
            spiral(sx, y)
            bpy.ops.mesh.primitive_uv_sphere_add(segments=32, ring_count=18, radius=.15, location=(sx * XC, y, ZC)); o = bpy.context.object
            o.scale = (1, .7, 1); o.data.materials.append(G); o.data.shade_smooth()
    for sx in (-1, 1):
        prof = [(.80, -1.09), (.80, -1.0), (.70, -.8), (.55, -.25), (.52, 0), (.55, .25), (.70, .8), (.80, 1.0), (.80, 1.09)]
        o = lathe('bolster', prof, M, 96); o.rotation_euler = (math.pi / 2, 0, 0); o.location = (sx * XC, 0, ZC)
    n = 40; v, f = [], []
    for y in (-1.10, 1.10):
        for i in range(n + 1):
            x = -XC + 2 * XC * i / n; sag = .13 * (1 - (x / XC) ** 2)
            v += [(x, y, 21.02), (x, y, 20.52 - sag)]
    o1 = 2 * (n + 1)
    for i in range(n):
        a = 2 * i; f += [(a, a + 1, a + 3, a + 2), (o1 + a, o1 + a + 2, o1 + a + 3, o1 + a + 1), (a, a + 2, o1 + a + 2, o1 + a), (a + 1, o1 + a + 1, o1 + a + 3, a + 3)]
    mesh('cushion', v, f, M)
    for y in (-1.12, 1.12):
        for zt, sag in ((21.02, 0), (20.54, .13)):
            c = bpy.data.curves.new('b', 'CURVE'); c.dimensions = '3D'; c.bevel_depth = .08; c.bevel_resolution = 6; s = c.splines.new('POLY'); s.points.add(n)
            for i in range(n + 1):
                x = -XC + 2 * XC * i / n; s.points[i].co = (x, y, zt - sag * (1 - (x / XC) ** 2), 1)
            o = bpy.data.objects.new('b', c); sc.collection.objects.link(o); c.materials.append(M)
    box(3.75, 2.75, .14, 21.08, G, .02); box(4.1, 3.0, .3, 21.2, M, .06); box(4.4, 3.3, .2, 21.49, M, .04)

    return [o for o in sc.collection.objects if o not in before]
