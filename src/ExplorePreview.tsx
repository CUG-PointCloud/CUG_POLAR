import { useGrid, scanHistory, type Quality } from './MappingQuality'
import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'

export type FrontierCandidate = {
  x: number
  y: number
  size: number
  clearance: number
  dist: number
  reachable: boolean
}

export type MotionStatus = {
  mode?: 'dry_run' | 'live' | 'estop' | string
  armed?: boolean
  estop?: boolean
  vx?: number
  wz?: number
  reason?: string
}

export type Snapshot = {
  grid?: string
  grid_z?: string
  required?: string[]
  quality?: Quality
  session?: string
  trail?: number[][]
  scan_id?: number
  cloud_cm?: number[]
  size: number
  res: number
  edges: number
  area: number
  observations: number
  pose?: number[]
  raw_pose?: number[]
  anchor?: number[]
  path?: number[][]
  path_mode?: 'safe' | 'caution_start' | 'blocked'
  start_blocked?: boolean
  start_clearance_m?: number
  drift_warning?: boolean
  drift_m?: number
  odom_source?: string
  candidates?: FrontierCandidate[]
  scan: number[]
  cost: number[]
  ages: Record<string, number>
  delay: number
  lag: number
  nav: boolean
  filters: Record<string, [string, string]>
  nav_goal?: [number, number, number | null] | null
  nav_state?: string
  nav_message?: string
  nav_source?: string
  nav_path?: number[][]
  nav_path_length_m?: number
  nav_remaining_m?: number | null
  cmd_vel?: [number, number]
  planner_allow_unknown?: boolean
  mask_info?: {
    boxes: number
    utlidar_min_range: number
    heights?: Record<string, number[]>
  }
  motion_status?: MotionStatus
}

function getTransform(canvas: HTMLCanvasElement, frame: Snapshot, zoom: number) {
  const w = Math.max(1, canvas.clientWidth * 2)
  const h = Math.max(1, canvas.clientHeight * 2)
  const n = frame.size
  const step = frame.res
  const follow = zoom > 1 && frame.pose
  const cx = follow ? follow[0] : 0
  const cy = follow ? follow[1] : 0
  const scale = (Math.min(w, h) * zoom) / (follow ? 13 : n * step)
  return {
    w,
    h,
    n,
    step,
    scale,
    x: (a: number) => w / 2 + (a - cx) * scale,
    y: (b: number) => h / 2 - (b - cy) * scale,
    invX: (px: number) => cx + (px - w / 2) / scale,
    invY: (py: number) => cy + (h / 2 - py) / scale,
  }
}

function paint(
  canvas: HTMLCanvasElement,
  frame: Snapshot,
  zoom: number,
  pickedGoal?: [number, number] | null,
) {
  if (!frame.grid) return
  const ctx = canvas.getContext('2d')!
  const tf = getTransform(canvas, frame, zoom)
  const { w, h, n, step, scale, x, y } = tf
  canvas.width = w
  canvas.height = h
  const grid = atob(frame.grid)
  ctx.fillStyle = '#101e30'
  ctx.fillRect(0, 0, w, h)
  const y0 = Math.max(0, Math.floor(tf.invY(h) / step + n / 2) - 1)
  const y1 = Math.min(n, Math.ceil(tf.invY(0) / step + n / 2) + 1)
  for (let i = y0 * n; i < y1 * n; i++) {
    const v = grid.charCodeAt(i)
    if (v === 255) continue
    ctx.fillStyle = v === 100 ? '#c5d4e2' : v === 20 ? '#25e6c6' : '#284562'
    ctx.fillRect(
      x(((i % n) - n / 2) * step),
      y((Math.floor(i / n) - n / 2 + 1) * step),
      scale * step + 0.6,
      scale * step + 0.6,
    )
  }
  ctx.lineWidth = 1
  ctx.strokeStyle = '#9cb9d72b'
  ctx.beginPath()
  const half = Math.ceil((n * step) / 2)
  for (let a = -half; a <= half; a++) {
    ctx.moveTo(x(a), 0)
    ctx.lineTo(x(a), h)
    ctx.moveTo(0, y(a))
    ctx.lineTo(w, y(a))
  }
  ctx.stroke()
  for (const [pts, color, r] of [
    [frame.scan, '#80b6ff', 3],
    [frame.cost, '#ff8e65', 5],
  ] as const) {
    ctx.fillStyle = color
    for (let i = 0; i < pts.length; i += 2) {
      ctx.fillRect(x(pts[i] / 100) - r / 2, y(pts[i + 1] / 100) - r / 2, r, r)
    }
  }
  if (frame.candidates?.length) {
    frame.candidates.forEach((c, idx) => {
      const cx = x(c.x)
      const cy = y(c.y)
      ctx.save()
      ctx.strokeStyle = c.reachable ? '#ffdb67' : '#94a3b8'
      ctx.fillStyle = c.reachable ? '#101e30cc' : '#101e30bb'
      ctx.lineWidth = 3
      ctx.beginPath()
      ctx.arc(cx, cy, 13, 0, 2 * Math.PI)
      ctx.fill()
      ctx.stroke()
      ctx.fillStyle = c.reachable ? '#ffdb67' : '#cbd5e1'
      ctx.font = 'bold 16px sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(String(idx + 1), cx, cy + 0.5)
      ctx.restore()
    })
  }
  if (frame.path?.length) {
    const caution = frame.path_mode === 'caution_start'
    ctx.save()
    ctx.strokeStyle = caution ? '#ffad42' : '#ffdb67'
    ctx.lineWidth = 4
    ctx.lineJoin = 'round'
    if (caution) ctx.setLineDash([12, 8])
    ctx.beginPath()
    for (const [a, b] of frame.path) ctx.lineTo(x(a), y(b))
    ctx.stroke()
    ctx.setLineDash([])
    const [a, b] = frame.path[frame.path.length - 1]
    ctx.beginPath()
    ctx.arc(x(a), y(b), 10, 0, 2 * Math.PI)
    ctx.stroke()
    ctx.restore()
  }
  // Nav2 指定点规划路径（翠绿色实线）
  if (frame.nav_path?.length) {
    ctx.save()
    ctx.strokeStyle = '#34d399'
    ctx.lineWidth = 6
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    ctx.beginPath()
    for (const [a, b] of frame.nav_path) ctx.lineTo(x(a), y(b))
    ctx.stroke()
    ctx.restore()
  }
  // 目标靶标（优先显示当前输入/点击点，否则显示机载 nav_goal）
  const activeTarget = pickedGoal ?? (frame.nav_goal ? [frame.nav_goal[0], frame.nav_goal[1]] : null)
  if (activeTarget) {
    const tx = x(activeTarget[0])
    const ty = y(activeTarget[1])
    ctx.save()
    ctx.strokeStyle = '#34d399'
    ctx.lineWidth = 3.5
    ctx.beginPath()
    ctx.arc(tx, ty, 15, 0, 2 * Math.PI)
    ctx.stroke()
    ctx.beginPath()
    ctx.moveTo(tx - 22, ty)
    ctx.lineTo(tx + 22, ty)
    ctx.moveTo(tx, ty - 22)
    ctx.lineTo(tx, ty + 22)
    ctx.stroke()
    ctx.fillStyle = '#34d399'
    ctx.beginPath()
    ctx.arc(tx, ty, 5, 0, 2 * Math.PI)
    ctx.fill()
    ctx.restore()
  }
  if (frame.pose) {
    const [a, b, t] = frame.pose
    ctx.save()
    ctx.translate(x(a), y(b))
    ctx.rotate((-t * Math.PI) / 180)
    ctx.beginPath()
    ctx.moveTo(19, 0)
    ctx.lineTo(-14, -13)
    ctx.lineTo(-8, 0)
    ctx.lineTo(-14, 13)
    ctx.closePath()
    ctx.fillStyle = '#fff'
    ctx.fill()
    ctx.strokeStyle = frame.drift_warning ? '#ff5f56' : '#1568c7'
    ctx.lineWidth = 4
    ctx.stroke()
    ctx.restore()
  }
  ctx.fillStyle = '#fff'
  ctx.font = '21px sans-serif'
  ctx.fillText('1 m', 22, h - 84)
  ctx.fillRect(22, h - 74, scale, 3)
}

export function useExploreStream(enabled: boolean, initial?: Snapshot) {
  const [raw, update] = useState<Snapshot | undefined>(initial)
  const frame = useGrid(enabled ? raw : undefined)
  const history = useRef(scanHistory())
  const [matchedCloud, setMatchedCloud] = useState(new Float32Array())
  useEffect(() => {
    setMatchedCloud(history.current(frame))
  }, [frame])
  const [elapsed, age] = useState(0)
  const hasStreamRef = useRef(false)

  useEffect(() => {
    if (!enabled) {
      hasStreamRef.current = false
      update(undefined)
      age(0)
      return
    }
    if (initial && !hasStreamRef.current) {
      update(initial)
    }
  }, [enabled, initial])

  useEffect(() => {
    if (!enabled) return
    let last = performance.now()
    const source = new EventSource('/api/humble/stream')
    source.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data)
        if (m.ages) {
          hasStreamRef.current = true
          last = performance.now()
          age(0)
          update(m)
        }
      } catch {
        // 忽略偶发空帧或非 JSON 片段
      }
    }
    const timer = setInterval(() => age((performance.now() - last) / 1000), 700)
    return () => {
      source.close()
      clearInterval(timer)
    }
  }, [enabled])

  const stale = (k: string, limit = 4) =>
    !frame || (frame.ages?.[k] ?? Infinity) + (frame.delay ?? 0) + elapsed > limit
  const required = frame?.required ?? ['0', '1', '2']
  const delayed = !frame || elapsed + (frame.delay ?? 0) > 3
  const noData =
    delayed || !frame?.grid || !!frame?.drift_warning || [...required, 'grid'].some((k) => stale(k))

  return { frame, elapsed, stale, noData, delayed, matchedCloud }
}

export function ExploreMapCanvas({
  frame,
  noData,
  pickedGoal,
  onPickGoal,
  onClearGoal,
}: {
  frame?: Snapshot
  noData: boolean
  pickedGoal: [number, number] | null
  onPickGoal: (pt: [number, number]) => void
  onClearGoal?: () => void
}) {
  const [zoom, setZoom] = useState(1.65)
  const [cursor, setCursor] = useState<[number, number] | null>(null)
  const canvas = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const c = canvas.current
    if (!c || !frame?.grid) return
    const draw = () => paint(c, frame, zoom, pickedGoal)
    const observer = new ResizeObserver(draw)
    observer.observe(c)
    draw()
    return () => observer.disconnect()
  }, [frame, zoom, pickedGoal?.[0], pickedGoal?.[1]])

  function eventToMetric(e: React.MouseEvent<HTMLCanvasElement>): [number, number] | null {
    const c = canvas.current
    if (!c || !frame?.grid) return null
    const rect = c.getBoundingClientRect()
    const px = (e.clientX - rect.left) * 2
    const py = (e.clientY - rect.top) * 2
    const tf = getTransform(c, frame, zoom)
    if (Math.max(Math.abs(tf.invX(px)), Math.abs(tf.invY(py))) >= (frame.size * frame.res) / 2)
      return null
    return [Number(tf.invX(px).toFixed(2)), Number(tf.invY(py).toFixed(2))]
  }

  if (!frame?.grid) {
    return (
      <div className="exploreMap exploreMapFull exploreMapWaiting">
        <div className="missionEmptyState">
          <strong>{frame?.quality?.reason || '正在等待 FAST-LIO2 配准点云与里程计…'}</strong>
          <p>机载隔离建图环境已拉起，通常几秒内出现第一帧占据栅格。</p>
        </div>
      </div>
    )
  }

  return (
    <div className="exploreMap exploreMapFull">
      <canvas
        ref={canvas}
        aria-label="实时栅格与探索边界（点击地图选定目标点）"
        style={{ cursor: 'crosshair' }}
        onMouseMove={(e) => setCursor(eventToMetric(e))}
        onMouseLeave={() => setCursor(null)}
        onClick={(e) => {
          const pt = eventToMetric(e)
          if (pt) onPickGoal(pt)
        }}
      />
      <div className="exploreTools">
        <strong style={{ color: noData ? '#ffd27a' : '#53e7ca' }}>
          {frame.quality && !frame.quality.ok ? '● 建图暂停' : noData ? '● 等待有效数据' : '● 实时建图'}
        </strong>
        <button onClick={() => setZoom(zoom > 1 ? 1 : 1.65)}>{zoom > 1 ? '全图' : '近景'}</button>
        {pickedGoal && onClearGoal && (
          <button onClick={onClearGoal} title="清除当前选点">
            <X size={13} /> 清除选点
          </button>
        )}
        <span className="exploreCursor mono">
          {cursor ? `(${cursor[0].toFixed(2)}, ${cursor[1].toFixed(2)}) m` : '点击画布选定目标点'}
        </span>
      </div>
      <div className="exploreLegend">
        <span style={{ color: '#80b6ff' }}>● 扫描</span>
        <span style={{ color: '#25e6c6' }}>● 未知边界</span>
        <span style={{ color: '#ff8e65' }}>● 高代价区</span>
        <span style={{ color: '#ffad42' }}>┄ 探索候选</span>
        <span style={{ color: '#34d399' }}>━ 指定点路径</span>
        <span style={{ color: '#34d399' }}>◎ 目标点</span>
      </div>
    </div>
  )
}
