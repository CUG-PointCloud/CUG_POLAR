import * as T from 'three'
import { unpackCloud } from './bagTimeline'
import { decodePcd } from './patrolMapImport'
import { elevationLimits } from './cloudElevation'

type Row = [number, number, number, number, number, number, number, number]
export type PoseTrack = { source: string; frame: string; child: string; rows: Row[] }
export type RawResult = {
  name: string
  duration: number
  tracks: PoseTrack[]
  scans: [number, string, number][]
  mount: { source: 'current' | 'session'; xyz: number[]; rpy: number[] } | null
  saved: { name: string; frame: string; data: string }[]
  rejected: number
}
export const sources: Record<string, string> = {
  '/Odometry': 'FAST-LIO',
  '/odometry/filtered': '融合定位',
  '/go2w/odom': '轮式里程计',
}
export function options(raw: RawResult) {
  const rank = (v: PoseTrack) =>
    v.source === '/Odometry'
      ? 0
      : v.source.endsWith('.csv')
        ? 1
        : v.source === '/odometry/filtered'
          ? 2
          : 3
  const tracks = raw.tracks.slice().sort((a, b) => rank(a) - rank(b))
  if (!tracks.length && raw.saved[0])
    tracks.push({ source: '仅地图', frame: raw.saved[0].frame, child: '', rows: [] })
  return tracks
}
type Pose = {
  t: number
  p: T.Vector3
  q: T.Quaternion
  d: number
  v: number
  segment: number
  vertices: number
}
type Cut = { t: number; count: number }
function lastIndex(rows: { t: number }[], t: number) {
  let lo = 0,
    hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (rows[mid].t <= t) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}
export function poseAt(rows: Pose[], t: number): Pose | undefined {
  const i = lastIndex(rows, t),
    a = rows[i],
    b = rows[i + 1]
  if (!a || a.t === t) return a
  if (!b || a.segment !== b.segment) return
  const f = (t - a.t) / (b.t - a.t)
  return {
    ...a,
    t,
    p: a.p.clone().lerp(b.p, f),
    q: a.q.clone().slerp(b.q, f),
    d: T.MathUtils.lerp(a.d, b.d, f),
    v: T.MathUtils.lerp(a.v, b.v, f),
  }
}
export function pointCount(cuts: Cut[], t: number) {
  return cuts[lastIndex(cuts, t)]?.count ?? 0
}
function cloud(pts: Float32Array<ArrayBuffer>) {
  let minZ = Infinity,
    maxZ = -Infinity
  for (let i = 2; i < pts.length; i += 3) {
    minZ = Math.min(minZ, pts[i])
    maxZ = Math.max(maxZ, pts[i])
  }
  return {
    pts,
    limits: pts.length ? elevationLimits({ pts, minZ, maxZ }).enhanced : { low: 0, high: 0 },
  }
}
export function buildResult(raw: RawResult, track: PoseTrack) {
  const poses: Pose[] = [],
    lines: number[] = [],
    cuts: Cut[] = []
  let distance = 0,
    segment = 0,
    covered = 0,
    jumps = 0,
    zMin = Infinity,
    zMax = -Infinity
  const bounds = new T.Box3()
  for (const row of track.rows) {
    const t = row[0],
      p = new T.Vector3().fromArray(row, 1),
      q = new T.Quaternion().fromArray(row, 4).normalize()
    const a = poses.at(-1)
    if (a) {
      const dt = t - a.t,
        step = a.p.distanceTo(p)
      if (dt <= 0) continue
      if (dt > 0.5 || step > 5 * dt + 0.1) {
        if (dt <= 0.5) jumps++
        segment++
      } else {
        distance += step
        covered += dt
        lines.push(...a.p.toArray(), ...p.toArray())
      }
    }
    bounds.expandByPoint(p)
    zMin = Math.min(zMin, p.z)
    zMax = Math.max(zMax, p.z)
    poses.push({ t, p, q, d: distance, v: 0, segment, vertices: lines.length / 3 })
  }
  // Smooth the velocity over a short window within one continuous segment.
  for (let i = 0; i < poses.length; i++) {
    const a = poses[i]
    let l = i,
      r = i
    while (l > 0 && poses[l - 1].segment === a.segment && a.t - poses[l].t < 0.2) l--
    while (r + 1 < poses.length && poses[r + 1].segment === a.segment && poses[r].t - a.t < 0.2) r++
    a.v = r === l ? 0 : poses[r].p.distanceTo(poses[l].p) / (poses[r].t - poses[l].t)
  }
  const buffer = new Float32Array(raw.scans.length * 1400 * 3)
  let cursor = 0
  if (raw.mount && poses.length) {
    const { xyz, rpy } = raw.mount
    const mount = new T.Matrix4()
      .makeRotationFromEuler(new T.Euler(rpy[0], rpy[1], rpy[2], 'ZYX'))
      .setPosition(new T.Vector3().fromArray(xyz))
    const point = new T.Vector3(),
      m = new T.Matrix4()
    for (const [t, data, scale] of raw.scans) {
      const pose = poseAt(poses, t)
      if (!pose) continue
      const local = unpackCloud([t, data, scale, t])
      if (local.length % 3 || local.length > 4200 || !Number.isFinite(scale) || scale <= 0) continue
      m.makeRotationFromQuaternion(pose.q).setPosition(pose.p).multiply(mount)
      const before = cursor
      for (let j = 0; j < local.length; j += 3) {
        point.fromArray(local, j)
        if (point.lengthSq() > 40000) continue
        point.applyMatrix4(m).toArray(buffer, cursor)
        cursor += 3
      }
      if (cursor > before) cuts.push({ t, count: cursor / 3 })
    }
  }
  let saved,
    problem = ''
  const file = raw.saved.find(
    (x) =>
      x.frame === track.frame &&
      (!track.source.endsWith('.csv') || track.source.split('/')[0] === x.name.split('/')[0]),
  )
  if (file) {
    try {
      const data = Uint8Array.from(atob(file.data), (x) => x.charCodeAt(0))
      saved = { ...cloud(decodePcd(data.buffer).pts), name: file.name, data }
      if (bounds.isEmpty()) bounds.setFromArray(saved.pts)
    } catch (e) {
      problem = '原图读取失败 · ' + String(e)
    }
  }
  if (!poses.length && !saved) throw Error(problem || '该任务无可用的位姿或地图')
  const start = cuts[0]?.t ?? poses[0]?.t ?? 0
  return {
    raw,
    track,
    poses,
    lines: new Float32Array(lines),
    distance,
    covered,
    segment,
    jumps,
    zMin,
    zMax,
    bounds,
    cuts,
    start,
    preview: cloud(buffer.subarray(0, cursor)),
    saved,
    problem,
  }
}
export type Result = ReturnType<typeof buildResult>
export function trajectoryCsv(m: Result) {
  return [
    'time_s,frame_id,child_frame_id,x,y,z,qx,qy,qz,qw,speed_m_s,path_m,segment',
    ...m.poses.map((a) =>
      [
        a.t,
        m.track.frame,
        m.track.child,
        ...a.p.toArray(),
        ...a.q.toArray(),
        a.v,
        a.d,
        a.segment + 1,
      ].join(','),
    ),
  ].join('\n')
}
