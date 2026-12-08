"""Builds the Frostwire models that are made in-house and exports them as .glb:
the carbine, the pump shotgun, the shipping container and the pine. (The player character and
first-person arms come from tools/build_soldier.py; most props come from Poly Haven, see
tools/import_polyhaven.py, which also prepares the tiling textures in tools/tex.)

Run with:  npm run assets
(or)       blender -b --python tools/build_assets.py -- public/models

Blender is Z-up with +Y forward; the glTF exporter converts to the game's Y-up / -Z forward.
Conventions the game relies on:
  * guns point along +Y with the bore on the origin's Y axis ("gun space")
  * the material named "ContainerPaint" is re-tinted per container
"""

import math
import os
import random
import sys
import tempfile

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector

OUT = sys.argv[sys.argv.index("--") + 1] if "--" in sys.argv else "public/models"
os.makedirs(OUT, exist_ok=True)
TEX = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tex")
TMP = tempfile.mkdtemp(prefix="frostwire_tex_")
rad = math.radians

TILE = {}   # material name -> real-world size (m) of one texture tile, for box-projected UVs
GROUP = ""  # prefix added to every new part's name; export() joins parts by prefix


# ---- generated textures --------------------------------------------------------

rng = np.random.default_rng(3)


def save_image(name, rgb):
    """rgb: (N, N, 3) float array in 0..1. Returns the saved file path."""
    n = rgb.shape[0]
    img = bpy.data.images.new(name, n, n)
    px = np.ones((n, n, 4), dtype=np.float32)
    px[:, :, :3] = np.clip(rgb, 0, 1)
    img.pixels[:] = px.ravel()
    path = os.path.join(TMP, name + ".png")
    img.filepath_raw = path
    img.file_format = "PNG"
    img.save()
    return path


def smooth_noise(n, cells):
    """Tileable value noise in 0..1."""
    g = rng.random((cells, cells))
    g = np.pad(g, ((0, 1), (0, 1)), mode="wrap")
    t = np.linspace(0, cells, n, endpoint=False)
    i = t.astype(int)
    f = (t - i)[:, None]
    f = f * f * (3 - 2 * f)
    rows = g[i] * (1 - f) + g[i + 1] * f
    f2 = f.T
    return rows[:, i] * (1 - f2) + rows[:, i + 1] * f2


def make_gunmetal():
    n = 512
    v = 0.1 + (smooth_noise(n, 6) - 0.5) * 0.045 + (smooth_noise(n, 48) - 0.5) * 0.03 + (rng.random((n, n)) - 0.5) * 0.02
    for _ in range(90):  # fine handling scratches
        x, y, a, length = rng.integers(0, n), rng.integers(0, n), rng.random() * math.pi, rng.integers(8, 70)
        t = np.arange(length)
        v[(y + (t * math.sin(a)).astype(int)) % n, (x + (t * math.cos(a)).astype(int)) % n] += 0.05 + rng.random() * 0.05
    return save_image("gunmetal", np.dstack([v, v * 1.03, v * 1.08]))


def make_polymer():
    n = 256
    v = 0.04 + (smooth_noise(n, 32) - 0.5) * 0.012 + (rng.random((n, n)) - 0.5) * 0.012
    return save_image("polymer", np.dstack([v, v, v * 1.05]))


def make_grain_normal():
    n = 256
    h = rng.random((n, n))
    h = (h + np.roll(h, 1, 0) + np.roll(h, 1, 1) + np.roll(h, (1, 1), (0, 1))) / 4
    dx, dy = (np.roll(h, -1, 1) - h) * 1.6, (np.roll(h, -1, 0) - h) * 1.6
    nz = 1 / np.sqrt(dx * dx + dy * dy + 1)
    return save_image("grain_nor", np.dstack([-dx * nz, -dy * nz, nz]) * 0.5 + 0.5)


def shade(src, name, rgb):
    """A copy of a tools/tex diffuse multiplied by a colour."""
    img = bpy.data.images.load(os.path.join(TEX, src + ".jpg"))
    n = img.size[0]
    px = np.array(img.pixels[:], dtype=np.float32).reshape(n, n, 4)[:, :, :3]
    return save_image(name, px * np.array(rgb, dtype=np.float32))


GEN = {
    "gunmetal": make_gunmetal(),
    "polymer": make_polymer(),
    "grain": make_grain_normal(),
    "pants": shade("fabric_diff", "pants", (0.36, 0.37, 0.4)),
    "gear": shade("fabric_diff", "gear", (0.17, 0.175, 0.18)),
    "strap": shade("fabric_diff", "strap", (0.44, 0.42, 0.34)),
    "cloth": shade("fabric_diff", "cloth", (0.1, 0.1, 0.11)),
    "fabric": os.path.join(TEX, "fabric_diff.jpg"),
    "fabric_nor": os.path.join(TEX, "fabric_nor.jpg"),
    "leather": os.path.join(TEX, "leather_diff.jpg"),
    "leather_nor": os.path.join(TEX, "leather_nor.jpg"),
    "wood": os.path.join(TEX, "wood_diff.jpg"),
    "wood_nor": os.path.join(TEX, "wood_nor.jpg"),
}


# ---- helpers -------------------------------------------------------------------

def reset():
    global GROUP
    GROUP = ""
    bpy.ops.wm.read_factory_settings(use_empty=True)


def mat(name, color=(1, 1, 1), rough=0.6, metal=0.0, emit=0.0, diff=None, nor=None, tile=None, nor_strength=1.0):
    m = bpy.data.materials.get(name)
    if m:
        return m
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nodes, links = m.node_tree.nodes, m.node_tree.links
    b = nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (*color, 1)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    if emit:
        b.inputs["Emission Color"].default_value = (*color, 1)
        b.inputs["Emission Strength"].default_value = emit
    if diff:
        t = nodes.new("ShaderNodeTexImage")
        t.image = bpy.data.images.load(GEN[diff], check_existing=True)
        links.new(t.outputs["Color"], b.inputs["Base Color"])
    if nor:
        t = nodes.new("ShaderNodeTexImage")
        t.image = bpy.data.images.load(GEN[nor], check_existing=True)
        t.image.colorspace_settings.name = "Non-Color"
        nm = nodes.new("ShaderNodeNormalMap")
        nm.inputs["Strength"].default_value = nor_strength
        links.new(t.outputs["Color"], nm.inputs["Color"])
        links.new(nm.outputs["Normal"], b.inputs["Normal"])
    if tile:
        TILE[name] = tile
    return m


def activate(o):
    bpy.ops.object.select_all(action="DESELECT")
    o.select_set(True)
    bpy.context.view_layer.objects.active = o


def finish(o, name, material, bevel=0.0, subsurf=0):
    o.name = GROUP + name
    activate(o)
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    o.data.materials.append(material)
    tile = TILE.get(material.name)
    if tile:
        if not o.data.uv_layers:
            o.data.uv_layers.new()
        bpy.ops.object.mode_set(mode="EDIT")
        bpy.ops.mesh.select_all(action="SELECT")
        bpy.ops.uv.cube_project(cube_size=tile, correct_aspect=False, scale_to_bounds=False)
        bpy.ops.object.mode_set(mode="OBJECT")
    if bevel:
        mod = o.modifiers.new("bevel", "BEVEL")
        mod.width = bevel
        mod.segments = 2
        mod.limit_method = "ANGLE"
    if subsurf:
        mod = o.modifiers.new("subsurf", "SUBSURF")
        mod.levels = mod.render_levels = subsurf
    return o


def box(name, size, loc, material, bevel=0.0, rot=(0, 0, 0)):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc, rotation=rot)
    o = bpy.context.object
    o.scale = size
    return finish(o, name, material, bevel)


def blob(name, size, loc, material, rot=(0, 0, 0), levels=2):
    """A soft, rounded lump: a box smoothed by subdivision."""
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc, rotation=rot)
    o = bpy.context.object
    o.scale = size
    return finish(o, name, material, subsurf=levels)


def cyl(name, r, depth, loc, material, rot=(0, 0, 0), verts=16, r2=None, bevel=0.0, scale=(1, 1, 1)):
    """Cylinder (or cone when r2 is given) along local Z."""
    if r2 is None:
        bpy.ops.mesh.primitive_cylinder_add(vertices=verts, radius=r, depth=depth, location=loc, rotation=rot)
    else:
        bpy.ops.mesh.primitive_cone_add(vertices=verts, radius1=r, radius2=r2, depth=depth, location=loc, rotation=rot)
    o = bpy.context.object
    o.scale = scale
    return finish(o, name, material, bevel)


ALONG_Y = (rad(-90), 0, 0)  # rotates a Z cylinder to lie along +Y
ALONG_X = (0, rad(90), 0)


def limb(name, a, b, r, material, r2=None):
    """Tapered cylinder between two points."""
    a, b = Vector(a), Vector(b)
    d = b - a
    bpy.ops.mesh.primitive_cone_add(vertices=14, radius1=r, radius2=r2 or r * 0.85, depth=d.length, location=(a + b) / 2)
    o = bpy.context.object
    o.rotation_euler = d.to_track_quat("Z", "Y").to_euler()
    return finish(o, name, material)


def sphere(name, r, loc, material, scale=(1, 1, 1), segs=16, rings=10):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=segs, ring_count=rings, radius=r, location=loc)
    o = bpy.context.object
    o.scale = scale
    return finish(o, name, material)


def mesh_object(name, bm):
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    o = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(o)
    return o


def plate(name, pts, thick, material, bevel=0.0, x=0.0):
    """A side-view outline in the Y (forward) / Z (up) plane, extruded to `thick` across X."""
    bm = bmesh.new()
    face = bm.faces.new([bm.verts.new((x - thick / 2, y, z)) for y, z in pts])
    ext = bmesh.ops.extrude_face_region(bm, geom=[face])
    bmesh.ops.translate(bm, vec=(thick, 0, 0), verts=[g for g in ext["geom"] if isinstance(g, bmesh.types.BMVert)])
    return finish(mesh_object(name, bm), name, material, bevel)


def hull(name, pts, material, bevel=0.0, subsurf=0):
    """Convex shape wrapped around a set of points."""
    bm = bmesh.new()
    for p in pts:
        bm.verts.new(p)
    bmesh.ops.convex_hull(bm, input=bm.verts)
    return finish(mesh_object(name, bm), name, material, bevel, subsurf)


def dome(name, r, loc, material, scale=(1, 1, 1), cut=0.0, thick=0.012):
    """The part of a sphere above local height `cut`, given some thickness (helmets)."""
    bpy.ops.mesh.primitive_uv_sphere_add(segments=22, ring_count=14, radius=r, location=loc)
    o = bpy.context.object
    bm = bmesh.new()
    bm.from_mesh(o.data)
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if v.co.z < cut], context="VERTS")
    bm.to_mesh(o.data)
    bm.free()
    o.scale = scale
    finish(o, name, material)
    o.modifiers.new("solid", "SOLIDIFY").thickness = thick
    return o


def export(name, smooth=True, uv_cube=None, groups=None, origins=None):
    """Applies modifiers, joins parts (one mesh per name prefix in `groups`) and writes <name>.glb."""
    objs = [o for o in bpy.data.objects if o.type == "MESH"]
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.convert(target="MESH")
    out, tris = [], 0
    for g in groups or [""]:
        part = [o for o in bpy.data.objects if o.type == "MESH" and o.name.startswith(g) and o not in out]
        bpy.ops.object.select_all(action="DESELECT")
        for o in part:
            o.select_set(True)
        bpy.context.view_layer.objects.active = part[0]
        if len(part) > 1:
            bpy.ops.object.join()
        o = bpy.context.object
        o.name = g.rstrip("_") or name
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
        if uv_cube:  # box-projected UVs at real-world scale, so a tiling texture can be applied in the game
            bpy.ops.object.mode_set(mode="EDIT")
            bpy.ops.mesh.select_all(action="SELECT")
            bpy.ops.uv.cube_project(cube_size=uv_cube, correct_aspect=False, scale_to_bounds=False)
            bpy.ops.object.mode_set(mode="OBJECT")
        if smooth:
            bpy.ops.object.shade_auto_smooth(angle=rad(42))
        if origins and o.name in origins:  # move the pivot without moving the mesh
            pivot = Vector(origins[o.name])
            o.data.transform(Matrix.Translation(-pivot))
            o.location = pivot
        tris += sum(len(p.vertices) - 2 for p in o.data.polygons)
        out.append(o)
    bpy.ops.object.select_all(action="DESELECT")
    for o in out:
        o.select_set(True)
    path = os.path.join(OUT, name + ".glb")
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True, export_apply=True, export_yup=True,
        export_image_format="JPEG", export_image_quality=85,
    )
    print(f"ASSET {name}: {tris} tris, {os.path.getsize(path) / 1024:.0f} KB")


# ---- weapons -------------------------------------------------------------------

def gun_mats():
    return (
        mat("GunMetal", rough=0.42, metal=0.9, diff="gunmetal", tile=0.22),
        mat("GunPolymer", rough=0.72, diff="polymer", nor="grain", tile=0.1, nor_strength=0.6),
        mat("GunWood", rough=0.45, diff="wood", nor="wood_nor", tile=0.32),
        mat("GunDark", (0.012, 0.012, 0.014), rough=0.9),
        mat("GunAccent", (0.42, 0.44, 0.47), rough=0.32, metal=1.0),
    )


def rifle():
    """A flat-top carbine with a free-float handguard, collapsible stock and red-dot sight. Muzzle at y = 0.612."""
    reset()
    metal, poly, _, dark, accent = gun_mats()
    glass = mat("Glass", (0.02, 0.03, 0.04), rough=0.05, metal=1.0)

    # receivers
    plate("upper", [(-0.105, -0.02), (-0.105, 0.024), (-0.09, 0.03), (0.115, 0.03), (0.115, -0.02)], 0.042, metal, 0.004)
    plate("lower", [(-0.105, -0.018), (0.115, -0.018), (0.115, -0.082), (0.05, -0.088), (0.045, -0.052),
                    (-0.035, -0.052), (-0.06, -0.04), (-0.105, -0.04)], 0.036, metal, 0.004)
    box("rail", (0.02, 0.2, 0.008), (0, 0.008, 0.034), metal)
    for i in range(19):
        box("tooth", (0.0215, 0.0052, 0.0045), (0, -0.085 + i * 0.0105, 0.0398), metal)
    box("port", (0.004, 0.07, 0.018), (0.0205, 0.03, 0.006), dark)
    box("bolt", (0.003, 0.045, 0.013), (0.0203, 0.022, 0.006), accent)
    box("dust_cover", (0.004, 0.074, 0.008), (0.0218, 0.03, -0.01), metal, 0.001)
    cyl("forward_assist", 0.0075, 0.03, (0.0225, -0.078, 0.012), metal, ALONG_Y, 10)
    box("charging_handle", (0.05, 0.022, 0.01), (0, -0.108, 0.022), metal, 0.002)
    box("bolt_catch", (0.004, 0.014, 0.03), (-0.0205, 0.05, -0.012), metal, 0.001)
    box("selector", (0.006, 0.02, 0.007), (-0.02, -0.045, -0.03), accent, 0.001)
    box("mag_release", (0.005, 0.012, 0.012), (0.02, 0.035, -0.035), accent, 0.001)
    for y in (-0.085, 0.09):
        cyl("pin", 0.004, 0.039, (0, y, -0.03), accent, ALONG_X, 8)

    # magazine, trigger group, grip
    plate("mag", [(0.052, -0.07), (0.108, -0.07), (0.122, -0.14), (0.148, -0.225), (0.098, -0.24), (0.074, -0.15)], 0.024, poly, 0.003)
    plate("mag_floor", [(0.094, -0.238), (0.152, -0.222), (0.156, -0.232), (0.097, -0.25)], 0.028, poly, 0.002)
    for z in (-0.1, -0.135, -0.17, -0.205):
        box("mag_rib", (0.026, 0.04, 0.004), (0, 0.09 + (-0.07 - z) * 0.27, z), poly, 0.001, rot=(rad(-16), 0, 0))
    box("guard", (0.012, 0.086, 0.004), (0, 0.006, -0.09), metal, 0.001)
    plate("trigger", [(0.0, -0.052), (0.008, -0.052), (0.004, -0.07), (-0.004, -0.078), (-0.006, -0.074), (-0.002, -0.066)], 0.006, accent, 0.001)
    plate("grip", [(-0.036, -0.045), (-0.068, -0.045), (-0.108, -0.15), (-0.07, -0.16), (-0.05, -0.105), (-0.038, -0.075)], 0.03, poly, 0.008)

    # buffer tube and collapsible stock
    cyl("buffer_tube", 0.0145, 0.2, (0, -0.2, 0.0), metal, ALONG_Y, 14)
    cyl("castle_nut", 0.02, 0.014, (0, -0.112, 0.0), metal, ALONG_Y, 12)
    plate("stock", [(-0.17, 0.022), (-0.315, 0.022), (-0.335, 0.008), (-0.335, -0.1), (-0.315, -0.108),
                    (-0.29, -0.06), (-0.2, -0.032), (-0.17, -0.028)], 0.04, poly, 0.007)
    plate("butt_pad", [(-0.335, 0.012), (-0.346, 0.008), (-0.346, -0.1), (-0.335, -0.104)], 0.042, dark, 0.003)
    box("stock_latch", (0.02, 0.04, 0.012), (0, -0.24, -0.038), poly, 0.003)

    # free-float handguard with slots and a full-length top rail
    cyl("handguard", 0.029, 0.3, (0, 0.265, 0.0), metal, (rad(-90), rad(22.5), 0), 8, bevel=0.002)
    box("hg_rail", (0.02, 0.3, 0.006), (0, 0.265, 0.0295), metal)
    for i in range(28):
        box("hg_tooth", (0.0215, 0.0052, 0.0045), (0, 0.122 + i * 0.0105, 0.0345), metal)
    for i in range(6):
        y = 0.15 + i * 0.046
        for sx in (-1, 1):
            box("slot", (0.003, 0.03, 0.008), (sx * 0.0262, y, 0), dark)
        box("slot_bottom", (0.008, 0.03, 0.003), (0, y, -0.0262), dark)

    # barrel and flash hider
    cyl("barrel", 0.0085, 0.16, (0, 0.49, 0), metal, ALONG_Y, 12)
    cyl("hider_base", 0.012, 0.006, (0, 0.57, 0), metal, ALONG_Y, 12)
    cyl("hider", 0.011, 0.04, (0, 0.592, 0), metal, ALONG_Y, 12)
    for dx, dz in ((0.0105, 0), (-0.0105, 0), (0, 0.0105)):
        box("hider_slot", (0.004 if dx else 0.0045, 0.022, 0.0045 if dx else 0.004), (dx, 0.594, dz), dark)
    cyl("bore", 0.0045, 0.002, (0, 0.6115, 0), dark, ALONG_Y, 10)

    # folded backup sights and a red-dot optic
    box("sight_rear", (0.018, 0.034, 0.009), (0, -0.085, 0.0465), metal, 0.002)
    box("sight_front", (0.018, 0.034, 0.009), (0, 0.39, 0.0412), metal, 0.002)
    box("optic_mount", (0.026, 0.05, 0.016), (0, 0.02, 0.05), metal, 0.002)
    cyl("optic_tube", 0.021, 0.075, (0, 0.02, 0.078), metal, ALONG_Y, 18, bevel=0.002)
    cyl("optic_lens_front", 0.017, 0.002, (0, 0.0585, 0.078), mat("Lens", (0.55, 0.16, 0.08), rough=0.05, metal=1.0), ALONG_Y, 14)
    cyl("optic_lens_rear", 0.017, 0.002, (0, -0.0185, 0.078), glass, ALONG_Y, 14)
    cyl("optic_knob_side", 0.008, 0.012, (0.026, 0.02, 0.078), metal, ALONG_X, 10)
    cyl("optic_knob_top", 0.008, 0.012, (0, 0.02, 0.103), metal, verts=10)
    export("rifle")


def shotgun():
    """A pump-action shotgun with wood furniture and a shell carrier. Muzzle at y = 0.652."""
    reset()
    metal, poly, wood, dark, accent = gun_mats()
    hull_red = mat("ShellRed", (0.5, 0.03, 0.025), rough=0.5)
    brass = mat("Brass", (0.75, 0.55, 0.22), rough=0.3, metal=1.0)

    plate("receiver", [(-0.115, -0.04), (-0.115, 0.018), (-0.09, 0.03), (0.13, 0.03), (0.13, -0.045),
                       (0.03, -0.045), (-0.03, -0.04)], 0.04, metal, 0.006)
    box("ejection_port", (0.004, 0.075, 0.02), (0.0195, 0.045, 0.008), dark)
    box("bolt", (0.003, 0.04, 0.015), (0.0193, 0.03, 0.008), accent)
    box("loading_port", (0.026, 0.08, 0.003), (0, 0.06, -0.0452), dark)
    box("safety", (0.008, 0.008, 0.004), (0, -0.095, 0.03), accent, 0.001)

    cyl("barrel", 0.0125, 0.52, (0, 0.39, 0.013), metal, ALONG_Y, 16)
    cyl("bore", 0.009, 0.002, (0, 0.651, 0.013), dark, ALONG_Y, 12)
    sphere("bead", 0.0035, (0, 0.635, 0.0275), brass, segs=8, rings=6)
    cyl("mag_tube", 0.0125, 0.46, (0, 0.36, -0.017), metal, ALONG_Y, 14)
    cyl("mag_cap", 0.0145, 0.022, (0, 0.6, -0.017), accent, ALONG_Y, 14, bevel=0.002)
    box("barrel_clamp", (0.012, 0.014, 0.052), (0, 0.55, -0.002), metal, 0.002)

    # pump forend
    cyl("forend", 0.027, 0.17, (0, 0.285, -0.02), wood, ALONG_Y, 18, bevel=0.005)
    for i in range(7):
        cyl("forend_groove", 0.0274, 0.005, (0, 0.216 + i * 0.023, -0.02), dark, ALONG_Y, 18)
    box("action_bars", (0.03, 0.09, 0.004), (0, 0.165, -0.03), metal)

    # stock, trigger group
    plate("stock", [(-0.11, 0.02), (-0.2, 0.008), (-0.41, -0.018), (-0.41, -0.13), (-0.38, -0.135),
                    (-0.23, -0.078), (-0.175, -0.09), (-0.14, -0.07), (-0.11, -0.042)], 0.038, wood, 0.012)
    plate("butt_pad", [(-0.41, -0.014), (-0.425, -0.02), (-0.425, -0.13), (-0.41, -0.134)], 0.04, dark, 0.004)
    box("guard", (0.012, 0.07, 0.004), (0, -0.035, -0.068), metal, 0.001)
    box("guard_front", (0.012, 0.004, 0.026), (0, 0.0, -0.056), metal, 0.001)
    plate("trigger", [(-0.04, -0.04), (-0.032, -0.04), (-0.036, -0.056), (-0.044, -0.062), (-0.046, -0.058), (-0.042, -0.05)], 0.006, accent, 0.001)

    # shell carrier on the left side
    box("carrier", (0.008, 0.115, 0.03), (-0.024, 0.045, -0.005), poly, 0.003)
    for i in range(5):
        y = 0.002 + i * 0.0215
        cyl("shell", 0.0098, 0.05, (-0.0345, y, -0.002), hull_red, verts=12)
        cyl("shell_base", 0.0101, 0.013, (-0.0345, y, -0.0275), brass, verts=12)
    export("shotgun")


# ---- props ---------------------------------------------------------------------

def container():
    reset()
    L, D, H = 6.1, 2.44, 2.6
    paint = mat("ContainerPaint", (0.8, 0.8, 0.8), rough=0.55, metal=0.3)  # re-tinted and textured in the game
    frame = mat("ContainerFrame", (0.12, 0.13, 0.14), rough=0.6, metal=0.5)
    steel = mat("ContainerSteel", (0.5, 0.52, 0.55), rough=0.4, metal=0.9)
    box("core", (L - 0.12, D - 0.1, H - 0.14), (0, 0, H / 2), paint)
    n = 30
    for i in range(n):  # corrugated long sides
        x = -L / 2 + 0.2 + (L - 0.4) * i / (n - 1)
        for s in (-1, 1):
            box("rib", (0.09, 0.05, H - 0.34), (x, s * (D / 2 - 0.03), H / 2), paint)
    for i in range(11):  # corrugated back end and roof
        y = -D / 2 + 0.22 + (D - 0.44) * i / 10
        box("rib_end", (0.05, 0.09, H - 0.34), (-L / 2 + 0.03, y, H / 2), paint)
    for i in range(n):
        x = -L / 2 + 0.2 + (L - 0.4) * i / (n - 1)
        box("rib_top", (0.09, D - 0.3, 0.04), (x, 0, H - 0.05), paint)
    for sx in (-1, 1):
        for sy in (-1, 1):
            box("post", (0.13, 0.13, H), (sx * (L / 2 - 0.065), sy * (D / 2 - 0.065), H / 2), frame, 0.012)
            box("casting", (0.18, 0.17, 0.12), (sx * (L / 2 - 0.08), sy * (D / 2 - 0.075), 0.06), steel, 0.01)
            box("casting", (0.18, 0.17, 0.12), (sx * (L / 2 - 0.08), sy * (D / 2 - 0.075), H - 0.06), steel, 0.01)
    for sy in (-1, 1):
        for z in (0.07, H - 0.07):
            box("rail", (L, 0.1, 0.14), (0, sy * (D / 2 - 0.05), z), frame, 0.01)
    for sx in (-1, 1):
        for z in (0.07, H - 0.07):
            box("rail_end", (0.1, D, 0.14), (sx * (L / 2 - 0.05), 0, z), frame, 0.01)
    # doors on the +X end
    for sy in (-1, 1):
        box("door", (0.05, D / 2 - 0.14, H - 0.32), (L / 2 - 0.02, sy * (D / 4 - 0.02), H / 2), paint, 0.012)
        for k in (0.3, 0.75):
            y = sy * (D / 2 - 0.12) * k
            cyl("lockbar", 0.02, H - 0.36, (L / 2 + 0.03, y, H / 2), steel, verts=8)
            box("handle", (0.03, 0.22, 0.03), (L / 2 + 0.05, y + sy * 0.08, 1.15), steel, 0.005)
            for z in (0.35, H - 0.35):
                box("cam", (0.05, 0.07, 0.07), (L / 2 + 0.02, y, z), frame, 0.005)
    export("container", smooth=False, uv_cube=1.94)


def pine():
    """A snow-laden conifer 1 m tall; the game scales it to each tree's height."""
    reset()
    random.seed(11)
    bark = mat("PineBark", (0.11, 0.075, 0.05), rough=1)
    needles = mat("PineNeedles", (0.018, 0.05, 0.03), rough=0.9)
    needles2 = mat("PineNeedlesLight", (0.03, 0.075, 0.04), rough=0.9)
    snow = mat("PineSnow", (0.9, 0.93, 0.97), rough=0.95)
    cyl("trunk", 0.03, 1.0, (0, 0, 0.5), bark, verts=8, r2=0.006)

    def skirt(name, r, h, z, material, rz, droop):
        """A ragged, drooping ring of boughs: a cone whose rim alternates between long tips and deep notches."""
        n = 22
        o = cyl(name, r, h, (0, 0, z), material, rot=(random.uniform(-0.06, 0.06), random.uniform(-0.06, 0.06), rz), verts=n, r2=r * 0.1)
        rim = sorted((v for v in o.data.vertices if v.co.z < 0), key=lambda v: math.atan2(v.co.y, v.co.x))
        for j, v in enumerate(rim):
            tip = j % 2 == 0
            f = random.uniform(0.92, 1.12) if tip else random.uniform(0.5, 0.68)
            v.co.x *= f
            v.co.y *= f
            v.co.z += -h * droop * random.uniform(0.7, 1.3) if tip else h * 0.22
        return o

    tiers = 11
    for i in range(tiers):
        k = i / (tiers - 1)
        z = 0.2 + k * 0.7
        r = (0.3 - k * 0.25) * random.uniform(0.9, 1.08)
        h = 0.2 - k * 0.09
        rz = random.uniform(0, math.pi)
        skirt(f"tier{i}", r, h, z, needles if i % 2 else needles2, rz, 0.35)
        if i > 1:  # snow sits on the upper side of each bough ring
            skirt(f"snow{i}", r * 0.8, h * 0.55, z + h * 0.27, snow, rz, 0.2)
    cyl("tip", 0.022, 0.09, (0, 0, 0.975), snow, verts=7, r2=0.0)
    export("pine", smooth=False)


for build in (rifle, shotgun, container, pine):
    build()
print("ASSETS DONE")
