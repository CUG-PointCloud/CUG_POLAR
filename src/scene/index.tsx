import { useLayoutEffect, useRef } from 'react'
import * as T from 'three'
import { demoCloud, demoPose, type XY } from './office'
import { cloudRenderer, type Frame } from './cloud'
import { drawGround, drawHUD } from './hud'

export { demoCloud, demoPose, obstacles, type XY } from './office'
export { free, frontier, grid, plan } from './planner'

import type { Prior } from './prior'
export { loadPrior, type Prior } from './prior'
export interface SceneProps {
  prior?: Prior
  initialZoom?: number
  view: 'orbit' | 'top' | 'follow'
  light: boolean
  time: number
  progress?: number
  layers: Record<'lidar' | 'near' | 'axes' | 'fov' | 'path' | 'boxes' | 'cost' | 'compare', boolean>
  mode: 'manual' | 'explore' | 'prior'
  /** undefined is explicitly the demo source. A live stream with no data is empty. */
  cloud?: Float32Array
  nearCloud?: Float32Array
  detectionMask?: [boolean, boolean]
  waypoints: XY[]
  route: XY[]
  liveTrail?: XY[]
  compareTrail?: XY[]
  pose?: XY
  yaw?: number
  onPick?: (point: XY) => void
  reset: number
}

const origin = { x: 0, y: 0 }
function locate(p: SceneProps) {
  const t = p.progress ?? 0.5
  const live = p.cloud !== undefined
  const pose = p.pose ?? (live ? origin : demoPose(t))
  const a = demoPose(t - 0.001),
    b = demoPose(t + 0.001)
  const yaw = p.yaw ?? (live || p.pose ? 0 : Math.atan2(b.y - a.y, b.x - a.x))
  return { pose, yaw, live, visible: !live || !!p.pose }
}

export class Viewport {
  camera = new T.PerspectiveCamera(19, 1, 0.05, 650)
  azimuth = 0.413
  elevation = 0.59
  zoom = 1
  offset = new T.Vector2()
  view: SceneProps['view'] = 'orbit'
  width = 0
  height = 0
  reset(view: SceneProps['view'], zoom = 1) {
    this.view = view
    this.azimuth = view === 'orbit' ? 0.413 : 0
    this.elevation = view === 'top' ? Math.PI / 2 : view === 'follow' ? 0.78 : 0.59
    this.zoom = zoom
    this.offset.set(0, 0)
  }
  update(width: number, height: number, pose: XY, yaw: number, visible: boolean, prior?: Prior) {
    this.width = width
    this.height = height
    const { camera, elevation, view } = this
    const follow = view === 'follow' && visible
    const size =
      prior && !follow
        ? Math.max(
            6,
            prior.grid.resolution *
              1.22 *
              Math.max(
                (prior.grid.width + 0.32 * prior.grid.height) / (width / height),
                prior.grid.height + 0.2 * prior.grid.width,
              ),
          )
        : Math.max(29.4 / (width / height), view === 'top' ? 17.65 : 18.35)
    const distance = size / (2 * Math.tan((Math.PI * camera.fov) / 360) * this.zoom)
    camera.far = Math.max(650, distance * 3)
    const azimuth = follow ? this.azimuth + Math.PI / 2 - yaw : this.azimuth
    const target = new T.Vector3(
      this.offset.x + (follow ? pose.x : 0),
      this.offset.y + (follow ? pose.y : 0),
      view === 'top' ? 0 : 0.58,
    )
    if (!follow && prior) target.add(new T.Vector3(prior.center.x, prior.center.y, 0))
    else if (!follow && view === 'orbit') target.add(new T.Vector3(0.49, -0.21, 0))
    camera.aspect = width / height
    camera.position
      .set(
        -Math.sin(azimuth) * Math.cos(elevation),
        -Math.cos(azimuth) * Math.cos(elevation),
        Math.sin(elevation),
      )
      .multiplyScalar(distance * (follow ? 0.48 : 1))
      .add(target)
    camera.up.set(
      Math.sin(azimuth) * Math.sin(elevation),
      Math.cos(azimuth) * Math.sin(elevation),
      Math.cos(elevation),
    )
    camera.lookAt(target)
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
  }
  pick(x: number, y: number): XY | undefined {
    const ray = new T.Raycaster()
    ray.setFromCamera(new T.Vector2((2 * x) / this.width - 1, 1 - (2 * y) / this.height), this.camera)
    const point = ray.ray.intersectPlane(new T.Plane(new T.Vector3(0, 0, 1), 0), new T.Vector3())
    if (point) return { x: point.x, y: point.y }
  }
  pan(x: number, y: number, dx: number, dy: number) {
    const a = this.pick(x, y),
      b = this.pick(x + dx, y + dy)
    if (a && b) {
      this.offset.x = T.MathUtils.clamp(this.offset.x + a.x - b.x, -1000, 1000)
      this.offset.y = T.MathUtils.clamp(this.offset.y + a.y - b.y, -1000, 1000)
    }
  }
  rotate(dx: number, dy: number) {
    this.azimuth -= dx * 0.006
    this.elevation = T.MathUtils.clamp(this.elevation + dy * 0.005, 0.12, Math.PI / 2)
  }
  magnify(factor: number) {
    this.zoom = T.MathUtils.clamp(this.zoom * factor, 0.28, 8)
  }
}

function attach(root: HTMLDivElement, p: SceneProps) {
  let props = p
  const [ground, cloud, hud] = Array.from(root.querySelectorAll('canvas'))
  const engine = cloudRenderer(cloud)
  const viewport = new Viewport()
  viewport.reset(props.view, props.initialZoom)
  let task = 0,
    dirty = true,
    closed = false,
    lost = false
  const draw = () => {
    task = 0
    if (closed || lost || !root.clientWidth || !root.clientHeight) return
    const location = locate(props)
    const frame: Frame = {
      ...location,
      points: props.cloud ?? demoCloud(),
      near: props.nearCloud,
      width: root.clientWidth,
      height: root.clientHeight,
      ratio: Math.min(window.devicePixelRatio || 1, 2),
      light: props.light,
      lidar: props.layers.lidar,
      local: props.layers.near,
      camera: viewport.camera,
    }
    viewport.update(frame.width, frame.height, frame.pose, frame.yaw, frame.visible, props.prior)
    if (dirty) {
      drawGround(ground, frame)
      engine.render(frame)
      dirty = false
    }
    drawHUD(hud, frame, props)
  }
  const redraw = (all = true) => {
    dirty = dirty || all
    if (!task && !closed) task = requestAnimationFrame(draw)
  }
  const resize = new ResizeObserver(() => redraw())
  resize.observe(root)
  const pointers = new Map<number, XY>()
  let down: XY | undefined
  function cursor(event: PointerEvent) {
    const box = root.getBoundingClientRect()
    return {
      x: ((event.clientX - box.left) * root.clientWidth) / box.width,
      y: ((event.clientY - box.top) * root.clientHeight) / box.height,
    }
  }
  const downEvent = (e: PointerEvent) => {
    root.setPointerCapture(e.pointerId)
    const point = cursor(e)
    pointers.set(e.pointerId, point)
    down = pointers.size === 1 && e.button === 0 ? point : undefined
    root.style.cursor = 'grabbing'
  }
  const move = (e: PointerEvent) => {
    const prev = pointers.get(e.pointerId)
    if (!prev) return
    const cur = cursor(e)
    pointers.set(e.pointerId, cur)
    if (down && Math.hypot(down.x - cur.x, down.y - cur.y) > 4) down = undefined
    const dx = cur.x - prev.x,
      dy = cur.y - prev.y
    if (pointers.size === 2) {
      const other = [...pointers.values()].find((f) => f !== cur)!
      viewport.magnify(
        Math.hypot(other.x - cur.x, other.y - cur.y) /
          Math.max(0.01, Math.hypot(other.x - prev.x, other.y - prev.y)),
      )
    } else if (props.view === 'top' || e.shiftKey || e.buttons & 6) {
      viewport.pan(prev.x, prev.y, dx, dy)
    } else viewport.rotate(dx, dy)
    redraw()
  }
  const up = (e: PointerEvent) => {
    if (!pointers.has(e.pointerId)) return
    pointers.delete(e.pointerId)
    root.style.cursor = ''
    if (down && e.type === 'pointerup' && props.onPick) {
      const pos = viewport.pick(down.x, down.y)
      if (pos) props.onPick(pos)
    }
    down = undefined
  }
  const wheel = (e: WheelEvent) => {
    e.preventDefault()
    viewport.magnify(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.055 : 0.00155)))
    redraw()
  }
  const key = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return
    switch (e.key) {
      case '+':
      case '=':
        viewport.magnify(1.25)
        break
      case '-':
        viewport.magnify(0.8)
        break
      case '0':
        viewport.reset(props.view, props.initialZoom)
        break
      case 'ArrowUp':
        viewport.pan(0, 0, 0, 32)
        break
      case 'ArrowDown':
        viewport.pan(0, 0, 0, -32)
        break
      case 'ArrowLeft':
        viewport.pan(0, 0, 32, 0)
        break
      case 'ArrowRight':
        viewport.pan(0, 0, -32, 0)
        break
      default:
        return
    }
    e.preventDefault()
    redraw()
  }
  const context = (e: Event) => e.preventDefault()
  const contextLost = (e: Event) => {
    e.preventDefault()
    lost = true
  }
  const restored = () => {
    lost = false
    redraw()
  }
  const controller = new AbortController(),
    opt = { signal: controller.signal }
  root.addEventListener('pointerdown', downEvent, opt)
  root.addEventListener('pointermove', move, opt)
  root.addEventListener('pointerup', up, opt)
  root.addEventListener('pointercancel', up, opt)
  root.addEventListener('lostpointercapture', up, opt)
  root.addEventListener('wheel', wheel, { passive: false, ...opt })
  root.addEventListener('keydown', key, opt)
  root.addEventListener('contextmenu', context, opt)
  cloud.addEventListener('webglcontextlost', contextLost, opt)
  cloud.addEventListener('webglcontextrestored', restored, opt)
  redraw()
  return {
    update(next: SceneProps) {
      const prev = props
      props = next
      const reset =
        prev.prior !== next.prior ||
        prev.view !== next.view ||
        prev.reset !== next.reset ||
        (prev.cloud === undefined) !== (next.cloud === undefined)
      if (reset) viewport.reset(next.view, next.initialZoom)
      const all =
        reset ||
        prev.light !== next.light ||
        prev.progress !== next.progress ||
        prev.cloud !== next.cloud ||
        prev.nearCloud !== next.nearCloud ||
        prev.pose?.x !== next.pose?.x ||
        prev.pose?.y !== next.pose?.y ||
        prev.yaw !== next.yaw ||
        prev.layers.lidar !== next.layers.lidar ||
        prev.layers.near !== next.layers.near
      if (
        all ||
        prev.mode !== next.mode ||
        prev.waypoints !== next.waypoints ||
        prev.route !== next.route ||
        (next.cloud === undefined && next.layers.lidar && prev.time !== next.time) ||
        prev.detectionMask?.[0] !== next.detectionMask?.[0] ||
        prev.detectionMask?.[1] !== next.detectionMask?.[1] ||
        Object.keys(next.layers).some(
          (k) =>
            prev.layers[k as keyof SceneProps['layers']] !==
            next.layers[k as keyof SceneProps['layers']],
        )
      )
        redraw(all)
    },
    close() {
      closed = true
      cancelAnimationFrame(task)
      resize.disconnect()
      controller.abort()
      engine.dispose()
    },
  }
}

export default function Scene(props: SceneProps) {
  const root = useRef<HTMLDivElement>(null)
  const scene = useRef<ReturnType<typeof attach>>()
  useLayoutEffect(() => {
    const view = attach(root.current!, props)
    scene.current = view
    return () => view.close()
  }, [])
  useLayoutEffect(() => {
    scene.current?.update(props)
  })
  return (
    <div
      tabIndex={0}
      ref={root}
      className="go2-scene"
      aria-label="3D 点云视口。拖动旋转，按住 Shift 拖动平移，滚轮缩放，0 复位"
      style={{
        position: 'absolute',
        inset: 0,
        overflow: 'hidden',
        touchAction: 'none',
        cursor: props.onPick ? 'crosshair' : 'grab',
      }}
    >
      {['ground', 'cloud', 'hud'].map((layer) => (
        <canvas
          key={layer}
          data-layer={layer}
          style={{
            display: 'block',
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            pointerEvents: 'none',
          }}
        />
      ))}
    </div>
  )
}
