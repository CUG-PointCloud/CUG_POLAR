import type { PanelExtensionContext } from '@lichtblick/suite'
import type { Sample } from './data'
import type { Config, Plan } from './core'

export const topics: Record<string, string> = {
  gemini: '/camera/gyro_accel/sample',
  body: '/go2w/body/imu',
  radar: '/utlidar/imu',
  dogImu: '/dog_imu_raw',
  nearCloud: '/utlidar/cloud',
  cloud: '/lidar_points',
  image: '/camera/color/image_raw',
  depth: '/camera/depth/image_raw',
  depthPreview: '/go2w/depth_preview/compressed',
  odom: '/Odometry',
  registered: '/cloud_registered',
  status: '/survey/status',
  pose: '/go2w/pose',
  telemetry: '/go2w/telemetry',
  alert: '/go2w/alert',
}
type Service =
  | '/hardware/config'
  | '/survey/start'
  | '/survey/stop'
  | '/survey/query'
  | '/recorder/segment'
export type Snapshot = {
  id: string
  phase: string
  active: boolean
  recording: boolean
  elapsed: number
  points: number
  frames: number
  bytes: number
  freeGB: number
  warning: string
  config: Config | null
  version: string
  plan: Plan | null
  path: string
  topics: Record<string, string>
  healthy: Record<string, boolean>
  duration: number
  sources: string[]
  history?: string[]
  temperatures?: number[]
}
type Mode = 'direct' | 'demo' | 'wired' | 'campus' | 'host'
type Conn = 'ready' | 'connecting' | 'lost'
const bytes = (data: any): Uint8Array =>
  typeof data === 'string'
    ? Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
    : data instanceof Uint8Array
      ? data
      : new Uint8Array(data)
export function pointcloud(m: any) {
  const data = bytes(m.data),
    v = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const fields = ['x', 'y', 'z'].map((k) => m.fields.find((f: any) => f.name === k))
  if (
    fields.some((f) => !f || ![7, 8].includes(f.datatype)) ||
    !(m.point_step >= 12) ||
    !(m.width > 0 && m.height > 0)
  )
    throw Error('PointCloud2 格式不支持')
  const count = Math.min(m.width * m.height, Math.floor(data.length / m.point_step)),
    skip = Math.max(1, Math.ceil(count / 150000))
  const out = new Float32Array(Math.ceil(count / skip) * 3)
  let j = 0
  for (let i = 0; i < count; i += skip) {
    const off =
      Math.floor(i / m.width) * (m.row_step || m.width * m.point_step) + (i % m.width) * m.point_step
    for (let k = 0; k < 3; k++) {
      const f = fields[k]
      out[j + k] =
        f.datatype === 7
          ? v.getFloat32(off + f.offset, !m.is_bigendian)
          : v.getFloat64(off + f.offset, !m.is_bigendian)
    }
    if (Number.isFinite(out[j] + out[j + 1] + out[j + 2])) j += 3
  }
  return out.subarray(0, j)
}
function imageURL(m: any) {
  const raw = bytes(m.data)
  if (m.format)
    return URL.createObjectURL(
      new Blob([new Uint8Array(raw)], { type: /png/i.test(m.format) ? 'image/png' : 'image/jpeg' }),
    )
  const { width: w, height: h, step, encoding: e } = m
  if (!(w * h > 0 && w * h <= 8294400 && raw.length >= step * h)) throw Error('图像尺寸异常')
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d')!,
    img = ctx.createImageData(w, h)
  if (!['16UC1', 'mono16', 'rgb8', 'bgr8', 'mono8'].includes(e)) throw Error('未支持图像编码 ' + e)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const k = 4 * (y * w + x),
        offset = y * step
      if (e === '16UC1' || e === 'mono16') {
        const j = offset + x * 2,
          d = (raw[j + Number(!m.is_bigendian)] * 256 + raw[j + Number(!!m.is_bigendian)]) / 6000
        if (d > 0) {
          img.data[k] = 255 * (1.5 - Math.abs(4 * d - 1))
          img.data[k + 1] = 255 * (1.5 - Math.abs(4 * d - 2))
          img.data[k + 2] = 255 * (1.5 - Math.abs(4 * d - 3))
        }
      } else if (e === 'mono8') {
        img.data[k] = img.data[k + 1] = img.data[k + 2] = raw[offset + x]
      } else {
        const j = offset + x * 3
        img.data[k] = raw[j + (e === 'bgr8' ? 2 : 0)]
        img.data[k + 1] = raw[j + 1]
        img.data[k + 2] = raw[j + (e === 'bgr8' ? 0 : 2)]
      }
      img.data[k + 3] = 255
    }
  ctx.putImageData(img, 0, 0)
  return c.toDataURL('image/jpeg', 0.82)
}
export class Link {
  mode: Mode
  state: Conn = 'ready'
  snapshot?: Snapshot
  last = Date.now()
  error = ''
  socket?: WebSocket
  pending = new Map<
    string,
    { historical: boolean; resolve: (v: Snapshot) => void; reject: (e: Error) => void }
  >()
  topics = { ...topics }
  clock = 0
  imu: Record<string, Sample[]> = { gemini: [], body: [], radar: [], dogImu: [] }
  seen: Record<string, number> = {}
  cloud = new Float32Array(0) as Float32Array
  nearCloud?: Float32Array
  registered?: Float32Array
  image = ''
  depth = ''
  position?: { x: number; y: number }
  path: { x: number; y: number }[] = []
  cloudFrame = ''
  get worldCloud() {
    return ['map', 'odom', 'camera_init'].includes(this.cloudFrame)
  }
  get track() {
    return this.mode === 'campus' || (this.mode === 'host' && this.worldCloud)
  }
  get isPlayback() {
    return !!this.host?.seekPlayback
  }
  telemetry?: {
    temps?: number[]
    battery?: number
    state?: string
    roll?: number
    pitch?: number
    yaw?: number
    cpu?: number
    joint?: number
    wheel?: number
    rc?: boolean
  }
  alert = ''
  nativeLive = false
  replay = false
  blocked = false
  muted = new Set<string>(['nearCloud','radar'])
  setMuted(keys: string[]) {
    const old=this.muted
    this.muted=new Set(keys)
    this.applyTopics(old)
    for(const k of keys){
      delete this.seen[k]
      if(this.imu[k])this.imu[k]=[]
      if(k==='nearCloud'||k==='registered') this[k]=undefined
      if(k==='cloud') this.cloud=new Float32Array(0)
      if(k==='image'||k==='depth'){
        if(this[k].startsWith('blob:'))URL.revokeObjectURL(this[k])
        this[k]=''
      }
      if(k==='odom'){this.position=undefined;this.path=[]}
      if(k==='telemetry')this.telemetry=undefined
    }
  }
  private applyTopics(previous?:Set<string>){
    if(this.host){
      const active=Object.entries(this.topics).filter(([key])=>!this.muted.has(key==='depthPreview'?'depth':key)).map(([,v])=>v)
      if(!this.muted.has('image'))active.push(this.topics.image+'/compressed')
      this.host.subscribe(active.map(topic=>({topic})))
      return
    }
    const ws=this.socket, mode=this.mode
    if(!ws||ws.readyState!==1)return
    const allowed=mode==='campus'?['status','telemetry','alert','odom','image']:Object.keys(this.topics).filter(k=>!['pose','depthPreview'].includes(k))
    for(const k of allowed){
      const off=this.muted.has(k)
      if(previous ? previous.has(k)===off : off)continue
      const topic=this.topics[k]+(mode==='campus'&&k==='image'?'/compressed':'')
      const throttle_rate=['image','depth'].includes(k)?(mode==='campus'?500:170):['cloud','nearCloud','registered'].includes(k)?250:0
      ws.send(JSON.stringify(off?{op:'unsubscribe',topic}:{op:'subscribe',topic,throttle_rate,queue_length:throttle_rate?1:200}))
    }
  }
  constructor(public host?: PanelExtensionContext) {
    this.mode = host ? 'host' : 'demo'
    if (host) {
      host.watch('currentFrame')
      host.watch('didSeek')
      host.watch('currentTime')
      host.watch('topics')
      host.onRender = (state, done) => {
        try {
          if (state.didSeek) this.clear()
          if (state.topics) this.nativeLive = state.topics.some((t) => t.name === '/go2w/live/status')
          if (state.currentTime) this.clock = state.currentTime.sec + state.currentTime.nsec / 1e9
          for (const e of state.currentFrame ?? [])
            this.ingest(e.topic, e.message, e.receiveTime.sec + e.receiveTime.nsec / 1e9)
        } finally {
          done()
        }
      }
      this.applyTopics()
    }
  }
  clear() {
    this.imu = { gemini: [], body: [], radar: [], dogImu: [] }
    this.cloud = new Float32Array(0)
    this.nearCloud = this.registered = undefined
    this.seen = {}
    for (const url of [this.image, this.depth]) if (url.startsWith('blob:')) URL.revokeObjectURL(url)
    this.path = []
    this.cloudFrame = ''
    this.image = this.depth = this.alert = ''
    this.position = this.telemetry = this.snapshot = undefined
  }
  ingest(topic: string, m: any, now = Date.now() / 1000) {
    try {
      let k = Object.keys(this.topics).find((k) => this.topics[k] === topic)
      if (topic === this.topics.image + '/compressed') k = 'image'
      if (k === 'depthPreview') k = 'depth'
      if (!k || this.muted.has(k)) return
      if (
        this.mode === 'campus' &&
        !['image', 'alert', 'status', 'odom', 'pose', 'telemetry'].includes(k)
      )
        return
      if (k === 'status') this.update(JSON.parse(m.data))
      else if (k === 'telemetry') this.telemetry = JSON.parse(m.data)
      else if (k === 'alert') this.alert = String(m.data).slice(0, 240)
      else if (['gemini', 'body', 'radar','dogImu'].includes(k)) {
        const g = m.angular_velocity,
          a = m.linear_acceleration,
          s = m.header?.stamp
        const t = s ? s.sec + (s.nanosec ?? s.nsec ?? 0) / 1e9 : now
        if (![g.x, g.y, g.z, a.x, a.y, a.z, t].every(Number.isFinite)) return
        const buf = this.imu[k]
        if (buf.length && buf.at(-1)!.t > t) buf.length = 0
        buf.push({ t, wx: g.x, wy: g.y, wz: g.z, ax: a.x, ay: a.y, az: a.z, source: k })
        if (buf.length > 3500) buf.splice(0, 500)
      } else if (k === 'cloud' || k === 'nearCloud' || k === 'registered') {
        this[k] = pointcloud(m)
        if (k === 'cloud') this.cloudFrame = m.header?.frame_id ?? ''
      } else if (k === 'image' || k === 'depth') {
        const url = imageURL(m)
        if (this[k].startsWith('blob:')) URL.revokeObjectURL(this[k])
        this[k] = url
      } else if (k === 'odom' || k === 'pose') {
        const pos = m.pose?.pose?.position ?? m.pose?.position
        if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return
        this.position = { x: pos.x, y: pos.y }
        const last = this.path.at(-1)
        if (!last || Math.hypot(last.x - pos.x, last.y - pos.y) > 0.025)
          this.path = [...this.path.slice(-1999), this.position]
      }
      this.seen[k] = Date.now()
      if (this.mode === 'host') this.last = Date.now()
    } catch {
      this.error = '无法解码 ' + topic
    }
  }
  update(v: Snapshot) {
    if (
      !v ||
      typeof v.active !== 'boolean' ||
      typeof v.phase !== 'string' ||
      typeof v.id !== 'string' ||
      typeof v.elapsed !== 'number' ||
      typeof v.version !== 'string' ||
      (v.config && (!v.config.camera || !v.config.lidar || !v.config.body || !v.config.tf))
    )
      throw Error('机载快照格式不兼容')
    if (v.active && v.id !== this.snapshot?.id) {
      this.path = []
      this.registered = undefined
      this.position = undefined
    }
    this.snapshot = v
    this.last = Date.now()
    this.error = ''
  }
  close() {
    this.socket?.close()
    this.socket = undefined
    for (const waiter of this.pending.values()) waiter.reject(Error('连接已中断，请重新查询机载状态'))
    this.pending.clear()
  }
  dispose() {
    this.close()
    this.clear()
    if (this.host) {
      this.host.onRender = undefined
      this.host.subscribe([] as string[])
    }
  }
  connect(mode: 'demo' | 'wired' | 'campus', url: string) {
    if (this.host) throw Error('请在 Lichtblick 切换数据源')
    if (mode !== 'demo' && !/^wss?:\/\/[^\s]+$/.test(url)) throw Error('请填写 ws:// 或 wss:// 地址')
    this.close()
    this.clear()
    this.topics = { ...topics }
    this.mode = mode
    this.state = mode === 'demo' ? 'ready' : 'connecting'
    this.error = ''
    if (mode === 'demo') {
      this.last = Date.now()
      return
    }
    let ws: WebSocket
    try {
      ws = new WebSocket(url)
    } catch (e) {
      this.state = 'lost'
      throw e
    }
    this.socket = ws
    const lose = (msg: string) => {
      if (this.socket !== ws) return
      this.error = msg
      this.state = 'lost'
      this.close()
    }
    const watchdog = setInterval(() => {
      if (this.socket !== ws) return clearInterval(watchdog)
      if (this.state === 'ready' && Date.now() - this.last > 4500) lose('机载状态超时')
    }, 800)
    setTimeout(() => {
      if (this.state === 'connecting') lose('握手超时，请检查地址与服务')
    }, 9000)
    ws.onclose = () => lose('连接已中断')
    ws.onerror = () => lose('无法连接 rosbridge')
    ws.onmessage = (event) => {
      if (ws !== this.socket) return
      try {
        const d = JSON.parse(event.data)
        if (d.op === 'publish') this.ingest(d.topic, d.msg)
        if (d.op === 'service_response' && this.pending.has(d.id)) {
          const cb = this.pending.get(d.id)!
          this.pending.delete(d.id)
          try {
            const v = JSON.parse(d.values?.response_json ?? '{}')
            if (d.result !== true || d.values?.success !== true)
              throw Error(v.error || '机载服务拒绝请求')
            if (!cb.historical) this.update(v)
            cb.resolve(v)
          } catch (e) {
            cb.reject(e as Error)
          }
        }
      } catch {
        this.error = 'rosbridge 消息格式错误'
      }
    }
    ws.onopen = async () => {
      if (ws !== this.socket) return
      try {
        const snapshot = await this.call('/survey/query', {})
        if (ws !== this.socket) return
        for (const k of Object.keys(topics)) {
          const name = snapshot.topics?.[k]
          if (name && /^\/[a-zA-Z0-9_/]+$/.test(name)) this.topics[k] = name
        }
        this.applyTopics()
        this.state = 'ready'
      } catch (e) {
        lose(String(e))
      }
    }
  }
  async call(service: Service, request: Record<string, unknown>) {
    if (
      service !== '/survey/query' &&
      (this.mode !== 'wired' || this.state !== 'ready' || this.replay || this.blocked)
    )
      throw Error('当前连接禁止实机写入')
    if (
      ![
        '/hardware/config',
        '/recorder/segment',
        '/survey/start',
        '/survey/stop',
        '/survey/query',
      ].includes(service)
    )
      throw Error('服务不在白名单内')
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) throw Error('机载服务未连接')
    if (service !== '/survey/query' && Date.now() - this.last > 4500)
      throw Error('快照已过期，请重新查询机载状态')
    const id = crypto.randomUUID()
    return new Promise<Snapshot>((resolve, reject) => {
      this.pending.set(id, {
        historical: service === '/survey/query' && typeof request.id === 'string',
        resolve,
        reject,
      })
      this.socket!.send(
        JSON.stringify({
          op: 'call_service',
          service,
          args: { request_json: JSON.stringify(request) },
          id,
        }),
      )
      setTimeout(() => {
        if (this.pending.delete(id)) reject(Error('服务响应超时，请查询机载状态，勿重复启动'))
      }, 8000)
    })
  }
  openPanel(kind: string) {
    const type = kind === '3D' ? '3D' : kind
    const config =
      kind === 'Plot'
        ? {
            paths: ['x', 'y', 'z'].map((axis) => ({
              value: (this.nativeLive ? topics.radar : topics.gemini) + '.angular_velocity.' + axis,
              enabled: true,
              timestampMethod: 'receiveTime',
            })),
            xAxisVal: 'timestamp',
          }
        : kind === 'Image'
          ? { imageMode: { imageTopic: topics.image + '/compressed' } }
          : {
              topics: { [topics.cloud]: { visible: true } },
              followTf: this.nativeLive ? 'rslidar' : 'map',
            }
    this.host?.layout.addPanel({
      position: 'sibling',
      type,
      updateIfExists: true,
      getState: (existing) => ({ ...((existing ?? {}) as object), ...config }),
    })
  }
}
