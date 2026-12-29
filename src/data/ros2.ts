import { CdrReader, CdrWriter } from '@foxglove/cdr'
import { checkCloud } from './formats'
import type { Pose, Sample } from './model'

// ROS 2 ros2msg schemas. The delimiter and recursively embedded message
// definitions let Lichtblick resolve the types without a local ROS install.
const dep = (name: string, fields: string) => '\n' + '='.repeat(80) + '\nMSG: ' + name + '\n' + fields
const header =
  dep('std_msgs/Header', 'builtin_interfaces/Time stamp\nstring frame_id') +
  dep('builtin_interfaces/Time', 'int32 sec\nuint32 nanosec')
const xyz = 'float64 x\nfloat64 y\nfloat64 z'
const quat = dep('geometry_msgs/Quaternion', xyz + '\nfloat64 w')

export const definitions = {
  'std_msgs/msg/String': 'string data',
  'sensor_msgs/msg/Imu':
    `std_msgs/Header header
geometry_msgs/Quaternion orientation
float64[9] orientation_covariance
geometry_msgs/Vector3 angular_velocity
float64[9] angular_velocity_covariance
geometry_msgs/Vector3 linear_acceleration
float64[9] linear_acceleration_covariance` +
    header +
    quat +
    dep('geometry_msgs/Vector3', xyz),
  'sensor_msgs/msg/PointCloud2':
    `std_msgs/Header header
uint32 height
uint32 width
sensor_msgs/PointField[] fields
bool is_bigendian
uint32 point_step
uint32 row_step
uint8[] data
bool is_dense` +
    header +
    dep(
      'sensor_msgs/PointField',
      `uint8 INT8=1
uint8 UINT8=2
uint8 INT16=3
uint8 UINT16=4
uint8 INT32=5
uint8 UINT32=6
uint8 FLOAT32=7
uint8 FLOAT64=8
string name
uint32 offset
uint8 datatype
uint32 count`,
    ),
  'sensor_msgs/msg/CompressedImage': 'std_msgs/Header header\nstring format\nuint8[] data' + header,
  'geometry_msgs/msg/PoseStamped':
    'std_msgs/Header header\ngeometry_msgs/Pose pose' +
    header +
    dep('geometry_msgs/Pose', 'geometry_msgs/Point position\ngeometry_msgs/Quaternion orientation') +
    dep('geometry_msgs/Point', xyz) +
    quat,
  'geometry_msgs/msg/Twist':
    'geometry_msgs/Vector3 linear\ngeometry_msgs/Vector3 angular' + dep('geometry_msgs/Vector3', xyz),
  'nav_msgs/msg/Odometry':
    `std_msgs/Header header
string child_frame_id
geometry_msgs/PoseWithCovariance pose
geometry_msgs/TwistWithCovariance twist` +
    header +
    dep('geometry_msgs/PoseWithCovariance', 'geometry_msgs/Pose pose\nfloat64[36] covariance') +
    dep('geometry_msgs/Pose', 'geometry_msgs/Point position\ngeometry_msgs/Quaternion orientation') +
    dep('geometry_msgs/Point', xyz) +
    quat +
    dep('geometry_msgs/TwistWithCovariance', 'geometry_msgs/Twist twist\nfloat64[36] covariance') +
    dep('geometry_msgs/Twist', 'geometry_msgs/Vector3 linear\ngeometry_msgs/Vector3 angular') +
    dep('geometry_msgs/Vector3', xyz),
  'nav_msgs/msg/Path':
    'std_msgs/Header header\ngeometry_msgs/PoseStamped[] poses' +
    header +
    dep('geometry_msgs/PoseStamped', 'std_msgs/Header header\ngeometry_msgs/Pose pose') +
    dep('geometry_msgs/Pose', 'geometry_msgs/Point position\ngeometry_msgs/Quaternion orientation') +
    dep('geometry_msgs/Point', xyz) +
    quat,
  'nav_msgs/msg/OccupancyGrid':
    'std_msgs/Header header\nnav_msgs/MapMetaData info\nint8[] data' +
    header +
    dep(
      'nav_msgs/MapMetaData',
      'builtin_interfaces/Time map_load_time\nfloat32 resolution\nuint32 width\nuint32 height\ngeometry_msgs/Pose origin',
    ) +
    dep('geometry_msgs/Pose', 'geometry_msgs/Point position\ngeometry_msgs/Quaternion orientation') +
    dep('geometry_msgs/Point', xyz) +
    quat,
}

// CDR strings store a byte count including a trailing NUL. Labels may be
// Chinese, so using the JavaScript string length here would truncate them.
export function encodeAlert(label: string) {
  return new CdrWriter().uint8Array(new TextEncoder().encode(label + '\0'), true).data
}

function stamped(ns: bigint, frame: string, size: number) {
  return new CdrWriter({ size })
    .int32(Number(ns / 1000000000n))
    .uint32(Number(ns % 1000000000n))
    .string(frame)
}

const zeros = new Float64Array(9)
const orientationUnknown = new Float64Array([-1, 0, 0, 0, 0, 0, 0, 0, 0])

export function encodeImu(ns: bigint, s: Sample) {
  return stamped(ns, s.source + '_imu', 384)
    .float64Array([0, 0, 0, 1])
    .float64Array(orientationUnknown)
    .float64(s.wx)
    .float64(s.wy)
    .float64(s.wz)
    .float64Array(zeros)
    .float64(s.ax)
    .float64(s.ay)
    .float64(s.az)
    .float64Array(zeros).data
}

export function encodePose(ns: bigint, p: Pose) {
  return stamped(ns, 'map', 96)
    .float64(p.x)
    .float64(p.y)
    .float64(p.z ?? 0)
    .float64Array([0, 0, 0, 1]).data
}

const zeroCov36 = new Float64Array(36)

export function encodeTwist(vx: number, vy: number, wz: number) {
  return new CdrWriter({ size: 64 }).float64(vx).float64(vy).float64(0).float64(0).float64(0).float64(wz)
    .data
}

export function encodeOdometry(
  ns: bigint,
  frame: string,
  childFrame: string,
  o: { x: number; y: number; z?: number; yaw: number; vx?: number; vy?: number; wz?: number },
) {
  const half = o.yaw * 0.5
  return stamped(ns, frame, 768)
    .string(childFrame)
    .float64(o.x)
    .float64(o.y)
    .float64(o.z ?? 0)
    .float64Array([0, 0, Math.sin(half), Math.cos(half)])
    .float64Array(zeroCov36)
    .float64(o.vx ?? 0)
    .float64(o.vy ?? 0)
    .float64(0)
    .float64(0)
    .float64(0)
    .float64(o.wz ?? 0)
    .float64Array(zeroCov36).data
}

export function encodePath(ns: bigint, frame: string, points: [number, number][]) {
  const w = stamped(ns, frame, 128 + points.length * 80).sequenceLength(points.length)
  const sec = Number(ns / 1000000000n)
  const nanosec = Number(ns % 1000000000n)
  for (const [x, y] of points) {
    w.int32(sec).uint32(nanosec).string(frame).float64(x).float64(y).float64(0.05).float64Array([0, 0, 0, 1])
  }
  return w.data
}

export function encodeOccupancyGrid(
  ns: bigint,
  frame: string,
  g: { w: number; h: number; res: number; ox: number; oy: number; data: Int8Array | Uint8Array },
) {
  const sec = Number(ns / 1000000000n)
  const nanosec = Number(ns % 1000000000n)
  const bytes = new Uint8Array(g.data.buffer, g.data.byteOffset, g.data.byteLength)
  return stamped(ns, frame, 256 + bytes.length)
    .int32(sec)
    .uint32(nanosec)
    .float32(g.res)
    .uint32(g.w)
    .uint32(g.h)
    .float64(g.ox)
    .float64(g.oy)
    .float64(0)
    .float64Array([0, 0, 0, 1])
    .uint8Array(bytes, true).data
}

export function encodeImage(ns: bigint, data: Uint8Array, frame = 'camera_color_optical_frame') {
  const format = data[0] === 137 && data[1] === 80 ? 'png' : 'jpeg'
  return stamped(ns, frame, data.length + 96)
    .string(format)
    .uint8Array(data, true).data
}

export function encodeCloud(ns: bigint, points: Float32Array, frame = 'map') {
  checkCloud(points)
  const bytes = new Uint8Array(points.buffer, points.byteOffset, points.byteLength)
  const writer = stamped(ns, frame, bytes.length + 192)
    .uint32(1)
    .uint32(points.length / 3)
    .sequenceLength(3)
  ;['x', 'y', 'z'].forEach((axis, index) =>
    writer
      .string(axis)
      .uint32(index * 4)
      .uint8(7)
      .uint32(1),
  )
  const isBigEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 0
  return writer.uint8(+isBigEndian).uint32(12).uint32(bytes.length).uint8Array(bytes, true).uint8(1).data
}

// A CDR payload is often a view into a larger MCAP chunk. Check relative
// bounds before reading variable-length arrays, even when they fit the chunk.
export function readString(r: CdrReader) {
  const n = r.uint32()
  if (n > r.byteLength - r.offset || n > 65536) throw new Error('CDR 字符串长度无效。')
  return r.string(n)
}

export function readBytes(r: CdrReader) {
  const n = r.sequenceLength()
  if (n > r.byteLength - r.offset) throw new Error('CDR 数据不完整。')
  return r.uint8Array(n)
}

export function readImu(r: CdrReader, source: string, t: number): Sample {
  r.float64Array(13) // quaternion and orientation covariance
  const wx = r.float64(),
    wy = r.float64(),
    wz = r.float64()
  r.float64Array(9)
  const ax = r.float64(),
    ay = r.float64(),
    az = r.float64()
  r.float64Array(9)
  if (![wx, wy, wz, ax, ay, az].every(Number.isFinite)) {
    throw new Error('IMU 含无效读数。')
  }
  return { t, source, wx, wy, wz, ax, ay, az }
}

export function readCloud(r: CdrReader) {
  const h = r.uint32(),
    w = r.uint32(),
    fieldCount = r.sequenceLength()
  const fields = new Map<string, { offset: number; type: number }>()
  if (fieldCount > 256) throw new Error('PointCloud2 字段过多。')
  for (let i = 0; i < fieldCount; i++) {
    const name = readString(r),
      offset = r.uint32(),
      type = r.uint8(),
      count = r.uint32()
    if (count === 1) fields.set(name, { offset, type })
  }
  const little = !r.uint8(),
    step = r.uint32(),
    row = r.uint32()
  const bytes = readBytes(r)
  r.uint8() // is_dense
  const axes = ['x', 'y', 'z'].map((name) => {
    const field = fields.get(name)
    if (!field || ![7, 8].includes(field.type) || field.offset + (field.type === 7 ? 4 : 8) > step) {
      throw new Error('PointCloud2 缺少浮点 XYZ 字段。')
    }
    return field
  })
  if (step < 12 || w * step > row || h * row > bytes.length || w * h > 4_000_000) {
    throw new Error('点云尺寸无效或单帧超过 400 万点，请使用 Lichtblick 原生回放。')
  }
  if (!h || !w) return new Float32Array()
  // Fast path for our own packed Float32 XYZ snapshots.
  if (
    step === 12 &&
    row === 12 * w &&
    little &&
    axes.every((f, i) => f.offset === i * 4 && f.type === 7) &&
    new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
  ) {
    const copy = new Float32Array(bytes.slice(0, row * h).buffer)
    if (copy.every(Number.isFinite)) return copy
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const points = new Float32Array(w * h * 3)
  let write = 0
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const base = row * y + step * x
      const before = write
      for (const { offset, type } of axes) {
        const value =
          type === 7 ? view.getFloat32(base + offset, little) : view.getFloat64(base + offset, little)
        if (!Number.isFinite(Math.fround(value))) {
          write = before
          break
        }
        points[write++] = value
      }
    }
  }
  return points.subarray(0, write)
}
