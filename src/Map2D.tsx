import { useEffect, useRef } from 'react'
import type { XY } from './scene'

export interface Grid2D {
  w: number
  h: number
  res: number
  ox: number
  oy: number
  data: Int8Array
  source?: string
}

/** 未建图或无 /projected_map 时，将单帧/累积 3D 点云实时投影为 2D 栅格地图。 */
export function projectCloudToGrid(
  cloud: Float32Array | undefined,
  robotZ = 0,
  res = 0.2,
  source = 'cloud_proj',
): Grid2D | undefined {
  if (!cloud || cloud.length < 3) return undefined
  const stride = 3 * Math.max(1, Math.ceil(cloud.length / 3 / 24000))
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    count = 0
  for (let i = 0; i < cloud.length; i += stride) {
    const x = cloud[i],
      y = cloud[i + 1],
      z = cloud[i + 2]
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(z) ||
      Math.abs(x) > 50 ||
      Math.abs(y) > 50 ||
      z < robotZ - 0.8 ||
      z > robotZ + 2.2
    )
      continue
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
    count++
  }
  if (!count) return undefined
  let r = res
  const pad = 1.0
  minX = Math.floor((minX - pad) / r) * r
  minY = Math.floor((minY - pad) / r) * r
  maxX = Math.ceil((maxX + pad) / r) * r
  maxY = Math.ceil((maxY + pad) / r) * r
  let w = Math.max(1, Math.round((maxX - minX) / r))
  let h = Math.max(1, Math.round((maxY - minY) / r))
  while (w * h > 160000) {
    r *= 1.5
    w = Math.max(1, Math.ceil((maxX - minX) / r))
    h = Math.max(1, Math.ceil((maxY - minY) / r))
  }
  const data = new Int8Array(w * h)
  data.fill(-1)
  for (let i = 0; i < cloud.length; i += stride) {
    const x = cloud[i],
      y = cloud[i + 1],
      z = cloud[i + 2]
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(z) ||
      Math.abs(x) > 50 ||
      Math.abs(y) > 50 ||
      z < robotZ - 0.8 ||
      z > robotZ + 2.2
    )
      continue
    const ix = Math.min(w - 1, Math.max(0, Math.floor((x - minX) / r)))
    const iy = Math.min(h - 1, Math.max(0, Math.floor((y - minY) / r)))
    const idx = iy * w + ix
    const dz = z - robotZ
    if (dz > -0.1 && dz < 1.8) data[idx] = 100
    else if (data[idx] < 0) data[idx] = 0
  }
  return { w, h, res: r, ox: minX, oy: minY, data, source }
}

interface Map2DProps {
  grid?: Grid2D
  light: boolean
  pose?: XY
  yaw?: number
  liveTrail?: XY[]
  compareTrail?: XY[]
  showCompare?: boolean
  route?: XY[]
  waypoints?: XY[]
  cmdVel?: { vx: number; vy: number; wz: number }
  follow?: boolean
  reset: number
  onPick?: (point: XY) => void
}

export function Map2D(props: Map2DProps) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const offRef = useRef<HTMLCanvasElement>()
  const offGridRef = useRef<Grid2D>()
  const offLightRef = useRef<boolean>()
  const camRef = useRef({ cx: 0, cy: 0, ppm: 36 })
  const latestRef = useRef(props)
  latestRef.current = props
  const resetRef = useRef(props.reset)

  useEffect(() => {
    const wrap = wrapRef.current
    const canvas = canvasRef.current
    if (!wrap || !canvas) return

    const draw = () => {
      const p = latestRef.current
      const w = wrap.clientWidth
      const h = wrap.clientHeight
      if (!w || !h) return
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
        canvas.width = Math.round(w * ratio)
        canvas.height = Math.round(h * ratio)
      }
      const ctx = canvas.getContext('2d')!
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0)

      // 首次复位或用户点击复位按钮时自动居中
      if (resetRef.current !== p.reset) {
        resetRef.current = p.reset
        if (p.pose) {
          camRef.current = { cx: p.pose.x, cy: p.pose.y, ppm: 42 }
        } else if (p.grid) {
          const gw = p.grid.w * p.grid.res
          const gh = p.grid.h * p.grid.res
          camRef.current = {
            cx: p.grid.ox + gw / 2,
            cy: p.grid.oy + gh / 2,
            ppm: Math.max(12, Math.min(90, 0.8 * Math.min(w / Math.max(4, gw), h / Math.max(4, gh)))),
          }
        } else {
          camRef.current = { cx: 0, cy: 0, ppm: 36 }
        }
      }
      if (p.follow && p.pose) {
        camRef.current.cx = p.pose.x
        camRef.current.cy = p.pose.y
      }

      const { cx, cy, ppm } = camRef.current
      const toScreen = (x: number, y: number) => ({
        x: w / 2 + (x - cx) * ppm,
        y: h / 2 - (y - cy) * ppm,
      })
      const toWorld = (sx: number, sy: number) => ({
        x: cx + (sx - w / 2) / ppm,
        y: cy - (sy - h / 2) / ppm,
      })

      // 背景
      ctx.fillStyle = p.light ? '#f6f7f9' : '#0a1422'
      ctx.fillRect(0, 0, w, h)

      // 栅格地图离屏绘制
      if (p.grid && p.grid.w > 0 && p.grid.h > 0) {
        if (offGridRef.current !== p.grid || offLightRef.current !== p.light) {
          const off = offRef.current ?? document.createElement('canvas')
          offRef.current = off
          off.width = p.grid.w
          off.height = p.grid.h
          const oc = off.getContext('2d')!
          const img = oc.createImageData(p.grid.w, p.grid.h)
          const buf = img.data
          const { w: gw, h: gh, data } = p.grid
          for (let y = 0; y < gh; y++) {
            const dy = gh - 1 - y
            for (let x = 0; x < gw; x++) {
              const v = data[y * gw + x]
              const k = (dy * gw + x) * 4
              if (v >= 50) {
                // 占据障碍
                buf[k] = p.light ? 29 : 72
                buf[k + 1] = p.light ? 53 : 225
                buf[k + 2] = p.light ? 87 : 206
                buf[k + 3] = 245
              } else if (v >= 0) {
                // 空闲区域
                buf[k] = p.light ? 255 : 22
                buf[k + 1] = p.light ? 255 : 44
                buf[k + 2] = p.light ? 255 : 68
                buf[k + 3] = p.light ? 245 : 210
              } else {
                // 未知区域透明以透出背景网格
                buf[k + 3] = 0
              }
            }
          }
          oc.putImageData(img, 0, 0)
          offGridRef.current = p.grid
          offLightRef.current = p.light
        }
        const tl = toScreen(p.grid.ox, p.grid.oy + p.grid.h * p.grid.res)
        ctx.imageSmoothingEnabled = false
        ctx.drawImage(
          offRef.current!,
          tl.x,
          tl.y,
          p.grid.w * p.grid.res * ppm,
          p.grid.h * p.grid.res * ppm,
        )
        ctx.imageSmoothingEnabled = true
      }

      // 坐标网格（1m 细线，5m 粗线）
      const minW = toWorld(0, h)
      const maxW = toWorld(w, 0)
      const step = ppm < 14 ? 5 : 1
      ctx.lineWidth = 1
      for (let x = Math.floor(minW.x / step) * step; x <= maxW.x; x += step) {
        const major = x % 5 === 0
        const s = toScreen(x, 0)
        ctx.strokeStyle = p.light
          ? major
            ? '#476a8c38'
            : '#476a8c18'
          : major
            ? '#5280b044'
            : '#44709f22'
        ctx.beginPath()
        ctx.moveTo(s.x, 0)
        ctx.lineTo(s.x, h)
        ctx.stroke()
      }
      for (let y = Math.floor(minW.y / step) * step; y <= maxW.y; y += step) {
        const major = y % 5 === 0
        const s = toScreen(0, y)
        ctx.strokeStyle = p.light
          ? major
            ? '#476a8c38'
            : '#476a8c18'
          : major
            ? '#5280b044'
            : '#44709f22'
        ctx.beginPath()
        ctx.moveTo(0, s.y)
        ctx.lineTo(w, s.y)
        ctx.stroke()
      }

      // 原点十字
      const org = toScreen(0, 0)
      ctx.lineWidth = 1.5
      ctx.strokeStyle = '#ff6773aa'
      ctx.beginPath()
      ctx.moveTo(org.x, org.y)
      ctx.lineTo(org.x + 22, org.y)
      ctx.stroke()
      ctx.strokeStyle = '#48e1b7aa'
      ctx.beginPath()
      ctx.moveTo(org.x, org.y)
      ctx.lineTo(org.x, org.y - 22)
      ctx.stroke()

      const drawPolyline = (pts: XY[], color: string, width: number, dash: number[] = []) => {
        if (pts.length < 2) return
        ctx.save()
        ctx.setLineDash(dash)
        ctx.strokeStyle = color
        ctx.lineWidth = width
        ctx.lineJoin = 'round'
        ctx.lineCap = 'round'
        ctx.beginPath()
        const s0 = toScreen(pts[0].x, pts[0].y)
        ctx.moveTo(s0.x, s0.y)
        for (let i = 1; i < pts.length; i++) {
          const s = toScreen(pts[i].x, pts[i].y)
          ctx.lineTo(s.x, s.y)
        }
        ctx.stroke()
        ctx.restore()
      }

      // 轮腿式里程计轨迹（橙色虚线）
      if (p.showCompare !== false && p.compareTrail && p.compareTrail.length > 1) {
        drawPolyline(p.compareTrail, p.light ? '#d46b08' : '#ffb463', 2, [6, 4])
      }
      // FAST-LIO / EKF 定位轨迹（青色实线）
      if (p.liveTrail && p.liveTrail.length > 1) {
        drawPolyline(p.liveTrail, p.light ? '#007a8a38' : '#48e1b738', 6)
        drawPolyline(p.liveTrail, p.light ? '#007a8a' : '#48e1b7', 2.2)
      }
      // 避障规划路径（金黄色高亮）
      if (p.route && p.route.length > 1) {
        drawPolyline(p.route, '#0a121c90', 5.5)
        drawPolyline(p.route, p.light ? '#c85800' : '#ffc04a', 3)
        drawPolyline(p.route, '#fff7dc', 1.2, [5, 6])
      }

      // 目标点标注
      p.waypoints?.forEach((pt, idx) => {
        const s = toScreen(pt.x, pt.y)
        ctx.fillStyle = '#ffc04a'
        ctx.strokeStyle = '#fff5d8'
        ctx.lineWidth = 1.6
        ctx.beginPath()
        ctx.arc(s.x, s.y, 9, 0, Math.PI * 2)
        ctx.fill()
        ctx.stroke()
        ctx.fillStyle = '#142030'
        ctx.font = '700 10px ui-monospace, monospace'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(String(idx + 1), s.x, s.y + 0.5)
      })

      // 机器人位姿与速度向量
      if (p.pose) {
        const s = toScreen(p.pose.x, p.pose.y)
        const yaw = p.yaw ?? 0
        ctx.save()
        ctx.translate(s.x, s.y)
        ctx.rotate(-yaw)
        // 安全半径圈
        ctx.strokeStyle = p.light ? '#007a8a88' : '#51e0ce88'
        ctx.lineWidth = 1.2
        ctx.beginPath()
        ctx.arc(0, 0, Math.max(8, 0.42 * ppm), 0, Math.PI * 2)
        ctx.stroke()
        // 机身朝向箭头
        ctx.fillStyle = p.light ? '#007a8a' : '#51e0ce'
        ctx.strokeStyle = '#eafffb'
        ctx.lineWidth = 1.2
        ctx.beginPath()
        ctx.moveTo(14, 0)
        ctx.lineTo(-9, 8)
        ctx.lineTo(-5, 0)
        ctx.lineTo(-9, -8)
        ctx.closePath()
        ctx.fill()
        ctx.stroke()
        // 预期速度向量
        if (p.cmdVel && Math.hypot(p.cmdVel.vx, p.cmdVel.vy) > 0.01) {
          ctx.strokeStyle = '#ffc04a'
          ctx.lineWidth = 2.4
          ctx.beginPath()
          ctx.moveTo(0, 0)
          ctx.lineTo(p.cmdVel.vx * ppm * 2.5, -p.cmdVel.vy * ppm * 2.5)
          ctx.stroke()
        }
        ctx.restore()
      }

      // 比例尺
      const barMeters = ppm > 70 ? 0.5 : ppm < 18 ? 5 : 1
      const barPx = barMeters * ppm
      const ink = p.light ? '#334d64' : '#c2d6e9'
      ctx.strokeStyle = ink
      ctx.lineWidth = 1.3
      ctx.beginPath()
      ctx.moveTo(w - 18 - barPx, h - 22)
      ctx.lineTo(w - 18 - barPx, h - 17)
      ctx.lineTo(w - 18, h - 17)
      ctx.lineTo(w - 18, h - 22)
      ctx.stroke()
      ctx.fillStyle = ink
      ctx.font = '500 10px ui-monospace, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'bottom'
      ctx.fillText(barMeters + ' m', w - 18 - barPx / 2, h - 25)
    }

    draw()
    const ro = new ResizeObserver(draw)
    ro.observe(wrap)

    let dragging = false
    let moved = false
    let startX = 0
    let startY = 0
    let lastX = 0
    let lastY = 0
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return
      dragging = true
      moved = false
      startX = lastX = e.clientX
      startY = lastY = e.clientY
      wrap.setPointerCapture(e.pointerId)
      wrap.style.cursor = 'grabbing'
    }
    const onMove = (e: PointerEvent) => {
      if (!dragging) return
      const dx = e.clientX - lastX
      const dy = e.clientY - lastY
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 4) moved = true
      lastX = e.clientX
      lastY = e.clientY
      camRef.current.cx -= dx / camRef.current.ppm
      camRef.current.cy += dy / camRef.current.ppm
      draw()
    }
    const onUp = (e: PointerEvent) => {
      if (!dragging) return
      dragging = false
      wrap.style.cursor = ''
      if (!moved && latestRef.current.onPick) {
        const rect = wrap.getBoundingClientRect()
        const sx = e.clientX - rect.left
        const sy = e.clientY - rect.top
        const { cx, cy, ppm } = camRef.current
        latestRef.current.onPick({
          x: cx + (sx - wrap.clientWidth / 2) / ppm,
          y: cy - (sy - wrap.clientHeight / 2) / ppm,
        })
      }
    }
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015))
      camRef.current.ppm = Math.min(200, Math.max(8, camRef.current.ppm * factor))
      draw()
    }

    wrap.addEventListener('pointerdown', onDown)
    wrap.addEventListener('pointermove', onMove)
    wrap.addEventListener('pointerup', onUp)
    wrap.addEventListener('pointercancel', onUp)
    wrap.addEventListener('wheel', onWheel, { passive: false })
    const timer = requestAnimationFrame(draw)
    return () => {
      cancelAnimationFrame(timer)
      ro.disconnect()
      wrap.removeEventListener('pointerdown', onDown)
      wrap.removeEventListener('pointermove', onMove)
      wrap.removeEventListener('pointerup', onUp)
      wrap.removeEventListener('pointercancel', onUp)
      wrap.removeEventListener('wheel', onWheel)
    }
  }, [
    props.grid,
    props.light,
    props.pose?.x,
    props.pose?.y,
    props.yaw,
    props.liveTrail,
    props.compareTrail,
    props.showCompare,
    props.route,
    props.waypoints,
    props.cmdVel?.vx,
    props.cmdVel?.wz,
    props.follow,
    props.reset,
  ])

  return (
    <div ref={wrapRef} className="scene" style={{ cursor: props.onPick ? 'crosshair' : 'grab' }}>
      <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block' }} />
    </div>
  )
}
