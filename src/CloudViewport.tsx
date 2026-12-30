import { useEffect, useMemo, useRef, useState } from 'react'
import * as T from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { CloudData } from './mapCloud'

import {
  palette,
  contrasts,
  type Contrast,
  type Limits,
  elevationLimits,
  elevationIndex,
  pickElevation,
} from './cloudElevation'

// Use the same sRGB stops for the legend and point colors.
const stops = palette.map((hex) => new T.Color(hex).convertLinearToSRGB())
const lut = Array.from({ length: 256 }, (_, i) => {
  const t = (i / 255) * (stops.length - 1),
    k = Math.min(stops.length - 2, Math.floor(t))
  return stops[k].clone().lerpColors(stops[k], stops[k + 1], t - k).convertSRGBToLinear()
})

function pointGeometry(cloud: CloudData) {
  const { pts, minX, minY, minZ, maxX, maxY, maxZ } = cloud
  const stride = Math.ceil(pts.length / 3 / 500000)
  const n = Math.ceil(pts.length / 3 / stride)
  const positions = new Float32Array(n * 3),
    colors = new Float32Array(n * 3)

  for (let i = 0, j = 0; i < pts.length; i += 3 * stride, j += 3) {
    positions[j] = pts[i] - (maxX + minX) / 2
    positions[j + 1] = pts[i + 1] - (maxY + minY) / 2
    positions[j + 2] = pts[i + 2] - (maxZ + minZ) / 2
  }
  const geometry = new T.BufferGeometry()
  geometry.setAttribute('position', new T.BufferAttribute(positions, 3))
  geometry.setAttribute('color', new T.BufferAttribute(colors, 3))
  function paint(range: Limits) {
    for (let i = 2, j = 0; i < pts.length; i += 3 * stride, j += 3)
      lut[elevationIndex(pts[i], range)].toArray(colors, j)
    geometry.attributes.color.needsUpdate = true
  }
  return { geometry, paint, stride }
}

export function CloudViewport({ a, b }: { a: CloudData; b?: CloudData }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const preset = useRef<(top: boolean) => void>()
  const [mode, setMode] = useState<Contrast>('enhanced')
  const views = useMemo(
    () => (b ? [a, b] : [a]).map((cloud) => ({ cloud, ranges: elevationLimits(cloud) })),
    [a, b],
  )
  const recolor = useRef<(mode: Contrast) => void>()
  const marker = useRef<HTMLDivElement>(null)
  const reading = useRef<HTMLOutputElement>(null)
  const [error, fail] = useState(false)
  useEffect(() => {
    const el = canvas.current!
    let renderer: T.WebGLRenderer
    try {
      renderer = new T.WebGLRenderer({ canvas: el, antialias: true })
      fail(false)
    } catch {
      fail(true)
      return
    }
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio))
    renderer.setClearColor(0x0a1524)
    const clouds = b ? [a, b] : [a]
    const span = Math.max(1, ...clouds.flatMap((c) => c.span))
    const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, span * 20)
    camera.up.set(0, 0, 1)
    camera.position.set(span, 0, span)
    const controls = new OrbitControls(camera, el)
    controls.minZoom = 0.2
    controls.maxZoom = 200
    const layers = views.map(({ cloud: c, ranges }) => {
      const { geometry, paint, stride } = pointGeometry(c)
      const scene = new T.Scene()
      const points = new T.Points(
        geometry,
        new T.PointsMaterial({ size: c.bt ? 3 : 1.65, vertexColors: true, sizeAttenuation: false }),
      )
      const grid = new T.GridHelper(span, 20, 0x335972, 0x1b3248)
      grid.rotation.x = Math.PI / 2
      grid.position.z = -c.span[2] / 2 - 0.02
      scene.add(grid, points)
      return { scene, points, grid, stride, cloud: c, update: (key: Contrast) => paint(ranges[key]) }
    })
    let w = 1,
      h = 1
    let frame = 0
    function clearPick() {
      cancelAnimationFrame(frame)
      if (marker.current) marker.current.hidden = true
      if (reading.current) reading.current.textContent = ''
    }
    const projection = new T.Matrix4()
    function inspect(e: PointerEvent) {
      clearPick()
      if (e.buttons || !marker.current || !reading.current) return
      const x = e.offsetX,
        y = e.offsetY
      frame = requestAnimationFrame(() => {
        const side = Math.floor(x / w)
        const layer = layers[side]
        if (!layer || !marker.current || !reading.current) return
        projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
        const hit = pickElevation(
          layer.points.geometry.attributes.position.array,
          projection.elements,
          w,
          h,
          x - side * w,
          y,
        )
        if (!hit) return
        const k = hit.i * layer.stride,
          pts = layer.cloud.pts
        marker.current.hidden = false
        marker.current.style.left = hit.px + side * w + 'px'
        marker.current.style.top = hit.py + 'px'
        const label = layers.length === 1 ? '' : side === 0 ? 'A · ' : 'B · '
        reading.current.textContent =
          label +
          '局部高程 Z ' +
          pts[k + 2].toFixed(3) +
          ' m　X ' +
          pts[k].toFixed(2) +
          '　Y ' +
          pts[k + 1].toFixed(2) +
          ' m'
      })
    }
    el.addEventListener('pointermove', inspect)
    el.addEventListener('pointerleave', clearPick)
    el.addEventListener('pointerdown', clearPick)
    function draw() {
      clearPick()
      renderer.setScissorTest(true)
      layers.forEach(({ scene }, i) => {
        renderer.setViewport(i * w, 0, w, h)
        renderer.setScissor(i * w, 0, w, h)
        renderer.render(scene, camera)
      })
    }
    function size() {
      w = el.clientWidth / layers.length
      h = el.clientHeight
      if (w < 1 || h < 1) return
      renderer.setSize(el.clientWidth, h, false)
      const ratio = w / h
      const half =
        0.56 *
        Math.max(...clouds.map((c) => Math.max(c.span[1] / ratio, c.span[0] + c.span[2] * 0.6, 1)))
      camera.top = half
      camera.bottom = -half
      camera.left = -half * ratio
      camera.right = half * ratio
      camera.updateProjectionMatrix()
      draw()
    }
    preset.current = (top) => {
      camera.zoom = 1
      controls.target.set(0, 0, 0)
      camera.position.set(3 * span, 0, top ? 3 * span : 2.6 * span)
      if (top) camera.position.x = 0.0001 * span
      camera.updateProjectionMatrix()
      controls.update()
      draw()
    }
    recolor.current = (key) => {
      layers.forEach((layer) => layer.update(key))
      draw()
    }
    controls.addEventListener('change', draw)
    size()
    preset.current(false)
    const observer = new ResizeObserver(size)
    observer.observe(el)
    return () => {
      clearPick()
      recolor.current = undefined
      el.removeEventListener('pointermove', inspect)
      el.removeEventListener('pointerleave', clearPick)
      el.removeEventListener('pointerdown', clearPick)
      observer.disconnect()
      controls.dispose()
      for (const { points, grid } of layers) {
        points.geometry.dispose()
        points.material.dispose()
        grid.dispose()
      }
      renderer.dispose()
    }
  }, [views])
  useEffect(() => recolor.current?.(mode), [mode, views])
  return (
    <div className="cloudStage">
      <canvas ref={canvas} aria-label="三维点云预览" />
      {error ? (
        <span>当前浏览器无法开启 WebGL，请启用硬件加速。</span>
      ) : (
        <>
          <div className="cloudTools">
            <label>
              色带
              <select
                aria-label="高程色带"
                value={mode}
                onChange={(e) => setMode(e.target.value as Contrast)}
              >
                {Object.entries(contrasts).map(([key, name]) => (
                  <option key={key} value={key}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <button onClick={() => preset.current?.(true)}>俯视</button>
            <button onClick={() => preset.current?.(false)}>复位 3D</button>
          </div>
          {b && <i />}
          <div ref={marker} className="cloudMarker" hidden />
          <output className="cloudReading" ref={reading} />
          <div className="cloudLegends">
            {views.map(({ ranges }, i) => {
              const { low, high } = ranges[mode]
              return (
                <div key={i} className="cloudRamp">
                  <span>{b ? (i === 0 ? 'A · ' : 'B · ') : ''}局部高程 Z（m）</span>
                  <div>
                    {low.toFixed(2)}
                    <em
                      style={{
                        background:
                          low === high ? palette[3] : 'linear-gradient(90deg,' + palette.join(',') + ')',
                      }}
                    />
                    {high.toFixed(2)}
                  </div>
                </div>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}
