import * as T from 'three'
import { robot } from './robot'
import { returnStrength, type XY } from './office'

const palette = [
  //  height, night RGB, daylight RGB, point opacity
  [-0.12, 50, 94, 203, 40, 76, 156, 0.31],
  [0.03, 41, 127, 255, 29, 84, 170, 0.49],
  [0.29, 17, 167, 255, 7, 98, 203, 0.76],
  [0.78, 26, 220, 255, 7, 137, 190, 0.88],
  [1.23, 16, 238, 211, 0, 151, 142, 0.9],
  [1.81, 90, 239, 133, 13, 142, 87, 0.87],
  [2.33, 203, 242, 91, 146, 166, 19, 0.83],
  [2.77, 255, 195, 75, 224, 127, 4, 0.8],
  [3.04, 255, 128, 75, 211, 78, 9, 0.75],
]

function tint(z: number, light: boolean) {
  let i = 1
  while (i < palette.length - 1 && z > palette[i][0]) i++
  const a = palette[i - 1],
    b = palette[i]
  const t = Math.max(0, Math.min(1, (z - a[0]) / (b[0] - a[0])))
  const component = (k: number) => a[k] + (b[k] - a[k]) * t
  const offset = light ? 4 : 1
  return [component(offset), component(offset + 1), component(offset + 2), component(7) * 255]
}
const ramps = [false, true].map((light) =>
  Array.from({ length: 321 }, (_, i) => tint(i * 0.01 - 0.15, light)),
)
export function colours(points: Float32Array, light: boolean, live: boolean) {
  const rgba = new Uint8ClampedArray(Math.floor(points.length / 3) * 4)
  const ramp = ramps[light ? 1 : 0]
  let seed = 1974,
    base = 0
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296
  if (live && points.length) {
    // A few low reflections should not flatten the colour ramp for the whole scan.
    const sample: number[] = []
    const stride = 3 * Math.max(1, Math.ceil(points.length / 6144))
    for (let i = 2; i < points.length; i += stride)
      if (Number.isFinite(points[i])) sample.push(points[i])
    base = sample.sort((a, b) => a - b)[Math.floor(sample.length * 0.015)] ?? 0
  }
  for (let j = 0, k = 0; j < points.length; j += 3, k += 4) {
    const z = points[j + 2] - base
    if (!Number.isFinite(z)) continue
    const v = ramp[Math.max(0, Math.min(320, Math.round(z * 100 + 15 + random() * 10 - 5)))]
    const shade = live || light ? 1 : 0.18 + (0.82 * returnStrength[k / 4]) / 255
    const m = (0.71 + random() * 0.48) * shade
    rgba[k] = v[0] * m
    rgba[k + 1] = v[1] * m
    rgba[k + 2] = v[2] * m
    rgba[k + 3] = (live ? 222 : v[3]) * (0.56 + random() * 0.45)
  }
  return new Uint8Array(rgba.buffer)
}

export const vp = (camera: T.Camera) =>
  new T.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
export type Project = (x: number, y: number, z?: number) => XY
export function projector(camera: T.Camera, width: number, height: number): Project {
  const p = vp(camera).elements
  return (x, y, z = 0) => {
    const w = Math.max(0.01, p[3] * x + p[7] * y + p[11] * z + p[15])
    return {
      x: (1 + (p[0] * x + p[4] * y + p[8] * z + p[12]) / w) * width * 0.5,
      y: (1 - (p[1] * x + p[5] * y + p[9] * z + p[13]) / w) * height * 0.5,
    }
  }
}
export interface Frame {
  points: Float32Array
  near?: Float32Array
  pose: XY
  yaw: number
  light: boolean
  live: boolean
  lidar: boolean
  local: boolean
  visible: boolean
  camera: T.PerspectiveCamera
  ratio: number
  width: number
  height: number
}

function makeGpu(canvas: HTMLCanvasElement, context: WebGL2RenderingContext) {
  const renderer = new T.WebGLRenderer({ canvas, context, alpha: true, antialias: true })
  const scene = new T.Scene(),
    dog = robot()
  const key = new T.DirectionalLight(0xf7fdff, 2.65),
    rim = new T.DirectionalLight(0x8cddff, 2.3)
  key.position.set(-3, -4, 8)
  rim.position.set(4, 7, 3)
  scene.add(dog, key, rim, new T.AmbientLight(0xeef9ff, 1.32))
  const layer = new T.Points(
    new T.BufferGeometry(),
    new T.ShaderMaterial({
      uniforms: {
        ratio: { value: 1 },
        pixels: { value: 1 },
        detail: { value: 1 },
        robot: { value: new T.Vector2() },
        local: { value: false },
        mainLidar: { value: true },
      },
      vertexShader: `
      attribute vec4 tint;
      uniform float ratio, pixels, detail;
      uniform bool local, mainLidar;
      uniform vec2 robot;
      varying vec4 shade;
      void main() {
        vec4 pt=projectionMatrix*modelViewMatrix*vec4(position,1.);
        float size=clamp(pixels*detail/pt.w,1.46,4.8);
        gl_Position=pt;
        gl_PointSize=ratio*size;
        shade=tint;
        if (local && distance(position.xy,robot)<3.2 && position.z<.85 && position.z>.05) {
          shade=vec4(.95,.53,.98,.94);
          gl_PointSize *= 1.15;
        } else if(!mainLidar) {
          shade.a=0.;
        }
      }`,
      fragmentShader: `
      varying vec4 shade;
      void main() {
        float r=length(gl_PointCoord-.5);
        gl_FragColor=vec4(shade.rgb,shade.a*(1.-smoothstep(.31,.54,r)));
      }`,
      transparent: true,
      depthWrite: false,
    }),
  )
  layer.frustumCulled = false
  scene.add(layer)
  const nearLayer = new T.Points(
    new T.BufferGeometry(),
    new T.PointsMaterial({
      color: 0xf790ff,
      size: 0.045,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
    }),
  )
  nearLayer.frustumCulled = false
  scene.add(nearLayer)
  let oldPoints: Float32Array | undefined,
    oldNear: Float32Array | undefined,
    oldLight: boolean | undefined
  function render(f: Frame) {
    const { points, near, camera, ratio, width, height, light, live, pose, visible, yaw } = f
    if (canvas.width !== Math.floor(width * ratio) || canvas.height !== Math.floor(height * ratio)) {
      renderer.setPixelRatio(ratio)
      renderer.setSize(width, height, false)
    }
    if (points !== oldPoints || light !== oldLight) {
      layer.geometry.dispose()
      layer.geometry = new T.BufferGeometry()
      layer.geometry.setAttribute('position', new T.BufferAttribute(points, 3))
      layer.geometry.setAttribute('tint', new T.BufferAttribute(colours(points, light, live), 4, true))
      oldLight = light
      oldPoints = points
    }
    if (near && oldNear !== near) {
      nearLayer.geometry.dispose()
      nearLayer.geometry = new T.BufferGeometry()
      nearLayer.geometry.setAttribute('position', new T.BufferAttribute(near, 3))
      oldNear = near
    }
    const u = layer.material.uniforms
    u.ratio.value = ratio
    u.pixels.value = (height * camera.projectionMatrix.elements[5]) / 2
    u.detail.value = live ? 0.066 : 0.044
    u.robot.value.set(pose.x, pose.y)
    u.mainLidar.value = f.lidar
    u.local.value = f.local && !live
    layer.visible = f.lidar || u.local.value
    nearLayer.visible = f.local && !!near
    dog.position.set(pose.x, pose.y, 0)
    dog.rotation.z = yaw
    dog.scale.setScalar(live ? 1 : 1.55)
    dog.visible = visible
    renderer.render(scene, camera)
  }
  function dispose() {
    scene.traverse((o) => {
      if (o instanceof T.Mesh || o instanceof T.Points) {
        o.geometry.dispose()
        o.material.dispose()
      }
    })
    renderer.dispose()
  }
  return { render, dispose }
}

// Software fallback for computers without WebGL 2. The same world-to-screen
// matrix drives rendering, picking and the HUD, including perspective and pan.
function makeCpu(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')!
  let oldPoints: Float32Array | undefined, oldLight: boolean | undefined, colour: Uint8Array
  function render(f: Frame) {
    const { points, camera, ratio, width, height, light, live, pose, visible } = f
    if (oldPoints !== points || oldLight !== light) {
      colour = colours(points, light, live)
      oldPoints = points
      oldLight = light
    }
    const w = (canvas.width = Math.round(width * ratio)),
      h = (canvas.height = Math.round(height * ratio))
    const image = ctx.createImageData(w, h)
    const buf = image.data,
      a = vp(camera).elements
    const d = h * camera.projectionMatrix.elements[5] * (live ? 0.017 : 0.01025)
    const splat = (cloud: Float32Array, near: boolean) => {
      for (let i = 0, k = 0; i < cloud.length; i += 3, k += 4) {
        const x = cloud[i],
          y = cloud[i + 1],
          z = cloud[i + 2]
        const close =
          near ||
          (f.local && !live && z > 0.05 && z < 0.85 && (x - pose.x) ** 2 + (y - pose.y) ** 2 < 10.24)
        if (!f.lidar && !close) continue
        const t = a[3] * x + a[7] * y + a[11] * z + a[15]
        if (t <= 0) continue
        const u = (1 + (a[0] * x + a[4] * y + a[8] * z + a[12]) / t) * w * 0.5
        const v = (1 - (a[1] * x + a[5] * y + a[9] * z + a[13]) / t) * h * 0.5
        if (!(u >= 0 && v >= 0 && u < w && v < h)) continue
        const r = Math.min(2.4 * ratio, Math.max(ratio * 0.64, d / t))
        const alpha = close ? 232 : colour[k + 3]
        for (let py = Math.max(0, Math.floor(v - r)); py <= v + r && py < h; py++) {
          const dy = py + 0.5 - v
          for (let px = Math.max(0, Math.floor(u - r)); px <= u + r && px < w; px++) {
            const dx = px + 0.5 - u,
              j = (px + w * py) * 4
            const amount = Math.min(1, r + 0.45 - Math.sqrt(dx * dx + dy * dy)) * alpha
            if (amount <= 0) continue
            const acc = buf[j + 3] * (1 - amount / 255),
              weight = amount / (amount + acc)
            buf[j] += ((close ? 248 : colour[k]) - buf[j]) * weight
            buf[j + 1] += ((close ? 144 : colour[k + 1]) - buf[j + 1]) * weight
            buf[j + 2] += ((close ? 255 : colour[k + 2]) - buf[j + 2]) * weight
            buf[j + 3] = amount + acc
          }
        }
      }
    }
    if (f.lidar || (f.local && !live)) splat(points, false)
    if (f.local && f.near) splat(f.near, true)
    ctx.putImageData(image, 0, 0)
    if (!visible) return
    const project = projector(camera, w, h)
    const point = (x: number, y: number, z: number) =>
      project(
        pose.x + x * Math.cos(f.yaw) - y * Math.sin(f.yaw),
        pose.y + y * Math.cos(f.yaw) + x * Math.sin(f.yaw),
        z,
      )
    const line = (p: XY, q: XY, stroke: string, size: number) => {
      ctx.strokeStyle = stroke
      ctx.lineCap = 'round'
      ctx.lineWidth = size
      ctx.beginPath()
      ctx.moveTo(p.x, p.y)
      ctx.lineTo(q.x, q.y)
      ctx.stroke()
    }
    const c = point(0, 0, 0),
      b = point(1, 0, 0),
      l = point(0, 1, 0)
    const s =
      Math.max(Math.hypot(c.x - b.x, c.y - b.y), Math.hypot(c.x - l.x, c.y - l.y)) * (live ? 1 : 1.35)
    for (const side of [-1, 1])
      for (const end of [-1, 1]) {
        const p = point(0.24 * end, 0.21 * side, 0.07),
          q = point(0.22 * end - 0.12, 0.17 * side, 0.22),
          r = point(0.24 * end, 0.17 * side, 0.4)
        line(q, p, '#6e7f92', s * 0.056)
        line(r, q, '#aabcca', s * 0.083)
        line(p, p, '#080f19', s * 0.16)
        line(p, p, '#9eacb9', s * 0.07)
      }
    line(point(-0.21, 0, 0.4), point(0.22, 0, 0.4), '#263243', s * 0.27)
    line(point(-0.22, 0, 0.44), point(0.19, 0, 0.44), '#edf6ff', s * 0.21)
    line(point(0.3, -0.09, 0.42), point(0.3, 0.09, 0.42), '#122638', s * 0.105)
    line(point(0.32, -0.06, 0.42), point(0.32, 0.06, 0.42), '#18ffdd', s * 0.034)
    line(point(0.03, 0, 0.57), point(0.03, 0, 0.57), '#233040', s * 0.125)
  }
  return { render, dispose: () => {} }
}
export function cloudRenderer(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, premultipliedAlpha: true })
  return gl ? makeGpu(canvas, gl) : makeCpu(canvas)
}
