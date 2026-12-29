import { useEffect, useMemo, useRef, useState } from 'react'
import {
  MapPin,
  LocateFixed,
  Play,
  Pause,
  Square,
  ArrowUp,
  ArrowDown,
  Trash2,
  Download,
  Upload,
  Maximize2,
  Plus,
  Minus,
  Route as RouteIcon,
  FolderOpen,
  RotateCcw,
} from 'lucide-react'
import {
  distance,
  getPrior,
  MAP_ID,
  parseRoute,
  type Prior,
  type Site,
  type Route,
  type XY,
} from './patrolGrid'
import { loadPatrolMap } from './patrolMapImport'
import { alignSensorCloud } from './data/odom'
import type { Feed } from './Live'
import { atTime, corridor, bend, ring, routeReview, referenceCsv, optimizeOrder } from './wheelRoute'

const defaultKey = 'go2w.patrol.' + MAP_ID

function initial(mapId = MAP_ID, fallback: Route = corridor): Route {
  try {
    const raw = localStorage.getItem('go2w.patrol.' + mapId)
    if (raw) {
      const target = mapId === MAP_ID ? getPrior(false) : undefined
      if (target) return parseRoute(JSON.parse(raw), target)
    }
  } catch {}
  return fallback
}

function loadSavedForMap(map: Prior, fallback: Route): Route {
  try {
    const raw = localStorage.getItem('go2w.patrol.' + map.id)
    if (raw) return parseRoute(JSON.parse(raw), map)
  } catch {}
  return fallback
}

function rasterCanvas(p: Prior, layer: boolean) {
  const el = document.createElement('canvas')
  el.width = p.width
  el.height = p.height
  const c = el.getContext('2d')!,
    im = c.createImageData(p.width, p.height)
  const showLayer = layer && p.hasProjection
  const total = p.width * p.height
  for (let i = 0; i < total; i++) {
    if (p.grid[i] === 205 && (!showLayer || !p.heightMap[i])) continue
    const k = i * 4
    if (showLayer && p.heightMap[i]) {
      im.data[k] = 252
      im.data[k + 1] = Math.max(82, 190 - p.heightMap[i] * 2)
      im.data[k + 2] = 62
    } else if (p.grid[i] === 0) {
      im.data[k] = 89
      im.data[k + 1] = 122
      im.data[k + 2] = 153
    } else {
      im.data[k] = 210
      im.data[k + 1] = 230
      im.data[k + 2] = 240
    }
    im.data[k + 3] = 255
  }
  c.putImageData(im, 0, 0)
  return el
}

type View = { x: number; y: number; z: number }

function sanitizeName(name: string) {
  return name.replace(/\.[^.]+$/, '').replace(/[^\w\u4e00-\u9fa5-]+/g, '-').replace(/^-+|-+$/g, '') || 'custom-map'
}

export function Patrol({ feed }: { feed?: Feed }) {
  const [customMap, setCustomMap] = useState<Prior>()
  const [mapLoading, setMapLoading] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [route, save] = useState<Route>(() => initial(MAP_ID, corridor))
  const [selected, select] = useState(0)
  const [mode, setMode] = useState<'start' | 'add' | 'move' | 'pan'>('add')
  const isDefault = !customMap
  const basePrior = customMap ?? getPrior(false)
  const activePrior = customMap ?? getPrior(route.projected)
  const checkPrior = customMap ?? getPrior(true)
  const storageKey = isDefault ? defaultKey : 'go2w.patrol.' + basePrior.id

  const mapBounds = useMemo(() => basePrior.bounds(), [basePrior])
  const startView = useMemo<View>(
    () => ({ x: mapBounds.cx, y: mapBounds.cy, z: 1 }),
    [mapBounds],
  )
  const scale = (w: number, h: number, v: View) =>
    Math.min(
      Math.max(40, w - 40) / Math.max(0.5, mapBounds.spanX),
      Math.max(40, h - 48) / Math.max(0.5, mapBounds.spanY),
    ) * v.z

  const [view, viewAs] = useState<View>(startView)
  const [original, compare] = useState(false)
  const [previous, remember] = useState<Route>()
  const [fit, setFit] = useState(true)
  const [layer, toggle] = useState(false)
  const [loc, status] = useState('手动初始位姿')
  const [msg, tell] = useState('')
  const [running, run] = useState(false)
  const [speed, rate] = useState(10)
  const [size, resize] = useState([0, 0])
  const [hover, probe] = useState<XY>()
  const [marks, plot] = useState<XY[]>([])
  const canvas = useRef<HTMLCanvasElement>(null),
    input = useRef<HTMLInputElement>(null),
    mapInput = useRef<HTMLInputElement>(null)
  const down = useRef<{ x: number; y: number; v: View }>()

  const { sites, margin, closed } = route,
    chosen = sites[selected]
  const raster = useMemo(() => rasterCanvas(basePrior, layer), [basePrior, layer])
  const {
    legs,
    raw,
    quality,
    before,
    ref: trajectory,
    reason,
    conflict,
    interrupted: broken,
  } = useMemo(() => routeReview(route, activePrior, checkPrior), [route, activePrior, checkPrior])

  const isPreset = (r: Route) =>
    isDefault &&
    r.sites.length === sites.length &&
    r.closed === closed &&
    r.projected === route.projected &&
    r.margin === margin &&
    r.sites.every((q, i) => distance(q, sites[i]) < 1e-5)

  const total = trajectory.at(-1)?.at ?? 0
  const duration = trajectory.at(-1)?.time ?? 0
  const [seconds, elapsed] = useState(0)
  const cursor = atTime(trajectory, seconds)
  const progress = cursor?.at ?? 0
  const seek = elapsed
  const [w, h] = size

  function focusPath() {
    if (!trajectory.length) {
      viewAs(startView)
      return
    }
    let x0 = Infinity,
      x1 = -Infinity,
      y0 = Infinity,
      y1 = -Infinity
    for (const { p } of trajectory) {
      x0 = Math.min(x0, p.x)
      x1 = Math.max(x1, p.x)
      y0 = Math.min(y0, p.y)
      y1 = Math.max(y1, p.y)
    }
    const baseScale = scale(w, h, startView)
    const z = Math.min((w - 100) / (x1 - x0 + 3), (h - 115) / (y1 - y0 + 3)) / baseScale
    viewAs({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, z: Math.max(1, Math.min(15, z)) })
  }

  useEffect(() => {
    if (fit && w > 120 && h > 120) {
      focusPath()
      setFit(false)
    }
  }, [fit, w, h, trajectory, startView])

  useEffect(() => {
    const el = canvas.current!
    const observer = new ResizeObserver(() => resize([el.clientWidth, el.clientHeight]))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!running) return
    let last = performance.now()
    const id = setInterval(() => {
      const now = performance.now(),
        delta = Math.min(0.3, (now - last) / 1000)
      last = now
      elapsed((t) => Math.min(duration, t + speed * delta))
    }, 50)
    return () => clearInterval(id)
  }, [running, duration, speed])

  useEffect(() => {
    if (running && seconds >= duration) run(false)
  }, [seconds, duration, running])

  function edit(next: Route, index = selected) {
    remember(route)
    run(false)
    seek(0)
    save(next)
    select(Math.max(0, Math.min(index, next.sites.length - 1)))
    tell('')
    if (next.sites[0] !== route.sites[0]) {
      status('手动初始位姿')
      plot([])
    }
    try {
      localStorage.setItem(storageKey, JSON.stringify({ ...next, map: activePrior.id }))
    } catch {
      tell('本地保存失败，请导出路线')
    }
  }

  function change(i: number, fields: Partial<Site>) {
    edit({ ...route, sites: sites.map((s, n) => (n === i ? { ...s, ...fields } : s)) }, i)
  }

  function swap(i: number, j: number) {
    const copy = sites.slice()
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
    edit({ ...route, sites: copy }, j)
  }

  async function handleImportMap(files: File[]) {
    if (!files.length || running || mapLoading) return
    setMapLoading(true)
    try {
      const loaded = await loadPatrolMap(files)
      const empty: Route = { sites: [], closed: false, margin: 0.45, projected: false }
      const saved = loadSavedForMap(loaded.prior, empty)
      run(false)
      seek(0)
      remember(undefined)
      plot([])
      status('手动初始位姿')
      toggle(false)
      compare(false)
      setCustomMap(loaded.prior)
      save(saved)
      select(0)
      setMode(saved.sites.length ? 'add' : 'start')
      setFit(true)
      tell(
        saved.sites.length
          ? `已导入 ${loaded.prior.name}，并恢复上次保存的 ${saved.sites.length} 个点位。`
          : loaded.notice,
      )
    } catch (e) {
      tell(e instanceof Error ? e.message : '导入地图失败，请检查文件格式。')
    } finally {
      setMapLoading(false)
    }
  }

  function resetDefaultMap() {
    if (running || mapLoading) return
    run(false)
    seek(0)
    remember(undefined)
    plot([])
    status('手动初始位姿')
    compare(false)
    setCustomMap(undefined)
    save(initial(MAP_ID, corridor))
    select(0)
    setMode('add')
    setFit(true)
    tell('')
  }

  const factor = scale(w, h, view)
  function point(x: number, y: number) {
    return { x: view.x + (x - w / 2) / factor, y: view.y - (y - h / 2) / factor }
  }
  function zoom(by: number, x = w / 2, y = h / 2) {
    const at = point(x, y),
      z = Math.max(0.85, Math.min(30, view.z * by))
    viewAs({ x: at.x + ((view.x - at.x) * view.z) / z, y: at.y + ((view.y - at.y) * view.z) / z, z })
  }

  function place(at: XY) {
    if (running || mode === 'pan') return
    const hit = sites.findIndex((s) => distance(s, at) * factor < 12)
    if (hit >= 0 && mode === 'add') {
      select(hit)
      return
    }
    const error = activePrior.issue(at, margin)
    if (error) return tell(error + '，请在浅色空闲区内重新选点。')
    const pos = activePrior.world(activePrior.cell(at))
    if (mode === 'start' && sites.length) {
      change(0, pos)
      setMode('add')
      return
    }
    if (mode === 'move' && chosen) {
      change(selected, pos)
      setMode('add')
      return
    }
    if (sites.length >= 32) return tell('当前路线最多支持 32 个点')
    edit(
      {
        ...route,
        sites: [...sites, { ...pos, yaw: 0, name: sites.length ? '巡检点 ' + sites.length : '起点' }],
      },
      sites.length,
    )
    setMode('add')
  }

  function locate(sim: boolean) {
    if (!sites.length || running) return
    const seed = sites[0]
    const scan: XY[] = []
    if (sim) scan.push(...basePrior.simulateScan(seed))
    else {
      if (!feed?.conn.connected || !feed.isEnabled('xt') || !feed.fresh('xt', 1200))
        return tell('没有新鲜的 XT-16 点云，可先使用离线定位自检。')
      const pts = alignSensorCloud(feed.xt, 'xt')
      for (let i = 0; i < pts.length; i += 3)
        if (pts[i + 2] > -0.25 && pts[i + 2] < 1.05) scan.push({ x: pts[i], y: pts[i + 1] })
    }
    const r = basePrior.match(
      sim ? { ...seed, x: seed.x + 0.25, y: seed.y - 0.1, yaw: seed.yaw + 5 } : seed,
      scan,
    )
    if (!r || r.score < 0.55 || activePrior.issue(r.pose, margin))
      return tell('匹配不足，未更新起点。请核对位置、朝向和当前场地。')
    if (!sim) change(0, r.pose)
    const yaw = (r.pose.yaw * Math.PI) / 180
    plot(
      scan
        .filter((_, i) => i % Math.ceil(scan.length / 600) === 0)
        .map((q) => ({
          x: r.pose.x + Math.cos(yaw) * q.x - Math.sin(yaw) * q.y,
          y: r.pose.y + Math.sin(yaw) * q.x + Math.cos(yaw) * q.y,
        })),
    )
    status((sim ? '模拟扫描自检' : 'XT-16 单帧匹配') + ' · 得分 ' + r.score.toFixed(2))
    tell(
      sim
        ? '已用地图生成模拟扫描，初值偏移 0.27 m、5°，匹配后位置误差 ' +
            distance(seed, r.pose).toFixed(2) +
            ' m。未连接实机。'
        : '已更新规划起点，请核对点云与墙体是否重合。',
    )
  }

  useEffect(() => {
    if (!w || !h) return
    const el = canvas.current!,
      ctx = el.getContext('2d')!
    const ratio = Math.min(devicePixelRatio || 1, 2)
    el.width = w * ratio
    el.height = h * ratio
    ctx.scale(ratio, ratio)
    const x = (a: number) => w / 2 + (a - view.x) * factor,
      y = (b: number) => h / 2 - (b - view.y) * factor
    const gridStep = factor > 60 ? 1 : factor > 12 ? 5 : 10
    const worldMinX = view.x - w / (2 * factor),
      worldMaxX = view.x + w / (2 * factor)
    const worldMinY = view.y - h / (2 * factor),
      worldMaxY = view.y + h / (2 * factor)
    ctx.strokeStyle = '#284157'
    ctx.lineWidth = 0.6
    ctx.beginPath()
    for (let i = Math.floor(worldMinX / gridStep) * gridStep; i <= worldMaxX; i += gridStep) {
      ctx.moveTo(x(i), 0)
      ctx.lineTo(x(i), h)
    }
    for (let i = Math.floor(worldMinY / gridStep) * gridStep; i <= worldMaxY; i += gridStep) {
      ctx.moveTo(0, y(i))
      ctx.lineTo(w, y(i))
    }
    ctx.stroke()

    ctx.imageSmoothingEnabled = factor < 16
    const drawW = basePrior.width * basePrior.resolution * factor
    const drawH = basePrior.height * basePrior.resolution * factor
    if (basePrior.yaw) {
      ctx.save()
      ctx.translate(x(basePrior.ox), y(basePrior.oy))
      ctx.rotate(-basePrior.yaw)
      ctx.drawImage(raster, 0, -drawH, drawW, drawH)
      ctx.restore()
    } else {
      ctx.drawImage(raster, x(basePrior.ox), y(basePrior.oy + basePrior.height * basePrior.resolution), drawW, drawH)
    }

    if (original) {
      ctx.save()
      ctx.strokeStyle = '#a9511c'
      ctx.lineWidth = 2.5
      ctx.setLineDash([6, 4])
      for (const l of raw) {
        ctx.beginPath()
        for (const q of l.path) ctx.lineTo(x(q.x), y(q.y))
        ctx.stroke()
      }
      ctx.restore()
    }
    for (const l of legs) {
      ctx.beginPath()
      for (const q of l.path) ctx.lineTo(x(q.x), y(q.y))
      ctx.strokeStyle = '#1259bf'
      ctx.lineWidth = 4
      ctx.lineJoin = 'round'
      ctx.stroke()
      ctx.strokeStyle = '#53c6ff'
      ctx.lineWidth = 1.8
      ctx.stroke()
    }
    for (let i = 1; i < trajectory.length; i++) {
      const q = trajectory[i],
        a = trajectory[i - 1]
      if (q.warning) {
        ctx.beginPath()
        ctx.moveTo(x(a.p.x), y(a.p.y))
        ctx.lineTo(x(q.p.x), y(q.p.y))
        ctx.strokeStyle = '#ed3654'
        ctx.lineWidth = 5
        ctx.stroke()
      }
    }
    let nextArrow = 50
    for (const q of trajectory) {
      if (q.at * factor < nextArrow || sites.some((s) => distance(s, q.p) * factor < 25)) continue
      nextArrow = q.at * factor + 85
      ctx.save()
      ctx.translate(x(q.p.x), y(q.p.y))
      ctx.rotate(-q.heading)
      ctx.fillStyle = q.warning ? '#ad1934' : '#0750ac'
      ctx.beginPath()
      ctx.moveTo(7, 0)
      ctx.lineTo(-5, -5)
      ctx.lineTo(-2, 0)
      ctx.lineTo(-5, 5)
      ctx.fill()
      ctx.restore()
    }
    ctx.fillStyle = '#f75285'
    for (const q of marks) ctx.fillRect(x(q.x) - 1.5, y(q.y) - 1.5, 3, 3)
    if (progress > 0) {
      ctx.beginPath()
      for (const e of trajectory) {
        if (e.at > progress) break
        ctx.lineTo(x(e.p.x), y(e.p.y))
      }
      if (cursor) ctx.lineTo(x(cursor.p.x), y(cursor.p.y))
      ctx.strokeStyle = '#00ba89'
      ctx.lineWidth = 4
      ctx.stroke()
    }
    sites.forEach((q, i) => {
      const a = x(q.x),
        b = y(q.y)
      ctx.beginPath()
      ctx.arc(a, b, i === selected ? 14 : 11, 0, Math.PI * 2)
      ctx.fillStyle =
        activePrior.issue(q, margin) || broken?.to === i ? '#b92f4c' : i ? '#176add' : '#00866a'
      ctx.fill()
      ctx.strokeStyle = i === selected ? '#ffd568' : '#fff'
      ctx.lineWidth = i === selected ? 3 : 1.5
      ctx.stroke()
      ctx.fillStyle = '#fff'
      ctx.font = 'bold 12px sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText(i ? String(i) : '起', a, b + 4)
      if (!i || i === selected) {
        ctx.save()
        ctx.translate(a, b)
        ctx.rotate((-q.yaw * Math.PI) / 180)
        ctx.beginPath()
        ctx.moveTo(24, 0)
        ctx.lineTo(15, -5)
        ctx.lineTo(15, 5)
        ctx.fillStyle = '#ffd568'
        ctx.fill()
        ctx.restore()
      }
    })
    if (cursor && progress > 0) {
      ctx.save()
      ctx.translate(x(cursor.p.x), y(cursor.p.y))
      ctx.rotate(-cursor.heading)
      ctx.fillStyle = '#ffe26c'
      ctx.beginPath()
      ctx.moveTo(16, 0)
      ctx.lineTo(5, -6)
      ctx.lineTo(5, 6)
      ctx.fill()
      ctx.restore()
      ctx.beginPath()
      ctx.arc(x(cursor.p.x), y(cursor.p.y), 8, 0, Math.PI * 2)
      ctx.fillStyle = '#ffe26c'
      ctx.fill()
      ctx.strokeStyle = '#142536'
      ctx.lineWidth = 2
      ctx.stroke()
    }
    ctx.fillStyle = '#e0edf8'
    ctx.textAlign = 'left'
    ctx.fillRect(18, h - 18, gridStep * factor, 2)
    ctx.font = '12px sans-serif'
    ctx.fillText(gridStep + ' m', 18, h - 25)
  }, [basePrior, activePrior, raster, legs, raw, original, trajectory, view, selected, progress, marks, w, h, margin, broken, cursor, sites, factor])

  function download(csv = false) {
    if (csv && reason) return
    const prefix = isDefault ? 'Go2W-r2' : sanitizeName(basePrior.name)
    const blob = new Blob(
      [
        csv
          ? referenceCsv(trajectory)
          : JSON.stringify(
              {
                map: activePrior.id,
                mapName: basePrior.name,
                frame: 'map',
                units: 'm, deg',
                purpose: 'inspection-sites-only',
                review: reason || 'offline-preview',
                ...route,
              },
              null,
              2,
            ),
      ],
      { type: csv ? 'text/csv' : 'application/json' },
    )
    const url = URL.createObjectURL(blob),
      a = document.createElement('a')
    a.download = csv ? `${prefix}-轮行参考轨迹.csv` : `${prefix}-巡检路线.json`
    a.href = url
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  function preset(next: Route) {
    edit(next, 0)
    setMode('add')
    setFit(true)
    compare(false)
  }

  function reorder() {
    const next = optimizeOrder(activePrior, route)
    if (next === route) {
      tell('保留当前顺序。未找到更短且不增加明显转向的点序。')
      return
    }
    const trial = routeReview(next, activePrior, checkPrior)
    if (trial.reason) {
      tell('候选路线未通过检查，保留当前顺序。')
      return
    }
    edit(next, 0)
    setFit(true)
    tell(
      '已保留起点' +
        (closed ? '' : '和终点') +
        '，减少 ' +
        (quality.length - trial.quality.length).toFixed(1) +
        ' m。可撤销。',
    )
  }

  return (
    <div className="patrol">
      <section className="panel patrolMap">
        <div className="row wrap ptHead">
          <b title={basePrior.name}>Go2-W · {basePrior.name}</b>
          <small>{basePrior.resolution} m / 格</small>
          <button
            className="push"
            disabled={running || mapLoading}
            onClick={() => mapInput.current?.click()}
            title="支持 PGM+YAML、单 PGM、PNG/JPG/WEBP+YAML 或 PCD"
          >
            <FolderOpen />
            {mapLoading ? '解析中…' : '导入地图'}
          </button>
          <input
            hidden
            multiple
            ref={mapInput}
            aria-label="导入地图文件"
            type="file"
            accept=".pgm,.png,.jpg,.jpeg,.webp,.pcd,.yaml,.yml"
            onChange={(e) => {
              const list = Array.from(e.target.files ?? [])
              e.target.value = ''
              void handleImportMap(list)
            }}
          />
          {!isDefault && (
            <button disabled={running || mapLoading} onClick={resetDefaultMap}>
              <RotateCcw />
              恢复默认 R2
            </button>
          )}
          {basePrior.hasProjection && (
            <button aria-pressed={layer} onClick={() => toggle(!layer)}>
              {layer ? '隐藏' : '叠加'} OctoMap 投影
            </button>
          )}
          <button onClick={focusPath}>聚焦路线</button>
          <button aria-label="放大" onClick={() => zoom(1.5)}>
            <Plus />
          </button>
          <button aria-label="缩小" onClick={() => zoom(1 / 1.5)}>
            <Minus />
          </button>
          <button aria-label="全图" onClick={() => viewAs(startView)}>
            <Maximize2 />
          </button>
        </div>
        <div
          className="patrolView"
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('Files')) {
              e.preventDefault()
              if (!dragging) setDragging(true)
            }
          }}
          onDragLeave={(e) => {
            if (e.currentTarget === e.target) setDragging(false)
          }}
          onDrop={(e) => {
            e.preventDefault()
            setDragging(false)
            void handleImportMap(Array.from(e.dataTransfer.files))
          }}
        >
          <canvas
            aria-label={basePrior.name + ' 巡检点编辑地图'}
            ref={canvas}
            onWheel={(e) =>
              zoom(e.deltaY < 0 ? 1.22 : 1 / 1.22, e.nativeEvent.offsetX, e.nativeEvent.offsetY)
            }
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId)
              down.current = { x: e.clientX, y: e.clientY, v: view }
            }}
            onPointerMove={(e) => {
              probe(point(e.nativeEvent.offsetX, e.nativeEvent.offsetY))
              const d = down.current
              if (d)
                viewAs({
                  ...d.v,
                  x: d.v.x - (e.clientX - d.x) / factor,
                  y: d.v.y + (e.clientY - d.y) / factor,
                })
            }}
            onPointerCancel={() => {
              down.current = undefined
            }}
            onPointerUp={(e) => {
              const d = down.current
              down.current = undefined
              if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4)
                place(point(e.nativeEvent.offsetX, e.nativeEvent.offsetY))
            }}
          />
          {dragging && (
            <div className="ptDrop">松开以导入地图（PGM+YAML / PNG+YAML / PCD）</div>
          )}
          <div className="ptLegend">
            <span style={{ color: '#66cdff' }}>➤ 轮行方向</span>
            {original && <span style={{ color: '#ffaf67' }}>┄ 原路径</span>}
            {conflict && <span style={{ color: '#ff7288' }}>━ 净空冲突</span>}
            <span style={{ color: '#7199bb' }}>■ 障碍</span>
            <span style={{ color: '#a1b4c7' }}>▧ 未知禁行</span>
            {layer && basePrior.hasProjection && <span style={{ color: '#ffae52' }}>■ 三维占用</span>}
          </div>
          <div className="ptCoords">
            {hover
              ? 'X ' + hover.x.toFixed(2) + '　Y ' + hover.y.toFixed(2) + ' m'
              : '滚轮缩放 · 拖动平移 · 可拖入地图'}
          </div>
        </div>
        <div className="row wrap ptFoot">
          <button
            className={running ? '' : 'primary'}
            disabled={!!broken || !total}
            onClick={() => {
              if (seconds >= duration) seek(0)
              run(!running)
            }}
          >
            {running ? <Pause /> : <Play />}
            {running ? '暂停' : progress && seconds < duration ? '继续预演' : '巡检预演'}
          </button>
          <button
            title="重置进度"
            onClick={() => {
              run(false)
              seek(0)
            }}
          >
            <Square />
          </button>
          <progress value={progress} max={total || 1} />
          <span>
            {running ? (cursor?.speed ?? 0).toFixed(2) + ' m/s · ' : ''}
            {progress.toFixed(1)} / {total.toFixed(1)} m
          </span>
          <select aria-label="预演倍速" value={speed} onChange={(e) => rate(+e.target.value)}>
            {[1, 5, 10, 20, 50].map((n) => (
              <option value={n} key={n}>
                {n}×
              </option>
            ))}
          </select>
        </div>
      </section>
      <section className="panel ptPanel">
        <div className="row">
          <RouteIcon />
          <h2>地图巡检</h2>
          <span className="push pillTag blue">仅预演 · 无底盘输出</span>
        </div>
        <div className="ptSummary">
          <div>
            <small>巡检点</small>
            <b>{Math.max(0, sites.length - 1)}</b>
          </div>
          <div>
            <small>规划距离</small>
            <b>{broken ? '未连通' : total.toFixed(1) + ' m'}</b>
          </div>
          <div>
            <small>当前状态</small>
            <b>
              {running
                ? '前往 ' + (cursor?.to || '起点')
                : progress && seconds >= duration
                  ? '已完成'
                  : progress
                    ? '暂停'
                    : broken
                      ? '需调整'
                      : '待预演'}
            </b>
          </div>
        </div>
        <section className="wheelBox" aria-label="轮行巡检策略">
          <div className="wheelTop">
            <b>轮行优先</b>
            <span>{closed ? '闭环返回' : '单向通过'} · 随路径转向</span>
          </div>
          {isDefault && (
            <div className="wheelChoices">
              <button
                className={isPreset(corridor) ? 'primary' : ''}
                aria-pressed={isPreset(corridor)}
                disabled={running}
                onClick={() => preset(corridor)}
              >
                西廊直巡
              </button>
              <button
                className={isPreset(bend) ? 'primary' : ''}
                aria-pressed={isPreset(bend)}
                disabled={running}
                onClick={() => preset(bend)}
              >
                北廊缓弯
              </button>
              <button
                className={isPreset(ring) ? 'primary' : ''}
                aria-pressed={isPreset(ring)}
                disabled={running}
                onClick={() => preset(ring)}
              >
                大环线对照
              </button>
            </div>
          )}
          <div className="wheelTop">
            {basePrior.hasProjection ? (
              <label>
                <input
                  type="checkbox"
                  checked={!!route.projected}
                  disabled={running}
                  onChange={(e) => edit({ ...route, projected: e.target.checked })}
                />{' '}
                纳入三维投影
              </label>
            ) : (
              <small>二维栅格净空检查</small>
            )}
            <label>
              <input type="checkbox" checked={original} onChange={(e) => compare(e.target.checked)} />{' '}
              对照原路径
            </label>
          </div>
          {!broken && total > 0 && (
            <div className="wheelStats">
              <span title="相邻线段方向变化超过 30° 的顶点数，不等同于实际抬腿次数">
                折角 &gt;30°
                <b>
                  {before.turns} → {quality.turns}
                </b>
              </span>
              <span>
                最小转弯半径<b>{quality.peak < 0.001 ? '直线' : (1 / quality.peak).toFixed(2) + ' m'}</b>
              </span>
              <span>
                预计用时
                <b>
                  {reason
                    ? '仅对照'
                    : Math.floor(duration / 60) +
                      ' 分 ' +
                      String(Math.floor(duration % 60)).padStart(2, '0') +
                      ' 秒'}
                </b>
              </span>
            </div>
          )}
          <div className="wheelTop">
            <button disabled={running || sites.length < 4 || !!broken} onClick={reorder}>
              优化点序
            </button>
            <button disabled={running || !previous} onClick={() => previous && preset(previous)}>
              撤销
            </button>
            <button
              disabled={!!reason}
              title={reason || '导出带切线航向和预演速度的轨迹'}
              onClick={() => download(true)}
            >
              轨迹 CSV
            </button>
          </div>
          {!reason && total > 0 && (
            <small className="ptPass">
              {basePrior.hasProjection && route.projected
                ? '二维与三维投影净空通过 · 单点不停车'
                : '二维栅格净空通过 · 单点不停车'}
            </small>
          )}
          {reason && !broken && sites.length > 1 && (
            <div role="alert" className="ptAlert">
              {conflict
                ? basePrior.hasProjection
                  ? '红色段与三维投影净空冲突，仅供对照。'
                  : '红色段净空不足，请调整点位。'
                : quality.reversals
                  ? '路线有折返，可优化点序或取消返回起点。'
                  : quality.peak > 1.25
                    ? '转弯半径小于 0.8 m，请移开相邻点或增大转弯空间。'
                    : reason + '，请检查点位和图层。'}
              {(conflict || quality.worst) && (
                <button
                  onClick={() => {
                    const q = conflict?.p ?? quality.worst
                    viewAs({ ...q, z: 9 })
                  }}
                >
                  查看位置
                </button>
              )}
            </div>
          )}
        </section>
        <div className="row wrap">
          <button
            className={mode === 'start' ? 'primary' : ''}
            disabled={running}
            onClick={() => setMode('start')}
          >
            <LocateFixed />
            设置起点
          </button>
          <button
            className={mode === 'add' ? 'primary' : ''}
            disabled={running}
            onClick={() => setMode('add')}
          >
            <MapPin />
            加巡检点
          </button>
        </div>
        <small>
          {mode === 'start'
            ? '点击空闲区设置初始位置，再填写航向。'
            : mode === 'move'
              ? '点击地图移动选中点。'
              : '点击浅色空闲区加点，点击编号可编辑。'}
        </small>
        <div className="row wrap">
          <b>定位</b>
          <small>{loc}</small>
          <button className="push" disabled={running || !sites.length} onClick={() => locate(true)}>
            自检
          </button>
          <button
            disabled={running || !sites.length || !feed?.conn.connected || !feed.isEnabled('xt')}
            onClick={() => locate(false)}
          >
            雷达匹配
          </button>
        </div>
        <div className="row wrap">
          <label>
            <input
              type="checkbox"
              checked={closed}
              disabled={running}
              onChange={(e) => edit({ ...route, closed: e.target.checked })}
            />{' '}
            返回起点
          </label>
          <label className="push">
            中心净空{' '}
            <select
              disabled={running}
              value={margin}
              onChange={(e) => edit({ ...route, margin: +e.target.value })}
            >
              {[0.3, 0.35, 0.4, 0.45, 0.5, 0.6].map((n) => (
                <option key={n} value={n}>
                  {n.toFixed(2)} m
                </option>
              ))}
            </select>
          </label>
        </div>
        {broken && (
          <div role="alert" className="ptAlert">
            前往{sites[broken.to].name}的路线中断，{broken.error}。请调整点位。
          </div>
        )}
        {msg && (
          <div className="ptMsg" role="status">
            {msg}
          </div>
        )}
        <div className="ptSites">
          {sites.map((s, i) => (
            <div className={'ptSite ' + (selected === i ? 'selected' : '')} key={i}>
              <button className="ptPick" onClick={() => select(i)}>
                <b>{i || '起'}</b>
                <span>
                  {s.name}
                  <small>
                    {s.x.toFixed(2)}, {s.y.toFixed(2)} m · {s.yaw}°
                  </small>
                </span>
              </button>
              {i > 0 && (
                <>
                  <button title="上移" disabled={running || i === 1} onClick={() => swap(i, i - 1)}>
                    <ArrowUp />
                  </button>
                  <button
                    title="下移"
                    disabled={running || i === sites.length - 1}
                    onClick={() => swap(i, i + 1)}
                  >
                    <ArrowDown />
                  </button>
                  <button
                    title="删除"
                    disabled={running}
                    onClick={() => edit({ ...route, sites: sites.filter((_, n) => n !== i) }, i - 1)}
                  >
                    <Trash2 />
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
        {chosen && (
          <div className="row ptEdit">
            <label>
              点位名称
              <input
                aria-label="点位名称"
                disabled={running}
                maxLength={32}
                value={chosen.name}
                onChange={(e) => change(selected, { name: e.target.value })}
              />
            </label>
            <label>
              航向 °
              <input
                key={selected + '-' + chosen.yaw}
                type="number"
                disabled={running}
                min={-180}
                max={180}
                defaultValue={chosen.yaw}
                onBlur={(e) => {
                  const n = Number(e.target.value)
                  if (Number.isFinite(n) && Math.abs(n) <= 180 && n !== chosen.yaw)
                    change(selected, { yaw: n })
                  else e.target.value = String(chosen.yaw)
                }}
              />
            </label>
            <button
              disabled={running}
              onClick={() => {
                setMode('move')
                viewAs({ ...view, x: chosen.x, y: chosen.y, z: Math.max(4, view.z) })
              }}
            >
              移动点位
            </button>
          </div>
        )}
        <div className="row">
          <button
            disabled={running}
            onClick={() => {
              edit({ ...route, sites: [] }, 0)
              setMode('start')
            }}
          >
            清空
          </button>
          <button disabled={running} className="push" onClick={() => input.current?.click()}>
            <Upload />
            导入
          </button>
          <input
            hidden
            ref={input}
            type="file"
            accept=".json"
            onChange={async (e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f)
                try {
                  if (f.size > 65536) throw Error('文件太大')
                  preset(parseRoute(JSON.parse(await f.text()), activePrior))
                } catch {
                  tell('导入失败，请使用同一地图的路线 JSON。')
                }
            }}
          />
          <button onClick={() => download()} disabled={!sites.length}>
            <Download />
            点位 JSON
          </button>
        </div>
        <small>
          点位航向供观测参考，预演按路径切线连续通过。速度上限 0.20
          m/s。仅做静态地图检查，未验证实机和动态障碍。
        </small>
      </section>
    </div>
  )
}
