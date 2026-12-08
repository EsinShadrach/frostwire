"""Shrinks the static models in public/models for download: textures capped in size and re-encoded
as WebP, geometry Draco-compressed. Run after the other asset scripts:

    npm run compress

The skinned, animated soldier and the first-person arms are skipped here (tools/build_soldier.py
already writes them with WebP textures), since round-tripping skinned meshes through import/export
is not worth the risk for a few hundred KB.
"""

import glob
import os
import sys

import bpy

MODELS = sys.argv[sys.argv.index("--") + 1] if "--" in sys.argv else "public/models"
SKIP = ("soldier", "arms_")
# Largest texture side per model; things you see up close (weapons) keep more detail.
TEX_CAP = {"pistol": 1024, "rifle": 1024, "shotgun": 1024, "sniper": 1024}
DEFAULT_CAP = 512

for path in sorted(glob.glob(os.path.join(MODELS, "*.glb"))):
    name = os.path.splitext(os.path.basename(path))[0]
    if name.startswith(SKIP):
        continue
    before = os.path.getsize(path)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=path)
    cap = TEX_CAP.get(name, DEFAULT_CAP)
    for img in bpy.data.images:
        w, h = img.size
        if max(w, h) > cap:
            k = cap / max(w, h)
            img.scale(max(1, int(w * k)), max(1, int(h * k)))
    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True, export_yup=True,
        export_image_format="WEBP", export_image_quality=82,
        export_draco_mesh_compression_enable=True, export_draco_mesh_compression_level=6,
        export_animations=False,
    )
    print(f"COMPRESSED {name}: {before / 1024:.0f} KB -> {os.path.getsize(path) / 1024:.0f} KB")
print("COMPRESS DONE")
