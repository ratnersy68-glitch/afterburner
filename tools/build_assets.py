"""Blender (headless) asset pipeline: source GLBs -> one normalized GLB per aircraft.

Run through `npm run assets` (see tools/build-assets.sh).

Output convention (Blender space, becomes glTF/three.js space on export):
  nose +Y (three.js -Z), up +Z (three.js +Y), right +X, units = metres,
  pivot = centre of the airframe bounding box.
"""
import json
import os
import re
import sys

import bpy
from mathutils import Matrix, Vector

SRC, OUT = sys.argv[sys.argv.index("--") + 1:]

# Length in metres each model is normalized to.
LENGTH = {
    "f14": 19.1, "f15": 19.4, "f16": 15.1, "f18": 18.3,
    "f22": 18.9, "f35": 15.7, "su30": 21.9, "f15lp": 19.4,
}


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def import_glb(name):
    bpy.ops.import_scene.gltf(filepath=os.path.join(SRC, name))
    bpy.context.view_layer.update()


def world_points(objs):
    return [o.matrix_world @ v.co for o in objs for v in o.data.vertices]


def bounds(objs):
    pts = world_points(objs)
    lo = Vector([min(p[i] for p in pts) for i in range(3)])
    hi = Vector([max(p[i] for p in pts) for i in range(3)])
    return lo, hi


def material(name, color, rough=0.6, metal=0.1, alpha=1.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (*color, 1.0)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    if alpha < 1.0:
        b.inputs["Alpha"].default_value = alpha
        m.surface_render_method = "BLENDED"
    m.use_backface_culling = False
    return m


def bake_transform(objs, matrix):
    """Detach meshes from their import hierarchy and apply `matrix` to the vertices."""
    for o in objs:
        world = o.matrix_world.copy()
        o.data = o.data.copy()
        o.parent = None
        o.matrix_world = Matrix.Identity(4)
        o.data.transform(matrix @ world)
        o.data.update()


def join(objs, name, mat):
    if not objs:
        return None
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    if len(objs) > 1:
        bpy.ops.object.join()
    o = bpy.context.view_layer.objects.active
    o.name = name
    o.data.name = name
    o.data.materials.clear()
    o.data.materials.append(mat)
    for p in o.data.polygons:
        p.material_index = 0
    return o


def export(path, objs, animations=False):
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True,
        export_yup=True, export_animations=animations, export_apply=False,
    )


def make_lod(objs, path, ratio):
    copies = []
    for o in objs:
        c = o.copy()
        c.data = o.data.copy()
        bpy.context.scene.collection.objects.link(c)
        mod = c.modifiers.new("d", "DECIMATE")
        mod.ratio = ratio
        bpy.context.view_layer.objects.active = c
        bpy.ops.object.modifier_apply(modifier=mod.name)
        copies.append(c)
    export(path, copies)
    tris = sum(len(p.vertices) - 2 for c in copies for p in c.data.polygons)
    for c in copies:
        bpy.data.objects.remove(c)
    return tris


def tri_count(objs):
    return sum(len(p.vertices) - 2 for o in objs if o.type == "MESH" for p in o.data.polygons)


def wingtips(objs):
    """Outermost vertex on each side: contrail / navigation-light anchors."""
    pts = world_points(objs)
    right = max(pts, key=lambda p: (p.x, -p.y))
    left = min(pts, key=lambda p: (p.x, p.y))
    return [to_game(left), to_game(right)]


def canopy_camera(canopy_lo, canopy_hi):
    """Eye point: rear third of the canopy bubble, upper half."""
    c = (canopy_lo + canopy_hi) / 2
    size = canopy_hi - canopy_lo
    return [0.0, round(c.y - size.y * 0.04, 3), round(c.z + size.z * 0.34, 3)]


def to_game(v):
    """Blender (x, y, z) -> glTF/three.js (x, z, -y)."""
    return [round(v[0], 3), round(v[2], 3), round(-v[1], 3)]


report = {}


# --------------------------------------------------------------------------
# Collection: six untextured airframes with named parts.
def build_collection():
    for tag in ("F-14", "F-15", "F-16", "F-18", "F-22", "F-35"):
        key = tag.replace("-", "").lower()
        reset()
        import_glb("free_-_fighter_jet_collection_-_low_poly.glb")
        parts = {}
        for o in [o for o in bpy.context.scene.objects if o.type == "MESH"]:
            parent = o.parent.name
            m = re.match(re.escape(tag) + r"([A-Za-z]+)_", parent)
            if m:
                parts.setdefault(m.group(1), []).append(o)
        mine = [o for objs in parts.values() for o in objs]

        # Nose is +X in the source; turn it to +Y, scale to metres, centre.
        rot = Matrix.Rotation(1.5707963267948966, 4, "Z")
        lo, hi = bounds(parts["Airframe"])
        scale = LENGTH[key] / (hi.x - lo.x)
        centre = (lo + hi) / 2
        m = Matrix.Scale(scale, 4) @ rot @ Matrix.Translation(-centre)
        bake_transform(mine, m)
        for o in list(bpy.context.scene.objects):
            if o not in mine:
                bpy.data.objects.remove(o)

        paint = material("Paint", (0.32, 0.35, 0.38), 0.55, 0.25)
        glass = material("CanopyGlass", (0.10, 0.16, 0.22), 0.08, 0.6, 0.42)
        pit = material("CockpitDark", (0.045, 0.05, 0.06), 0.8, 0.1)
        instr = material("InstrumentGlass", (0.05, 0.25, 0.30), 0.1, 0.4, 0.6)
        gear = material("GearMetal", (0.45, 0.46, 0.48), 0.4, 0.7)
        rails = material("Hardpoints", (0.18, 0.19, 0.21), 0.6, 0.4)

        c_lo, c_hi = bounds(parts["Canopy"])
        eye = canopy_camera(c_lo, c_hi)
        airframe = join(parts["Airframe"], "Airframe", paint)
        nodes = [
            airframe,
            join(parts["Canopy"], "Canopy", glass),
            join(parts["Cockpit"], "Cockpit", pit),
            join(parts.get("InstrGlass", []), "Glass", instr),
            join(parts.get("Hud", []), "HudGlass", instr),
            join(parts["LandingOff"], "GearUp", paint),
            join(parts["LandingOn"], "GearDown", gear),
            join(parts.get("WeaponRails", []), "Hardpoints", rails),
        ]
        nodes = [n for n in nodes if n]
        export(os.path.join(OUT, key + ".glb"), nodes)
        lo, hi = bounds([airframe])
        lod_parts = [n for n in nodes if n.name in ("Airframe", "Canopy", "GearUp")]
        lod_tris = make_lod(lod_parts, os.path.join(OUT, key + "_lod.glb"), 0.22)
        report[key] = {
            "size": [round(hi.x - lo.x, 2), round(hi.z - lo.z, 2), round(hi.y - lo.y, 2)],
            "cockpit": to_game(eye), "hasCockpit": True, "wingtips": wingtips([airframe]),
            "nodes": [n.name for n in nodes], "tris": tri_count(nodes), "lodTris": lod_tris,
        }


# --------------------------------------------------------------------------
# Textured single-aircraft files: keep hierarchy, textures and animation.
def build_single(key, filename, animations, retracted_frame=None):
    reset()
    import_glb(filename)
    scene = bpy.context.scene
    if retracted_frame is not None:
        scene.frame_set(retracted_frame)
        bpy.context.view_layer.update()
    meshes = [o for o in scene.objects if o.type == "MESH"]
    lo, hi = bounds(meshes)
    scale = LENGTH[key] / (hi.y - lo.y)
    centre = (lo + hi) / 2
    centre.x = 0.0
    root = bpy.data.objects.new("AircraftRoot", None)
    scene.collection.objects.link(root)
    for o in list(scene.objects):
        if o.parent is None and o is not root:
            o.parent = root
    root.matrix_world = Matrix.Scale(scale, 4) @ Matrix.Translation(-centre)
    bpy.context.view_layer.update()
    export(os.path.join(OUT, key + ".glb"), list(scene.objects), animations=animations)

    lo, hi = bounds(meshes)
    size = hi - lo
    # No separate canopy node: eye point estimated from the airframe box and
    # verified in the asset viewer.
    eye = {"su30": [0.0, size.y * 0.23, 0.95], "f15lp": [0.0, size.y * 0.22, 1.35]}[key]

    tips = wingtips(meshes)

    # LOD: detach + join everything (textured materials stay per slot), decimate.
    bake_transform(meshes, Matrix.Identity(4))
    bpy.ops.object.select_all(action="DESELECT")
    for o in meshes:
        o.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    bpy.ops.object.join()
    joined = bpy.context.view_layer.objects.active
    joined.name = "Airframe"
    full = tri_count([joined])
    lod_tris = make_lod([joined], os.path.join(OUT, key + "_lod.glb"), 0.35)
    report[key] = {
        "size": [round(size.x, 2), round(size.z, 2), round(size.y, 2)],
        "cockpit": to_game(eye), "hasCockpit": False, "wingtips": tips,
        "nodes": ["AircraftRoot"], "tris": full, "lodTris": lod_tris,
    }


# --------------------------------------------------------------------------
# Weapons: two visual-only projectile models from the missile collection.
def build_weapons(out):
    wanted = {"AIM-9 Sidewinder_12": "missile_short", "R-77_9": "missile_long"}
    for node, key in wanted.items():
        reset()
        import_glb("missile__bomb_collection_-_fighter_jets_-_free.glb")
        meshes = [o for o in bpy.context.scene.objects if o.type == "MESH" and o.parent.name == node]
        lo, hi = bounds(meshes)
        bake_transform(meshes, Matrix.Translation(-(lo + hi) / 2))
        for o in list(bpy.context.scene.objects):
            if o not in meshes:
                bpy.data.objects.remove(o)
        meshes[0].name = "Projectile"
        export(os.path.join(out, key + ".glb"), meshes)


build_collection()
build_single("su30", "low_poly_su-30.glb", animations=True, retracted_frame=27)
build_single("f15lp", "low-poly_fighter_jet.glb", animations=False)
build_weapons(os.path.join(os.path.dirname(OUT), "weapons"))
with open(os.path.join(OUT, "geometry.json"), "w") as fh:
    json.dump(report, fh, indent=2)
print("REPORT", json.dumps(report))
