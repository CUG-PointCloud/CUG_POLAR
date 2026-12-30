import { useEffect, useRef, useState } from 'react'
import * as T from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { robot } from './scene/robot'
import { elevationIndex, palette } from './cloudElevation'
import { pointCount, poseAt, type Result } from './analysisModel'

export type Mode = 'grow' | 'whole' | 'saved'
type View = '全景' | '俯视' | '跟随'
const stops = palette.map((c) => new T.Color(c))
const ramp = Array.from({ length: 256 }, (_, i) => {
  const f = (i / 255) * (stops.length - 1),
    j = Math.min(stops.length - 2, Math.floor(f))
  return stops[j].clone().lerp(stops[j + 1], f - j)
})
function geometry(pts: Float32Array) {
  return new T.BufferGeometry().setAttribute('position', new T.BufferAttribute(pts, 3))
}
function paint({ pts, limits }: Result['preview'], size: number) {
  const colors = new Float32Array(pts.length)
  for (let j = 0; j < pts.length; j += 3) ramp[elevationIndex(pts[j + 2], limits)].toArray(colors, j)
  const geo = geometry(pts).setAttribute('color', new T.BufferAttribute(colors, 3))
  return new T.Points(geo, new T.PointsMaterial({ size, vertexColors: true, sizeAttenuation: false }))
}
function setup(el: HTMLCanvasElement, m: Result) {
  const renderer = new T.WebGLRenderer({ canvas: el, antialias: true })
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio))
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(49, 1, 0.03, 2000)
  camera.up.set(0, 0, 1)
  scene.background = new T.Color('#091827')
  const controls = new OrbitControls(camera, el)
  controls.minDistance = 0.6
  controls.maxDistance = 500
  const center = m.bounds.getCenter(new T.Vector3())
  const radius = Math.max(6, m.bounds.getSize(new T.Vector3()).length() * 0.72)
  const preview = paint(m.preview, 1.65),
    saved = m.saved && paint(m.saved, 3)
  scene.add(preview)
  if (saved) scene.add(saved)
  const grid = new T.GridHelper(80, 80, 0x395770, 0x1b3146)
  grid.rotation.x = Math.PI / 2
  grid.position.set(Math.round(center.x), Math.round(center.y), m.bounds.min.z - 0.41)
  scene.add(grid)
  const route = new LineSegmentsGeometry().setPositions(m.lines)
  route.instanceCount = 0
  for (const [color, linewidth, order] of [
    [0x102032, 5, 1],
    [0xffe26a, 2.5, 2],
  ]) {
    const line = new LineSegments2(route, new LineMaterial({ color, linewidth, depthTest: false }))
    line.renderOrder = order
    scene.add(line)
  }
  const dog = robot(),
    marker = new T.Group()
  dog.position.z = -0.41
  marker.add(dog)
  const ring = new T.Mesh(
    new T.RingGeometry(0.48, 0.505, 52),
    new T.MeshBasicMaterial({ color: 0xffdc62, side: T.DoubleSide }),
  )
  ring.position.z = -0.33
  marker.add(ring)
  const arrow = new T.Mesh(new T.ConeGeometry(0.09, 0.23, 8), ring.material)
  arrow.rotation.z = -Math.PI / 2
  arrow.position.set(0.56, 0, -0.33)
  marker.add(arrow)
  const sun = new T.DirectionalLight(0xffffff, 2.4)
  sun.position.set(4, -5, 9)
  const overlay = new T.Scene()
  overlay.add(marker, sun, new T.HemisphereLight(0xfffcf7, 0x87c6ff, 2))
  // Keep the pose marker legible behind dense walls; depth within the dog remains physical.
  renderer.autoClear = false
  const draw = () => {
    renderer.clear()
    renderer.render(scene, camera)
    if (marker.visible) {
      renderer.clearDepth()
      renderer.render(overlay, camera)
    }
  }
  const resize = () => {
    const w = el.clientWidth,
      h = el.clientHeight
    if (!w || !h) return
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    renderer.setSize(w, h, false)
    draw()
  }
  let view: View = '全景'
  function preset(name: View) {
    view = name
    marker.scale.setScalar(view === '跟随' ? 1 : Math.max(1, Math.min(3, radius / 4)))
    const follow = name === '跟随'
    controls.target.copy(follow && marker.visible ? marker.position : center)
    const eye =
      name === '俯视' ? new T.Vector3(0, -0.0001, 1) : new T.Vector3(0.48, -1, 0.83).normalize()
    camera.position.copy(controls.target).addScaledVector(eye, follow ? 3.7 : radius * 2.1)
    controls.update()
    draw()
  }
  controls.addEventListener('change', draw)
  const observer = new ResizeObserver(resize)
  observer.observe(el)
  preset(view)
  resize()
  function update(t: number, mode: Mode) {
    preview.visible = mode !== 'saved'
    preview.geometry.setDrawRange(0, mode === 'grow' ? pointCount(m.cuts, t) : Infinity)
    if (saved) saved.visible = mode === 'saved'
    const pose = poseAt(m.poses, t)
    marker.visible = !!pose
    if (pose) {
      marker.position.copy(pose.p)
      marker.quaternion.copy(pose.q)
      if (view === '跟随') {
        camera.position.add(pose.p).sub(controls.target)
        controls.target.copy(pose.p)
        controls.update()
      }
    }
    const last = pose ?? m.poses.findLast((a) => a.t <= t)
    route.instanceCount = (last?.vertices ?? 0) / 2
    draw()
  }
  function dispose() {
    observer.disconnect()
    controls.removeEventListener('change', draw)
    controls.dispose()
    for (const layer of [scene, overlay])
      layer.traverse((obj) => {
        if (obj instanceof T.Mesh || obj instanceof T.Points || obj instanceof T.LineSegments) {
          obj.geometry.dispose()
          for (const mat of [obj.material].flat()) mat.dispose()
        }
      })
    renderer.dispose()
  }
  return { update, dispose, preset }
}
export function AnalysisScene({ m, t, mode }: { m: Result; t: number; mode: Mode }) {
  const el = useRef<HTMLCanvasElement>(null),
    stage = useRef<ReturnType<typeof setup>>()
  const [view, setView] = useState<View>('全景'),
    [error, fail] = useState(false)
  useEffect(() => {
    try {
      stage.current = setup(el.current!, m)
    } catch {
      fail(true)
    }
    return () => {
      stage.current?.dispose()
      stage.current = undefined
    }
  }, [m])
  useEffect(() => stage.current?.update(t, mode), [m, t, mode])
  const data = mode === 'saved' && m.saved ? m.saved : m.preview
  const count = mode === 'grow' ? pointCount(m.cuts, t) : data.pts.length / 3
  const { low, high } = data.limits
  const active = !!poseAt(m.poses, t)
  return (
    <div className="resultStage" data-point-count={count} data-robot={active} data-mode={mode}>
      <canvas ref={el} aria-label="三维建图成果" />
      <div className="resultTop">
        <span>
          {mode === 'saved' ? '原始 PCD · 静态' : mode === 'whole' ? '抽样全图' : '逐帧累积'}　
          {count.toLocaleString()} 点
        </span>
        <div>
          {(['全景', '俯视', '跟随'] as View[]).map((v) => (
            <button
              key={v}
              disabled={v === '跟随' && !m.poses.length}
              aria-pressed={v === view}
              onClick={() => {
                setView(v)
                stage.current?.preset(v)
              }}
            >
              {v}
            </button>
          ))}
        </div>
      </div>
      {error ? (
        <strong>三维显示不可用，请启用 WebGL 2</strong>
      ) : !active ? (
        <strong>{m.poses.length ? '此时无连续位姿 · 已隐藏机器狗' : '仅有静态成果'}</strong>
      ) : !data.pts.length ? (
        <strong>仅轨迹 · 缺少可配准的雷达帧</strong>
      ) : null}
      <div className="resultBottom">
        <span>
          {m.track.frame}　·　网格 1 m{view !== '跟随' && active ? ' · 模型放大' : ''}
        </span>
        {!!count && (
          <span>
            局部 Z　{low.toFixed(2)}
            <i style={{ background: 'linear-gradient(90deg,' + palette.join(',') + ')' }} />
            {high.toFixed(2)} m
          </span>
        )}
      </div>
    </div>
  )
}
