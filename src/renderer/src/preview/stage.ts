import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { STARTER_SET, fromThree, keyAt, toThree, verticalFov, type CamKey, type ShotCamera, type Vec3 } from '../../../shared/camera'
import { POSE_COLORS, POSE_LIMBS, walkerPose, type Walker } from '../../../shared/walker'

const ASPECT = 16 / 9
/** Speed steps for the slider and the [ ] keys. */
export const SPEEDS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 10]
export function stepSpeed(v: number, dir: 1 | -1): number {
  const i = SPEEDS.reduce((best, s, j) => (Math.abs(s - v) < Math.abs(SPEEDS[best] - v) ? j : best), 0)
  return SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, i + dir))]
}

export type NudgeAction =
  | 'orbitLeft'
  | 'orbitRight'
  | 'orbitUp'
  | 'orbitDown'
  | 'lookLeft'
  | 'lookRight'
  | 'lookUp'
  | 'lookDown'
  | 'in'
  | 'out'
  | 'forward'
  | 'back'
  | 'left'
  | 'right'
  | 'up'
  | 'down'
// W A S D Q E move the camera; the arrow keys turn it (look left, right, up, down).
const FLY_KEYS = new Set(['w', 'a', 's', 'd', 'q', 'e', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown'])

/**
 * The live 3D preview: a three.js copy of the scene's Blender set with an orbit and fly camera.
 * Camera keys go in and out in Blender coordinates, so what is framed here is what Blender renders.
 */
export class Stage {
  readonly renderer: THREE.WebGLRenderer
  readonly scene = new THREE.Scene()
  readonly camera = new THREE.PerspectiveCamera(40, ASPECT, 0.05, 2000)
  readonly controls: OrbitControls
  private set = new THREE.Group()
  /** The walking figure, drawn as the OpenPose skeleton LTX is sent, posed at walkerT (0 to 1 through the shot). */
  private figure = new THREE.Group()
  private walker: Walker | null = null
  private walkerT = 0
  private lens = 35
  private held = new Set<string>()
  private fast = false
  /** How fast the keys and buttons move and turn the camera: 1 is normal, 0.1 a crawl, 10 very fast. */
  lookSpeed = 1
  /** How fast moving goes, separately from turning. */
  moveSpeed = 1
  /** Called when [ or ] changes the speed. */
  onSpeedKey: (kind: 'look' | 'move', speed: number) => void = () => {}
  private last = performance.now()
  private frame = 0
  private resize: ResizeObserver
  private anim: { cam: ShotCamera; seconds: number; t0: number; onProgress(t: number): void; done(): void } | null = null
  /** Called when the user moves the camera by hand. */
  onUserMove: () => void = () => {}

  constructor(private host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true })
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1))
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    this.renderer.domElement.tabIndex = 0
    this.renderer.domElement.setAttribute('aria-label', '3D preview. Drag to orbit, right-drag to pan, scroll to dolly, W A S D Q E to fly.')
    host.appendChild(this.renderer.domElement)

    this.scene.background = new THREE.Color('#0d1630')
    this.scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x2a2622, 1.4))
    const sun = new THREE.DirectionalLight(0xffffff, 2.2)
    sun.position.set(6, 12, 5)
    this.scene.add(sun)
    const grid = new THREE.GridHelper(40, 40, 0x3a3f47, 0x262a30)
    grid.position.y = 0.002
    this.scene.add(grid)
    this.scene.add(this.set)
    this.scene.add(this.figure)

    this.controls = new OrbitControls(this.camera, this.renderer.domElement)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.12
    this.controls.screenSpacePanning = true
    this.controls.addEventListener('start', () => {
      this.phone = null // the phone carries on from wherever the mouse leaves the camera
      this.stopMove()
      this.onUserMove()
    })

    const el = this.renderer.domElement
    el.addEventListener('keydown', this.keyDown)
    el.addEventListener('keyup', this.keyUp)
    el.addEventListener('blur', () => this.held.clear())
    el.addEventListener('pointerdown', () => el.focus())

    const RO = (host.ownerDocument.defaultView as (Window & typeof globalThis) | null)?.ResizeObserver ?? ResizeObserver
    this.resize = new RO(() => this.fit())
    this.resize.observe(host)
    this.fit()
    this.setKey({ pos: [7, -9, 1.7], target: [0, 0, 1.2], lens: 35 })
    this.useStarterSet()
    this.loop()
  }

  /** Keeps a 16:9 frame inside the panel, matching Blender's render size. */
  private fit(): void {
    const w = this.host.clientWidth
    const h = this.host.clientHeight
    if (!w || !h) return
    const fw = Math.min(w, h * ASPECT)
    const fh = fw / ASPECT
    this.renderer.setSize(Math.round(fw), Math.round(fh))
    const s = this.renderer.domElement.style
    s.position = 'absolute'
    s.left = `${Math.round((w - fw) / 2)}px`
    s.top = `${Math.round((h - fh) / 2)}px`
    this.placeOverlay()
  }

  private keyDown = (e: KeyboardEvent): void => {
    const k = e.key.toLowerCase()
    // [ ] change the move speed, , . the look speed.
    if ((k === '[' || k === ']') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      this.moveSpeed = stepSpeed(this.moveSpeed, k === ']' ? 1 : -1)
      this.onSpeedKey('move', this.moveSpeed)
      return
    }
    if ((k === ',' || k === '.') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      this.lookSpeed = stepSpeed(this.lookSpeed, k === '.' ? 1 : -1)
      this.onSpeedKey('look', this.lookSpeed)
      return
    }
    if (!FLY_KEYS.has(k) || e.ctrlKey || e.metaKey || e.altKey) return
    e.preventDefault()
    if (!this.held.size) {
      this.stopMove()
      this.onUserMove()
    }
    this.held.add(k)
    this.fast = e.shiftKey
  }

  private keyUp = (e: KeyboardEvent): void => {
    this.held.delete(e.key.toLowerCase())
    this.fast = e.shiftKey
  }

  private fly(dt: number): void {
    if (!this.held.size) return
    this.phone = null
    const turn = (this.fast ? 90 : 40) * this.lookSpeed * dt
    if (this.held.has('arrowleft')) this.look(turn, 0)
    if (this.held.has('arrowright')) this.look(-turn, 0)
    if (this.held.has('arrowup')) this.look(0, turn)
    if (this.held.has('arrowdown')) this.look(0, -turn)
    const speed = (this.fast ? 6 : 2) * this.moveSpeed * dt
    const forward = new THREE.Vector3()
    this.camera.getWorldDirection(forward)
    forward.y = 0
    if (forward.lengthSq() < 1e-6) forward.set(0, 0, -1)
    forward.normalize()
    const right = new THREE.Vector3().crossVectors(forward, this.camera.up).normalize()
    const move = new THREE.Vector3()
    if (this.held.has('w')) move.add(forward)
    if (this.held.has('s')) move.sub(forward)
    if (this.held.has('d')) move.add(right)
    if (this.held.has('a')) move.sub(right)
    if (this.held.has('e')) move.y += 1
    if (this.held.has('q')) move.y -= 1
    if (!move.lengthSq()) return
    move.normalize().multiplyScalar(speed)
    this.camera.position.add(move)
    this.controls.target.add(move)
  }

  private loop = (): void => {
    this.frame = requestAnimationFrame(this.loop)
    const now = performance.now()
    const dt = Math.min(0.1, (now - this.last) / 1000)
    this.last = now
    if (this.anim) {
      const t = Math.min(1, (now - this.anim.t0) / 1000 / this.anim.seconds)
      this.applyKey(keyAt(this.anim.cam, t))
      this.poseFigure(t)
      this.anim.onProgress(t)
      if (t >= 1) {
        const done = this.anim.done
        this.anim = null
        done()
      }
    } else {
      this.fly(dt)
      this.phoneDrive(dt)
      this.controls.update()
    }
    this.renderer.render(this.scene, this.camera)
    this.grab(now)
  }

  /** Receives a small JPEG of the view about ten times a second while set (the phone shows it). */
  frameSink: ((jpeg: string) => void) | null = null
  private overlay: HTMLImageElement | null = null
  private overlayOpacity = 0.5
  private overlayBlocked = false

  /**
   * A see-through photo over the view, for lining the camera up with a shot's first or last frame.
   * It is cropped to 16:9 from the centre, as the video models crop it, and the phone sees it too.
   */
  setOverlay(url: string | null, opacity = 0.5): void {
    this.overlayOpacity = Math.min(1, Math.max(0, opacity))
    if (!url) {
      this.overlay?.remove()
      this.overlay = null
      return
    }
    if (!this.overlay) {
      const img = document.createElement('img')
      img.crossOrigin = 'anonymous'
      img.alt = ''
      img.className = 'stage-overlay'
      Object.assign(img.style, { position: 'absolute', pointerEvents: 'none', objectFit: 'cover' })
      this.host.appendChild(img)
      this.overlay = img
    }
    if (this.overlay.getAttribute('src') !== url) {
      this.overlay.src = url
      this.overlayBlocked = false
    }
    this.overlay.style.opacity = String(this.overlayOpacity)
    this.placeOverlay()
  }

  private placeOverlay(): void {
    if (!this.overlay) return
    const c = this.renderer.domElement.style
    Object.assign(this.overlay.style, { left: c.left, top: c.top, width: c.width, height: c.height })
  }

  /** Draws the overlay photo like CSS object-fit: cover. */
  private drawOverlay(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    const img = this.overlay
    if (!img || !img.complete || !img.naturalWidth) return
    const s = Math.max(w / img.naturalWidth, h / img.naturalHeight)
    const sw = w / s
    const sh = h / s
    ctx.globalAlpha = this.overlayOpacity
    try {
      ctx.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, 0, 0, w, h)
    } finally {
      ctx.globalAlpha = 1
    }
  }
  private grabCanvas: HTMLCanvasElement | null = null
  private lastGrab = 0

  /** Copies the frame just drawn: a WebGL canvas only holds it until this task ends. */
  private grab(now: number): void {
    if (!this.frameSink || now - this.lastGrab < 100) return
    this.lastGrab = now
    const src = this.renderer.domElement
    if (!src.width || !src.height) return
    const w = Math.min(640, src.width)
    const h = Math.round((src.height * w) / src.width)
    const c = (this.grabCanvas ??= document.createElement('canvas'))
    if (c.width !== w || c.height !== h) {
      c.width = w
      c.height = h
    }
    const ctx = c.getContext('2d')
    if (!ctx) return
    ctx.drawImage(src, 0, 0, w, h)
    if (!this.overlayBlocked) this.drawOverlay(ctx, w, h)
    try {
      this.frameSink(c.toDataURL('image/jpeg', 0.6))
    } catch {
      // A photo that can't be read across origins taints the canvas for good: start a clean one and leave the photo off the phone.
      this.overlayBlocked = true
      this.grabCanvas = null
    }
  }

  private applyKey(k: CamKey): void {
    this.camera.position.set(...toThree(k.pos))
    this.controls.target.set(...toThree(k.target))
    this.camera.lookAt(this.controls.target)
    this.setLens(k.lens)
  }

  /**
   * One step of an on-screen camera button. Orbit and tilt turn around the point the camera
   * looks at; in and out move toward it; left, right, up and down move camera and target together.
   */
  // ---- Phone camera: a phone's orientation (and, with AR tracking, position) drives the camera.
  private phone: {
    q0: THREE.Quaternion
    p0: THREE.Vector3 | null
    camQ: THREE.Quaternion
    camPos: THREE.Vector3
    align: THREE.Quaternion
    dist: number
  } | null = null
  private phoneVel = new THREE.Vector3()

  /** The next phone sample becomes the reference: the camera keeps its current view. */
  phoneRecenter(): void {
    this.phone = null
  }

  private static yawOf(q: THREE.Quaternion): THREE.Quaternion {
    const f = new THREE.Vector3(0, 0, -1).applyQuaternion(q)
    return new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(-f.x, -f.z))
  }

  private static scaleRotation(q: THREE.Quaternion, s: number): THREE.Quaternion {
    const r = q.clone()
    if (r.w < 0) r.set(-r.x, -r.y, -r.z, -r.w)
    const angle = 2 * Math.acos(Math.min(1, r.w))
    const sin = Math.sqrt(Math.max(0, 1 - r.w * r.w))
    if (angle < 1e-6 || sin < 1e-6) return new THREE.Quaternion()
    return new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(r.x / sin, r.y / sin, r.z / sin), angle * s)
  }

  /** A phone pose: orientation as a three.js camera quaternion; position in metres (Y up) when the phone tracks it. */
  phonePose(qa: number[], pa?: number[]): void {
    if (qa.length !== 4 || !qa.every(Number.isFinite)) return
    this.stopMove()
    const q = new THREE.Quaternion(qa[0], qa[1], qa[2], qa[3]).normalize()
    const p = pa && pa.length === 3 && pa.every(Number.isFinite) ? new THREE.Vector3(pa[0], pa[1], pa[2]) : null
    if (!this.phone || (p && !this.phone.p0) || (!p && this.phone.p0)) {
      const camQ = this.camera.quaternion.clone()
      this.phone = {
        q0: q.clone(),
        p0: p,
        camQ,
        camPos: this.camera.position.clone(),
        // Turns the phone's idea of "ahead" into the camera's.
        align: Stage.yawOf(camQ).multiply(Stage.yawOf(q).invert()),
        dist: Math.max(1, this.camera.position.distanceTo(this.controls.target))
      }
      this.onUserMove()
    }
    const ph = this.phone
    const delta = q.clone().multiply(ph.q0.clone().invert())
    const aligned = ph.align.clone().multiply(delta).multiply(ph.align.clone().invert())
    const rot = Stage.scaleRotation(aligned, this.lookSpeed).multiply(ph.camQ)
    const pos = ph.camPos.clone()
    if (p && ph.p0) pos.add(p.clone().sub(ph.p0).applyQuaternion(ph.align).multiplyScalar(this.moveSpeed))
    this.camera.position.copy(pos)
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(rot)
    this.controls.target.copy(pos).addScaledVector(fwd, ph.dist)
    this.camera.lookAt(this.controls.target)
    this.controls.update()
  }

  /** The phone's move stick: x right, y forward, z up, each -1 to 1. */
  phoneStick(x: number, y: number, z: number): void {
    const c = (v: number): number => (Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0)
    this.phoneVel.set(c(x), c(y), c(z))
  }

  private phoneLookVel = new THREE.Vector2()

  /** The phone's look stick: x pans right, y tilts up, each -1 to 1. It adds to the phone's own motion. */
  phoneLook(x: number, y: number): void {
    const c = (v: number): number => (Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0)
    this.phoneLookVel.set(c(x), c(y))
  }

  private phoneTurn(dt: number): void {
    const v = this.phoneLookVel
    if (!v.lengthSq()) return
    // Squared for fine control near the centre, full speed at the edge.
    const yaw = -Math.sign(v.x) * v.x * v.x * 60 * this.lookSpeed * dt
    const pitch = Math.sign(v.y) * v.y * v.y * 45 * this.lookSpeed * dt
    const ph = this.phone
    if (!ph) return this.look(yaw, pitch)
    // With motion on, turn the phone's starting view, so the stick and the phone add up.
    const pan = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(yaw))
    const tilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(pitch))
    ph.camQ.premultiply(pan).multiply(tilt)
    ph.align.premultiply(pan)
    const cur = this.camera.quaternion.clone().premultiply(pan).multiply(tilt)
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(cur)
    if (Math.abs(fwd.y) > 0.995) return
    this.controls.target.copy(this.camera.position).addScaledVector(fwd, ph.dist)
    this.camera.lookAt(this.controls.target)
  }

  private phoneDrive(dt: number): void {
    this.phoneTurn(dt)
    if (!this.phoneVel.lengthSq()) return
    const forward = new THREE.Vector3()
    this.camera.getWorldDirection(forward)
    forward.y = 0
    if (forward.lengthSq() < 1e-6) forward.set(0, 0, -1)
    forward.normalize()
    const right = new THREE.Vector3().crossVectors(forward, this.camera.up).normalize()
    const move = forward.multiplyScalar(this.phoneVel.y).add(right.multiplyScalar(this.phoneVel.x))
    move.y += this.phoneVel.z
    move.multiplyScalar(2 * this.moveSpeed * dt)
    this.camera.position.add(move)
    this.controls.target.add(move)
    if (this.phone) this.phone.camPos.add(move)
  }

  /** Turns the camera where it stands: pan by yaw degrees (left positive), tilt by pitch degrees (up positive). */
  private look(yaw: number, pitch: number): void {
    const pos = this.camera.position
    const offset = this.controls.target.clone().sub(pos)
    if (yaw) offset.applyAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(yaw))
    if (pitch) {
      const s = new THREE.Spherical().setFromVector3(offset)
      s.phi = THREE.MathUtils.clamp(s.phi - THREE.MathUtils.degToRad(pitch), 0.05, Math.PI - 0.05)
      offset.setFromSpherical(s)
    }
    this.controls.target.copy(pos).add(offset)
    this.camera.lookAt(this.controls.target)
  }

  nudge(action: NudgeAction): void {
    this.phone = null
    this.stopMove()
    const target = this.controls.target
    const offset = this.camera.position.clone().sub(target)
    const dist = offset.length()
    const step = Math.max(0.05, dist * 0.02) * this.moveSpeed
    const deg = 1.5 * this.lookSpeed
    const forward = new THREE.Vector3()
    this.camera.getWorldDirection(forward)
    const right = new THREE.Vector3().crossVectors(forward, this.camera.up).normalize()
    switch (action) {
      case 'lookLeft':
        this.look(deg, 0)
        this.controls.update()
        return
      case 'lookRight':
        this.look(-deg, 0)
        this.controls.update()
        return
      case 'lookUp':
        this.look(0, deg)
        this.controls.update()
        return
      case 'lookDown':
        this.look(0, -deg)
        this.controls.update()
        return
      case 'forward':
      case 'back': {
        const flat = forward.clone()
        flat.y = 0
        if (flat.lengthSq() < 1e-6) flat.set(0, 0, -1)
        flat.normalize().multiplyScalar(action === 'forward' ? step : -step)
        this.camera.position.add(flat)
        target.add(flat)
        break
      }
      case 'orbitLeft':
      case 'orbitRight': {
        offset.applyAxisAngle(new THREE.Vector3(0, 1, 0), (action === 'orbitLeft' ? -1 : 1) * THREE.MathUtils.degToRad(2 * this.lookSpeed))
        this.camera.position.copy(target).add(offset)
        break
      }
      case 'orbitUp':
      case 'orbitDown': {
        const s = new THREE.Spherical().setFromVector3(offset)
        s.phi = THREE.MathUtils.clamp(s.phi + (action === 'orbitUp' ? 1 : -1) * THREE.MathUtils.degToRad(2 * this.lookSpeed), 0.05, Math.PI - 0.05)
        this.camera.position.copy(target).add(new THREE.Vector3().setFromSpherical(s))
        break
      }
      case 'in':
      case 'out': {
        if (action === 'in' && dist < 0.3) break
        offset.multiplyScalar(action === 'in' ? 1 - 0.04 * this.moveSpeed : 1 + 0.04 * this.moveSpeed)
        this.camera.position.copy(target).add(offset)
        break
      }
      default: {
        const move =
          action === 'left'
            ? right.clone().multiplyScalar(-step)
            : action === 'right'
              ? right.clone().multiplyScalar(step)
              : new THREE.Vector3(0, action === 'up' ? step : -step, 0)
        this.camera.position.add(move)
        target.add(move)
      }
    }
    this.camera.lookAt(target)
    this.controls.update()
  }

  setKey(k: CamKey): void {
    this.stopMove()
    this.applyKey(k)
    this.controls.update()
  }

  getKey(): CamKey {
    return {
      pos: fromThree(this.camera.position.toArray() as Vec3),
      target: fromThree(this.controls.target.toArray() as Vec3),
      lens: this.lens
    }
  }

  setLens(mm: number): void {
    this.lens = mm
    this.camera.fov = verticalFov(mm, ASPECT)
    this.camera.updateProjectionMatrix()
  }

  getLens(): number {
    return this.lens
  }

  /** Plays the shot's move in real time. */
  playMove(cam: ShotCamera, seconds: number, onProgress: (t: number) => void, done: () => void): void {
    this.anim = { cam, seconds: Math.max(0.2, seconds), t0: performance.now(), onProgress, done }
  }

  /** Shows the move at one point, 0 to 1, for scrubbing. */
  scrub(cam: ShotCamera, t: number): void {
    this.stopMove()
    this.applyKey(keyAt(cam, t))
    this.poseFigure(t)
  }

  /** The point on the set straight below (or above) the orbit target, in Blender coordinates: where a figure placed "here" stands. */
  groundBelowTarget(): Vec3 {
    const [x, y, z] = fromThree(this.controls.target.toArray() as Vec3)
    const ray = new THREE.Raycaster(new THREE.Vector3(...toThree([x, y, z + 0.5])), new THREE.Vector3(0, -1, 0))
    let hit = ray.intersectObject(this.set, true)[0]
    if (!hit) {
      ray.set(new THREE.Vector3(...toThree([x, y, z + 10000])), new THREE.Vector3(0, -1, 0))
      hit = ray.intersectObject(this.set, true)[0]
    }
    const r = (n: number): number => Math.round(n * 1000) / 1000
    return hit ? [r(x), r(y), r(fromThree(hit.point.toArray() as Vec3)[2])] : [r(x), r(y), 0]
  }

  /** Shows the shot's walking figure (or none), posed where it is at the start of the shot. */
  setWalker(w: Walker | null): void {
    const same = JSON.stringify(w) === JSON.stringify(this.walker)
    this.walker = w
    if (!same) this.poseFigure(this.anim ? this.walkerT : 0)
  }

  private poseFigure(t: number): void {
    this.walkerT = t
    const w = this.walker
    this.figure.visible = !!w
    if (!w) return
    if (!this.figure.children.length) {
      const geo = new THREE.CylinderGeometry(1, 1, 1, 8)
      POSE_LIMBS.forEach((_, i) => {
        const [r, g, b] = POSE_COLORS[i]
        const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(r / 255, g / 255, b / 255) })
        this.figure.add(new THREE.Mesh(geo, mat))
      })
      const head = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0xff3355, transparent: true, opacity: 0.6 }))
      head.name = 'head'
      this.figure.add(head)
    }
    const pts = walkerPose(w, t).map((p) => new THREE.Vector3(...toThree(p)))
    const up = new THREE.Vector3(0, 1, 0)
    POSE_LIMBS.forEach(([a, b], i) => {
      const m = this.figure.children[i] as THREE.Mesh
      const dir = pts[b].clone().sub(pts[a])
      const len = dir.length()
      m.position.copy(pts[a]).addScaledVector(dir, 0.5)
      m.scale.set(w.height * 0.025, Math.max(1e-4, len), w.height * 0.025)
      if (len > 1e-6) m.quaternion.setFromUnitVectors(up, dir.normalize())
    })
    const head = this.figure.getObjectByName('head')!
    head.position.copy(pts[0]).add(pts[1]).multiplyScalar(0.5).lerp(pts[0], 0.6)
    head.scale.setScalar(w.height * 0.065)
  }

  stopMove(): void {
    if (!this.anim) return
    const done = this.anim.done
    this.anim = null
    done()
  }

  private clearSet(): void {
    this.set.traverse((o) => {
      const m = o as THREE.Mesh
      m.geometry?.dispose()
      const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : []
      for (const mat of mats) mat.dispose()
    })
    this.set.clear()
  }

  /** The same starter set Blender builds, shown when Blender isn't available. */
  useStarterSet(): void {
    this.clearSet()
    for (const box of STARTER_SET) {
      const [sx, sy, sz] = box.size
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(sx, sz, sy),
        new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(...box.color, THREE.LinearSRGBColorSpace), roughness: 0.8 })
      )
      mesh.position.set(...toThree(box.pos))
      mesh.name = box.name
      this.set.add(mesh)
    }
  }

  async loadGlb(bytes: Uint8Array): Promise<void> {
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    const gltf = await new GLTFLoader().parseAsync(buf, '')
    this.clearSet()
    this.set.add(gltf.scene)
  }

  dispose(): void {
    cancelAnimationFrame(this.frame)
    this.resize.disconnect()
    this.controls.dispose()
    this.clearSet()
    this.renderer.dispose()
    this.renderer.domElement.remove()
    this.overlay?.remove()
  }
}
