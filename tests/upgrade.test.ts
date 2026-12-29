import test from 'node:test'
import assert from 'node:assert/strict'
import { CdrReader } from '@foxglove/cdr'
import { defaults, initialPlan, preflight } from '../src/core'
import { projectCloudToGrid } from '../src/Map2D'
import { encodeOccupancyGrid, encodeOdometry, encodePath, encodeTwist } from '../src/data/ros2'

test('directLive preflight allows onboard mapping and 3D avoidance combinations', () => {
  const mppi = { ...initialPlan, localizer: 'octomap', planner: 'mppi3d', cost: true }
  const ok = preflight(mppi, defaults, false, true)
  assert.equal(ok.errors.length, 0)

  const bad = preflight({ ...mppi, localizer: 'fastlio' }, defaults, false, true)
  assert.ok(bad.errors.length > 0)

  const avoider = preflight({ ...mppi, planner: 'avoider' }, defaults, false, true)
  assert.equal(avoider.errors.length, 0)
  assert.equal(avoider.status, 'WARN')
})

test('projectCloudToGrid maps ground points as free and wall points as occupied', () => {
  const pts = new Float32Array([
    0.0, 0.0, -0.35, // 地面 -> free (0)
    1.0, 0.0, 0.5, // 障碍物 -> occupied (100)
  ])
  const g = projectCloudToGrid(pts, 0, 0.2)
  assert.ok(g)
  assert.ok(g.w > 0 && g.h > 0)
  assert.ok(g.data.includes(0))
  assert.ok(g.data.includes(100))
})

test('ROS2 CDR encoders for Odometry, Path, OccupancyGrid, Twist produce valid headers', () => {
  const ns = 1700000000_123456789n
  const odom = encodeOdometry(ns, 'odom', 'base_link', { x: 1.5, y: -2.0, yaw: 0.5, vx: 0.2, wz: -0.1 })
  const ro = new CdrReader(odom)
  assert.equal(ro.int32(), 1700000000)
  assert.equal(ro.uint32(), 123456789)
  assert.equal(ro.string(), 'odom')
  assert.equal(ro.string(), 'base_link')
  assert.equal(ro.float64(), 1.5)
  assert.equal(ro.float64(), -2.0)

  const path = encodePath(ns, 'map', [
    [0, 0],
    [1, 2],
  ])
  const rp = new CdrReader(path)
  assert.equal(rp.int32(), 1700000000)
  rp.uint32()
  assert.equal(rp.string(), 'map')
  assert.equal(rp.sequenceLength(), 2)

  const grid = encodeOccupancyGrid(ns, 'map', {
    w: 2,
    h: 2,
    res: 0.2,
    ox: -1,
    oy: -1,
    data: new Int8Array([-1, 0, 100, 0]),
  })
  const rg = new CdrReader(grid)
  assert.equal(rg.int32(), 1700000000)
  rg.uint32()
  assert.equal(rg.string(), 'map')
  rg.int32()
  rg.uint32()
  assert.ok(Math.abs(rg.float32() - 0.2) < 1e-6)
  assert.equal(rg.uint32(), 2)
  assert.equal(rg.uint32(), 2)

  const twist = encodeTwist(0.25, 0, -0.3)
  const rt = new CdrReader(twist)
  assert.equal(rt.float64(), 0.25)
  rt.float64()
  rt.float64()
  rt.float64()
  rt.float64()
  assert.equal(rt.float64(), -0.3)
})
