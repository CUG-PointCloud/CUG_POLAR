import { useEffect, useState } from 'react'
import { unzlibSync } from 'fflate'
import { BatteryFull, Radio, Thermometer, Gauge, Sun, Moon } from 'lucide-react'
import { Brand } from './Brand'
import { Link } from './link'
import { Body, Imu } from './Instruments'
import { defaults, defaultLayers } from './core'
import { Stage } from './Stage'
import type { Grid2D } from './Map2D'
import type { XY } from './scene'
import { OdomStabilizer, type BodyMotionHint } from './data/odom'
import {
  decodeBinaryMap2D,
  decodeG2WBFrame,
  decodeQuantizedCloud,
  MAP3D_SOURCES,
  mergeMapDelta,
  MSG_CLOUD_NEAR,
  MSG_CLOUD_REG,
  MSG_CLOUD_XT,
  MSG_IMAGE_COLOR,
  MSG_IMAGE_DEPTH,
  MSG_MAP_2D,
  MSG_MAP_DELTA,
  MSG_MAP_RESET,
  MSG_MAP_SNAPSHOT,
  MSG_TELEMETRY_JSON,
} from './data/transport'

const empty = new Float32Array(0)
export const feeds = {
  xt: '/unitree/slam_lidar/points',
  color: '/camera/color/image_raw',
  depth: '/camera/depth/image_raw',
  cloud: '/utlidar/cloud',
  radar: '/utlidar/imu',
  body: '/lf/lowstate',
  sport: '/lf/sportmodestate',
  wheelOdom: '/go2w/odom',
  dogImu: '/dog_imu_raw',
  ekfOdom: '/odometry/filtered',
  reg: '/cloud_registered',
  plannedPath: '/planned_path',
  cmdVel: '/cmd_vel',
}
export const coreFeeds = ['xt', 'color', 'depth', 'cloud', 'radar', 'body', 'sport'] as const
export const coreFeedLabels: Record<(typeof coreFeeds)[number], string> = {
  xt: 'XT-16',
  color: 'RGB',
  depth: '深度',
  cloud: '原厂雷达',
  radar: '雷达IMU',
  body: '低层状态',
  sport: '运动状态',
}
export type OdomSample = {
  x: number
  y: number
  z: number
  yaw: number
  vx: number
  vy: number
  wz: number
  t: number
}
export type ConnectionInfo = {
  bagReplay?: boolean
  mappingAnalysis?: boolean
  mapLibrary?: boolean
  connected: boolean
  connecting: boolean
  profile: 'wired' | 'cug_wireless' | 'custom'
  host: string
  port: number
  user: string
  batchOk: boolean
  hasPasswordless: boolean
  error: string
  lastConnectedAt: number
  engine?: 'cpp_bin' | 'python_sse' | ''
  transportMode?: 'health' | 'mapping'
  videoMode?: 'auto' | 'on' | 'low' | 'off'
  kbps?: number
  cppAvailable?: boolean
  wsClients?: number
  offline?: boolean
  disabled?: string[]
  humbleOnly?: boolean
  missionPlans?: boolean
}
export type ProbeResult = {
  ok: boolean
  profile: string
  host: string
  port: number
  user: string
  pingOk: boolean
  pingMs?: number | null
  sshPortOk: boolean
  sshMs?: number | null
  hasPasswordless: boolean
  networkNote?: string
  error?: string
}
export type DiscoverResult = {
  wireless: { host: string; port: number; verified?: boolean }[]
  message?: string
  hasCugKey?: boolean
}
export type AlgorithmItem = {
  id: string
  category: string
  displayName: string
  description: string
  source: string
  rosTarget: string
  inputs: string[]
  outputs: string[]
  path: string
  workspacePath?: string
  status: 'ready' | 'partial' | 'missing_deps'
  statusText: string
  running: boolean
  canStart: boolean
  hasStopScript?: boolean
  motionControl?: boolean
  safetyLevel?: 'readonly' | 'motion' | string
  recommended?: boolean
  deprecated?: boolean
  paramsFile?: string
  runtimeDetail?: string
  readme: string
}
export type AlgorithmDetail = {
  ok: boolean
  id: string
  path: string
  readme: string
  paramsFile: string
  params: string
  logPath: string
  log: string
}
export type SensorTarget = 'xt16' | 'camera' | 'unitree_slam' | 'wheel_odom' | 'utlidar'
export type SensorAction = 'start' | 'stop' | 'restart'
export type TeleopRunMode = 'normal' | 'high_speed' | 'terrain'
export type TeleopPosture = 'balance_stand' | 'stand_up' | 'stand_down' | 'recovery_stand'
export type TeleopResult = {
  ok: boolean
  label: string
  detail: string
  ts?: number
}
export type TeleopStatus = {
  ok?: boolean
  connected?: boolean
  armed: boolean
  daemonAlive?: boolean
  moving?: boolean
  vx: number
  vy: number
  wz: number
  gait: 0 | 1 | 2
  runMode?: TeleopRunMode
  speedLevel?: -1 | 0 | 1
  continuousGait?: boolean
  gaitType?: number | null
  sportMode?: number | null
  motionForm?: string
  motionName?: string
  lastResult?: TeleopResult | null
  estop?: boolean
  reason?: string
  lastCmdAgeMs?: number | null
  error?: string
}
export type RobotStatus = {
  ok: boolean
  connected?: boolean
  message?: string
  error?: string
  mode: string
  enableMotion: boolean
  estop: boolean
  lastMap: string
  freeGB?: number
  maps?: { name: string; path: string; sizeMB: number }[]
  procs?: Record<string, boolean>
}
type ImageKey = 'color' | 'depth'
function bytesFromBase64(base64: string) {
  const raw = atob(base64)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; ++i) bytes[i] = raw.charCodeAt(i)
  return bytes
}
function xyz(base64: string) {
  return new Float32Array(bytesFromBase64(base64).buffer)
}
type Batch = {
  channels?: string[]
  dogImu?: number[][]
  xt?: string
  color?: string
  depth?: string
  xtCount?: number
  dogImuCount?: number
  wheelOdom?: OdomSample
  wheelOdomCount?: number
  ekfOdom?: OdomSample
  ekfOdomCount?: number
  reg?: string
  regCount?: number
  octoCount?: number
  map3d?: string
  map3dSource?: string
  map2d?: { w: number; h: number; res: number; ox: number; oy: number; data: string; source?: string }
  plannedPath?: [number, number][]
  pathCount?: number
  cmdVel?: { vx: number; vy: number; wz: number; t: number }
  cmdVelCount?: number
  bridgeStatus?: string
  radar: number[][]
  body: number[][]
  gemini?: number[][]
  frames: number
  xyz?: string
  sport?: { velocity: number[]; yawSpeed: number; mode: number }
  telemetry?: Link['telemetry']
  temps?: number[]
}
export class Feed {
  link = new Link()
  temps: number[] = []
  sport?: Batch['sport']
  clouds: Float32Array[] = []
  xt = empty
  reg = empty
  map3d = empty
  map3dSource = ''
  map2d?: Grid2D
  wheelOdom?: OdomSample
  wheelPath: XY[] = []
  wheelDist = 0
  ekfOdom?: OdomSample
  rawEkfOdom?: OdomSample
  ekfOrigin?: { x: number; y: number }
  ekfPath: XY[] = []
  ekfDist = 0
  ekfStabilizer = new OdomStabilizer()
  wheelStabilizer = new OdomStabilizer()
  poseClamped = false
  jumpRejectedCount = 0
  plannedPath: XY[] = []
  cmdVel?: { vx: number; vy: number; wz: number; t: number }
  bridgeStatus = ''
  robotStatus?: RobotStatus
  conn: ConnectionInfo = {
    connected: false,
    connecting: false,
    profile: 'cug_wireless',
    host: '',
    port: 22222,
    user: 'unitree',
    batchOk: false,
    hasPasswordless: false,
    error: '',
    lastConnectedAt: 0,
    engine: '',
    transportMode: 'health',
    videoMode: 'auto',
    kbps: 0,
  }
  blobUrls: Record<ImageKey, string> = { color: '', depth: '' }
  wsActive = false
  algorithms: AlgorithmItem[] = []
  rosDistro = 'foxy'
  sensorConfig?: import('./core').Config
  sensorConfigSource: 'default' | 'robot' = 'default'
  listeners = new Set<() => void>()
  images: Record<ImageKey, string> = { color: '', depth: '' }
  xtTotal = 0
  xtRecent: { t: number; n: number }[] = []
  xtStart = 0
  recent: { t: number; n: number }[] = []
  start = 0
  total = 0
  constructor() {
    this.link.mode = 'wired'
  }
  onChange(fn: () => void) {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  emit() {
    for (const fn of this.listeners) fn()
  }
  private subscriptionRevision = 0
  private syncTarget?: () => void
  isEnabled(k: string) { return !this.conn.disabled?.includes(k) }
  private updateConnection(info: ConnectionInfo) {
    const changed = (this.conn.disabled || []).join(',') !== (info.disabled || []).join(',')
    this.conn = { ...this.conn, ...info }
    if (changed) {
      this.resetTrails()
      this.map3dSource = ''
      this.sport = this.cmdVel = undefined
      this.plannedPath = []
      this.bridgeStatus = ''
      this.link.clear()
      this.temps = []
      this.xt = this.reg = this.map3d = empty
      this.clouds = []
      this.recent = []
      this.xtRecent = []
      this.total = this.start = this.xtStart = this.xtTotal = 0
      this.clearBlobImage('color')
      this.clearBlobImage('depth')
      this.syncTarget?.()
    }
  }
  async selectChannels(disabled: string[]) {
    const version = ++this.subscriptionRevision
    const info = await this.api<ConnectionInfo>('/api/subscriptions', { disabled })
    if(version !== this.subscriptionRevision)return
    this.subscriptionRevision++
    this.updateConnection(info)
    this.emit()
  }
  get expectedCoreFeeds() {
    const mode = this.conn.transportMode || 'health'
    const vmode = this.conn.videoMode || 'auto'
    return coreFeeds.filter((k) => {
      if(!this.isEnabled(k))return false
      if (mode === 'mapping' && k === 'cloud') return false
      if (vmode === 'off' && (k === 'color' || k === 'depth')) return false
      return true
    })
  }
  get active() {
    return this.expectedCoreFeeds.filter((k) => this.fresh(k)).length
  }
  get missingCoreNames() {
    return this.expectedCoreFeeds.filter((k) => !this.fresh(k)).map((k) => coreFeedLabels[k])
  }
  get activeAll() {
    return Object.keys(feeds).filter((k) => this.fresh(k)).length
  }
  resetTrails() {
    this.wheelPath = []
    this.wheelDist = 0
    this.ekfPath = []
    this.ekfDist = 0
    this.ekfOdom = undefined
    this.rawEkfOdom = undefined
    this.wheelOdom = undefined
    this.ekfOrigin = undefined
    this.ekfStabilizer.clear()
    this.wheelStabilizer.clear()
    this.poseClamped = false
    this.jumpRejectedCount = 0
    this.plannedPath = []
    this.map3d = empty
    this.map3dSource = ''
    this.map2d = undefined
  }
  resetPoseOrigin() {
    this.ekfStabilizer.resetToCurrent()
    this.wheelStabilizer.resetToCurrent()
    if (this.rawEkfOdom) {
      this.ekfOrigin = { x: this.rawEkfOdom.x, y: this.rawEkfOdom.y }
      this.ekfOdom = { ...this.rawEkfOdom, x: 0, y: 0, z: 0, yaw: 0 }
    } else {
      this.ekfOrigin = undefined
      this.ekfOdom = undefined
    }
    if (this.wheelOdom) {
      this.wheelOdom = { ...this.wheelOdom, x: 0, y: 0, z: 0, yaw: 0 }
    }
    this.ekfPath = []
    this.ekfDist = 0
    this.wheelPath = []
    this.wheelDist = 0
    this.poseClamped = false
    this.jumpRejectedCount = 0
    this.emit()
  }
  async api<T = RobotStatus>(path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const res = await fetch(path, {
      signal,
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
    const json = (await res.json().catch(() => ({ ok: false, error: '响应解析失败' }))) as T & {
      ok?: boolean
      error?: string
      message?: string
    }
    if (json && typeof json === 'object' && 'procs' in json) {
      this.robotStatus = json as unknown as RobotStatus
    }
    if (!res.ok || json.ok === false) {
      throw new Error(json.error || json.message || '请求失败 (' + res.status + ')')
    }
    return json
  }
  async refreshConnection() {
    try {
      const version=this.subscriptionRevision
      const wasConnected = this.conn.connected
      const info = await this.api<ConnectionInfo & { ok: boolean }>('/api/connection')
      if(version!==this.subscriptionRevision)return
      this.updateConnection(info)
      this.emit()
      if (!wasConnected && this.conn.connected) {
        void this.refreshStatus()
        void this.refreshAlgorithms()
        void this.loadSensorConfig()
      }
    } catch {
      // 忽略单次探测失败
    }
  }
  async discover(signal?: AbortSignal) {
    return this.api<DiscoverResult>('/api/connect/discover', undefined, signal)
  }
  async probe(params: { host: string; user: string; port: number; profile: string; autoNetwork?: boolean }) {
    return this.api<ProbeResult>('/api/connect/probe', params)
  }
  async connect(params: {
    host: string
    user: string
    port: number
    profile: 'wired' | 'cug_wireless' | 'custom'
    password?: string
    installKey?: boolean
    autoNetwork?: boolean
  }) {
    const res = await this.api<ConnectionInfo & { ok: boolean; message?: string }>('/api/connect', params)
    this.conn = { ...this.conn, ...res }
    this.emit()
    void this.refreshStatus()
    void this.refreshAlgorithms()
    void this.loadSensorConfig()
    return res
  }
  async disconnect() {
    const res = await this.api<ConnectionInfo & { ok: boolean; message?: string }>('/api/disconnect', {})
    this.conn = { ...this.conn, ...res, connected: false }
    this.algorithms = []
    this.robotStatus = undefined
    this.resetTrails()
    this.images = { color: '', depth: '' }
    this.xt = empty
    this.clouds = []
    this.emit()
    return res
  }
  async startSensors() {
    return this.api<{ ok: boolean; message?: string; xt16?: boolean; camera?: boolean }>(
      '/api/sensors/start',
      {},
    )
  }
  async sensorPower(sensor: SensorTarget, action: SensorAction) {
    const res = await this.api<RobotStatus>('/api/sensor/power', { sensor, action })
    this.robotStatus = res
    this.emit()
    return res
  }
  async teleopStatus() {
    return this.api<TeleopStatus>('/api/teleop/status')
  }
  async teleop(body: Record<string, unknown>) {
    return this.api<TeleopStatus>('/api/teleop', body)
  }
  async loadSensorConfig() {
    try {
      const res = await this.api<{ ok: boolean; source: 'default' | 'robot'; config: import('./core').Config }>(
        '/api/sensors/config',
      )
      this.sensorConfig = res.config
      this.sensorConfigSource = res.source
      this.emit()
      return res
    } catch {
      return undefined
    }
  }
  async previewSensorScript(config: import('./core').Config) {
    return this.api<{ ok: boolean; config: import('./core').Config; yaml: string; script: string }>(
      '/api/sensors/preview',
      { config },
    )
  }
  async applySensorConfig(config: import('./core').Config, restart: boolean) {
    return this.api<{
      ok: boolean
      message?: string
      xt16?: boolean
      camera?: boolean
      xtLog?: string
      camLog?: string
      yaml?: string
      script?: string
    }>('/api/sensors/apply', { config, restart })
  }
  async refreshAlgorithms() {
    if (!this.conn.connected) {
      this.algorithms = []
      this.emit()
      return []
    }
    try {
      const res = await this.api<{ ok: boolean; rosDistro?: string; algorithms: AlgorithmItem[] }>(
        '/api/algorithms',
      )
      this.algorithms = res.algorithms ?? []
      if (res.rosDistro) this.rosDistro = res.rosDistro
      this.emit()
      return this.algorithms
    } catch {
      return this.algorithms
    }
  }
  async algoAction(id: string, action: 'start' | 'stop') {
    const res = await this.api('/api/algorithms/action', { id, action })
    void this.refreshAlgorithms()
    return res
  }
  async getAlgorithmDetail(id: string) {
    return this.api<AlgorithmDetail>(`/api/algorithms/detail?id=${encodeURIComponent(id)}`)
  }
  async openInVscode(opts: { scope?: 'root' | 'algo'; id?: string; target?: 'algo' | 'workspace' }) {
    return this.api<{
      ok: boolean
      alias: string
      host?: string
      remotePath: string
      label: string
      folderUri: string
      hasRemoteSsh?: boolean
      message?: string
    }>('/api/vscode/open', opts as Record<string, unknown>)
  }
  async refreshStatus() {
    try {
      const res = await this.api<RobotStatus>('/api/status')
      this.robotStatus = res
      this.emit()
    } catch {
      // 状态轮询失败不打断实时传感器流
    }
  }
  async setTransportMode(opts: { mode?: 'health' | 'mapping'; video?: 'auto' | 'on' | 'low' | 'off'; snapshot?: boolean }) {
    const res = await this.api<{
      ok: boolean
      engine?: 'cpp_bin' | 'python_sse' | ''
      transportMode?: 'health' | 'mapping'
      videoMode?: 'auto' | 'on' | 'low' | 'off'
      kbps?: number
      cppAvailable?: boolean
      wsClients?: number
    }>('/api/transport/mode', opts as Record<string, unknown>)
    this.conn = { ...this.conn, ...res }
    this.emit()
    return res
  }
  setBlobImage(k: ImageKey, bytes: Uint8Array) {
    if (this.blobUrls[k]) {
      URL.revokeObjectURL(this.blobUrls[k])
      this.blobUrls[k] = ''
    }
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const url = URL.createObjectURL(new Blob([copy], { type: 'image/jpeg' }))
    this.blobUrls[k] = url
    this.images[k] = url
    this.link.seen[k] = Date.now()
  }
  clearBlobImage(k: ImageKey) {
    if (this.blobUrls[k]) {
      URL.revokeObjectURL(this.blobUrls[k])
      this.blobUrls[k] = ''
    }
    this.images[k] = ''
  }
  pushBinary(buf: ArrayBuffer) {
    const frame = decodeG2WBFrame(buf)
    if (!frame) return
    const t = Date.now()
    const { type, payload } = frame
    if (type === MSG_TELEMETRY_JSON) {
      const txt = new TextDecoder('utf-8').decode(payload)
      const data = JSON.parse(txt) as Batch & {
        mode?: 'health' | 'mapping'
        video?: 'auto' | 'on' | 'low' | 'off'
        engine?: 'cpp_bin' | 'python_sse'
      }
      if (data.engine) this.conn.engine = data.engine
      if (data.mode) this.conn.transportMode = data.mode
      if (data.video) this.conn.videoMode = data.video
      this.push(data)
      return
    }
    if (type === MSG_CLOUD_XT) {
      if (!this.isEnabled('xt')) return
      const { points } = decodeQuantizedCloud(payload)
      if (points.length) {
        this.xt = points
        this.link.seen.xt = t
      }
      return
    }
    if (type === MSG_CLOUD_NEAR) {
      if (!this.isEnabled('cloud')) return
      const { points } = decodeQuantizedCloud(payload)
      if (points.length) {
        this.clouds.push(points)
        if (this.clouds.length > 6) this.clouds.shift()
        this.link.cloud = new Float32Array(this.clouds.reduce((n, p) => n + p.length, 0))
        let off = 0
        for (const p of this.clouds) {
          this.link.cloud.set(p, off)
          off += p.length
        }
        this.link.seen.cloud = t
      }
      return
    }
    if (type === MSG_CLOUD_REG) {
      if (!this.isEnabled('reg')) return
      const { points } = decodeQuantizedCloud(payload)
      if (points.length) {
        this.reg = points
        this.link.seen.reg = t
      }
      return
    }
    if (type === MSG_MAP_SNAPSHOT) {
      if (!this.isEnabled('octomap') && !this.isEnabled('reg')) return
      const { points, sourceCode } = decodeQuantizedCloud(payload)
      if (points.length) {
        this.map3d = points
        this.map3dSource = MAP3D_SOURCES[sourceCode] ?? 'fastlio_voxel'
        this.link.seen.map3d = t
      }
      return
    }
    if (type === MSG_MAP_DELTA) {
      if (!this.isEnabled('octomap') && !this.isEnabled('reg')) return
      const { points, sourceCode } = decodeQuantizedCloud(payload)
      if (points.length) {
        const nextSource = MAP3D_SOURCES[sourceCode] ?? 'fastlio_voxel'
        this.map3d = mergeMapDelta(this.map3dSource === nextSource ? this.map3d : empty, points, 120000)
        this.map3dSource = nextSource
        this.link.seen.map3d = t
      }
      return
    }
    if (type === MSG_MAP_RESET) {
      this.resetTrails()
      this.reg = empty
      for (const key of ['reg', 'map3d', 'map2d', 'ekfOdom']) delete this.link.seen[key]
      return
    }
    if (type === MSG_IMAGE_COLOR) {
      if (!this.isEnabled('color')) return
      this.setBlobImage('color', payload)
      return
    }
    if (type === MSG_IMAGE_DEPTH) {
      if (!this.isEnabled('depth')) return
      this.setBlobImage('depth', payload)
      return
    }
    if (type === MSG_MAP_2D) {
      if (!this.isEnabled('map2d')) return
      const grid = decodeBinaryMap2D(payload)
      if (grid) {
        this.map2d = grid
        this.link.seen.map2d = t
      }
    }
  }
  subscribe(target: Link) {
    target.state = 'connecting'
    let disposed = false
    let ws: WebSocket | undefined
    let wsRetry: ReturnType<typeof setTimeout> | undefined
    let stream: EventSource | undefined = new EventSource('/stream')
    const sync = () => {
      this.expire()
      target.cloud = this.xt
      target.cloudFrame = 'rslidar'
      target.nearCloud = this.clouds.at(-1)
      target.registered = this.map3d.length ? this.map3d : this.reg.length ? this.reg : undefined
      target.image = this.images.color
      target.depth = this.images.depth
      target.imu = this.link.imu
      if (this.ekfOdom) target.position = { x: this.ekfOdom.x, y: this.ekfOdom.y }
      else if (this.wheelOdom) target.position = { x: this.wheelOdom.x, y: this.wheelOdom.y }
      else target.position = undefined
      target.path = this.ekfPath.length ? this.ekfPath : this.wheelPath
      target.seen = {
        ...this.link.seen,
        cloud: this.link.seen.xt,
        nearCloud: this.link.seen.cloud,
        image: this.link.seen.color,
      }
      target.telemetry = this.link.telemetry
        ? {
            ...this.link.telemetry,
            state: this.sport
              ? Math.hypot(...this.sport.velocity.slice(0, 2)).toFixed(2) + ' m/s'
              : this.wheelOdom
                ? Math.hypot(this.wheelOdom.vx, this.wheelOdom.vy).toFixed(2) + ' m/s'
                : undefined,
          }
        : undefined
      if (!this.conn.connected) {
        target.state = this.conn.connecting ? 'connecting' : 'ready'
      } else if (this.active || !this.expectedCoreFeeds.length) {
        target.last = Math.max(0,...Object.values(this.link.seen))
        target.state = 'ready'
      } else if (Date.now() - target.last > 5000) target.state = 'lost'
    }
    this.syncTarget=sync
    const openStream = () => {
      if (disposed || stream) return
      stream = new EventSource('/stream')
      stream.onmessage = (e) => {
        if (this.wsActive) return
        this.push(JSON.parse(e.data))
        sync()
      }
    }
    if (stream) {
      stream.onmessage = (e) => {
        if (this.wsActive) return
        this.push(JSON.parse(e.data))
        sync()
      }
    }
    const openWS = () => {
      if (disposed || typeof WebSocket === 'undefined') return
      const proto = location.protocol === 'https:' ? 'wss://' : 'ws://'
      try {
        ws = new WebSocket(proto + location.host + '/ws')
        ws.binaryType = 'arraybuffer'
        ws.onmessage = (e) => {
          if (!(e.data instanceof ArrayBuffer)) return
          if (!this.wsActive) {
            this.wsActive = true
            if (stream) {
              stream.close()
              stream = undefined
            }
          }
          try {
            this.pushBinary(e.data)
          } catch {
            // 忽略单帧异常二进制包
          }
          sync()
        }
        ws.onclose = () => {
          this.wsActive = false
          if (!disposed) {
            openStream()
            wsRetry = setTimeout(openWS, 1500)
          }
        }
        ws.onerror = () => {
          ws?.close()
        }
      } catch {
        openStream()
      }
    }
    openWS()
    void this.refreshConnection().then(() => {
      if (this.conn.connected) {
        void this.refreshStatus()
        void this.refreshAlgorithms()
        void this.loadSensorConfig()
      }
    })
    const timer = setInterval(() => {
      if (this.conn.engine === 'python_sse' && this.wsActive) {
        this.wsActive=false
        openStream()
      }
      sync()
    }, 250)
    const connTimer = setInterval(() => void this.refreshConnection(), 2500)
    const statusTimer = setInterval(() => {
      if (this.conn.connected) void this.refreshStatus()
    }, 3000)
    return () => {
      this.syncTarget=undefined
      disposed = true
      if (wsRetry) clearTimeout(wsRetry)
      ws?.close()
      stream?.close()
      this.clearBlobImage('color')
      this.clearBlobImage('depth')
      clearInterval(timer)
      clearInterval(connTimer)
      clearInterval(statusTimer)
    }
  }
  push(b: Batch) {
    if ((b.channels || []).join(',') !== (this.conn.disabled || []).join(','))return
    const t = Date.now()
    const { link } = this
    for (const key of ['radar', 'body', 'gemini', 'dogImu'] as const) {
      const list = (link.imu[key] ??= [])
      const incoming = b[key]
      if (!incoming?.length) continue
      for (const [at, wx, wy, wz, ax, ay, az] of incoming) {
        if (at < (list.at(-1)?.t ?? 0)) list.length = 0
        list.push({ t: at, wx, wy, wz, ax, ay, az, source: key })
        link.seen[key] = t
      }
      const end = list.at(-1)?.t ?? 0
      while (list.length && list[0].t < end - 4) list.shift()
    }
    if (b.telemetry) link.telemetry = b.telemetry
    if (b.temps) this.temps = b.temps
    if (b.sport) {
      this.sport = b.sport
      link.seen.sport = t
    }
    if (b.xt) {
      this.xt = xyz(b.xt)
      link.seen.xt = t
    }
    if (b.xtCount) {
      this.xtStart ||= t
      this.xtTotal += b.xtCount
      this.xtRecent.push({ t, n: b.xtCount })
    }
    while (this.xtRecent.length && this.xtRecent[0].t < t - 3000) this.xtRecent.shift()
    for (const k of ['color', 'depth'] as const) {
      if (b[k]) {
        this.images[k] = 'data:image/jpeg;base64,' + b[k]
        link.seen[k] = t
      }
    }
    if (b.xyz) {
      const points = xyz(b.xyz)
      this.clouds.push(points)
      if (this.clouds.length > 6) this.clouds.shift()
      link.cloud = new Float32Array(this.clouds.reduce((n, p) => n + p.length, 0))
      let off = 0
      for (const p of this.clouds) {
        link.cloud.set(p, off)
        off += p.length
      }
      link.seen.cloud = t
    }
    if (b.frames) {
      this.start ||= t
      this.recent.push({ t, n: b.frames })
      this.total += b.frames
    }
    if (b.dogImuCount) link.seen.dogImu = t
    if (b.octoCount) link.seen.octomap = t
    const motionHint: BodyMotionHint = this.sport
      ? {
          known: true,
          speed: Math.hypot(...this.sport.velocity.slice(0, 2)),
          yawSpeed: Math.abs(this.sport.yawSpeed),
        }
      : b.wheelOdom
        ? {
            known: true,
            speed: Math.hypot(b.wheelOdom.vx, b.wheelOdom.vy),
            yawSpeed: Math.abs(b.wheelOdom.wz),
          }
        : { known: false }
    if (b.wheelOdom) {
      const prev = this.wheelOdom
      const stab = this.wheelStabilizer.update(b.wheelOdom, motionHint)
      this.wheelOdom = stab.sample
      link.seen.wheelOdom = t
      const last = this.wheelPath.at(-1)
      if (!last || Math.hypot(last.x - stab.sample.x, last.y - stab.sample.y) > 0.03) {
        if (prev && Math.hypot(prev.x - stab.sample.x, prev.y - stab.sample.y) > 3.0) {
          this.wheelPath = []
          this.wheelDist = 0
        } else if (last) {
          this.wheelDist += Math.hypot(stab.sample.x - last.x, stab.sample.y - last.y)
        }
        this.wheelPath = [...this.wheelPath.slice(-1999), { x: stab.sample.x, y: stab.sample.y }]
      }
    }
    if (b.ekfOdom) {
      this.rawEkfOdom = b.ekfOdom
      if (!this.ekfOrigin) {
        this.ekfOrigin = { x: b.ekfOdom.x, y: b.ekfOdom.y }
      }
      const prev = this.ekfOdom
      const stab = this.ekfStabilizer.update(b.ekfOdom, motionHint)
      this.ekfOdom = stab.sample
      this.poseClamped = stab.clamped
      this.jumpRejectedCount = this.ekfStabilizer.jumpRejectedCount
      link.seen.ekfOdom = t
      const last = this.ekfPath.at(-1)
      if (!last || Math.hypot(last.x - stab.sample.x, last.y - stab.sample.y) > 0.03) {
        if (prev && Math.hypot(prev.x - stab.sample.x, prev.y - stab.sample.y) > 3.0) {
          this.ekfPath = []
          this.ekfDist = 0
        } else if (last) {
          this.ekfDist += Math.hypot(stab.sample.x - last.x, stab.sample.y - last.y)
        }
        this.ekfPath = [...this.ekfPath.slice(-1999), { x: stab.sample.x, y: stab.sample.y }]
      }
    }
    if (b.reg) {
      this.reg = xyz(b.reg)
      link.seen.reg = t
    }
    if (b.map3d) {
      this.map3d = xyz(b.map3d)
      this.map3dSource = b.map3dSource || ''
      link.seen.map3d = t
    }
    if (b.map2d?.data) {
      try {
        const inflated = unzlibSync(bytesFromBase64(b.map2d.data))
        this.map2d = {
          w: b.map2d.w,
          h: b.map2d.h,
          res: b.map2d.res,
          ox: b.map2d.ox,
          oy: b.map2d.oy,
          data: new Int8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength),
          source: b.map2d.source,
        }
        link.seen.map2d = t
      } catch {
        // 忽略单帧异常栅格
      }
    }
    if (Array.isArray(b.plannedPath)) {
      this.plannedPath = b.plannedPath.map(([x, y]) => ({ x, y }))
      link.seen.plannedPath = t
    }
    if (b.cmdVel) {
      this.cmdVel = b.cmdVel
      link.seen.cmdVel = t
    }
    if (typeof b.bridgeStatus === 'string') {
      this.bridgeStatus = b.bridgeStatus
      link.seen.bridgeStatus = t
    }
    while (this.recent.length && this.recent[0].t < t - 3000) this.recent.shift()
  }
  fresh(k: string, ttl = 3500) {
    return this.isEnabled(k) && Date.now() - (this.link.seen[k] || 0) < ttl
  }
  expire() {
    if (!this.fresh('xt')) {
      this.xt = empty
      this.xtRecent = []
      this.xtStart = 0
    }
    if (!this.fresh('reg', 3000)) this.reg = empty
    if (!this.fresh('cmdVel', 2000)) this.cmdVel = undefined
    if (!this.fresh('plannedPath', 8000)) this.plannedPath = []
    for (const k of ['color', 'depth'] as const) if (!this.fresh(k)) this.clearBlobImage(k)
    if (!this.fresh('cloud')) {
      this.clouds = []
      this.link.cloud = empty
      this.recent = []
      this.start = 0
    }
    if (!this.fresh('body')) {
      this.link.telemetry = undefined
      this.temps = []
    }
    if (!this.fresh('sport')) this.sport = undefined
    for (const k of ['body', 'radar', 'gemini', 'dogImu']) if (!this.fresh(k)) this.link.imu[k] = []
  }
}
export function Live() {
  const [f] = useState(() => new Feed()),
    [now, tick] = useState(Date.now),
    [source, choose] = useState('body')
  const [primary, selectXT] = useState(true)
  const [motors, showMotors] = useState(false)
  const [large, enlarge] = useState<ImageKey>()
  const [light, theme] = useState(false),
    [full, expand] = useState(false),
    [stack, accumulate] = useState(true)
  useEffect(() => {
    // 复用 Feed.subscribe：优先走 WebSocket /ws 接收 C++17 二进制帧（点云/图像/遥测），不可用时回退 /stream
    const unsub = f.subscribe(f.link)
    const timer = setInterval(() => {
      f.expire()
      tick(Date.now())
    }, 120)
    function esc(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        expand(false)
        enlarge(undefined)
      }
    }
    document.addEventListener('keydown', esc)
    return () => {
      clearInterval(timer)
      unsub()
      document.removeEventListener('keydown', esc)
    }
  }, [f])
  const { link, sport, temps } = f
  const active = Object.keys(feeds).filter((k) => f.fresh(k)).length
  const start = primary ? f.xtStart : f.start
  const recent = primary ? f.xtRecent : f.recent
  const rate =
    start && now - start > 1000
      ? recent.reduce((n, p) => n + p.n, 0) / Math.min(3, (now - start) / 1000)
      : 0
  const battery = link.telemetry?.battery
  const speed = sport ? Math.hypot(...sport.velocity.slice(0, 2)).toFixed(2) : '—'
  return (
    <div className={'go2w direct ' + (light ? 'light' : 'dark')}>
      <header>
        <Brand light={light} />
        <span className="status" style={{ color: active === 7 ? 'var(--green)' : 'var(--orange)' }}>
          <Radio />
          {active === 7 ? '实机在线' : active ? '部分数据中断' : '等待机器狗数据'} · {active}/7
        </span>
        <span className="mono">192.168.123.18　有线只读</span>
        <span className="status">
          <BatteryFull />
          {battery == null ? '—' : battery + '%'}
        </span>
        <span className="status">
          <Gauge />
          {speed} m/s
        </span>
        <span className="mono">{new Date(now).toLocaleTimeString('zh-CN', { hour12: false })}</span>
        <button className="icon" title="切换主题" onClick={() => theme(!light)}>
          {light ? <Moon /> : <Sun />}
        </button>
      </header>
      <main>
        <div className={'health ' + (full ? 'full' : '')}>
          <div className="leftCol">
            <Stage
              time={now / 1000}
              light={light}
              key={primary ? 'xt' : 'unitree'}
              title={primary ? 'XT-16 激光点云' : '原厂雷达点云'}
              subtitle={
                (primary ? feeds.xt : feeds.cloud) +
                ' · ' +
                (rate ? rate.toFixed(1) + ' Hz' : '等待数据')
              }
              initialZoom={primary ? 1.35 : 2.4}
              lidarLabel={primary ? 'XT-16' : '原厂雷达'}
              layers={{ ...defaultLayers, path: false }}
              cloud={primary ? f.xt : stack ? link.cloud : (f.clouds.at(-1) ?? empty)}
              fullscreen={full}
              expand={() => expand(!full)}
            >
              <div className="legend" style={{ pointerEvents: 'auto' }}>
                <button onClick={() => selectXT(!primary)}>
                  {primary ? '切换到原厂雷达' : '切换到 XT-16'}
                </button>
                {!primary && (
                  <button onClick={() => accumulate(!stack)} title="切换单帧和多帧显示">
                    {stack ? '叠加 ' + f.clouds.length + ' 帧 · 未补偿运动' : '单帧'}
                  </button>
                )}
                <span>相对高度</span>
                <b>0 m</b>
                <i />
                <b>3 m</b>
              </div>
            </Stage>
            {!full && (
              <div className="lower">
                <section className="panel">
                  <div className="panelTitle">
                    <h2>Gemini 335L</h2>
                    <button className="push" onClick={() => showMotors(!motors)}>
                      <Thermometer />
                      {motors ? '返回相机' : '电机温度'}
                    </button>
                    {motors && (
                      <>
                        <span className="push">机身上报顺序 · °C</span>
                      </>
                    )}
                  </div>
                  {!motors ? (
                    <div className="rgbd">
                      {(['color', 'depth'] as const).map((k) => (
                        <button key={k} onClick={() => enlarge(k)} title="点击放大">
                          {f.images[k] ? (
                            <img src={f.images[k]} alt={k === 'color' ? '彩色图' : '深度图'} />
                          ) : (
                            '等待图像'
                          )}
                          <span>{k === 'color' ? '彩色 · RGB' : '深度 · 近红远蓝'}</span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="motors">
                      {Array.from({ length: 16 }, (_, i) => (
                        <div key={i}>
                          <small>
                            {i < 12 ? '关节' : '轮端'} {i}
                          </small>
                          <b>{temps[i] ?? '—'}°</b>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
                <Body link={link} t={now / 1000} />
              </div>
            )}
          </div>
          {!full && (
            <div className="rightCol">
              <Imu
                directFeed
                samples={link.imu[source]}
                source={source}
                set={choose}
                config={defaults}
                stale={!f.fresh(source)}
              />
              <section className="panel signals">
                <div className="panelTitle">
                  <Radio />
                  <h2>实时话题</h2>
                  <span className="push">
                    已收点云 {(primary ? f.xtTotal : f.total).toLocaleString()} 帧
                  </span>
                </div>
                {Object.entries(feeds).map(([k, v]) => (
                  <div key={k} className="row mono">
                    <span>{v}</span>
                    <b className="push" style={{ color: f.fresh(k) ? 'var(--green)' : 'var(--orange)' }}>
                      {f.fresh(k) ? '接收中' : '无数据'}
                    </b>
                  </div>
                ))}
                <div className="strip">
                  模式码 {sport?.mode ?? '—'}
                  <span className="push">偏航角速度 {sport?.yawSpeed.toFixed(2) ?? '—'} rad/s</span>
                </div>
              </section>
            </div>
          )}
        </div>
      </main>
      {large && (
        <div className="veil" role="dialog" aria-label="相机预览" onClick={() => enlarge(undefined)}>
          <div className="panel cameraZoom">
            <div className="panelTitle">
              <h2>
                {large === 'color' ? 'Gemini 335L · 彩色图' : 'Gemini 335L · 深度预览 · 黑色为无效值'}
              </h2>
              <button className="push" onClick={() => enlarge(undefined)}>
                关闭
              </button>
            </div>
            {f.images[large] ? <img src={f.images[large]} alt="相机预览" /> : '等待相机数据'}
          </div>
        </div>
      )}
    </div>
  )
}
