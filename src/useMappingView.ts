import { useMemo } from 'react'
import type { Feed } from './Live'
import type { HumbleJob } from './HumbleLaunch'
import { useExploreStream } from './ExplorePreview'
import { shiftCloudToOrigin } from './data/odom'

const empty = new Float32Array()

// One stream, one coordinate frame for both the health and mission pages.
// A body-frame XT scan must never be used as a world-frame map.
export function useMappingView(feed?: Feed, job?: HumbleJob) {
  const online = !!feed?.conn.connected && !feed.conn.offline
  const exploring = online && !!job?.running && job.kind === 'explore'
  const stream = useExploreStream(exploring, job?.preview)
  const { frame, matchedCloud } = stream
  const locked = exploring && !!frame?.quality
  const freshReg = !!feed?.reg.length && feed.fresh('reg')
  const freshMap = !!feed?.map3d.length && feed.fresh('map3d')
  const mapping = online && (!!(job?.running && ['mapping', 'explore', 'start'].includes(job.kind)) ||
    freshReg || freshMap)
  const ox = frame?.anchor?.[0] ?? feed?.ekfOrigin?.x ?? 0
  const oy = frame?.anchor?.[1] ?? feed?.ekfOrigin?.y ?? 0
  const raw = freshMap ? feed!.map3d : freshReg ? feed!.reg : mapping ? feed!.map3d : empty
  const cloud = useMemo(() => locked ? matchedCloud : shiftCloudToOrigin(raw, ox, oy, 0.45),
    [locked, matchedCloud, raw, ox, oy])
  const stable = feed?.ekfOdom
  const pose = frame?.pose ? { x: frame.pose[0], y: frame.pose[1] }
    : !locked && stable ? { x: stable.x, y: stable.y } : undefined
  const yaw = frame?.pose ? (frame.pose[2] ?? 0) * Math.PI / 180 : locked ? 0 : stable?.yaw ?? 0
  const trail = useMemo(() => frame?.trail?.map(([x, y]) => ({ x, y })), [frame?.trail])
  const grid = useMemo(() => locked || !feed?.map2d ? undefined
    : { ...feed.map2d, ox: feed.map2d.ox - ox, oy: feed.map2d.oy - oy },
    [locked, feed?.map2d, ox, oy])
  const route = useMemo(() => exploring
    ? (frame?.nav_path ?? []).map(([x, y]) => ({ x, y }))
    : (feed?.plannedPath ?? []).map(({x, y}) => ({x: x - ox, y: y - oy})),
    [exploring, frame?.nav_path, feed?.plannedPath, ox, oy])
  const live = online && !!pose && (frame?.pose ? !stream.delayed && !stream.stale('0') &&
    frame.quality?.ok !== false : !!feed?.fresh('ekfOdom'))
  return { ...stream, mapping, locked, cloud, grid, pose, yaw, live, route,
    trail: locked ? trail : feed?.ekfPath, compare: locked ? undefined : feed?.wheelPath }
}
