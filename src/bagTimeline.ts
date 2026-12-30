export const WINDOW = 6
export type VisualRow = [timestamp: number, base64: string, scale: number, release: number]
export type VisualTrack = {
  kind: 'cloud' | 'rgb' | 'depth'
  name: string
  frame: string
  rows: VisualRow[]
}
export type Row = [number, ...number[]]
export type Track = { kind: 'imu' | 'odom'; name: string; frame: string; rows: Row[] }
export type WindowData = {
  block: number
  duration: number
  warnings: Record<string, string>
  tracks: (Track | VisualTrack)[]
}

export function clock(seconds: number) {
  const ms = Math.round(seconds * 1000)
  return (
    String(Math.floor(ms / 60000)).padStart(2, '0') +
    ':' +
    String(Math.floor(ms / 1000) % 60).padStart(2, '0') +
    '.' +
    String(ms % 1000).padStart(3, '0')
  )
}

// Never show future readings or hold old frames across a dropout.
export function sampleAt(track: Track | undefined, t: number) {
  if (!track) return
  const row = track.rows.findLast((r) => r[0] <= t)
  return row && t - row[0] <= 0.5 ? row : undefined
}

export function visualAt(tracks: (VisualTrack | undefined)[], t: number) {
  const rows = tracks.map((track) => track?.rows.findLast((row) => row[3] <= t))
  const release = Math.max(...rows.map((row) => row?.[3] ?? -1))
  // A missing stream stays blank rather than showing a frame from another group.
  return rows.map((row) => (row && row[3] === release && t - row[0] <= 0.5 ? row : undefined))
}

export function unpackCloud(row?: VisualRow) {
  if (!row) return new Float32Array()
  const bytes = Uint8Array.from(atob(row[1]), (ch) => ch.charCodeAt(0))
  const xyz = new Int16Array(bytes.buffer)
  return Float32Array.from(xyz, (x) => x * row[2])
}

export function spanRows(track: Track | undefined, previous: WindowData | undefined, t: number) {
  if (!track) return []
  const from = previous?.tracks.find(
    (s): s is Track =>
      (s.kind === 'imu' || s.kind === 'odom') && s.name === track.name && s.frame === track.frame,
  )
  const first = track.rows[0][0]
  return [
    ...(from?.rows.filter((r) => r[0] >= t - 4 && r[0] < first) ?? []),
    ...track.rows.filter((r) => r[0] >= t - 4 && r[0] <= t),
  ]
}
