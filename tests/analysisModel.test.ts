import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildResult,
  poseAt,
  pointCount,
  options,
  trajectoryCsv,
  type RawResult,
  type PoseTrack,
} from '../src/analysisModel'
const track: PoseTrack = {
  frame: 'camera_init',
  child: 'body',
  source: '/Odometry',
  rows: [
    [1, 0, 0, 1, 0, 0, 0, 1],
    [1.5, 1, 0, 1, 0, 0, 1, 0],
    [2.5, 2, 0, 1, 0, 0, 0, 1],
    [2.6, 20, 0, 1, 0, 0, 0, 1],
  ],
}
const raw: RawResult = {
  name: 'bag',
  duration: 3,
  mount: { xyz: [1, 0, 0], rpy: [0, 0, Math.PI / 2], source: 'session' },
  tracks: [track],
  scans: [0.9, 1, 1.25, 2, 2.55, 2.7].map((t) => [t, btoa('\x01\0\0\0\0\0'), 1]),
  rejected: 0,
  saved: [],
}

test('position, quaternion and XT16 extrinsics compose in measurement time', () => {
  const m = buildResult(raw, track)
  assert.deepEqual(Array.from(m.preview.pts), [1, 1, 1, -0.5, 1, 1])
  assert.equal(pointCount(m.cuts, 1.25), 2)
  assert.equal(pointCount(m.cuts, 1), 1)
  assert.equal(pointCount(m.cuts, 0.9999), 0)
  assert.equal(poseAt(m.poses, 1.25)?.v, 2)
})
test('no extrapolation, jumps or bridging gaps', () => {
  const m = buildResult(raw, track)
  for (const t of [0.9, 2, 2.55, 3]) assert.equal(poseAt(m.poses, t), undefined)
  assert.equal(m.covered, 0.5)
  assert.equal(m.distance, 1)
  assert.equal(m.segment, 2)
  assert.equal(m.jumps, 1)
  assert.equal(m.lines.length, 6)
  assert.equal(trajectoryCsv(m).split('\n').length, 5)
})
test('no implicit calibration or matching across frames and runs', () => {
  const file = {
    frame: 'camera_init',
    name: 'run/laser_map.pcd',
    data: btoa('FIELDS x y z\nTYPE F F F\nSIZE 4 4 4\nPOINTS 1\nDATA ascii\n4 5 6\n'),
  }
  const data = { ...raw, mount: null, saved: [file] }
  const m = buildResult(data, track)
  assert.equal(m.preview.pts.length, 0)
  assert.deepEqual(Array.from(m.saved!.pts), [4, 5, 6])
  assert.equal(buildResult(data, { ...track, frame: 'odom' }).saved, undefined)
  assert.equal(buildResult(data, { ...track, source: 'other/trajectory.csv' }).saved, undefined)
  const single = { ...data, tracks: [] }
  assert.equal(buildResult(single, options(single)[0]).saved?.name, file.name)
})
