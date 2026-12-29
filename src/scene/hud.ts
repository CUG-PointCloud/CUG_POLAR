import { type Frame, type Project, projector } from './cloud'
import { demoPose, obstacles, type XY } from './office'
import { costMap, frontier, grid } from './planner'
import type { SceneProps } from './index'

const TAU = Math.PI * 2
const circle = (c: XY, r: number, a = 0, b = TAU) =>
  Array.from({ length: 73 }, (_, i) => ({
    x: c.x + r * Math.cos(a + ((b - a) * i) / 72),
    y: c.y + r * Math.sin(a + ((b - a) * i) / 72),
  }))
const centre = { x: 0, y: 0 }
function line(ctx: CanvasRenderingContext2D, pts: XY[], color: string, w = 1, fill = '') {
  if (!pts.length) return
  ctx.beginPath()
  ctx.moveTo(pts[0].x, pts[0].y)
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y)
  if (fill) {
    ctx.fillStyle = fill
    ctx.fill()
  }
  if (w > 0) {
    ctx.lineWidth = w
    ctx.strokeStyle = color
    ctx.stroke()
  }
}
function surface(canvas: HTMLCanvasElement, f: Frame) {
  if (canvas.width !== Math.round(f.width * f.ratio)) canvas.width = Math.round(f.width * f.ratio)
  if (canvas.height !== Math.round(f.height * f.ratio)) canvas.height = Math.round(f.height * f.ratio)
  const c = canvas.getContext('2d')!
  c.setTransform(f.ratio, 0, 0, f.ratio, 0, 0)
  c.clearRect(0, 0, f.width, f.height)
  c.lineCap = 'round'
  c.lineJoin = 'round'
  return c
}

function scaleAt(project: Project, pose: XY, yaw: number) {
  const { x, y } = pose
  const start = project(x, y),
    end = project(x + Math.cos(yaw), y + Math.sin(yaw))
  return Math.hypot(end.x - start.x, end.y - start.y)
}
export function drawGround(canvas: HTMLCanvasElement, f: Frame) {
  const { width: w, height: h, light, camera, pose, visible } = f
  const project = projector(camera, w, h)
  const c = surface(canvas, f)
  const radial = c.createRadialGradient(w / 2, h * 0.5, 0, w / 2, h * 0.5, 0.6 * Math.max(w, h))
  radial.addColorStop(0, light ? '#ffffff' : '#122742')
  radial.addColorStop(1, light ? '#f4f6f9' : '#08111e')
  c.fillStyle = radial
  c.fillRect(0, 0, w, h)
  c.save()
  const count = 70
  for (let i = -count; i <= count; i++) {
    const major = i % 5 === 0
    const clr = light ? (major ? '#cfd6e0aa' : '#dfe4ec70') : major ? '#4c7baf46' : '#4474a62b'
    line(c, [project(i, -count), project(i, count)], clr, major ? 0.85 : 0.65)
    line(c, [project(-count, i), project(count, i)], clr, major ? 0.85 : 0.65)
  }
  c.restore()
  if (!visible) return
  const p = project(pose.x, pose.y)
  const r = Math.max(1, scaleAt(project, pose, f.yaw) * 2.58)
  const glow = c.createRadialGradient(p.x, p.y, 0, p.x, p.y, r)
  glow.addColorStop(0, light ? '#0071e322' : '#3fffe564')
  glow.addColorStop(1, light ? '#0071e300' : '#08b4ff00')
  c.fillStyle = glow
  c.fillRect(p.x - r, p.y - r, 2 * r, 2 * r)
}

function drawScale(c: CanvasRenderingContext2D, f: Frame, project: Project) {
  const { width: w, height: h, light, camera } = f
  const centreX = 37,
    centreY = h - 38
  const basis = camera.matrixWorldInverse.elements
  c.textAlign = 'center'
  c.textBaseline = 'middle'
  c.font = '600 9px ui-monospace, monospace'
  const order = [0, 1, 2].sort((a, b) => basis[a * 4 + 2] - basis[b * 4 + 2])
  for (const axis of order) {
    const color = (light ? ['#d93d47', '#05834f', '#1478ce'] : ['#ff737a', '#7ce9b3', '#69b1ff'])[axis]
    const dx = basis[axis * 4],
      dy = -basis[axis * 4 + 1]
    if (Math.hypot(dx, dy) < 0.17) continue
    const x = centreX + dx * 21,
      y = centreY + dy * 21
    line(
      c,
      [
        { x: centreX, y: centreY },
        { x, y },
      ],
      color,
      1.5,
    )
    c.fillStyle = color
    c.beginPath()
    c.arc(x, y, 2.2, 0, TAU)
    c.fill()
    c.fillText('XYZ'[axis], x + dx * 9, y + dy * 9)
  }
  c.fillStyle = light ? '#334558' : '#e0eaf8'
  c.beginPath()
  c.arc(centreX, centreY, 2.7, 0, TAU)
  c.fill()
  const right = Math.atan2(basis[4], basis[0])
  const unit = scaleAt(project, f.visible ? f.pose : centre, right)
  if (unit < 1 || unit > w * 4) return
  const metres = unit > w * 0.15 ? 0.5 : unit < 13 ? 5 : 1
  const length = unit * metres
  const ink = light ? '#38566d' : '#c2d6e9'
  line(
    c,
    [
      { x: w - 18 - length, y: h - 22 },
      { x: w - 18 - length, y: h - 17 },
      { x: w - 18, y: h - 17 },
      { x: w - 18, y: h - 22 },
    ],
    ink,
    1.3,
  )
  c.fillStyle = ink
  c.font = '500 10px ui-monospace, monospace'
  c.fillText(metres + ' m', w - 18 - length * 0.5, h - 30)
}

const shape = grid()
function drawCosts(c: CanvasRenderingContext2D, project: Project) {
  const { width, height, resolution } = shape
  // Span runs reduce the number of polygons, with perspective-correct corners.
  for (let y = 0; y < height; y++) {
    let i = 0
    while (i < width) {
      const v = costMap[y * width + i] >> 5
      if (!v || !shape.pixels[y * width + i]) {
        i++
        continue
      }
      let j = i + 1
      while (j < width && costMap[y * width + j] >> 5 === v && shape.pixels[y * width + j]) j++
      const a = i * resolution - 12,
        b = j * resolution - 12,
        t = 7 - y * resolution
      line(
        c,
        [project(a, t), project(b, t), project(b, t - resolution), project(a, t - resolution)],
        '',
        0,
        v === 7 ? '#ff89563d' : '#ffca532d',
      )
      i = j
    }
  }
}

function detection(c: CanvasRenderingContext2D, p: Project, b: (typeof obstacles)[number], i: number) {
  const colour = i === 0 ? '#ffb851' : '#ff7785'
  const bottom: XY[] = [],
    top: XY[] = []
  for (const [a, d] of [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
    [-1, -1],
  ]) {
    const x = b.x + b.w * a * 0.5,
      y = b.y + b.d * d * 0.5
    bottom.push(p(x, y))
    top.push(p(x, y, b.h))
  }
  for (let k = 0; k < 4; k++) line(c, [top[k], bottom[k]], colour, 1.1)
  line(c, top, colour, 1.15, colour + '25')
  line(c, bottom, colour, 1.15, colour + '22')
  const centre = p(b.x, b.y, b.h)
  const y = Math.min(...top.map((t) => t.y)) - 14
  line(c, [centre, { x: centre.x, y }], colour, 1)
  c.fillStyle = colour
  c.beginPath()
  c.roundRect(centre.x - 11, y - 9, 22, 16, 3)
  c.fill()
  c.textAlign = 'center'
  c.textBaseline = 'middle'
  c.fillStyle = '#182332'
  c.font = '700 10px ui-monospace, monospace'
  c.fillText('0' + (i + 1), centre.x, y - 1)
}

export function drawHUD(canvas: HTMLCanvasElement, f: Frame, props: SceneProps) {
  const { width, height, camera, pose, visible, live, light, yaw } = f
  const { layers, mode, route, waypoints, progress = 0.5 } = props
  const c = surface(canvas, f)
  const p = projector(camera, width, height)
  const at = (points: XY[], z = 0) => points.map(({ x, y }) => p(x, y, z))
  if (!live && layers.cost) drawCosts(c, p)
  if (!live && mode === 'explore') {
    const edge = frontier().x + 0.18
    line(
      c,
      [p(edge, -1.9), p(12, -1.9), p(12, 1.9), p(edge, 1.9)],
      '',
      0,
      light ? '#def0f7c1' : '#1e314dc8',
    )
    for (let i = 0; i < 11; i++) {
      const a = i * 0.55
      line(
        c,
        [
          p(edge + Math.max(0, a - 3.8), -1.9 + Math.min(a, 3.8)),
          p(edge + Math.min(2, a), -1.9 + Math.max(0, a - 2)),
        ],
        '#8195af55',
        1.4,
      )
    }
    c.setLineDash([4, 3])
    line(c, [p(edge, -1.9), p(edge, 1.9)], '#ffd354', 2.5)
    c.setLineDash([])
  }
  c.save()
  if (visible) {
    // Keep the top-down path and pose overlays from painting over the chassis.
    const body = p(pose.x, pose.y, 0.29)
    const scale = scaleAt(
      p,
      pose,
      Math.atan2(camera.matrixWorldInverse.elements[4], camera.matrixWorldInverse.elements[0]),
    )
    c.beginPath()
    c.rect(0, 0, width, height)
    c.arc(body.x, body.y, scale * (live ? 0.36 : 0.55), 0, TAU)
    c.clip('evenodd')
  }
  if (!live && layers.lidar && visible) {
    // Slow sweep indicates the synthetic time cursor, not an actual motor rate.
    const a = props.time * 1.05
    const wedge = at([pose, ...circle(pose, 2.25, a - 0.44, a), pose])
    line(c, wedge, '', 0, light ? '#007ba811' : '#53efef14')
    line(c, wedge.slice(-2), light ? '#007ba86c' : '#53efef75', 1.2)
  }
  if (!live && layers.path && !props.pose) {
    const trail = (compare: boolean) =>
      at(
        Array.from({ length: 181 }, (_, i) => demoPose((progress * i) / 180, compare)),
        0.035,
      )
    const track = trail(false)
    line(c, track, light ? '#2094aa46' : '#20edcf46', 6)
    line(c, track, light ? '#0a7584' : '#5bffeb', 2.2)
    line(c, track, light ? '#91fcfa' : '#defffa', 0.74)
    const start = track[0]
    c.fillStyle = '#12c2ac'
    c.beginPath()
    c.arc(start.x, start.y, 3.9, 0, TAU)
    c.fill()
    c.lineWidth = 1.5
    c.strokeStyle = '#defffb'
    c.stroke()
    if (layers.compare) {
      c.setLineDash([5, 3])
      line(c, trail(true), light ? '#c36800' : '#ffba59', 2)
      c.setLineDash([])
    }
  }
  if (live && layers.path) {
    if (layers.compare && props.compareTrail && props.compareTrail.length > 1) {
      c.save()
      c.setLineDash([5, 3])
      line(c, at(props.compareTrail, 0.03), light ? '#d46b08' : '#ffb463', 2)
      c.restore()
    }
    if (props.liveTrail && props.liveTrail.length > 1) {
      const track = at(props.liveTrail, 0.035)
      line(c, track, light ? '#2094aa46' : '#20edcf46', 5.5)
      line(c, track, light ? '#0a7584' : '#5bffeb', 2.2)
    }
  }
  if (route.length && layers.path) {
    const path = at(route, 0.04)
    line(c, path, '#0c151e9c', 5.8)
    line(c, path, light ? '#c85800' : '#ffc04a', 3.5)
    c.setLineDash([4, 6])
    line(c, path, '#fff6dd', 1.4)
    c.setLineDash([])
  }
  c.restore()
  if (visible) {
    const local = (x: number, y: number, z = 0) =>
      p(
        pose.x + x * Math.cos(yaw) - y * Math.sin(yaw),
        pose.y + y * Math.cos(yaw) + x * Math.sin(yaw),
        z,
      )
    const cyan = light ? '#007f90' : '#68ffe8'
    for (const radius of [0.76, 1.4, 2.25]) {
      line(
        c,
        at(circle(pose, radius)),
        cyan + (radius === 0.76 ? 'da' : radius === 1.4 ? '77' : '47'),
        radius === 0.76 ? 1.4 : 0.8,
      )
    }
    for (const offset of [0, Math.PI])
      line(c, at(circle(pose, 0.87, yaw + offset - 0.42, yaw + offset + 0.42)), cyan, 2)
    line(
      c,
      [local(0.86, 0.15, 0.02), local(1.17, 0, 0.02), local(0.86, -0.15, 0.02), local(0.86, 0.15, 0.02)],
      '#c8fff7',
      1,
      cyan,
    )
    if (layers.fov) {
      const origin = local(0.345, 0, 0.465)
      const frustum = [
        local(2.73, -1.53, 0.01),
        local(2.73, 1.53, 0.01),
        local(2.73, 1.53, 1.58),
        local(2.73, -1.53, 1.58),
      ]
      for (const q of frustum) line(c, [origin, q], '#61beffae', 1)
      line(c, [...frustum, frustum[0]], '#61beff', 1, '#61beff24')
      line(c, [origin, frustum[0], frustum[1]], '', 0, '#61beff26')
    }
    if (layers.axes) {
      for (const [x, z, s] of [
        [0, 0.365, 0.95],
        [0.047, 0.61, 0.61],
      ]) {
        const origin = local(x, 0, z)
        line(c, [origin, local(x + s, 0, z)], '#ff535f', 2.3)
        line(c, [origin, local(x, s, z)], '#6bff84', 2.3)
        line(c, [origin, local(x, 0, z + s)], '#619cff', 2.3)
      }
    }
  }
  if (layers.boxes && !live)
    obstacles.forEach((b, i) => {
      if (props.detectionMask?.[i] !== false) detection(c, p, b, i)
    })
  waypoints.forEach(({ x, y }, idx) => {
    const bottom = p(x, y)
    line(c, [bottom, { x: bottom.x, y: bottom.y - 16 }], '#fff4d5', 1.8)
    c.fillStyle = '#ffbd58'
    c.strokeStyle = '#fff4d5'
    c.lineWidth = 1.5
    c.beginPath()
    c.arc(bottom.x, bottom.y - 16, 9.4, 0, TAU)
    c.fill()
    c.stroke()
    c.fillStyle = '#182634'
    c.textAlign = 'center'
    c.textBaseline = 'middle'
    c.font = '700 11px ui-monospace, monospace'
    c.fillText(String(idx + 1), bottom.x, bottom.y - 16)
  })
  drawScale(c, f, p)
}
