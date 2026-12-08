"""Turns tools/src/Soldier.glb (the rigged, animated "Vanguard" trooper from the three.js examples)
into the game's player character.

Run with:  npm run soldier
(or)       blender -b --python tools/build_soldier.py -- public [preview dir]

Writes:
  public/models/soldier.glb          skinned mesh with Idle / Walk / Run plus one "Hold_<weapon>" pose
                                     per weapon, and a "socket_<weapon>" node on the right hand that
                                     the game parents the weapon model to
  public/models/arms_<weapon>.glb    static first-person arms, cut from the same posed mesh, in gun space
  public/textures/soldier_<n>.jpg    snow-camo skins, one per player colour (stripe markings)

Everything is in Blender space: Z up, the character faces +Y, guns point along +Y.
"""

import math
import os
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Quaternion, Vector

args = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else ["public"]
OUT = args[0]
PREVIEW = args[1] if len(args) > 1 else None
HERE = os.path.dirname(os.path.abspath(__file__))
rad = math.radians
B = "mixamorig:"

PLAYER_COLORS = [(0.72, 0.1, 0.08), (0.1, 0.33, 0.78), (0.85, 0.52, 0.06), (0.12, 0.55, 0.24)]

# Where each weapon is carried (gun origin in metres, character space) and how the hands hold it.
# grip / support are in gun space; tilt is how far the grip leans back from vertical.
HOLDS = {
    "pistol": dict(G=(0.03, 0.46, 1.42), twist=0, grip=(0, -0.018, -0.073), tilt=14, half=0.015,
                   support=dict(wrap=True)),
    "rifle": dict(G=(0.09, 0.26, 1.34), twist=25, grip=(0, -0.071, -0.1), tilt=22, half=0.015,
                  support=dict(at=(0, 0.15, 0.0), r=0.03)),
    "shotgun": dict(G=(0.09, 0.22, 1.34), twist=25, grip=(0, -0.155, -0.05), tilt=50, half=0.019,
                    support=dict(at=(0, 0.215, -0.02), r=0.028)),
    "sniper": dict(G=(0.09, 0.22, 1.34), twist=25, grip=(0, -0.07, -0.062), tilt=58, half=0.02,
                   support=dict(at=(0, 0.2, -0.045), r=0.026)),
}

# First-person arms are solved separately, with the weapon raised to the eye as when aiming
# (the third-person carry sits ~20 cm lower, which would drag the elbows up into view).
# D: how far in front of the eye the gun origin sits; sight: height of the sight line above the bore;
# support: where the left hand holds a long gun in this pose (gun space).
EYE = Vector((0.0, 0.06, 1.66))
FP = {
    "pistol": dict(D=0.42, sight=0.046),
    "rifle": dict(D=0.3, sight=0.078, support=(0, 0.11, 0.0)),
    "shotgun": dict(D=0.32, sight=0.04, support=(0, 0.17, -0.02)),
    "sniper": dict(D=0.3, sight=0.075, support=(0, 0.14, -0.045)),
}

UPPER = ["Spine1", "Spine2", "Neck", "Head"] + [
    side + part for side in ("Left", "Right") for part in
    ("Shoulder", "Arm", "ForeArm", "Hand", "HandThumb1", "HandThumb2", "HandThumb3",
     "HandIndex1", "HandIndex2", "HandIndex3", "HandMiddle1", "HandMiddle2", "HandMiddle3",
     "HandRing1", "HandRing2", "HandRing3", "HandPinky1", "HandPinky2")
]


# ---- load ----------------------------------------------------------------------

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=os.path.join(HERE, "src", "Soldier.glb"))
for o in list(bpy.data.objects):
    if o.type == "MESH" and not o.name.startswith("vanguard"):
        bpy.data.objects.remove(o)  # helper shape the importer adds for bone display
arm = next(o for o in bpy.data.objects if o.type == "ARMATURE")
body = bpy.data.objects["vanguard_Mesh"]
visor = bpy.data.objects["vanguard_visor"]
S = arm.matrix_world.to_scale().x  # 0.01: armature space is centimetres
TO_ARM = arm.matrix_world.inverted()
# The armature's own axes are rotated relative to the scene, so directions given in character
# space (Z up, +Y forward) are converted with R_ARM before they touch bone matrices.
R_ARM = TO_ARM.to_3x3().normalized()
bpy.context.view_layer.objects.active = arm


def pb(name):
    return arm.pose.bones.get(B + name)


# ---- snow camo -----------------------------------------------------------------

def smooth_noise(n, cells, rng):
    g = np.pad(rng.random((cells, cells)), ((0, 1), (0, 1)), mode="wrap")
    t = np.linspace(0, cells, n, endpoint=False)
    i = t.astype(int)
    f = (t - i)[:, None]
    f = f * f * (3 - 2 * f)
    rows = g[i] * (1 - f) + g[i + 1] * f
    return rows[:, i] * (1 - f.T) + rows[:, i + 1] * f.T


def make_skins():
    img = next(i for i in bpy.data.images if "diffuse" in i.name)
    n = img.size[0]
    src = np.array(img.pixels[:], dtype=np.float32).reshape(n, n, 4)
    rgb = src[:, :, :3]
    r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
    v = rgb.max(axis=2)
    sat = (v - rgb.min(axis=2)) / np.maximum(v, 1e-4)
    plate = (r > g) & (g > b) & (sat > 0.18) & (sat < 0.62) & (v > 0.3) & ((r - b) < 0.62)  # tan armour
    stripe = (r > 0.3) & (sat > 0.62) & (g < r * 0.45) & (b < r * 0.45)                    # red markings
    cloth = (g >= r) & (g > b) & (sat > 0.12) & (v > 0.12) & (v < 0.6)                      # olive undersuit

    rng = np.random.default_rng(7)
    blotch = smooth_noise(n, 9, rng) * 0.6 + smooth_noise(n, 22, rng) * 0.3 + smooth_noise(n, 60, rng) * 0.1
    spots = smooth_noise(n, 14, rng) * 0.65 + smooth_noise(n, 40, rng) * 0.35
    camo = np.empty((n, n, 3), dtype=np.float32)
    camo[:] = (0.9, 0.915, 0.93)                      # snow white
    camo[blotch > 0.56] = (0.7, 0.735, 0.77)          # pale grey
    camo[blotch > 0.66] = (0.5, 0.545, 0.6)           # slate
    camo[spots > 0.7] = (0.3, 0.34, 0.39)             # sparse dark patches
    detail = np.clip(v / max(float(v[plate].mean()), 1e-3), 0.35, 1.12)[:, :, None] ** 0.9  # keep wear and shading

    base = rgb.copy()
    base[plate] = (camo * detail)[plate]
    grey = (v / max(float(v[cloth].mean()), 1e-3))[:, :, None] * np.array((0.2, 0.215, 0.24), dtype=np.float32)
    base[cloth] = np.clip(grey, 0, 1)[cloth]

    os.makedirs(os.path.join(OUT, "textures"), exist_ok=True)
    bpy.context.scene.render.image_settings.quality = 90
    for i, color in enumerate(PLAYER_COLORS):
        skin = base.copy()
        skin[stripe] = (np.array(color, dtype=np.float32) * np.clip(v / 0.75, 0.3, 1.2)[:, :, None])[stripe]
        out = src.copy()
        out[:, :, :3] = np.clip(skin, 0, 1)
        if i == 0:
            img.pixels[:] = out.ravel()  # the first skin is also the one embedded in the .glb files
            img.pack()
        copy = bpy.data.images.new(f"skin{i}", n, n)
        copy.pixels[:] = out.ravel()
        copy.filepath_raw = os.path.join(OUT, "textures", f"soldier_{i}.jpg")
        copy.file_format = "JPEG"
        copy.save()
    print(f"SKINS plate {plate.mean():.2%} stripe {stripe.mean():.2%} cloth {cloth.mean():.2%}")


make_skins()


# ---- posing --------------------------------------------------------------------

def update():
    bpy.context.view_layer.update()


def rest_pose():
    if arm.animation_data:
        arm.animation_data.action = None
        arm.animation_data.use_nla = False  # the stashed Idle/Walk/Run strips must not drive the pose we are editing
    for p in arm.pose.bones:
        p.rotation_mode = "QUATERNION"
        p.rotation_quaternion = (1, 0, 0, 0)
        p.location = (0, 0, 0)
        p.scale = (1, 1, 1)
    update()


def spin(name, axis, degrees):
    """Rotates a bone about an axis given in character space."""
    p = pb(name)
    local = p.bone.matrix_local.to_3x3().inverted() @ (R_ARM @ Vector(axis))
    p.rotation_quaternion = Quaternion(local, rad(degrees)) @ p.rotation_quaternion


def frame(f, n, side):
    """Orthonormal hand frame as matrix columns: fingers direction, palm normal, thumb direction."""
    f = Vector(f).normalized()
    n = Vector(n)
    n = (n - n.dot(f) * f).normalized()
    t = f.cross(n) if side > 0 else n.cross(f)
    return Matrix((f, n, t)).transposed()


def orient(name, target, side):
    """World-space rotation matrix that carries a bone's rest hand-frame onto `target`."""
    rest = R_ARM @ frame((side, 0, 0), (0, 0, -1), side)  # T-pose: fingers along +-X, palm down
    return (target @ rest.inverted()) @ pb(name).bone.matrix_local.to_3x3()


def place(name, rot3, head):
    m = rot3.to_4x4()
    m.translation = head
    pb(name).matrix = m
    update()


def solve_arm(side, wrist, hand_frame, hint):
    """Two-bone IK, then the hand is turned to `hand_frame`. wrist is in armature space (cm); the frame and hint are in character space."""
    hand_frame = R_ARM @ hand_frame
    hint = R_ARM @ Vector(hint)
    pre = "Right" if side > 0 else "Left"
    upper, fore, hand = pb(pre + "Arm"), pb(pre + "ForeArm"), pb(pre + "Hand")
    S0 = upper.head.copy()
    L1 = (fore.bone.head_local - upper.bone.head_local).length
    L2 = (hand.bone.head_local - fore.bone.head_local).length
    W = Vector(wrist)
    d = W - S0
    reach = L1 + L2 - 0.4
    if d.length > reach:
        print(f"REACH {pre} arm short by {(d.length - reach):.1f} cm")
        W = S0 + d.normalized() * reach
        d = W - S0
    n = d.normalized()
    a = (L1 * L1 - L2 * L2 + d.length_squared) / (2 * d.length)
    h = math.sqrt(max(L1 * L1 - a * a, 0))
    hv = Vector(hint)
    E = S0 + n * a + (hv - hv.dot(n) * n).normalized() * h

    palm = hand_frame.col[1]
    place(pre + "Arm", orient(pre + "Arm", frame(E - S0, palm, side), side), S0)
    place(pre + "ForeArm", orient(pre + "ForeArm", frame(W - E, palm, side), side), E)
    place(pre + "Hand", orient(pre + "Hand", hand_frame, side), W)
    if os.environ.get("FW_DEBUG"):
        got = hand.matrix.to_3x3() @ hand.bone.matrix_local.to_3x3().inverted()
        print("DEBUG", pre, "S", [round(x) for x in S0], "E want", [round(x) for x in E], "got", [round(x) for x in fore.head],
              "W want", [round(x) for x in W], "got", [round(x) for x in hand.head],
              "fingers want", [round(x, 2) for x in hand_frame.col[0]], "got", [round(x, 2) for x in got @ (R_ARM @ Vector((side, 0, 0)))],
              "palm want", [round(x, 2) for x in hand_frame.col[1]], "got", [round(x, 2) for x in got @ (R_ARM @ Vector((0, 0, -1)))],
              "L", round(L1), round(L2), "boneY", [round(x, 2) for x in hand.bone.matrix_local.to_3x3().col[1]])
    return W


def curl(side, finger, angles, spread=0.0):
    """Bends a finger towards the palm, joint by joint (degrees)."""
    pre = "Right" if side > 0 else "Left"
    axis = R_ARM @ Vector((side, 0, 0)).cross(Vector((0, 0, -1)))  # rest: fingers along +-X, palm down
    for i, ang in enumerate(angles):
        p = pb(f"{pre}Hand{finger}{i + 1}")
        if not p:
            continue
        local = p.bone.matrix_local.to_3x3().inverted() @ axis
        q = Quaternion(local, rad(ang))
        if i == 0 and spread:
            q = Quaternion(p.bone.matrix_local.to_3x3().inverted() @ (R_ARM @ Vector((0, 0, 1))), rad(spread * side)) @ q
        p.rotation_quaternion = q
    update()


def pose(weapon, fp=False):
    """Poses the upper body to hold `weapon` (raised to the eye when fp). Returns the gun origin in world metres."""
    cfg = HOLDS[weapon]
    rest_pose()
    G = Vector(cfg["G"])
    if fp:
        G = EYE + Vector((0, FP[weapon]["D"], -FP[weapon]["sight"]))
    hint_r = (0.45, -0.3, -1) if fp else (0.75, -0.25, -1)  # elbows tucked down in first person
    cm = lambda p: TO_ARM @ Vector(p)

    # bladed stance: left shoulder forward, head still facing the target
    tw = cfg["twist"]
    spin("Spine1", (0, 0, 1), -tw / 2)
    spin("Spine2", (0, 0, 1), -tw / 2)
    spin("Neck", (0, 0, 1), tw * 0.55)
    spin("Head", (0, 0, 1), tw * 0.45)
    spin("LeftShoulder", (0, 0, 1), -24)
    spin("RightShoulder", (0, 0, 1), 18 if tw else 24)
    update()

    # right hand on the grip: fingers forward and down along the grip, palm facing left
    phi = rad(cfg["tilt"] + 8)
    f = Vector((0.0, math.cos(phi), -math.sin(phi)))
    rf = frame(f, (-1, 0, 0), 1)
    grip = G + Vector(cfg["grip"])
    wrist = grip - f * 0.082 + Vector((cfg["half"] + 0.02, 0, 0)) + rf.col[2] * 0.012
    solve_arm(1, cm(wrist), rf, hint_r)
    curl(1, "Index", (18, 28, 18))                       # trigger finger
    for finger, k in (("Middle", 1.0), ("Ring", 1.03), ("Pinky", 1.06)):
        curl(1, finger, (62 * k, 78 * k, 46 * k))
    curl(1, "Thumb", (10, 22, 18))

    sup = cfg["support"]
    if sup.get("wrap"):  # pistol: support hand wraps the firing hand
        lf = frame(Vector((0.42, math.cos(phi) * 0.9, -math.sin(phi) * 0.9)), (1, 0, 0), -1)
        lw = grip - lf.col[0] * 0.075 - Vector((cfg["half"] + 0.05, 0, 0)) - Vector((0, 0, 0.012))
        solve_arm(-1, cm(lw), lf, (-0.45, -0.3, -1) if fp else (-0.75, -0.25, -1))
        for finger, k in (("Index", 0.95), ("Middle", 1.0), ("Ring", 1.03), ("Pinky", 1.06)):
            curl(-1, finger, (58 * k, 72 * k, 40 * k))
        curl(-1, "Thumb", (6, 16, 12))
    else:  # long guns: palm up under the handguard, fingers wrapping the far side
        at = G + Vector(FP[weapon]["support"] if fp else sup["at"])
        lf = frame(Vector((0.86, 0.5, 0.12)), (0.0, -0.1, 1.0), -1)
        palm = at - lf.col[1] * (sup["r"] + 0.014)
        lw = palm - lf.col[0] * 0.078
        solve_arm(-1, cm(lw), lf, (-0.25, -0.15, -1) if fp else (-0.55, -0.2, -1))
        for finger, k in (("Index", 0.92), ("Middle", 1.0), ("Ring", 1.02), ("Pinky", 1.04)):
            curl(-1, finger, (52 * k, 58 * k, 34 * k))
        curl(-1, "Thumb", (4, 10, 8))
    update()
    return G


def key_pose(name):
    """Stores the current upper-body pose as a short action."""
    action = bpy.data.actions.new(name)
    if not arm.animation_data:
        arm.animation_data_create()
    arm.animation_data.action = action
    for bone in UPPER:
        p = pb(bone)
        if not p:
            continue
        for fr in (0, 8):
            p.keyframe_insert("rotation_quaternion", frame=fr)
    track = arm.animation_data.nla_tracks.new()
    track.name = name
    track.strips.new(name, 0, action)
    arm.animation_data.action = None
    return action


def add_socket(weapon, G):
    e = bpy.data.objects.new("socket_" + weapon, None)
    bpy.context.collection.objects.link(e)
    e.parent = arm
    e.parent_type = "BONE"
    e.parent_bone = B + "RightHand"
    update()
    e.matrix_world = Matrix.Translation(G)
    update()
    return e


ARM_GROUPS = [B + side + part for side in ("Left", "Right") for part in
              ("ForeArm", "Hand", "HandThumb1", "HandThumb2", "HandThumb3", "HandIndex1", "HandIndex2",
               "HandIndex3", "HandMiddle1", "HandMiddle2", "HandMiddle3", "HandRing1", "HandRing2", "HandRing3",
               "HandPinky1", "HandPinky2")]


def export_arms(weapon, G):
    """Bakes the posed mesh, keeps only the forearms and hands and writes them in gun space."""
    dg = bpy.context.evaluated_depsgraph_get()
    me = bpy.data.meshes.new_from_object(body.evaluated_get(dg), depsgraph=dg)
    me.transform(body.matrix_world)
    me.transform(Matrix.Translation(-G))
    groups = list(ARM_GROUPS)
    if weapon == "pistol":
        # The armoured forearms are too bulky to show both converging on a pistol close to the eye,
        # so first person shows the pistol one-handed: right arm only, upper arm included.
        groups = [g for g in groups if "Right" in g] + [B + "RightArm"]
    keep = {body.vertex_groups[g].index for g in groups if g in body.vertex_groups}
    bm = bmesh.new()
    bm.from_mesh(me)
    bm.verts.ensure_lookup_table()
    src = body.data.vertices
    drop = [bv for bv in bm.verts if sum(g.weight for g in src[bv.index].groups if g.group in keep) < 0.5]
    bmesh.ops.delete(bm, geom=drop, context="VERTS")
    # close the open sleeve ends left by the cut, so they never look hollow
    bmesh.ops.holes_fill(bm, edges=[e for e in bm.edges if e.is_boundary], sides=0)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(me)
    bm.free()
    o = bpy.data.objects.new("Arms", me)
    bpy.context.collection.objects.link(o)
    bpy.ops.object.select_all(action="DESELECT")
    o.select_set(True)
    bpy.context.view_layer.objects.active = o
    path = os.path.join(OUT, "models", f"arms_{weapon}.glb")
    bpy.ops.export_scene.gltf(filepath=path, export_format="GLB", use_selection=True, export_yup=True,
                              export_animations=False, export_image_format="WEBP", export_image_quality=82)
    print(f"ASSET arms_{weapon}: {len(me.polygons)} faces, {os.path.getsize(path) / 1024:.0f} KB")
    if PREVIEW:
        render_fp(weapon, o, G)
    bpy.data.objects.remove(o)
    bpy.context.view_layer.objects.active = arm


# ---- previews (only when a preview directory is given) ----------------------------

def camera(loc, target, fov=None, ortho=None, res=(900, 900)):
    cam = bpy.data.cameras.new("cam")
    co = bpy.data.objects.new("cam", cam)
    bpy.context.collection.objects.link(co)
    if ortho:
        cam.type = "ORTHO"
        cam.ortho_scale = ortho
    else:
        cam.sensor_fit = "VERTICAL"
        cam.angle = rad(fov)
        cam.clip_start = 0.02
    co.location = loc
    co.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    sc = bpy.context.scene
    sc.camera = co
    sc.render.engine = "BLENDER_WORKBENCH"
    sc.display.shading.light = "STUDIO"
    sc.display.shading.color_type = "TEXTURE"
    sc.render.resolution_x, sc.render.resolution_y = res
    return co


def shot(name):
    bpy.context.scene.render.filepath = os.path.join(PREVIEW, name + ".png")
    bpy.ops.render.render(write_still=True)


def load_gun(weapon, G):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=os.path.join(OUT, "models", weapon + ".glb"))
    new = [o for o in bpy.data.objects if o not in before]
    for o in new:
        if o.parent is None:
            o.location = Vector(o.location) + G
    bpy.context.view_layer.objects.active = arm
    return new


def render_tp(weapon, G):
    gun = load_gun(weapon, G)
    for name, loc in (("front", (1.6, 2.6, 1.5)), ("left", (-2.8, 0.9, 1.4)), ("right", (2.8, 0.9, 1.4))):
        c = camera(loc, (0, 0.15, 1.1), fov=32, res=(640, 860))
        shot(f"tp_{weapon}_{name}")
        bpy.data.objects.remove(c)
    grip = G + Vector(HOLDS[weapon]["grip"])
    for name, off in (("handR", (0.45, 0.05, 0.03)), ("handL", (-0.45, 0.12, 0.03)), ("handTop", (0.02, 0.1, 0.5)), ("handFront", (0.05, 0.6, -0.12))):
        c = camera(grip + Vector(off), grip + Vector((0, 0.08, 0)), fov=38, res=(700, 600))
        shot(f"tp_{weapon}_{name}")
        bpy.data.objects.remove(c)
    for o in gun:
        bpy.data.objects.remove(o)


FP_CAM = {"pistol": (-0.05, -0.47, 0.2), "rifle": (-0.12, -0.3, 0.15),
          "shotgun": (-0.12, -0.3, 0.15), "sniper": (-0.12, -0.28, 0.16)}


def render_fp(weapon, arms_obj, G):
    """First-person framing: only the cut arms and the gun, both in gun space."""
    body.hide_render = visor.hide_render = True
    gun = load_gun(weapon, Vector((0, 0, 0)))
    cx, cy, cz = FP_CAM[weapon]
    c = camera((cx, cy, cz), (cx, 1, cz), fov=75, res=(1100, 620))
    shot(f"fp_{weapon}")
    bpy.data.objects.remove(c)
    for o in gun:
        bpy.data.objects.remove(o)
    body.hide_render = visor.hide_render = False


# ---- build ---------------------------------------------------------------------

os.makedirs(os.path.join(OUT, "models"), exist_ok=True)
sockets = []
for weapon in HOLDS:
    G = pose(weapon)
    sockets.append(add_socket(weapon, G))
    if PREVIEW:
        render_tp(weapon, G)
    key_pose("Hold_" + weapon)
    export_arms(weapon, pose(weapon, fp=True))

rest_pose()
arm.animation_data.use_nla = True
for a in list(bpy.data.actions):
    if a.name == "TPose":
        bpy.data.actions.remove(a)
bpy.ops.object.select_all(action="DESELECT")
for o in [arm, body, visor] + sockets:
    o.select_set(True)
bpy.context.view_layer.objects.active = arm
path = os.path.join(OUT, "models", "soldier.glb")
bpy.ops.export_scene.gltf(filepath=path, export_format="GLB", use_selection=True, export_yup=True,
                          export_animations=True, export_animation_mode="ACTIONS", export_skins=True,
                          export_image_format="WEBP", export_image_quality=82)
print(f"ASSET soldier: {os.path.getsize(path) / 1024:.0f} KB, actions {[a.name for a in bpy.data.actions]}")
print("SOLDIER DONE")
