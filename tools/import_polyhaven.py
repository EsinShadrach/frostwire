"""Converts downloaded Poly Haven (CC0) assets into game-ready files.

Run with:  blender -b --python tools/import_polyhaven.py -- <download dir> public

<download dir> holds models/<id>/<id>.gltf, textures/<id>/*.jpg and hdri/<id>/* exactly as
fetched from polyhaven.com (1k versions). Output goes to public/models, public/textures, public/sky.

Game conventions (Blender space, Z-up): guns point along +Y with the bore through the origin,
props sit on the origin with their long side along X.
"""

import json
import math
import os
import shutil
import sys

import bpy
import numpy as np
from mathutils import Matrix, Vector

SRC, OUT = sys.argv[sys.argv.index("--") + 1:][:2]
MODELS_OUT = os.path.join(OUT, "models")
os.makedirs(MODELS_OUT, exist_ok=True)
manifest = {}


def load(asset, keep=None):
    """Imports a model, keeps only the named parts and joins them into one mesh at world scale."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=os.path.join(SRC, "models", asset, asset + ".gltf"))
    meshes = [o for o in bpy.data.objects if o.type == "MESH"]
    for o in meshes:
        if keep and o.name not in keep:
            bpy.data.objects.remove(o, do_unlink=True)
    meshes = [o for o in bpy.data.objects if o.type == "MESH"]
    bpy.ops.object.select_all(action="DESELECT")
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    bpy.ops.object.parent_clear(type="CLEAR_KEEP_TRANSFORM")
    if len(meshes) > 1:
        bpy.ops.object.join()
    o = bpy.context.object
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    return o


def tri_count(o):
    o.data.calc_loop_triangles()
    return len(o.data.loop_triangles)


def decimate(o, target):
    n = tri_count(o)
    if n <= target:
        return
    mod = o.modifiers.new("decimate", "DECIMATE")
    mod.ratio = target / n
    bpy.ops.object.modifier_apply(modifier=mod.name)


def bounds(o):
    xs = [v.co for v in o.data.vertices]
    lo = Vector((min(v.x for v in xs), min(v.y for v in xs), min(v.z for v in xs)))
    hi = Vector((max(v.x for v in xs), max(v.y for v in xs), max(v.z for v in xs)))
    return lo, hi


def transform(o, m):
    o.data.transform(m)
    o.data.update()


def ground(o, sink=0.0):
    """Centres the model on the origin in X/Y and rests it on the ground."""
    lo, hi = bounds(o)
    transform(o, Matrix.Translation((-(lo.x + hi.x) / 2, -(lo.y + hi.y) / 2, -lo.z - sink * (hi.z - lo.z))))


def shrink_textures(size):
    for img in bpy.data.images:
        if img.size[0] > size:
            img.scale(size, size)


def export(o, name, tex=1024, **extra):
    shrink_textures(tex)
    o.name = name
    bpy.ops.object.select_all(action="DESELECT")
    o.select_set(True)
    path = os.path.join(MODELS_OUT, name + ".glb")
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True, export_apply=True, export_yup=True,
        export_image_format="JPEG", export_image_quality=82,
    )
    lo, hi = bounds(o)
    d = hi - lo
    manifest[name] = {"size": [round(d.x, 3), round(d.y, 3), round(d.z, 3)], **extra}
    print(f"ASSET {name}: {tri_count(o)} tris, {os.path.getsize(path) / 1024:.0f} KB, size {d.x:.2f} x {d.y:.2f} x {d.z:.2f} m")


ROT_Z90 = Matrix.Rotation(math.radians(90), 4, "Z")


def gun(asset, name, keep, grip_x, bore_z, tris):
    """Source guns point along +X; move the grip/bore point to the origin and aim them along +Y."""
    o = load(asset, keep)
    decimate(o, tris)
    _, hi = bounds(o)
    transform(o, ROT_Z90 @ Matrix.Translation((-grip_x, 0, -bore_z)))
    export(o, name, muzzle=round(hi.x - grip_x, 3))


def prop(asset, name, tris, scale=(1, 1, 1), fit=None, rotate=False, sink=0.0, tex=1024, keep=None):
    o = load(asset, keep)
    decimate(o, tris)
    if rotate:
        transform(o, ROT_Z90)
    if fit:  # stretch to exact outer dimensions
        lo, hi = bounds(o)
        scale = [fit[i] / (hi[i] - lo[i]) for i in range(3)]
    transform(o, Matrix.Diagonal((*scale, 1)))
    ground(o, sink)
    export(o, name, tex)


gun("service_pistol", "pistol",
    ["service_pistol_pistol_a", "service_pistol_slide_a", "service_pistol_hammer_a", "service_pistol_trigger_a"],
    grip_x=-0.01, bore_z=0.061, tris=14000)
gun("bolt_action_rifle_7_62", "sniper",
    ["bolt_action_rifle_7_62", "bolt_action_rifle_7_62_bolt_a", "bolt_action_rifle_7_62_scope",
     "bolt_action_rifle_7_62_trigger", "bolt_action_rifle_7_62_wrap"],
    grip_x=-0.30, bore_z=0.047, tris=16000)

# Crates are scaled up from hand-carry size to chest-high cover.
prop("wooden_crate_02", "crate_a", 5200, scale=(2.2, 2.2, 2.2), rotate=True)
prop("wooden_military_crate", "crate_b", 6000, scale=(2.0, 2.0, 2.0))
prop("concrete_road_barrier_02", "barrier", 3500, fit=(1.5, 0.5, 1.1))
prop("Barrel_01", "barrel", 2700, scale=(1.15, 1.15, 1.15), tex=512)
prop("rock_07", "rock", 3000, scale=(9, 9, 9), rotate=True, sink=0.1)
prop("medical_box", "medkit", 3800, tex=512)
prop("ammo_box", "ammo_box", 2500, tex=512)
prop("metal_jerrycan_green", "jerrycan", 3000, tex=512)

with open(os.path.join(MODELS_OUT, "manifest.json"), "w") as f:
    json.dump(manifest, f, indent=1)

# ---- Textures and sky --------------------------------------------------------

TEX_OUT = os.path.join(OUT, "textures")
os.makedirs(TEX_OUT, exist_ok=True)
for tex in ("snow_02", "concrete_wall_008", "container_side", "metal_plate_02"):
    for src_map, dst_map in (("Diffuse", "diff"), ("nor_gl", "nor"), ("arm", "arm")):
        shutil.copy(os.path.join(SRC, "textures", tex, f"{tex}_{src_map}.jpg"), os.path.join(TEX_OUT, f"{tex}_{dst_map}.jpg"))

# The container paint is green; make a neutral light-grey version the game can tint any colour.
img = bpy.data.images.load(os.path.join(TEX_OUT, "container_side_diff.jpg"))
px = np.array(img.pixels[:], dtype=np.float32).reshape(-1, 4)
lum = px[:, :3] @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
lum = np.clip(lum / lum.mean() * 0.75, 0, 1)
px[:, 0] = px[:, 1] = px[:, 2] = lum
img.pixels[:] = px.ravel()
img.filepath_raw = os.path.join(TEX_OUT, "container_side_diff.jpg")
img.file_format = "JPEG"
img.save()

SKY_OUT = os.path.join(OUT, "sky")
os.makedirs(SKY_OUT, exist_ok=True)
shutil.copy(os.path.join(SRC, "hdri", "snowy_field", "snowy_field_1k.hdr"), os.path.join(SKY_OUT, "snowy_field_1k.hdr"))
sky = bpy.data.images.load(os.path.join(SRC, "hdri", "snowy_field", "snowy_field_tonemapped.jpg"))
sky.scale(4096, 2048)
sky.filepath_raw = os.path.join(SKY_OUT, "snowy_field.jpg")
sky.file_format = "JPEG"
bpy.context.scene.render.image_settings.quality = 88
sky.save()
# ---- Material textures for the models built in tools/build_assets.py ----------
# Small, tiling 512 px versions kept in tools/tex so `npm run assets` works on its own.

MAT_OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tex")
os.makedirs(MAT_OUT, exist_ok=True)


def material_texture(src, name, grey=0.0, level=None, tint=(1, 1, 1)):
    for src_map, dst_map in (("Diffuse", "diff"), ("nor_gl", "nor")):
        im = bpy.data.images.load(os.path.join(SRC, "textures", src, f"{src}_{src_map}.jpg"))
        im.scale(512, 512)
        if dst_map == "diff":
            p = np.array(im.pixels[:], dtype=np.float32).reshape(-1, 4)
            l = (p[:, :3] @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32))[:, None]
            rgb = p[:, :3] * (1 - grey) + l * grey
            if level:
                rgb = rgb / rgb.mean() * level
            p[:, :3] = np.clip(rgb * np.array(tint, dtype=np.float32), 0, 1)
            im.pixels[:] = p.ravel()
        im.filepath_raw = os.path.join(MAT_OUT, f"{name}_{dst_map}.jpg")
        im.file_format = "JPEG"
        im.save()


if os.path.isdir(os.path.join(SRC, "textures", "rough_linen")):
    material_texture("rough_linen", "fabric", grey=1.0, level=0.6)      # neutral, tinted per use
    material_texture("brown_leather", "leather", grey=0.75, level=0.07)  # near-black glove/boot leather
    material_texture("rosewood_veneer1", "wood", level=0.16, tint=(1.15, 0.92, 0.8))
print("IMPORT DONE")
