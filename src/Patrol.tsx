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
  Navigation,
  SkipForward,
  OctagonX,
  Move,
  Crosshair,
  Compass,
  ScanSearch,
  Gamepad2,
  Power,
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

type PatrolLocalization = {
  status?: 'idle' | 'locked' | 'odom_only'
  method?: string
  fitness?: number
  rmse_m?: number
  corrections?: number
  roll_deg?: number
  pitch_deg?: number
  yaw_deg?: number
}

type PatrolLive = {
  state?: string
  map_id?: string
  map_name?: string
  nav?: boolean
  enable_motion?: boolean
  pose?: [number, number, number]
  trail?: [number, number][]
  nav_path?: [number, number][]
  nav_path_length_m?: number
  current_idx?: number
  total_waypoints?: number
  current_name?: string
  completed_indices?: number[]
  lap?: number
  distance_remaining_m?: number | null
  cmd_vel?: [number, number]
  filters?: Record<string, [string, string]>
  odom_source?: string
  localization?: PatrolLocalization
  aligned_scan?: [number, number][]
  motion_status?: { mode?: string; armed?: boolean; estop?: boolean; vx?: number; wz?: number; gait?: number; sport_mode?: number; reason?: string }
  message?: string
}

type LocAnchor = {
  mapPose: [number, number, number]
  odomPose: [number, number, number]
}

const ring3d: Route = { ...ring, projected: true }

const PATROL_STATE_TEXT: Record<string, string> = {
  starting: '正在加载底图…',
  running: '自动巡检中',
  dwelling: '站点停留观测',
  paused: '已暂停',
  completed: '巡检已完成',
  stopped: '已停止',
  estop: '急停锁定',
}

function wrapDeg(deg: number) {
  return ((((deg + 540) % 360) + 360) % 360) - 180
}

export function bytesToBase64(out: Uint8Array) {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < out.length; i += chunk) {
    bin += String.fromCharCode(...out.subarray(i, i + chunk))
  }
  return btoa(bin)
}

function encodeCustomMap(p: Prior) {
  const header = new TextEncoder().encode(`P5\n${p.width} ${p.height}\n255\n`)
  const out = new Uint8Array(header.length + p.grid.length)
  out.set(header, 0)
  out.set(p.grid, header.length)
  const yamlText = `image: map.pgm\nmode: trinary\nresolution: ${p.resolution}\norigin: [${p.ox}, ${p.oy}, ${p.yaw}]\nnegate: 0\noccupied_thresh: 0.65\nfree_thresh: 0.196\n`
  let priorPcdBase64: string | undefined
  if (p.priorPoints && p.priorPoints.length >= 300) {
    const nPts = Math.floor(p.priorPoints.length / 3)
    const pcdHdr = new TextEncoder().encode(
      `# .PCD v0.7\nVERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\nWIDTH ${nPts}\nHEIGHT 1\nVIEWPOINT 0 0 0 1 0 0 0\nPOINTS ${nPts}\nDATA binary\n`,
    )
    const body = new Uint8Array(pcdHdr.length + nPts * 12)
    body.set(pcdHdr, 0)
    body.set(new Uint8Array(p.priorPoints.buffer, p.priorPoints.byteOffset, nPts * 12), pcdHdr.length)
    priorPcdBase64 = bytesToBase64(body)
  }
  return { id: p.id, pgmBase64: bytesToBase64(out), yamlText, priorPcdBase64 }
}

async function fetchJsonSafe(url: string, init?: RequestInit): Promise<any> {
  const res = await fetch(url, init)
  const ct = res.headers.get('content-type') || ''
  const raw = await res.text()
  let data: any = null
  if (ct.includes('json') || raw.trimStart().startsWith('{') || raw.trimStart().startsWith('[')) {
    try {
      data = JSON.parse(raw)
    } catch {
      data = null
    }
  }
  if (!data || typeof data !== 'object') {
    const snippet = raw.replace(/\s+/g, ' ').slice(0, 60)
    if (res.status === 404) {
      throw new Error('本地服务接口未就绪（HTTP 404），请确认已重启最新桌面服务。')
    }
    throw new Error(`服务返回非 JSON（HTTP ${res.status}）${snippet ? '：' + snippet : ''}`)
  }
  if (!res.ok && data.ok !== false) {
    return { ...data, ok: false, error: data.error || `请求失败（HTTP ${res.status}）` }
  }
  return data
}

export function Patrol({
  customMap, setCustomMap,
  feed,
  teleopOpen,
  onToggleTeleop,
  sensorOpen,
  onToggleSensor,
}: {
  customMap?: Prior
  setCustomMap: (map?: Prior) => void
  feed?: Feed
  teleopOpen?: boolean
  onToggleTeleop?: () => void
  sensorOpen?: boolean
  onToggleSensor?: () => void
}) {
  const [mapLoading, setMapLoading] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [route, save] = useState<Route>(() => customMap
    ? loadSavedForMap(customMap, {sites:[],closed:false,margin:0.45,projected:false})
    : initial(MAP_ID, corridor))
  const [selected, select] = useState(0)
  const [mode, setMode] = useState<'start' | 'add' | 'move' | 'pan'>(route.sites.length ? 'add' : 'start')
  const isDefault = !customMap
  const basePrior = customMap ?? getPrior(false)
  const activePrior = customMap ?? getPrior(route.projected)
  const checkPrior = customMap ?? getPrior(!!route.projected)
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
  const [loopPatrol, setLoopPatrol] = useState(false)
  const [dwellS, setDwellS] = useState(2)
  const [dryRun, setDryRun] = useState(false)
  const [autoLocalize, setAutoLocalize] = useState(true)
  const [liveStatus, setLiveStatus] = useState<{ running: boolean; kind: string; phase: string; patrol: PatrolLive } | null>(null)
  const [liveBusy, setLiveBusy] = useState(false)
  const [locBusy, setLocBusy] = useState(false)
  const [liveErr, setLiveErr] = useState('')
  const [locAnchor, setLocAnchor] = useState<LocAnchor>()
  const [lastAttitude, setLastAttitude] = useState<{ roll_deg: number; pitch_deg: number; yaw_deg: number }>()
  const [yawDraft, setYawDraft] = useState('0')
  const canvas = useRef<HTMLCanvasElement>(null),
    input = useRef<HTMLInputElement>(null),
    mapInput = useRef<HTMLInputElement>(null)
  const down = useRef<{ x: number; y: number; v: View }>()
  const viewRef = useRef<View>(startView)
  const sizeRef = useRef<[number, number]>([0, 0])
  const startViewRef = useRef<View>(startView)
  const mapBoundsRef = useRef(mapBounds)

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
    tightTurn,
    canExecute,
    execReason,
    conflict,
    interrupted: broken,
  } = useMemo(() => routeReview(route, activePrior, checkPrior), [route, activePrior, checkPrior])

  const connected = !!feed?.conn.connected
  const patrolActive = !!(connected && liveStatus?.running && liveStatus.kind === 'patrol')
  const lockedUi = running || patrolActive
  const livePatrol: PatrolLive | undefined = patrolActive ? liveStatus?.patrol : undefined
  const liveState = livePatrol?.state ?? ''
  const liveDoneSet = useMemo(() => new Set(livePatrol?.completed_indices ?? []), [livePatrol?.completed_indices])

  // 实时读取机身姿态（优先 telemetry，其次定位回传与 ekfOdom）
  const liveAtt = useMemo(() => {
    const tel = feed?.link.telemetry
    if (connected && tel && (tel.roll != null || tel.pitch != null || tel.yaw != null)) {
      return {
        roll_deg: typeof tel.roll === 'number' && Number.isFinite(tel.roll) ? tel.roll : 0,
        pitch_deg: typeof tel.pitch === 'number' && Number.isFinite(tel.pitch) ? tel.pitch : 0,
        yaw_deg:
          typeof tel.yaw === 'number' && Number.isFinite(tel.yaw)
            ? wrapDeg(tel.yaw)
            : feed?.ekfOdom
              ? wrapDeg((feed.ekfOdom.yaw * 180) / Math.PI)
              : 0,
        source: '机身姿态',
      }
    }
    if (livePatrol?.localization) {
      return {
        roll_deg: livePatrol.localization.roll_deg ?? 0,
        pitch_deg: livePatrol.localization.pitch_deg ?? 0,
        yaw_deg: livePatrol.localization.yaw_deg ?? 0,
        source: 'FAST-LIO',
      }
    }
    if (lastAttitude) {
      return { ...lastAttitude, source: '最近校位' }
    }
    if (connected && feed?.ekfOdom) {
      return {
        roll_deg: 0,
        pitch_deg: 0,
        yaw_deg: wrapDeg((feed.ekfOdom.yaw * 180) / Math.PI),
        source: 'EKF 航向',
      }
    }
    return undefined
  }, [connected, feed?.link.telemetry, feed?.ekfOdom, livePatrol?.localization, lastAttitude])

  // 未启动巡检前，若已完成一次自动定位锁定，则按 FAST-LIO/EKF 增量实时投影狗的当前位置
  const previewRobotPose = useMemo<[number, number, number] | undefined>(() => {
    if (patrolActive && livePatrol?.pose) return livePatrol.pose
    if (!connected || !locAnchor || !feed?.rawEkfOdom) return undefined
    const [mx, my, myawDeg] = locAnchor.mapPose
    const [ox0, oy0, oyaw0Deg] = locAnchor.odomPose
    const dx = feed.rawEkfOdom.x - ox0
    const dy = feed.rawEkfOdom.y - oy0
    const oYawCurDeg = (feed.rawEkfOdom.yaw * 180) / Math.PI
    const dRelRad = ((myawDeg - oyaw0Deg) * Math.PI) / 180
    const cs = Math.cos(dRelRad)
    const sn = Math.sin(dRelRad)
    return [mx + cs * dx - sn * dy, my + sn * dx + cs * dy, wrapDeg(oYawCurDeg + (myawDeg - oyaw0Deg))]
  }, [patrolActive, livePatrol?.pose, connected, locAnchor, feed?.rawEkfOdom?.x, feed?.rawEkfOdom?.y, feed?.rawEkfOdom?.yaw])

  useEffect(() => {
    if (chosen) setYawDraft(String(chosen.yaw))
  }, [selected, chosen?.yaw])

  useEffect(() => {
    if (!connected) {
      setLiveStatus(null)
      setLocAnchor(undefined)
      return
    }
    let alive = true
    const pull = async () => {
      try {
        const data = await fetchJsonSafe('/api/patrol/status', { cache: 'no-store' })
        if (!alive) return
        if (data?.ok) {
          setLiveStatus({
            running: !!data.running,
            kind: String(data.kind || ''),
            phase: String(data.phase || ''),
            patrol: (data.patrol || {}) as PatrolLive,
          })
          setLiveErr('')
        }
      } catch (e) {
        if (!alive) return
        setLiveErr(e instanceof Error ? e.message : '状态轮询失败')
      }
    }
    void pull()
    const timer = setInterval(pull, 1000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [connected])

  async function sendPatrol(action: string, extra: Record<string, unknown> = {}) {
    if (!connected || liveBusy) return
    setLiveBusy(true)
    setLiveErr('')
    try {
      const payload: Record<string, unknown> = { action, ...extra }
      const data = await fetchJsonSafe('/api/patrol', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!data?.ok) {
        setLiveErr(String(data?.error || '操作失败'))
        tell(String(data?.error || '操作失败'))
      } else {
        setLiveStatus({
          running: !!data.running,
          kind: String(data.kind || ''),
          phase: String(data.phase || ''),
          patrol: (data.patrol || {}) as PatrolLive,
        })
        if (action === 'start') tell(dryRun ? '已启动底图干跑巡检校验（零底盘输出）' : '已启动实机底图自动巡检')
        else if (action === 'pause') tell('已暂停巡检并归零速度')
        else if (action === 'resume') tell('已继续自动巡检')
        else if (action === 'skip') tell('已跳过当前航点，前往下一点')
        else if (action === 'stop') tell('已停止巡检任务')
        else if (action === 'estop') tell('急停已锁定，已禁止底盘输出')
        else if (action === 'clear_estop') tell('已解除急停锁定')
      }
    } catch (e) {
      const text = e instanceof Error ? e.message : '网络异常'
      setLiveErr(text)
      tell(text)
    } finally {
      setLiveBusy(false)
    }
  }

  function startLivePatrol() {
    if (!connected || sites.length < 2) {
      tell('请先在底图上至少设置起点和 1 个巡检点')
      return
    }
    if (!canExecute) {
      tell('当前路线不可执行：' + (execReason || '请调整点位'))
      return
    }
    // 启动实机巡检前先停止并归零离线预演，避免状态串台
    run(false)
    seek(0)
    const startSite = sites[0]
    const wps = sites.slice(1).map((s) => ({ x: s.x, y: s.y, yaw: s.yaw, name: s.name }))
    void sendPatrol('start', {
      mapId: basePrior.id,
      mapName: basePrior.name,
      startPose: [startSite.x, startSite.y, startSite.yaw],
      waypoints: wps,
      closed,
      loop: loopPatrol,
      dwellS,
      enableMotion: !dryRun,
      autoLocalize,
      customMap: isDefault ? undefined : encodeCustomMap(basePrior),
    })
  }

  async function runServerLocalize(modeArg: 'local' | 'global') {
    if (!connected || locBusy) return
    const effectiveMode: 'local' | 'global' = modeArg === 'local' && !sites.length ? 'global' : modeArg
    setLocBusy(true)
    setLiveErr('')
    tell(effectiveMode === 'global' ? '正在执行全图 FAST-LIO 自动定位搜索…' : '正在执行全 360° 扫描匹配与 Open3D ICP 精校位…')
    try {
      const data = await fetchJsonSafe('/api/patrol/localize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mapId: basePrior.id,
          mode: effectiveMode,
          seed: sites.length ? [sites[0].x, sites[0].y, sites[0].yaw] : undefined,
          customMap: isDefault ? undefined : encodeCustomMap(basePrior),
        }),
      })
      if (!data?.ok) {
        const errText = String(data?.error || data?.message || '自动定位失败')
        setLiveErr(errText)
        tell(errText)
        status('自动定位失败')
        return
      }
      if (data.imu_attitude) {
        setLastAttitude({
          roll_deg: Number(data.imu_attitude.roll_deg || 0),
          pitch_deg: Number(data.imu_attitude.pitch_deg || 0),
          yaw_deg: Number(data.imu_attitude.odom_yaw_deg ?? data.imu_attitude.yaw_deg ?? 0),
        })
      }
      if (Array.isArray(data.aligned_scan)) {
        plot(data.aligned_scan.map(([px, py]: [number, number]) => ({ x: px, y: py })))
      }
      const [px, py, pyaw] = data.pose as [number, number, number]
      if (data.accepted) {
        if (!sites.length) {
          edit({ ...route, sites: [{ x: px, y: py, yaw: Math.round(pyaw), name: '起点' }] }, 0)
        } else if (!patrolActive) {
          edit(
            {
              ...route,
              sites: sites.map((s, idx) => (idx === 0 ? { ...s, x: px, y: py, yaw: Math.round(pyaw) } : s)),
            },
            0,
          )
        }
        if (Array.isArray(data.odom_pose) && data.odom_pose.length === 3) {
          setLocAnchor({
            mapPose: [px, py, pyaw],
            odomPose: [Number(data.odom_pose[0]), Number(data.odom_pose[1]), Number(data.odom_pose[2])],
          })
        }
        status(`FAST-LIO 已锁定 · ICP=${Number(data.icp_fitness || 0).toFixed(2)}`)
        viewAs({ x: px, y: py, z: Math.max(5, viewRef.current.z) })
      } else {
        status(`置信度偏低 · CSM=${Number(data.csm_score || 0).toFixed(2)}`)
      }
      tell(String(data.message || '定位完成'))
    } catch (e) {
      const errText = e instanceof Error ? e.message : '自动定位请求异常'
      setLiveErr(errText)
      tell(errText)
    } finally {
      setLocBusy(false)
    }
  }

  function syncBodyYaw() {
    if (!chosen || !liveAtt || lockedUi) return
    const nextYaw = Math.round(wrapDeg(liveAtt.yaw_deg))
    change(selected, { yaw: nextYaw })
    tell(`已同步机身航向 ${nextYaw}° 到「${chosen.name}」`)
  }

  function focusRobot() {
    const p = previewRobotPose ?? (sites[0] ? [sites[0].x, sites[0].y, sites[0].yaw] : undefined)
    if (!p) {
      viewAs(startView)
      return
    }
    viewAs({ x: p[0], y: p[1], z: Math.max(6, view.z) })
  }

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
  viewRef.current = view
  sizeRef.current = [w, h]
  startViewRef.current = startView
  mapBoundsRef.current = mapBounds

  // Mac 触控板原生手势：双指平滑二维平移、双指捏合缩放、鼠标离散滚轮缩放
  useEffect(() => {
    const el = canvas.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const [cw, ch] = sizeRef.current
      if (!cw || !ch) return
      const v = viewRef.current
      const mb = mapBoundsRef.current
      const curFactor =
        Math.min(
          Math.max(40, cw - 40) / Math.max(0.5, mb.spanX),
          Math.max(40, ch - 48) / Math.max(0.5, mb.spanY),
        ) * v.z
      if (e.ctrlKey) {
        const by = Math.exp(-e.deltaY * 0.01)
        const at = { x: v.x + (e.offsetX - cw / 2) / curFactor, y: v.y - (e.offsetY - ch / 2) / curFactor }
        const z = Math.max(0.85, Math.min(30, v.z * by))
        viewAs({ x: at.x + ((v.x - at.x) * v.z) / z, y: at.y + ((v.y - at.y) * v.z) / z, z })
        return
      }
      const isMouseWheel = e.deltaMode !== 0 || (Math.abs(e.deltaY) >= 40 && Math.abs(e.deltaX) === 0 && !e.shiftKey)
      if (isMouseWheel) {
        const by = e.deltaY < 0 ? 1.18 : 1 / 1.18
        const at = { x: v.x + (e.offsetX - cw / 2) / curFactor, y: v.y - (e.offsetY - ch / 2) / curFactor }
        const z = Math.max(0.85, Math.min(30, v.z * by))
        viewAs({ x: at.x + ((v.x - at.x) * v.z) / z, y: at.y + ((v.y - at.y) * v.z) / z, z })
        return
      }
      viewAs({ x: v.x + e.deltaX / curFactor, y: v.y - e.deltaY / curFactor, z: v.z })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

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
    if (lockedUi || mode === 'pan') return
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
    if (!sim) {
      change(0, r.pose)
      if (patrolActive) {
        void sendPatrol('reseed', { pose: [r.pose.x, r.pose.y, r.pose.yaw] })
      }
    }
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
    // 叠加最近一次机载定位点云（若有）
    const activeScanMarks = livePatrol?.aligned_scan?.length
      ? livePatrol.aligned_scan.map(([mx, my]) => ({ x: mx, y: my }))
      : marks
    ctx.fillStyle = '#f75285'
    for (const q of activeScanMarks) ctx.fillRect(x(q.x) - 1.5, y(q.y) - 1.5, 3, 3)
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
    // 叠加真机实时全局规划路径与已走轨迹
    if (livePatrol?.nav_path && livePatrol.nav_path.length > 1) {
      ctx.save()
      ctx.setLineDash([7, 5])
      ctx.strokeStyle = '#38f8ff'
      ctx.lineWidth = 2.6
      ctx.beginPath()
      for (const [nx, ny] of livePatrol.nav_path) ctx.lineTo(x(nx), y(ny))
      ctx.stroke()
      ctx.restore()
    }
    if (livePatrol?.trail && livePatrol.trail.length > 1) {
      ctx.save()
      ctx.strokeStyle = '#22f295'
      ctx.lineWidth = 3.2
      ctx.beginPath()
      for (const [tx, ty] of livePatrol.trail) ctx.lineTo(x(tx), y(ty))
      ctx.stroke()
      ctx.restore()
    }
    sites.forEach((q, i) => {
      const a = x(q.x),
        b = y(q.y)
      const wpIdx = i - 1
      const isDone = patrolActive && wpIdx >= 0 && liveDoneSet.has(wpIdx)
      const isCurrent = patrolActive && wpIdx >= 0 && livePatrol?.current_idx === wpIdx && (liveState === 'running' || liveState === 'dwelling')
      if (isCurrent) {
        ctx.beginPath()
        ctx.arc(a, b, 20, 0, Math.PI * 2)
        ctx.strokeStyle = '#38f8ff'
        ctx.lineWidth = 2.5
        ctx.stroke()
      }
      ctx.beginPath()
      ctx.arc(a, b, i === selected ? 14 : 11, 0, Math.PI * 2)
      ctx.fillStyle = isDone
        ? '#00a86b'
        : activePrior.issue(q, margin) || broken?.to === i
          ? '#b92f4c'
          : i
            ? '#176add'
            : '#00866a'
      ctx.fill()
      ctx.strokeStyle = i === selected ? '#ffd568' : isCurrent ? '#38f8ff' : '#fff'
      ctx.lineWidth = i === selected || isCurrent ? 3 : 1.5
      ctx.stroke()
      ctx.fillStyle = '#fff'
      ctx.font = 'bold 12px sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText(isDone ? '✓' : i ? String(i) : '起', a, b + 4)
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
    const robotArrowPose = livePatrol?.pose ?? previewRobotPose
    if (robotArrowPose) {
      const [rx, ry, ryaw] = robotArrowPose
      ctx.save()
      ctx.translate(x(rx), y(ry))
      ctx.rotate((-ryaw * Math.PI) / 180)
      ctx.globalAlpha = livePatrol?.pose ? 1 : 0.78
      ctx.fillStyle = '#22f295'
      ctx.beginPath()
      ctx.moveTo(19, 0)
      ctx.lineTo(-9, -8)
      ctx.lineTo(-5, 0)
      ctx.lineTo(-9, 8)
      ctx.closePath()
      ctx.fill()
      ctx.strokeStyle = '#09241b'
      ctx.lineWidth = 2
      ctx.stroke()
      ctx.restore()
    }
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
  }, [basePrior, activePrior, raster, legs, raw, original, trajectory, view, selected, progress, marks, w, h, margin, broken, cursor, sites, factor, livePatrol, patrolActive, liveDoneSet, liveState, previewRobotPose])

  function download(csv = false) {
    if (csv && (!canExecute || !trajectory.length)) return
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
    if (!trial.canExecute) {
      tell('候选路线未通过执行检查，保留当前顺序。')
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
            disabled={lockedUi || mapLoading}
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
            <button disabled={lockedUi || mapLoading} onClick={resetDefaultMap}>
              <RotateCcw />
              恢复默认 R2
            </button>
          )}
          {basePrior.hasProjection && (
            <button aria-pressed={layer} onClick={() => toggle(!layer)}>
              {layer ? '隐藏' : '叠加'} OctoMap 投影
            </button>
          )}
          <button onClick={focusRobot} title="聚焦到机器狗实时位置或起点">
            <Crosshair />
            定位到狗
          </button>
          <button onClick={focusPath}>聚焦路线</button>
          {onToggleSensor && (
            <button
              className={'teleopBtn ' + (sensorOpen ? 'active' : '')}
              aria-pressed={sensorOpen}
              aria-label="传感器启停"
              onClick={onToggleSensor}
            >
              <Power size={13} />
              传感器
            </button>
          )}
          {onToggleTeleop && (
            <button
              className={'teleopBtn ' + (teleopOpen ? 'active' : '')}
              aria-pressed={teleopOpen}
              onClick={onToggleTeleop}
            >
              <Gamepad2 size={14} />
              手动控制
            </button>
          )}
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
            style={{ cursor: mode === 'pan' ? 'grab' : 'crosshair' }}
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
              if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 10)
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
              : '双指平移 / 捏合缩放 · 单击选点 · 可拖入地图'}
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
          <span
            className={
              'push pillTag ' +
              (!connected
                ? 'blue'
                : liveState === 'estop'
                  ? 'red'
                  : patrolActive
                    ? 'green'
                    : 'blue')
            }
          >
            {!connected
              ? '离线预演'
              : patrolActive
                ? PATROL_STATE_TEXT[liveState] || liveState || '运行中'
                : '已连接 · 就绪'}
          </span>
        </div>
        <section className="patrolLiveBox" aria-label="实机自动巡检控制">
          <div className="wheelTop">
            <b>实机自动巡检</b>
            <span>{connected ? (livePatrol?.enable_motion === false && patrolActive ? '干跑校验中' : 'Nav2 + MPPI 轮行') : '请先连接机器狗'}</span>
          </div>
          <div className="wheelTop patrolOpts">
            <label>
              <input
                type="checkbox"
                checked={loopPatrol}
                disabled={patrolActive}
                onChange={(e) => setLoopPatrol(e.target.checked)}
              />{' '}
              循环巡检
            </label>
            <label>
              停留{' '}
              <select
                disabled={patrolActive}
                value={dwellS}
                onChange={(e) => setDwellS(+e.target.value)}
              >
                {[0, 2, 5, 10].map((s) => (
                  <option key={s} value={s}>
                    {s} s
                  </option>
                ))}
              </select>
            </label>
            <label title="开启后仅运行 Nav2 规划与状态机，不向底盘下发速度">
              <input
                type="checkbox"
                checked={dryRun}
                disabled={patrolActive}
                onChange={(e) => setDryRun(e.target.checked)}
              />{' '}
              干跑校验
            </label>
            <label title="巡检开始与行进期间自动使用 FAST-LIO + Open3D ICP 持续校正底图位姿">
              <input
                type="checkbox"
                checked={autoLocalize}
                disabled={patrolActive}
                onChange={(e) => setAutoLocalize(e.target.checked)}
              />{' '}
              行进中 FAST-LIO 校位
            </label>
          </div>
          {!patrolActive ? (
            <div className="patrolBtns">
              <button
                className="primary grow"
                disabled={!connected || liveBusy || sites.length < 2 || !canExecute}
                onClick={startLivePatrol}
              >
                <Navigation /> {liveBusy ? '正在启动…' : dryRun ? '开始干跑校验' : '开始自动巡检'}
              </button>
              <button
                className="danger"
                disabled={!connected || liveBusy}
                onClick={() => void sendPatrol('estop')}
                title="立即锁定急停并归零速度"
              >
                <OctagonX /> 急停
              </button>
            </div>
          ) : (
            <div className="patrolBtns">
              {liveState === 'estop' ? (
                <button className="primary grow" disabled={liveBusy} onClick={() => void sendPatrol('clear_estop')}>
                  解除急停
                </button>
              ) : liveState === 'paused' || liveState === 'completed' ? (
                <button className="primary grow" disabled={liveBusy} onClick={() => void sendPatrol('resume')}>
                  <Play /> {liveState === 'completed' ? '再来一轮' : '继续巡检'}
                </button>
              ) : (
                <button className="grow" disabled={liveBusy} onClick={() => void sendPatrol('pause')}>
                  <Pause /> 暂停
                </button>
              )}
              <button disabled={liveBusy || liveState === 'estop'} onClick={() => void sendPatrol('skip')}>
                <SkipForward /> 跳过
              </button>
              <button disabled={liveBusy} onClick={() => void sendPatrol('stop')}>
                <Square /> 停止
              </button>
              <button className="danger" disabled={liveBusy} onClick={() => void sendPatrol('estop')}>
                <OctagonX /> 急停
              </button>
            </div>
          )}
          {patrolActive && livePatrol && (
            <div className="patrolTel mono">
              <div>
                进度：{(livePatrol.current_idx ?? 0) + 1}/{livePatrol.total_waypoints ?? 0}（{livePatrol.current_name || '—'}）
                {(livePatrol.lap ?? 1) > 1 ? ` · 第 ${livePatrol.lap} 轮` : ''}
                {livePatrol.distance_remaining_m != null ? ` · 剩 ${livePatrol.distance_remaining_m.toFixed(2)} m` : ''}
              </div>
              <div>
                速度：vx={(livePatrol.cmd_vel?.[0] ?? 0).toFixed(2)} m/s, wz={(livePatrol.cmd_vel?.[1] ?? 0).toFixed(2)} rad/s
                {livePatrol.motion_status?.gait != null ? ` · gait=${livePatrol.motion_status.gait}` : ''}
                {livePatrol.motion_status?.sport_mode != null ? ` · mode=${livePatrol.motion_status.sport_mode}` : ''}
              </div>
              {livePatrol.localization && (
                <div>
                  定位：{livePatrol.localization.status === 'locked' ? 'FAST-LIO ICP 锁定' : livePatrol.localization.status === 'odom_only' ? '航推回退' : '等待校位'}
                  {livePatrol.localization.fitness ? ` · 重合=${livePatrol.localization.fitness.toFixed(2)}` : ''}
                  {livePatrol.localization.rmse_m ? ` · RMSE=${livePatrol.localization.rmse_m.toFixed(2)}m` : ''}
                  {livePatrol.localization.corrections ? ` · 校=${livePatrol.localization.corrections}次` : ''}
                </div>
              )}
              {livePatrol.localization && (
                <div>
                  姿态：Roll {(livePatrol.localization.roll_deg ?? 0).toFixed(1)}° · Pitch {(livePatrol.localization.pitch_deg ?? 0).toFixed(1)}° · Yaw {(livePatrol.localization.yaw_deg ?? 0).toFixed(1)}°
                </div>
              )}
              <div>{livePatrol.message || liveStatus?.phase}</div>
            </div>
          )}
          {!patrolActive && connected && !canExecute && sites.length >= 2 && (
            <small className="ptWarn">不可启动：{execReason || '请调整点位'}</small>
          )}
          {liveErr && (
            <div role="alert" className="ptAlert">
              {liveErr}
            </div>
          )}
        </section>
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
              {patrolActive
                ? liveState === 'running'
                  ? `巡检中 ${(livePatrol?.current_idx ?? 0) + 1}/${livePatrol?.total_waypoints ?? 0}`
                  : PATROL_STATE_TEXT[liveState] || '运行中'
                : running
                  ? '预演中 · 点 ' + (cursor?.to || '起')
                  : progress && seconds >= duration
                    ? '预演完成'
                    : progress
                      ? '预演暂停'
                      : broken || (!canExecute && sites.length >= 2)
                        ? '需调整'
                        : sites.length >= 2
                          ? '就绪可启航'
                          : '待设点位'}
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
                disabled={lockedUi}
                onClick={() => preset(corridor)}
              >
                西廊直巡
              </button>
              <button
                className={isPreset(bend) ? 'primary' : ''}
                aria-pressed={isPreset(bend)}
                disabled={lockedUi}
                onClick={() => preset(bend)}
              >
                北廊缓弯
              </button>
              <button
                className={isPreset(ring3d) ? 'primary' : ''}
                aria-pressed={isPreset(ring3d)}
                disabled={lockedUi}
                onClick={() => preset(ring3d)}
              >
                大环线巡检
              </button>
            </div>
          )}
          <div className="wheelTop">
            {basePrior.hasProjection ? (
              <label>
                <input
                  type="checkbox"
                  checked={!!route.projected}
                  disabled={lockedUi}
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
                  {!canExecute
                    ? '不可执行'
                    : Math.floor(duration / 60) +
                      ' 分 ' +
                      String(Math.floor(duration % 60)).padStart(2, '0') +
                      ' 秒'}
                </b>
              </span>
            </div>
          )}
          <div className="wheelTop">
            <button
              disabled={lockedUi || sites.length < 4 || !!broken}
              title={
                sites.length < 4
                  ? '至少需要起点 + 3 个巡检点才可优化中间点顺序'
                  : broken
                    ? '请先修复未连通段'
                    : '保持起点（和单向终点），自动缩短总里程'
              }
              onClick={reorder}
            >
              优化点序
            </button>
            <button disabled={lockedUi || !previous} onClick={() => previous && preset(previous)}>
              撤销
            </button>
            <button
              disabled={!canExecute || !trajectory.length}
              title={!canExecute ? execReason || '当前路线不可导出' : '导出带切线航向和预演速度的轨迹'}
              onClick={() => download(true)}
            >
              轨迹 CSV
            </button>
          </div>
          {!reason && total > 0 && (
            <small className="ptPass">
              {basePrior.hasProjection && route.projected
                ? '二维与三维投影净空通过 · 可执行自动巡检'
                : '二维栅格净空通过 · 可执行自动巡检'}
            </small>
          )}
          {tightTurn && canExecute && (
            <small className="ptWarn">
              含窄门低速拐弯（最小半径 {(1 / quality.peak).toFixed(2)} m），巡检将自动降速通过，允许启动。
            </small>
          )}
          {reason && !broken && sites.length > 1 && !(tightTurn && canExecute) && (
            <div role="alert" className="ptAlert">
              {conflict
                ? basePrior.hasProjection
                  ? '红色段与三维投影净空冲突。'
                  : '红色段净空不足，请调整点位。'
                : quality.reversals
                  ? '路线有折返，可优化点序或取消返回起点。'
                  : quality.peak > 3.8
                    ? '转弯过急（半径小于 0.26 m），请移开相邻点。'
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
              {conflict && margin > 0.22 && (
                <button onClick={() => edit({ ...route, margin: 0.22 }, selected)}>
                  切至穿门 0.22 m
                </button>
              )}
            </div>
          )}
        </section>
        <div className="patrolModeRow">
          <button
            className={mode === 'start' ? 'primary' : ''}
            disabled={lockedUi}
            onClick={() => setMode('start')}
          >
            <LocateFixed />
            设置起点
          </button>
          <button
            className={mode === 'add' ? 'primary' : ''}
            disabled={lockedUi}
            onClick={() => setMode('add')}
          >
            <MapPin />
            加巡检点
          </button>
          <button
            className={mode === 'pan' ? 'primary' : ''}
            onClick={() => setMode('pan')}
          >
            <Move />
            拖动平移
          </button>
        </div>
        <small>
          {mode === 'start'
            ? '单击空闲区设置初始位置（航向可自动校正或用下方滑块调整）。'
            : mode === 'move'
              ? '单击地图移动当前选中点。'
              : mode === 'pan'
                ? '拖动平移地图，双指捏合缩放；切回加点后继续编辑。'
                : '单击浅色空闲区加点，Mac 可双指滑动平移、捏合缩放。'}
        </small>
        <section className="locBox" aria-label="FAST-LIO 定位与姿态校正">
          <div className="wheelTop">
            <b>FAST-LIO 定位与姿态校正</b>
            <span>{loc}</span>
          </div>
          <div className="locAtt mono">
            {liveAtt
              ? `Roll ${liveAtt.roll_deg.toFixed(1)}° · Pitch ${liveAtt.pitch_deg.toFixed(1)}° · Yaw ${liveAtt.yaw_deg.toFixed(1)}°（${liveAtt.source}）`
              : '未连接或等待姿态数据'}
          </div>
          <div className="locBtns">
            <button
              className="primary"
              disabled={!connected || locBusy}
              title="使用机载 FAST-LIO + 姿态调平 + 全 360° CSM + Open3D ICP 自动校正起点位置与航向"
              onClick={() => void runServerLocalize('local')}
            >
              <LocateFixed /> {locBusy ? '定位中…' : '自动定位校正'}
            </button>
            <button
              disabled={!connected || locBusy}
              title="无需手动指定初值，在整张底图内搜索并锁定当前位姿"
              onClick={() => void runServerLocalize('global')}
            >
              <ScanSearch /> 全图搜索
            </button>
            <button
              disabled={!chosen || !liveAtt || lockedUi}
              title="将机器狗当前航向一键写入当前选中点"
              onClick={syncBodyYaw}
            >
              <Compass /> 同步机身航向
            </button>
            <button
              disabled={running || !sites.length}
              title="离线模拟扫描匹配自检"
              onClick={() => locate(true)}
            >
              离线自检
            </button>
          </div>
        </section>
        <div className="row wrap">
          <label>
            <input
              type="checkbox"
              checked={closed}
              disabled={lockedUi}
              onChange={(e) => edit({ ...route, closed: e.target.checked })}
            />{' '}
            返回起点
          </label>
          <label className="push">
            中心净空{' '}
            <select
              disabled={lockedUi}
              value={margin}
              onChange={(e) => edit({ ...route, margin: +e.target.value })}
            >
              {[0.2, 0.22, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5].map((n) => (
                <option key={n} value={n}>
                  {n === 0.22 ? '0.22 m (穿门)' : n.toFixed(2) + ' m'}
                </option>
              ))}
            </select>
          </label>
        </div>
        {broken && (
          <div role="alert" className="ptAlert">
            前往{sites[broken.to].name}的路线中断，{broken.error}。
            {margin > 0.22 && (
              <button
                style={{ marginLeft: 6 }}
                onClick={() => edit({ ...route, margin: 0.22 }, selected)}
              >
                切至穿门 0.22 m
              </button>
            )}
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
                  <button title="上移" disabled={lockedUi || i === 1} onClick={() => swap(i, i - 1)}>
                    <ArrowUp />
                  </button>
                  <button
                    title="下移"
                    disabled={lockedUi || i === sites.length - 1}
                    onClick={() => swap(i, i + 1)}
                  >
                    <ArrowDown />
                  </button>
                  <button
                    title="删除"
                    disabled={lockedUi}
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
          <div className="ptEditBox">
            <div className="row ptEdit">
              <label>
                点位名称
                <input
                  aria-label="点位名称"
                  disabled={lockedUi}
                  maxLength={32}
                  value={chosen.name}
                  onChange={(e) => change(selected, { name: e.target.value })}
                />
              </label>
              <label style={{ maxWidth: 94 }}>
                航向 °
                <input
                  type="number"
                  disabled={lockedUi}
                  min={-180}
                  max={180}
                  value={yawDraft}
                  onChange={(e) => setYawDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      const n = Number(yawDraft)
                      if (Number.isFinite(n) && Math.abs(n) <= 180) change(selected, { yaw: Math.round(n) })
                      else setYawDraft(String(chosen.yaw))
                    }
                  }}
                  onBlur={() => {
                    const n = Number(yawDraft)
                    if (Number.isFinite(n) && Math.abs(n) <= 180 && Math.round(n) !== chosen.yaw)
                      change(selected, { yaw: Math.round(n) })
                    else setYawDraft(String(chosen.yaw))
                  }}
                />
              </label>
              <button
                disabled={lockedUi}
                onClick={() => {
                  setMode('move')
                  viewAs({ ...view, x: chosen.x, y: chosen.y, z: Math.max(4, view.z) })
                  tell(`请在地图空闲区单击「${chosen.name}」的新位置`)
                }}
              >
                移动点位
              </button>
            </div>
            <div className="ptYawRow">
              <input
                type="range"
                aria-label="点位航向滑块"
                min={-180}
                max={180}
                step={1}
                disabled={lockedUi}
                value={chosen.yaw}
                onChange={(e) => change(selected, { yaw: Number(e.target.value) })}
              />
              {[-90, -15, 15, 90].map((d) => (
                <button
                  key={d}
                  disabled={lockedUi}
                  onClick={() => change(selected, { yaw: Math.round(wrapDeg(chosen.yaw + d)) })}
                >
                  {d > 0 ? '+' + d : d}°
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="row">
          <button
            disabled={lockedUi}
            onClick={() => {
              edit({ ...route, sites: [] }, 0)
              setMode('start')
            }}
          >
            清空
          </button>
          <button disabled={lockedUi} className="push" onClick={() => input.current?.click()}>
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
          实机巡检由机载 FAST-LIO 定位（姿态调平 + Open3D ICP）与 Nav2 MPPI 实时避障执行，默认锁轮式步态（gait=1），上限 0.20 m/s。
        </small>
      </section>
    </div>
  )
}
