import { CdrReader } from '@foxglove/cdr'
import { McapStreamReader, McapWriter, type Channel } from '@mcap/core'
import { previewJPEG } from './image'
import { type Archive, type Pose, importedId, imuTopics, isImuSource, poseTime } from './model'
import {
  definitions,
  encodeImu,
  encodeImage,
  encodePose,
  encodeCloud,
  encodeAlert,
  readString,
  readBytes,
  readImu,
  readCloud,
} from './ros2'

const sessionName = 'go2w/session-v1'
type SchemaName = keyof typeof definitions
type Entry = { topic: string; schema: SchemaName; t: number; encode: (ns: bigint) => Uint8Array }

function entries(a: Archive) {
  const rows: Entry[] = []
  for (const s of a.samples) {
    if (!isImuSource(s.source)) throw new Error('IMU 数据源无对应 ROS 话题。')
    rows.push({
      t: s.t,
      topic: imuTopics[s.source]!,
      schema: 'sensor_msgs/msg/Imu',
      encode: (ns) => encodeImu(ns, s),
    })
  }
  const scans = a.clouds?.length ? a.clouds : a.cloud ? [{ t: 0, points: a.cloud, frame: 'map' }] : []
  for (const scan of scans) {
    rows.push({
      t: scan.t,
      topic: '/lidar_points',
      schema: 'sensor_msgs/msg/PointCloud2',
      encode: (ns) => encodeCloud(ns, scan.points, scan.frame),
    })
  }
  for (const f of a.images ?? []) {
    rows.push({
      t: f.t,
      topic: '/camera/color/image_raw/compressed',
      schema: 'sensor_msgs/msg/CompressedImage',
      encode: (ns) => encodeImage(ns, f.data),
    })
  }
  for (const f of a.depthPreviews ?? []) {
    rows.push({
      t: f.t,
      topic: '/go2w/depth_preview/compressed',
      schema: 'sensor_msgs/msg/CompressedImage',
      encode: (ns) => encodeImage(ns, f.data, 'camera_depth_optical_frame'),
    })
  }
  for (const f of a.telemetry ?? []) {
    rows.push({
      t: f.t,
      topic: '/go2w/telemetry',
      schema: 'std_msgs/msg/String',
      encode: () => encodeAlert(f.data),
    })
  }
  for (const event of a.events ?? []) {
    rows.push({
      t: event.t,
      topic: '/go2w/alert',
      schema: 'std_msgs/msg/String',
      encode: () => encodeAlert(event.label),
    })
  }
  a.trajectory?.forEach((p, i, list) => {
    rows.push({
      t: poseTime(p, i, list.length, a.duration),
      topic: '/go2w/pose',
      schema: 'geometry_msgs/msg/PoseStamped',
      encode: (ns) => encodePose(ns, p),
    })
  })
  if (!rows.length) throw new Error('没有可写入 MCAP 的观测数据。')
  return rows.sort((x, y) => x.t - y.t)
}

/** Portable ROS 2 preview. Only data present in Archive is encoded. In particular,
 * XYZ snapshots do not fabricate ring/intensity fields or original lidar timestamps.
 */
export async function toMCAP(a: Archive): Promise<Uint8Array<ArrayBuffer>> {
  const blocks: Uint8Array[] = []
  let size = 0
  const writer = new McapWriter({
    writable: {
      position: () => BigInt(size),
      async write(buf) {
        blocks.push(buf.slice())
        size += buf.length
      },
    },
  })
  const rows = entries(a)
  await writer.start({ profile: 'ros2', library: 'go2w-survey' })
  const { id, created, duration, sources, config, plan, events } = a
  const session = JSON.stringify({ id, created, duration, sources, config, plan, events })
  await writer.addMetadata({ name: sessionName, metadata: new Map([['json', session]]) })
  const schemas = new Map<SchemaName, number>()
  const channels = new Map<string, { id: number; seq: number }>()
  const epoch = BigInt(Math.round(created)) * 1000000n
  for (const row of rows) {
    if (!Number.isFinite(row.t) || row.t < 0) throw new Error('MCAP 数据时间无效。')
    let channel = channels.get(row.topic)
    if (!channel) {
      let schemaId = schemas.get(row.schema)
      if (schemaId === undefined) {
        schemaId = await writer.registerSchema({
          name: row.schema,
          encoding: 'ros2msg',
          data: new TextEncoder().encode(definitions[row.schema] + '\n'),
        })
        schemas.set(row.schema, schemaId)
      }
      channel = {
        seq: 0,
        id: await writer.registerChannel({
          schemaId,
          topic: row.topic,
          messageEncoding: 'cdr',
          metadata: new Map(),
        }),
      }
      channels.set(row.topic, channel)
    }
    const ns = epoch + BigInt(Math.round(row.t * 1e9))
    await writer.addMessage({
      channelId: channel.id,
      sequence: channel.seq++,
      logTime: ns,
      publishTime: ns,
      data: row.encode(ns),
    })
  }
  await writer.end()
  const file = new Uint8Array(size)
  let offset = 0
  for (const block of blocks) {
    file.set(block, offset)
    offset += block.length
  }
  return file
}

function imuSource(topic: string) {
  if (/body|lowstate/i.test(topic)) return 'body'
  if (/utlidar|radar/i.test(topic)) return 'radar'
  if (/camera|335l|gemini/i.test(topic)) return 'gemini'
  return undefined
}

// Imports are always assigned a fresh key. Config and plan remain read-only
// historical metadata and are never applied to live controls.
function readSession(a: Archive, json: string) {
  const data = JSON.parse(json) as Partial<Archive>
  if (
    data.created == null ||
    !Number.isSafeInteger(data.created) ||
    data.created < 0 ||
    data.duration == null ||
    !Number.isFinite(data.duration) ||
    data.duration < 0
  ) {
    throw new Error('MCAP 归档时间无效。')
  }
  a.created = data.created
  a.duration = data.duration
  a.config = data.config ?? null
  a.plan = data.plan
  if (Array.isArray(data.events)) {
    a.events = data.events.filter(
      (e) => e && Number.isFinite(e.t) && e.t >= 0 && e.t <= a.duration && typeof e.label === 'string',
    )
  }
  if (Array.isArray(data.sources)) {
    a.sources = Array.from(
      new Set(data.sources.filter((s) => isImuSource(s) || s === 'image' || s === 'cloud')),
    )
  }
}

export async function readMCAP(file: File): Promise<Archive> {
  const a: Archive = {
    id: importedId(),
    created: Date.now(),
    duration: 0,
    config: null,
    samples: [],
    sources: [],
  }
  const reader = new McapStreamReader()
  const schemas = new Map<number, string>()
  const channels = new Map<number, Channel>()
  const poses: (Pose & { t: number })[] = []
  const images: NonNullable<Archive['images']> = []
  const alerts: NonNullable<Archive['events']> = []
  const scans: NonNullable<Archive['clouds']> = []
  let epoch: bigint | undefined
  let first: bigint | undefined
  let last: bigint | undefined
  // Read in bounded chunks. Large field bags belong in the indexed native player.
  const stream = file.stream().getReader()
  try {
    while (true) {
      const chunk = await stream.read()
      if (chunk.done) break
      reader.append(chunk.value)
      for (let rec = reader.nextRecord(); rec; rec = reader.nextRecord()) {
        if (rec.type === 'Schema') {
          schemas.set(rec.id, rec.name)
        } else if (rec.type === 'Channel') {
          channels.set(rec.id, rec)
        } else if (rec.type === 'Metadata' && rec.name === sessionName && first === undefined) {
          readSession(a, rec.metadata.get('json') ?? '{}')
          epoch = BigInt(a.created) * 1000000n
        } else if (rec.type === 'Message') {
          const c = channels.get(rec.channelId)
          if (c?.messageEncoding !== 'cdr') continue
          const type = schemas.get(c.schemaId) ?? ''
          if (
            !Object.hasOwn(definitions, type) &&
            type !== 'nav_msgs/msg/Odometry' &&
            type !== 'sensor_msgs/msg/Image'
          )
            continue
          const r = new CdrReader(rec.data)
          let frame = ''
          if (type !== 'std_msgs/msg/String') {
            r.int32()
            r.uint32()
            frame = readString(r)
          }
          const t = Number(rec.logTime - (epoch ?? first ?? rec.logTime)) / 1e9
          switch (type) {
            case 'std_msgs/msg/String': {
              if (c.topic === '/go2w/telemetry') {
                ;(a.telemetry ??= []).push({ t, data: readString(r) })
                break
              }
              if (c.topic !== '/go2w/alert') continue
              alerts.push({ t, label: readString(r) })
              break
            }
            case 'sensor_msgs/msg/Imu': {
              const source = imuSource(c.topic)
              if (!source) continue // never attribute arbitrary IMU data to a specific device
              a.samples.push(readImu(r, source, t))
              if (!a.sources.includes(source)) a.sources.push(source)
              break
            }
            case 'sensor_msgs/msg/Image': {
              if (c.topic !== '/camera/color/image_raw') continue
              const data = await previewJPEG(r)
              if (!data) continue
              images.push({ t, data })
              if (!a.sources.includes('image')) a.sources.push('image')
              break
            }
            case 'sensor_msgs/msg/CompressedImage': {
              const format = readString(r)
              if (c.topic === '/go2w/depth_preview/compressed') {
                const encoded = readBytes(r)
                if (encoded.length < 16 * 1024 * 1024)
                  (a.depthPreviews ??= []).push({ t, data: encoded.slice() })
                break
              }
              if (/depth/i.test(c.topic) || !/jpeg|jpg|png/i.test(format)) continue
              const encoded = readBytes(r)
              if (encoded.length > 16 * 1024 * 1024) continue
              images.push({ t, data: encoded.slice() })
              if (!a.sources.includes('image')) a.sources.push('image')
              break
            }
            case 'sensor_msgs/msg/PointCloud2': {
              if (c.topic !== '/lidar_points' && c.topic !== '/cloud_registered') continue
              const points = readCloud(r)
              if (!points.length) continue
              scans.push({ t, points, frame })
              if (!a.sources.includes('cloud')) a.sources.push('cloud')
              break
            }
            case 'geometry_msgs/msg/PoseStamped':
            case 'nav_msgs/msg/Odometry': {
              if (type === 'nav_msgs/msg/Odometry') readString(r) // child_frame_id
              const x = r.float64(),
                y = r.float64(),
                z = r.float64()
              if (![x, y, z].every(Number.isFinite)) continue
              poses.push({ t, x, y, z })
              break
            }
          }
          if (first === undefined || rec.logTime < first) first = rec.logTime
          if (last === undefined || rec.logTime > last) last = rec.logTime
          epoch ??= rec.logTime
        }
      }
    }
  } finally {
    stream.releaseLock()
  }
  if (!reader.done()) throw new Error('MCAP 文件不完整。')
  if (first == null || last == null || epoch == null) {
    throw new Error('无可识别的 Go2-W ROS 2 话题，请使用 Lichtblick 原生回放。')
  }
  const start = first < epoch ? first : epoch
  const offset = Number(epoch - start) / 1e9
  a.created = Number(start / 1000000n)
  a.duration = Math.max(a.duration, Number(last - start) / 1e9)
  if (a.duration > 7 * 86400) throw new Error('MCAP 时间跨度异常，请检查时钟。')
  for (const series of [
    a.samples,
    poses,
    images,
    scans,
    alerts,
    a.depthPreviews ?? [],
    a.telemetry ?? [],
  ]) {
    if (offset) for (const item of series) item.t += offset
    series.sort((x, y) => x.t - y.t)
  }
  if (alerts.length) a.events = alerts
  if (poses.length) a.trajectory = poses
  if (images.length) a.images = images
  if (scans.length) {
    // Prefer the registered cloud when both raw and registered topics exist.
    const registered = scans.filter(
      (s) => s.frame === 'map' || s.frame === 'camera_init' || s.frame === 'odom',
    )
    a.clouds = registered.length ? registered : scans
    a.cloud = a.clouds[0]!.points
  }
  return a
}
