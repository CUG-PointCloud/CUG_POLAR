import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clock,
  visualAt,
  sampleAt,
  unpackCloud,
  spanRows,
  type Track,
  type VisualTrack,
} from '../src/bagTimeline'
test('camera and cloud groups switch together and never display an older unmatched frame', () => {
  const cloud: VisualTrack = {
    name: 'points',
    frame: 'xt',
    kind: 'cloud',
    rows: [
      [0.1, 'data', 1, 0.13],
      [0.27, 'data', 1, 0.27],
    ],
  }
  const rgb: VisualTrack = {
    name: 'color',
    frame: 'camera',
    kind: 'rgb',
    rows: [[0.13, 'image', 1, 0.13]],
  }
  assert.deepEqual(visualAt([cloud, rgb], 0.11), [undefined, undefined])
  assert.deepEqual(visualAt([cloud, rgb], 0.15), [cloud.rows[0], rgb.rows[0]])
  assert.deepEqual(visualAt([cloud, rgb], 0.3), [cloud.rows[1], undefined])
  assert.deepEqual(visualAt([cloud, rgb], 1), [undefined, undefined])
})
test('numeric streams do not leak future or stale data and IMU trace merges overlapping blocks', () => {
  const a: Track = {
    name: 'imu',
    kind: 'imu',
    frame: 'sensor',
    rows: [
      [5.4, 1],
      [5.9, 2],
    ],
  }
  const b: Track = {
    ...a,
    rows: [
      [5.9, 2],
      [6.02, 3],
      [6.15, 4],
    ],
  }
  assert.equal(sampleAt(a, 4), undefined)
  assert.equal(sampleAt(a, 5.41), a.rows[0])
  assert.equal(sampleAt(a, 6.5), undefined)
  assert.deepEqual(spanRows(b, { block: 0, tracks: [a], duration: 10, warnings: {} }, 6.05), [
    [5.4, 1],
    [5.9, 2],
    [6.02, 3],
  ])
  assert.equal(clock(251.8271), '04:11.827')
})
test('quantized points restore XYZ in metres', () => {
  const base64 = Buffer.from(new Int16Array([-500, 0, 250]).buffer).toString('base64')
  assert.deepEqual([...unpackCloud([0, base64, 0.002, 0])], [-1, 0, 0.5])
  assert.equal(unpackCloud().length, 0)
})
