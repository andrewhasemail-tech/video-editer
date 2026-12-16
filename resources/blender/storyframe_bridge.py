"""Storyframe bridge: runs inside Blender in the background and takes commands from the app.

Started by the app as:
    blender --background --factory-startup --python storyframe_bridge.py -- --token <secret>

It listens on 127.0.0.1 on a free port, prints "STORYFRAME_READY <port>" and then serves one
connection at a time. Each request is one line of JSON: {"id", "token", "cmd", "args"}, and each
reply is one line: {"id", "ok", "result"} or {"id", "ok": false, "error"}.

Everything runs on Blender's main thread, so commands are handled one after another. The open
.blend file is saved after every change and never on a switch, so a scene folder renamed by the
app is never written back under its old name.
"""

import json
import math
import os
import socket
import sys
import traceback

import bpy  # first: when bpy is a Python module, it provides bmesh and mathutils
import bmesh
from mathutils import Vector

FPS = 24
SENSOR_WIDTH = 36.0
CAMERA_PREFIX = "SF_"
PREVIEW_CAMERA = "SF__preview"


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    opts = {"token": "", "port": 0}
    i = 0
    while i < len(argv):
        if argv[i] == "--token" and i + 1 < len(argv):
            opts["token"] = argv[i + 1]
            i += 1
        elif argv[i] == "--port" and i + 1 < len(argv):
            opts["port"] = int(argv[i + 1])
            i += 1
        i += 1
    return opts


# ---------------------------------------------------------------- file handling

def current_path():
    return os.path.normcase(os.path.abspath(bpy.data.filepath)) if bpy.data.filepath else ""


def no_backups():
    # Factory settings turn .blend1 backups back on, so this runs before every save.
    try:
        bpy.context.preferences.filepaths.save_version = 0
    except Exception:
        pass


def save():
    no_backups()
    bpy.ops.wm.save_as_mainfile(filepath=bpy.data.filepath, check_existing=False)


def reset_empty():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def set_color(mat, rgb):
    mat.diffuse_color = (rgb[0], rgb[1], rgb[2], 1.0)
    try:
        if not mat.node_tree:
            mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        if bsdf:
            bsdf.inputs["Base Color"].default_value = (rgb[0], rgb[1], rgb[2], 1.0)
            bsdf.inputs["Roughness"].default_value = 0.8
    except Exception:  # Older or newer node layouts: the viewport colour is still set.
        pass


def _seeded(name):
    """A small repeatable random generator per object, so a rebuilt set looks the same."""
    state = [sum((i + 1) * ord(c) for i, c in enumerate(name)) % 2147483647 or 1]

    def rnd():
        state[0] = (state[0] * 48271) % 2147483647
        return state[0] / 2147483647

    return rnd


def _block(bm, lo, hi, mat=0):
    """An axis-aligned box from corner lo to corner hi."""
    res = bmesh.ops.create_cube(bm, size=1.0)
    for v in res["verts"]:
        for i in range(3):
            v.co[i] = lo[i] + (v.co[i] + 0.5) * (hi[i] - lo[i])
    for f in {f for v in res["verts"] for f in v.link_faces}:
        f.material_index = mat


def _tree(bm, size, name):
    """A trunk and a lumpy crown of overlapping blobs filling the box (in metres, centred)."""
    sx, sy, sz = size
    rnd = _seeded(name)
    r = max(0.08, min(sx, sy) * 0.05)
    res = bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=10, radius1=r * 1.3, radius2=r, depth=sz * 0.55)
    for v in res["verts"]:
        v.co.z += -sz / 2 + sz * 0.275
    for f in {f for v in res["verts"] for f in v.link_faces}:
        f.material_index = 1
    crown_bottom, crown_top = -sz / 2 + sz * 0.3, sz / 2
    ch = crown_top - crown_bottom
    cz = (crown_top + crown_bottom) / 2
    blobs = 7
    for i in range(blobs):
        a = 2 * math.pi * (i / blobs + rnd() * 0.15)
        d = 0 if i == 0 else 0.25 + rnd() * 0.12
        k = 0.55 if i == 0 else 0.38 + rnd() * 0.1
        c = (math.cos(a) * d * sx, math.sin(a) * d * sy, cz + (rnd() - 0.5) * ch * 0.3 + (0.1 * ch if i == 0 else 0))
        res = bmesh.ops.create_icosphere(bm, subdivisions=3, radius=1.0)
        for f in {f for v in res["verts"] for f in v.link_faces}:
            f.smooth = True
        for v in res["verts"]:
            bump = 1 + (rnd() - 0.5) * 0.18
            v.co.x = c[0] + v.co.x * sx * k * 0.5 * bump
            v.co.y = c[1] + v.co.y * sy * k * 0.5 * bump
            v.co.z = c[2] + v.co.z * ch * k * 0.62 * bump
            v.co.z = max(crown_bottom, min(crown_top, v.co.z))
            v.co.x = max(-sx / 2, min(sx / 2, v.co.x))
            v.co.y = max(-sy / 2, min(sy / 2, v.co.y))


def _stairs(bm, size):
    """Steps of about 18 cm rising towards +y, filling the box."""
    sx, sy, sz = size
    n = max(2, min(200, round(sz / 0.18)))
    for i in range(n):
        _block(bm, (-sx / 2, -sy / 2 + sy * i / n, -sz / 2), (sx / 2, sy / 2, -sz / 2 + sz * (i + 1) / n))


def _railing(bm, size):
    """A rail along x at the top of the box, on posts about every 1.5 m. A depth over 0.3 m makes it climb towards +y like stairs."""
    sx, sy, sz = size
    t = 0.05
    climb = sy > 0.3
    rise = sz - 1.0 if climb else 0.0
    rail_h = 1.0 if climb else sz
    if climb:
        # Runs along y, from the bottom of the box at -y to its top at +y.
        n = max(2, round(sy / 1.5) + 1)
        for i in range(n):
            y = -sy / 2 + sy * i / (n - 1)
            z0 = -sz / 2 + rise * (i / (n - 1))
            _block(bm, (-t / 2, y - t / 2, z0), (t / 2, y + t / 2, z0 + rail_h))
        res = bmesh.ops.create_cube(bm, size=1.0)
        for v in res["verts"]:
            f = v.co.y + 0.5
            v.co.x *= t
            v.co.z = -sz / 2 + rise * f + rail_h + v.co.z * t
            v.co.y *= sy
        return
    n = max(2, round(sx / 1.5) + 1)
    for i in range(n):
        x = -sx / 2 + sx * i / (n - 1)
        _block(bm, (x - t / 2, -t / 2, -sz / 2), (x + t / 2, t / 2, sz / 2 - t))
    _block(bm, (-sx / 2, -t / 2, sz / 2 - t), (sx / 2, t / 2, sz / 2))


def add_box(scene, box):
    mesh = bpy.data.meshes.new(box["name"])
    bm = bmesh.new()
    shape = box.get("shape", "box")
    metric = shape in ("tree", "stairs", "railing")  # built at full size, not as a unit shape scaled afterwards
    if shape == "tree":
        _tree(bm, box["size"], box["name"])
    elif shape == "stairs":
        _stairs(bm, box["size"])
    elif shape == "railing":
        _railing(bm, box["size"])
    elif shape == "cylinder":
        bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=24, radius1=0.5, radius2=0.5, depth=1.0)
    elif shape == "sphere":
        bmesh.ops.create_uvsphere(bm, u_segments=24, v_segments=12, radius=0.5)
    elif shape == "plane":
        bmesh.ops.create_grid(bm, x_segments=1, y_segments=1, size=0.5)
    elif shape == "cone":
        bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=24, radius1=0.5, radius2=0.0, depth=1.0)
    elif shape == "wedge":
        # A ramp: full height at +y, down to the ground at -y (stairs, roofs, slopes, embankments).
        verts = [bm.verts.new(c) for c in ((-0.5, -0.5, -0.5), (0.5, -0.5, -0.5), (0.5, 0.5, -0.5), (-0.5, 0.5, -0.5), (-0.5, 0.5, 0.5), (0.5, 0.5, 0.5))]
        for face in ((0, 3, 2, 1), (0, 1, 5, 4), (3, 4, 5, 2), (0, 4, 3), (1, 2, 5)):
            bm.faces.new([verts[i] for i in face])
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    else:
        bmesh.ops.create_cube(bm, size=1.0)
    sx, sy, sz = (1.0, 1.0, 1.0) if metric else box["size"]
    if shape == "plane":
        sz = 1.0
    for v in bm.verts:
        v.co.x *= sx
        v.co.y *= sy
        v.co.z *= sz
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(box["name"], mesh)
    obj.location = box["pos"]
    obj.rotation_euler = (0.0, 0.0, math.radians(box.get("rotation", 0.0)))
    mat = bpy.data.materials.new(box["name"])
    set_color(mat, box["color"])
    mesh.materials.append(mat)
    if shape == "tree":
        bark = bpy.data.materials.new(box["name"] + " trunk")
        set_color(bark, box.get("trunk") or (0.12, 0.08, 0.05))
        mesh.materials.append(bark)
    scene.collection.objects.link(obj)
    return obj


def add_model(scene, item):
    """Imports a downloaded glTF model, fits it in the object's box keeping its proportions and stands it on the box's floor."""
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=item["file"])
    new = [o for o in bpy.data.objects if o not in before]
    if not new:
        raise RuntimeError("the model file had nothing in it")
    for o in new:
        if o.name not in scene.collection.objects and not any(o.name in c.objects for c in scene.collection.children_recursive):
            scene.collection.objects.link(o)
    bpy.context.view_layer.update()
    lo, hi = [math.inf] * 3, [-math.inf] * 3
    for o in new:
        if o.type != "MESH":
            continue
        for corner in o.bound_box:
            w = o.matrix_world @ Vector(corner)
            for i in range(3):
                lo[i], hi[i] = min(lo[i], w[i]), max(hi[i], w[i])
    if lo[0] == math.inf:
        lo, hi = [0.0] * 3, [1.0] * 3
    holder = bpy.data.objects.new(item["name"], None)
    holder.empty_display_size = 0.25
    scene.collection.objects.link(holder)
    centre = Vector(((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]))
    for o in new:
        if o.parent is None:
            o.parent = holder
            o.matrix_parent_inverse.identity()
            o.location -= centre
    if item.get("recolor"):
        # The agent asked for its own colour: the model keeps its shape and bumps, painted that colour.
        for o in new:
            for slot in getattr(o, "material_slots", []):
                if slot.material and slot.material.users:
                    mat = slot.material.copy()
                    slot.material = mat
                    bsdf = mat.node_tree.nodes.get("Principled BSDF") if mat.node_tree else None
                    if bsdf:
                        for link in list(bsdf.inputs["Base Color"].links):
                            mat.node_tree.links.remove(link)
                    set_color(mat, item["color"])
    dims = [max(hi[i] - lo[i], 1e-6) for i in range(3)]
    sx, sy, sz = item["size"]
    k = min(sx / dims[0], sy / dims[1], sz / dims[2])
    holder.scale = (k, k, k)
    holder.location = (item["pos"][0], item["pos"][1], item["pos"][2] - sz / 2)
    holder.rotation_euler = (0.0, 0.0, math.radians(item.get("rotation", 0.0)))
    return [round(d * k, 3) for d in dims]


def set_world(scene, sky=(0.05, 0.06, 0.09), sun=None):
    sun = sun or {"elevation": 40, "azimuth": 35, "strength": 3.0}
    old = bpy.data.objects.get("Sun")
    if old:
        bpy.data.objects.remove(old)
    sun_data = bpy.data.lights.new("Sun", type="SUN")
    sun_data.energy = float(sun.get("strength", 3.0))
    obj = bpy.data.objects.new("Sun", sun_data)
    # Elevation above the horizon and compass direction the light comes from.
    obj.rotation_euler = (math.radians(90 - sun["elevation"]), 0.0, math.radians(sun["azimuth"]))
    scene.collection.objects.link(obj)
    world = scene.world or bpy.data.worlds.new("World")
    world.color = tuple(sky)
    try:
        if not world.node_tree:
            world.use_nodes = True
        bg = world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs["Color"].default_value = (sky[0], sky[1], sky[2], 1.0)
            bg.inputs["Strength"].default_value = 1.0
    except Exception:
        pass
    scene.world = world


def build_starter(boxes):
    scene = bpy.context.scene
    scene.render.fps = FPS
    scene.render.resolution_x = 1920
    scene.render.resolution_y = 1080
    for box in boxes:
        add_box(scene, box)
    set_world(scene)


def clear_set(scene=None):
    """Removes everything but the shot cameras (SF_*)."""
    scene = scene or bpy.context.scene
    for obj in list(scene.objects):
        if obj.type == "CAMERA" and obj.name.startswith(CAMERA_PREFIX):
            continue
        bpy.data.objects.remove(obj)
    for coll in (bpy.data.meshes, bpy.data.materials, bpy.data.lights, bpy.data.images, bpy.data.curves):
        for block in list(coll):
            if block.users == 0:
                coll.remove(block)


def build_set(args):
    """Replaces the set with an agent's blockout. Shot cameras (SF_*) are kept."""
    require_open(args)
    scene = bpy.context.scene
    clear_set(scene)
    spec = args["set"]
    failed, models = [], {}
    for item in spec.get("objects", []):
        if item.get("shape") == "model" and item.get("file"):
            try:
                models[item["name"]] = add_model(scene, item)
                continue
            except Exception as e:  # A broken download still leaves something the right size in its place.
                failed.append(f"{item['name']}: {e}")
                item = dict(item, shape="box")
        add_box(scene, item)
    set_world(scene, spec.get("sky") or (0.05, 0.06, 0.09), spec.get("sun"))
    if any(item.get("shape") == "model" for item in spec.get("objects", [])):
        try:
            bpy.ops.file.pack_all()  # The .blend carries its textures, so it opens on any computer.
        except Exception:
            pass
    save()
    out = {"objects": len(spec.get("objects", []))}
    if models:
        out["models"] = models
    if failed:
        out["failed"] = failed
    return out


def run_python(args):
    """Runs an agent's own Python on the set and saves it. On an error the set is reloaded as it was."""
    import contextlib
    import io

    require_open(args)
    scene = bpy.context.scene
    models = args.get("models") or {}

    def import_model(model_id, name, pos, size, rotation=0.0, color=None):
        if model_id not in models:
            raise ValueError(f"model {model_id} was not downloaded: list it in `models`")
        item = {"name": name, "file": models[model_id], "pos": list(pos), "size": list(size), "rotation": rotation}
        if color is not None:
            item.update(color=list(color), recolor=True)
        return add_model(scene, item)

    def add(spec):
        spec = dict({"rotation": 0.0, "color": [0.6, 0.6, 0.6]}, **spec)
        return add_box(scene, spec)

    env = {
        "__name__": "__storyframe__",
        "bpy": bpy,
        "bmesh": bmesh,
        "math": math,
        "Vector": Vector,
        "scene": scene,
        "add_box": add,
        "import_model": import_model,
        "set_world": set_world,
        "clear_set": lambda: clear_set(scene),
    }
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            exec(compile(args["code"], "<agent script>", "exec"), env)
    except BaseException:  # noqa: B036 - SystemExit from a script must not stop the bridge either
        err = traceback.format_exc(limit=6)
        bpy.ops.wm.open_mainfile(filepath=bpy.data.filepath)
        return {"output": out.getvalue()[-20000:], "error": err}
    if any(img.filepath and not img.packed_file for img in bpy.data.images):
        try:
            bpy.ops.file.pack_all()
        except Exception:
            pass
    save()
    return {"output": out.getvalue()[-20000:]}


def open_set(path, starter=None):
    """Opens the scene's .blend, creating it with the starter set when it does not exist yet."""
    path = os.path.abspath(path)
    if current_path() == os.path.normcase(path):
        return {"created": False}
    if os.path.exists(path):
        bpy.ops.wm.open_mainfile(filepath=path)
        return {"created": False}
    os.makedirs(os.path.dirname(path), exist_ok=True)
    reset_empty()
    build_starter(starter or [])
    no_backups()
    bpy.ops.wm.save_as_mainfile(filepath=path, check_existing=False)
    return {"created": True}


def require_open(args):
    open_set(args["blend"], args.get("starter"))


# ---------------------------------------------------------------- cameras

def look_rotation(pos, target, previous=None):
    direction = Vector(target) - Vector(pos)
    quat = direction.to_track_quat("-Z", "Y")
    return quat.to_euler("XYZ", previous) if previous is not None else quat.to_euler("XYZ")


def camera_object(name):
    obj = bpy.data.objects.get(name)
    if obj and obj.type == "CAMERA":
        return obj
    if obj:
        bpy.data.objects.remove(obj)
    data = bpy.data.cameras.new(name)
    obj = bpy.data.objects.new(name, data)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def use_png(scene):
    """Still images as PNG. On Blender 5 the media type must be switched to images first."""
    ims = scene.render.image_settings
    if hasattr(ims, "media_type"):
        ims.media_type = "IMAGE"
    ims.file_format = "PNG"


def place(obj, key, frame=None, previous=None):
    obj.location = key["pos"]
    obj.rotation_mode = "XYZ"
    obj.rotation_euler = look_rotation(key["pos"], key["target"], previous)
    obj.data.lens = key["lens"]
    obj.data.sensor_fit = "HORIZONTAL"
    obj.data.sensor_width = SENSOR_WIDTH
    obj.data.clip_end = 1000
    if frame is not None:
        obj.keyframe_insert("location", frame=frame)
        obj.keyframe_insert("rotation_euler", frame=frame)
        obj.data.keyframe_insert("lens", frame=frame)
    return obj.rotation_euler.copy()


def sync_cameras(args):
    """Makes one camera per shot (SF_4A, SF_4B…) with start and end keys, and removes stale ones."""
    require_open(args)
    scene = bpy.context.scene
    scene.render.fps = FPS
    wanted = set()
    for shot in args["shots"]:
        name = CAMERA_PREFIX + shot["label"]
        wanted.add(name)
        obj = camera_object(name)
        obj.animation_data_clear()
        if obj.data.animation_data:
            obj.data.animation_data_clear()
        cam = shot["camera"]
        frames = max(1, round(shot["length"] * FPS))
        path = cam.get("path") or []
        if len(path) >= 2:
            # A move recorded by hand: one key per sample, straight between them, as it was driven.
            prefs = bpy.context.preferences.edit
            old_interp = prefs.keyframe_new_interpolation_type
            prefs.keyframe_new_interpolation_type = "LINEAR"
            try:
                rot = None
                last = -1
                for i, key in enumerate(path):
                    frame = 1 + round(i / (len(path) - 1) * frames)
                    if frame == last:
                        continue
                    rot = place(obj, key, frame=frame, previous=rot)
                    last = frame
            finally:
                prefs.keyframe_new_interpolation_type = old_interp
        elif cam.get("end"):
            rot = place(obj, cam["start"], frame=1)
            place(obj, cam["end"], frame=1 + frames, previous=rot)
        else:
            place(obj, cam["start"])
        obj["storyframe_shot"] = shot["id"]
        obj["storyframe_frames"] = frames
    for obj in list(bpy.data.objects):
        if obj.name.startswith(CAMERA_PREFIX) and obj.name not in wanted:
            data = obj.data
            bpy.data.objects.remove(obj)
            if data and data.users == 0:
                bpy.data.cameras.remove(data)
    if wanted:
        scene.camera = bpy.data.objects[sorted(wanted)[0]]
    save()
    return {"cameras": sorted(wanted)}


# ---------------------------------------------------------------- preview export and renders

def export_glb(args):
    require_open(args)
    out = args["out"]
    os.makedirs(os.path.dirname(out), exist_ok=True)
    options = dict(filepath=out, export_format="GLB", export_cameras=False, export_yup=True, export_apply=True)
    try:
        bpy.ops.export_scene.gltf(export_lights=False, **options)
    except TypeError:
        bpy.ops.export_scene.gltf(**options)
    return {"path": out}


def engines():
    """Render engines to try, best first. EEVEE needs a GPU; Cycles on the CPU always works."""
    items = bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items.keys()
    names = [e for e in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE") if e in items]
    return names + ["CYCLES"]


def fast_cycles(scene, samples):
    """Cycles on the CPU, tuned for blockout sets: few samples, denoised, short light paths."""
    c = scene.cycles
    c.device = "CPU"
    c.samples = samples
    for name, value in (("use_adaptive_sampling", True), ("adaptive_threshold", 0.1), ("max_bounces", 3), ("diffuse_bounces", 2),
                        ("glossy_bounces", 1), ("transmission_bounces", 2), ("transparent_max_bounces", 4), ("caustics_reflective", False),
                        ("caustics_refractive", False), ("use_denoising", True)):
        try:
            setattr(c, name, value)
        except Exception:
            pass
    try:
        c.denoiser = "OPENIMAGEDENOISE"
    except Exception:
        pass
    # Keep the scene loaded between frames of an animation instead of rebuilding it each frame.
    scene.render.use_persistent_data = True


def render_frame(args):  # noqa: C901
    require_open(args)
    scene = bpy.context.scene
    obj = camera_object(PREVIEW_CAMERA)
    place(obj, args["key"])
    previous_camera = scene.camera
    scene.camera = obj
    scene.render.resolution_x = int(args.get("width", 1280))
    scene.render.resolution_y = int(args.get("height", 720))
    scene.render.resolution_percentage = 100
    use_png(scene)
    scene.render.filepath = args["out"]
    used, errors = None, []
    try:
        # The app passes engine="CYCLES" after EEVEE has crashed Blender on this machine.
        for engine in ([args["engine"]] if args.get("engine") else engines()):
            try:
                scene.render.engine = engine
                if engine == "CYCLES":
                    fast_cycles(scene, 16)
                bpy.ops.render.render(write_still=True)
                if os.path.exists(args["out"]):
                    used = engine
                    break
            except Exception as e:  # e.g. EEVEE without a usable GPU
                errors.append(f"{engine}: {e}")
    finally:
        scene.camera = previous_camera
        data = obj.data
        bpy.data.objects.remove(obj)
        if data.users == 0:
            bpy.data.cameras.remove(data)
    if not used:
        raise RuntimeError("Blender could not render: " + "; ".join(errors))
    return {"path": args["out"], "engine": used}


def set_video_output(scene, crf):
    ims = scene.render.image_settings
    if hasattr(ims, "media_type"):  # Blender 5: still images and video are chosen separately
        ims.media_type = "VIDEO"
    ims.file_format = "FFMPEG"
    ff = scene.render.ffmpeg
    ff.format = "MPEG4"
    ff.codec = "H264"
    ff.constant_rate_factor = crf
    ff.ffmpeg_preset = "GOOD"
    # A silent AAC track: some video generators only read a clip's length when it has sound.
    try:
        ff.audio_codec = "AAC"
        ff.audio_channels = "STEREO"
        ff.audio_mixrate = 48000
        ff.audio_bitrate = 128
    except Exception:
        try:
            ff.audio_codec = "NONE"
        except Exception:
            pass


QUALITY = {
    # Draft: Workbench solid shading, quick on any GPU. Final: EEVEE with modest samples.
    "draft": {"engine": "BLENDER_WORKBENCH", "size": (960, 540), "crf": "MEDIUM"},
    # Quick: Workbench at 720p, for an AI video generator's motion reference.
    "quick": {"engine": "BLENDER_WORKBENCH", "size": (1280, 720), "crf": "HIGH"},
    "final": {"engine": None, "size": (1280, 720), "crf": "HIGH"},
}


def render_take(args):
    """Renders the shot camera's move (from sync_cameras) to an .mp4 in args["out_dir"]."""
    require_open(args)
    scene = bpy.context.scene
    cam = bpy.data.objects.get(args["camera"])
    if not cam or cam.type != "CAMERA":
        raise RuntimeError(f"No camera {args['camera']} in the set. Set the shot's start first.")
    frames = int(cam.get("storyframe_frames", 72))
    q = QUALITY.get(args.get("quality"), QUALITY["draft"])
    out_dir = args["out_dir"]
    os.makedirs(out_dir, exist_ok=True)
    r = scene.render
    saved = (scene.camera, scene.frame_start, scene.frame_end, r.engine, r.resolution_x, r.resolution_y, r.resolution_percentage, r.filepath)
    total = frames + 1
    job = args.get("job", "")

    def progress(sc, *_):
        print(f"STORYFRAME_PROGRESS {job} {sc.frame_current - sc.frame_start + 1} {total}", flush=True)

    bpy.app.handlers.render_post.append(progress)
    try:
        scene.camera = cam
        scene.frame_start = 1
        scene.frame_end = 1 + frames
        r.fps = FPS
        r.resolution_x, r.resolution_y = q["size"]
        r.resolution_percentage = 100
        engine = args.get("engine") or q["engine"] or engines()[0]
        r.engine = engine
        if engine == "CYCLES":
            fast_cycles(scene, 8)
        elif engine.startswith("BLENDER_EEVEE"):
            try:
                scene.eevee.taa_render_samples = 8
            except Exception:
                pass
        set_video_output(scene, q["crf"])
        r.filepath = os.path.join(out_dir, "take_")
        bpy.ops.render.render(animation=True)
    finally:
        bpy.app.handlers.render_post.remove(progress)
        (scene.camera, scene.frame_start, scene.frame_end, r.engine, r.resolution_x, r.resolution_y, r.resolution_percentage, r.filepath) = saved
        try:
            use_png(scene)
        except Exception:
            pass
    movies = [f for f in os.listdir(out_dir) if f.lower().endswith((".mp4", ".mkv", ".mov"))]
    if not movies:
        raise RuntimeError("Blender finished but wrote no video file")
    return {"file": os.path.join(out_dir, movies[0]), "engine": engine, "frames": total}


def info(_args):
    return {"version": bpy.app.version_string, "file": bpy.data.filepath, "engines": engines()}


COMMANDS = {
    "ping": info,
    "open_set": lambda a: open_set(a["blend"], a.get("starter")),
    "export_glb": export_glb,
    "sync_cameras": sync_cameras,
    "render_frame": render_frame,
    "render_take": render_take,
    "build_set": build_set,
    "run_python": run_python,
}


# ---------------------------------------------------------------- server

def handle(line, token):
    try:
        req = json.loads(line)
    except ValueError:
        return {"id": None, "ok": False, "error": "bad json"}
    rid = req.get("id")
    if req.get("token") != token:
        return {"id": rid, "ok": False, "error": "bad token"}
    cmd = req.get("cmd")
    if cmd == "quit":
        return {"id": rid, "ok": True, "result": None, "quit": True}
    fn = COMMANDS.get(cmd)
    if not fn:
        return {"id": rid, "ok": False, "error": f"unknown command {cmd}"}
    try:
        return {"id": rid, "ok": True, "result": fn(req.get("args") or {})}
    except Exception as e:
        traceback.print_exc()
        return {"id": rid, "ok": False, "error": f"{type(e).__name__}: {e}"}


def serve(opts):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", opts["port"]))
    srv.listen(1)
    print(f"STORYFRAME_READY {srv.getsockname()[1]}", flush=True)
    while True:
        conn, _ = srv.accept()
        buf = b""
        with conn:
            while True:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    if not line.strip():
                        continue
                    reply = handle(line.decode("utf-8"), opts["token"])
                    conn.sendall((json.dumps(reply) + "\n").encode("utf-8"))
                    if reply.get("quit"):
                        srv.close()
                        return
                if len(buf) > 64 * 1024 * 1024:
                    break


if __name__ == "__main__":
    options = parse_args()
    if not options["token"]:
        print("STORYFRAME_ERROR missing --token", flush=True)
        sys.exit(2)
    serve(options)
    sys.exit(0)
