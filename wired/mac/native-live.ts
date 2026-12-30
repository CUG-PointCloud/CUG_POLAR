// Local preview -> read-only Foxglove WebSocket, using the same ROS 2 CDR encoders as MCAP.
import { WebSocketServer, WebSocket } from 'ws'
import { createInterface } from 'node:readline'
import { get } from 'node:http'
import { spawn } from 'node:child_process'
import { inflateSync } from 'node:zlib'
import {
  definitions,
  encodeAlert,
  encodeCloud,
  encodeImage,
  encodeImu,
  encodeOccupancyGrid,
  encodeOdometry,
  encodePath,
  encodeTwist,
} from '../../src/data/ros2'

const protocol = 'foxglove.websocket.v1'
const origin = 'http://127.0.0.1:8765'
const url = origin + '/?ds=foxglove-websocket&ds.url=ws%3A%2F%2F127.0.0.1%3A8767&openIn=web'
const types = {
  xt: ['/lidar_points', 'sensor_msgs/msg/PointCloud2'],
  xyz: ['/utlidar/cloud', 'sensor_msgs/msg/PointCloud2'],
  reg: ['/cloud_registered', 'sensor_msgs/msg/PointCloud2'],
  map3d: ['/go2w/map3d', 'sensor_msgs/msg/PointCloud2'],
  map2d: ['/projected_map', 'nav_msgs/msg/OccupancyGrid'],
  wheelOdom: ['/go2w/odom', 'nav_msgs/msg/Odometry'],
  ekfOdom: ['/odometry/filtered', 'nav_msgs/msg/Odometry'],
  plannedPath: ['/planned_path', 'nav_msgs/msg/Path'],
  cmdVel: ['/cmd_vel', 'geometry_msgs/msg/Twist'],
  color: ['/camera/color/image_raw/compressed', 'sensor_msgs/msg/CompressedImage'],
  depth: ['/go2w/depth_preview/compressed', 'sensor_msgs/msg/CompressedImage'],
  dogImu:['/dog_imu_raw','sensor_msgs/msg/Imu'],
  gemini:['/camera/gyro_accel/sample','sensor_msgs/msg/Imu'],
  radar: ['/utlidar/imu', 'sensor_msgs/msg/Imu'],
  body: ['/go2w/body/imu', 'sensor_msgs/msg/Imu'],
  telemetry: ['/go2w/telemetry', 'std_msgs/msg/String'],
  status: ['/go2w/live/status', 'std_msgs/msg/String'],
} as const
type Key = keyof typeof types
const keys = Object.keys(types) as Key[]
const channels = keys.map((key, id) => {
  const [topic, schemaName] = types[key]
  return {
    id: id + 1,
    topic,
    schemaName,
    encoding: 'cdr',
    schemaEncoding: 'ros2msg',
    schema: definitions[schemaName],
  }
})
const clients = new Map<WebSocket, Map<number, Key>>()
const server = new WebSocketServer({
  host: '127.0.0.1',
  port: 8767,
  maxPayload: 16384,
  perMessageDeflate: false,
  verifyClient: ({ origin: src, req }) =>
    src === origin &&
    req.headers.host === '127.0.0.1:8767' &&
    req.headers['sec-websocket-protocol']?.split(',').some((x) => x.trim() === protocol) === true,
  handleProtocols: () => protocol,
})
server.on('connection', (socket) => {
  const subs = new Map<number, Key>()
  clients.set(socket, subs)
  socket.on('close', () => clients.delete(socket))
  socket.on('error', () => socket.terminate())
  socket.send(
    JSON.stringify({
      op: 'serverInfo',
      name: 'POLAR · 有线实时与建图预览',
      capabilities: [],
      supportedEncodings: ['cdr'],
      metadata: {},
      sessionId: String(process.pid),
    }),
  )
  socket.send(JSON.stringify({ op: 'advertise', channels }))
  socket.on('message', (raw, binary) => {
    try {
      if (binary) return socket.close(1003)
      const msg = JSON.parse(raw.toString())
      if (msg.op === 'subscribe') {
        for (const { id, channelId } of msg.subscriptions) {
          if (
            Number.isInteger(id) &&
            id >= 0 &&
            id <= 0xffffffff &&
            Number.isInteger(channelId) &&
            keys[channelId - 1] &&
            subs.size < 32
          )
            subs.set(id, keys[channelId - 1])
        }
      } else if (msg.op === 'unsubscribe') {
        for (const id of msg.subscriptionIds) subs.delete(id)
      }
    } catch {
      socket.close(1007)
    }
  })
})
function send(key: Key, t: bigint, build: () => Uint8Array) {
  let payload: Uint8Array | undefined
  for (const [socket, subs] of clients) {
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 3_000_000) continue
    for (const [id, topic] of subs) {
      if (topic !== key) continue
      payload ??= build()
      const data = Buffer.allocUnsafe(payload.length + 13)
      data[0] = 1
      data.writeUInt32LE(id, 1)
      data.writeBigUInt64LE(t, 5)
      data.set(payload, 13)
      socket.send(data)
    }
  }
}
let speed: number | undefined,
  sportTime = 0
function batch(b: any) {
  const now = Date.now(),
    t = BigInt(now) * 1000000n
  for (const key of ['xt', 'xyz', 'reg', 'map3d'] as const) {
    if (!b[key]) continue
    send(key, t, () => {
      const raw = Buffer.from(b[key], 'base64')
      const frame = key === 'xt' ? 'rslidar' : key === 'xyz' ? 'utlidar_lidar' : 'map'
      return encodeCloud(t, new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4), frame)
    })
  }
  if (b.wheelOdom) {
    send('wheelOdom', t, () => encodeOdometry(t, 'odom', 'base_link', b.wheelOdom))
  }
  if (b.ekfOdom) {
    send('ekfOdom', t, () => encodeOdometry(t, 'map', 'base_link', b.ekfOdom))
  }
  if (b.map2d?.data) {
    send('map2d', t, () => {
      const bytes = inflateSync(Buffer.from(b.map2d.data, 'base64'))
      return encodeOccupancyGrid(t, 'map', {
        w: b.map2d.w,
        h: b.map2d.h,
        res: b.map2d.res,
        ox: b.map2d.ox,
        oy: b.map2d.oy,
        data: bytes,
      })
    })
  }
  if (Array.isArray(b.plannedPath)) {
    send('plannedPath', t, () => encodePath(t, 'map', b.plannedPath))
  }
  if (b.cmdVel) {
    send('cmdVel', t, () => encodeTwist(b.cmdVel.vx, b.cmdVel.vy, b.cmdVel.wz))
  }
  for (const key of ['color', 'depth'] as const) {
    if (b[key])
      send(key, t, () =>
        encodeImage(t, Buffer.from(b[key], 'base64'), 'camera_' + key + '_optical_frame'),
      )
  }
  for (const key of ['radar', 'body','dogImu','gemini'] as const) {
    const list = b[key]??[],
      last = list.at(-1)?.[0]
    for (const [at, wx, wy, wz, ax, ay, az] of list) {
      const stamp = t - BigInt(Math.round(Math.min(1, Math.max(0, last - at)) * 1e9))
      send(key, stamp, () => encodeImu(stamp, { t: at, wx, wy, wz, ax, ay, az, source: key }))
    }
  }
  if (b.sport) {
    speed = Math.hypot(...b.sport.velocity.slice(0, 2))
    sportTime = now
  }
  if (b.telemetry)
    send('telemetry', t, () =>
      encodeAlert(
        JSON.stringify({
          ...b.telemetry,
          temps:b.temps,
          state: now - sportTime < 1400 ? speed?.toFixed(2) + ' m/s' : undefined,
        }),
      ),
    )
  send('status', t, () =>
    encodeAlert(
      JSON.stringify({
        xtFrames: b.xtCount,
        nearFrames: b.frames,
        wheelOdom: b.wheelOdom,
        ekfOdom: b.ekfOdom,
        bridgeStatus: b.bridgeStatus,
        mode: b.sport?.mode,
      }),
    ),
  )
}
function connect() {
  if (!clients.size) {
    setTimeout(connect, 1000)
    return
  }
  const req = get(
    { hostname: '127.0.0.1', port: 8776, path: '/stream', headers: { Accept: 'text/event-stream' } },
    (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        return
      }
      const lines = createInterface({ input: res })
      lines.on('line', (line) => {
        if (!clients.size) {
          req.destroy()
          return
        }
        if (line.startsWith('data: ')) {
          try {
            batch(JSON.parse(line.slice(6)))
          } catch (e) {
            console.warn('Skipping invalid frame', String(e).slice(0, 100))
          }
        }
      })
      res.on('error', () => req.destroy())
    },
  )
  req.setTimeout(5000, () => req.destroy())
  req.on('error', () => {})
  req.once('close', () => setTimeout(connect, 1000))
}
server.on('listening', () => {
  console.log('POLAR · Lichtblick 实机预览', url)
  connect()
  if (!process.argv.includes('--no-browser')) spawn('open', [url])
})
