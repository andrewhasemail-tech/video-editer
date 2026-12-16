import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { BlenderBridge } from '../src/main/blender'
import { STARTER_SET } from '../src/shared/camera'

/**
 * Runs the real bridge script against Blender's bpy Python module, when STORYFRAME_TEST_BPY_PYTHON
 * points at a Python that has it (pip install bpy). Without it these tests are reported as skipped.
 */
const python = process.env.STORYFRAME_TEST_BPY_PYTHON
const script = path.resolve(__dirname, '../resources/blender/storyframe_bridge.py')

describe.skipIf(!python)('Blender bridge', () => {
  const bridge = new BlenderBridge({ command: python ?? '', prefix: [], script })
  let dir = ''
  afterAll(async () => {
    await bridge.stop()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  })

  it('creates the set, mirrors shot cameras, exports and renders', async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-blender-'))
    const blend = path.join(dir, 'Scenes', '01 Roof', 'set.blend')
    const info = await bridge.request<{ version: string }>('ping')
    expect(info.version).toMatch(/^\d/)
    expect(await bridge.request('open_set', { blend, starter: STARTER_SET })).toEqual({ created: true })
    expect(existsSync(blend)).toBe(true)
    expect(existsSync(blend + '1')).toBe(false)

    const key = { pos: [7, -9, 1.7], target: [0, 0, 1.2], lens: 35 }
    const shots = [
      { id: 'a', label: '1A', length: 2, camera: { start: key, end: { ...key, pos: [5, -6, 1.7] } } },
      { id: 'b', label: '1B', length: 3, camera: { start: key } }
    ]
    expect(await bridge.request('sync_cameras', { blend, shots })).toEqual({ cameras: ['SF_1A', 'SF_1B'] })
    expect(await bridge.request('sync_cameras', { blend, shots: shots.slice(0, 1) })).toEqual({ cameras: ['SF_1A'] })

    // An agent's blockout replaces the set but keeps the shot cameras.
    const set = { objects: [{ name: 'Tank', shape: 'cylinder', pos: [2, 0, 1], size: [2, 2, 2], rotation: 30, color: [0.4, 0.4, 0.5] }, { name: 'Ball', shape: 'sphere', pos: [-1, 0, 0.5], size: [1, 1, 1], color: [0.8, 0.2, 0.2] }], sky: [0.3, 0.4, 0.6], sun: { elevation: 30, azimuth: 120 } }
    expect(await bridge.request('build_set', { blend, starter: STARTER_SET, set })).toEqual({ objects: 2 })
    expect(await bridge.request('sync_cameras', { blend, shots: shots.slice(0, 1) })).toEqual({ cameras: ['SF_1A'] })

    // A hand-recorded move keys every sample.
    const rec = [key, { ...key, pos: [6, -8, 1.7] }, { ...key, pos: [5, -7, 1.8] }, { ...key, pos: [4, -6, 1.9] }]
    expect(await bridge.request('sync_cameras', { blend, shots: [{ id: 'a', label: '1A', length: 1, camera: { start: rec[0], end: rec[3], path: rec } }] })).toEqual({ cameras: ['SF_1A'] })

    const glb = path.join(dir, 'set.glb')
    await bridge.request('export_glb', { blend, out: glb })
    expect((await fs.readFile(glb)).subarray(0, 4).toString()).toBe('glTF')

    // A downloaded model (here the set just exported) is fitted into its box, keeping its proportions.
    const withModel = {
      objects: [
        { name: 'Prop', shape: 'model', file: glb, pos: [0, 3, 1], size: [1, 1, 2], color: [0.5, 0.5, 0.5] },
        { name: 'Missing', shape: 'model', file: path.join(dir, 'nope.gltf'), pos: [3, 3, 0.5], size: [1, 1, 1], color: [0.5, 0.5, 0.5] }
      ]
    }
    const built = await bridge.request<{ objects: number; models: Record<string, number[]>; failed: string[] }>('build_set', { blend, starter: STARTER_SET, set: withModel }, 300_000)
    expect(built.objects).toBe(2)
    expect(Math.max(...built.models.Prop)).toBeCloseTo(1, 2)
    expect(built.models.Prop.every((d) => d <= 1.001)).toBe(true)
    expect(built.failed).toHaveLength(1)

    // Trees, stairs and railings are built at their full size, not stretched unit shapes.
    const parts = {
      objects: [
        { name: 'Oak', shape: 'tree', pos: [0, 0, 4], size: [6, 5, 8], color: [0.8, 0.4, 0.1] },
        { name: 'Steps', shape: 'stairs', pos: [4, 0, 1.5], size: [2, 6, 3], color: [0.7, 0.2, 0.2] },
        { name: 'Rail', shape: 'railing', pos: [5, 0, 2], size: [0.1, 6, 4], color: [0.1, 0.5, 0.3] },
        { name: 'Fence', shape: 'railing', pos: [0, -4, 0.5], size: [6, 0.1, 1], color: [0.1, 0.5, 0.3] },
        { name: 'Prop', shape: 'model', file: glb, recolor: true, pos: [0, 3, 1], size: [1, 1, 2], color: [0.9, 0.7, 0.1] }
      ]
    }
    expect(await bridge.request('build_set', { blend, starter: STARTER_SET, set: parts }, 300_000)).toMatchObject({ objects: 5 })

    // An agent's own script: helpers work, print() comes back, and a failing script leaves the set as it was.
    const script = `clear_set()\nadd_box({"name": "Wall", "shape": "box", "pos": [0, 5, 1.5], "size": [8, 0.3, 3]})\nimport_model("prop", "Crate", [2, 0, 0.5], [1, 1, 1], color=[0.9, 0.6, 0.1])\nprint(sorted(o.name for o in scene.objects if o.parent is None))`
    const ran = await bridge.request<{ output: string; error?: string }>('run_python', { blend, starter: STARTER_SET, code: script, models: { prop: glb } }, 300_000)
    expect(ran.error).toBeUndefined()
    expect(ran.output).toContain("'Crate'")
    expect(ran.output).toContain("'SF_1A'")
    const failed = await bridge.request<{ output: string; error?: string }>('run_python', { blend, starter: STARTER_SET, code: 'clear_set()\nraise ValueError("nope")' }, 300_000)
    expect(failed.error).toContain('ValueError: nope')
    const kept = await bridge.request<{ output: string }>('run_python', { blend, starter: STARTER_SET, code: 'print("Wall" in bpy.data.objects)' }, 300_000)
    expect(kept.output.trim()).toBe('True')
    expect(await bridge.request('sync_cameras', { blend, shots: shots.slice(0, 1) })).toEqual({ cameras: ['SF_1A'] })

    const png = path.join(dir, 'frame.png')
    const r = await bridge.request<{ engine: string }>('render_frame', { blend, key, out: png, width: 160, height: 90, engine: 'CYCLES' }, 300_000)
    expect(r.engine).toBe('CYCLES')
    expect((await fs.readFile(png)).subarray(1, 4).toString()).toBe('PNG')

    // A take of the shot's move: 0.1 s at 24 fps is 3 frames plus the end key.
    await bridge.request('sync_cameras', { blend, shots: [{ ...shots[0], length: 0.1 }] })
    const progress: number[] = []
    bridge.onProgress = (job, done) => job === 't1' && progress.push(done)
    const take = await bridge.request<{ file: string; frames: number }>('render_take', { blend, camera: 'SF_1A', out_dir: path.join(dir, 'take'), quality: 'draft', engine: 'CYCLES', job: 't1' }, 600_000)
    expect(take.file.endsWith('.mp4')).toBe(true)
    expect((await fs.stat(take.file)).size).toBeGreaterThan(1000)
    expect(progress.at(-1)).toBe(take.frames)

    // A still after a take (the shot export does this) must not inherit the video format.
    const after = path.join(dir, 'after.png')
    await bridge.request('render_frame', { blend, key, out: after, width: 160, height: 90, engine: 'CYCLES' }, 300_000)
    expect((await fs.readFile(after)).subarray(1, 4).toString()).toBe('PNG')
  }, 600_000)

  it('rejects unknown commands', async () => {
    await expect(bridge.request('nope')).rejects.toThrow(/unknown command/)
  })
})
