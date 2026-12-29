import assert from 'node:assert/strict'
import { test } from 'node:test'
import { OdomStabilizer, alignSensorCloud, shiftCloudToOrigin } from './odom'

const mk = (x: number, y: number, yaw = 0, t = 0) => ({ x, y, z: 0, yaw, vx: 0, vy: 0, wz: 0, t })

test('stationary ZUPT clamps continuous drift across 50 frames', () => {
  const s = new OdomStabilizer()
  const first = s.update(mk(10, -5, 0.4, 0), { known: true, speed: 0, yawSpeed: 0 })
  assert.equal(first.sample.x, 0)
  assert.equal(first.sample.y, 0)
  assert.equal(first.sample.yaw, 0)

  let last = first
  for (let i = 1; i <= 50; i++) {
    // 模拟站立时 EKF 累计漂移 50m
    last = s.update(mk(10 + i * 1.0, -5 + i * 0.5, 0.4 + i * 0.02, i * 0.5), {
      known: true,
      speed: 0.0,
      yawSpeed: 0.0,
    })
  }
  assert.equal(last.clamped, true)
  assert.equal(last.sample.x, 0)
  assert.equal(last.sample.y, 0)
  assert.equal(last.sample.yaw, 0)
  assert.ok(last.driftOffsetM > 50)
})

test('jump rejection blocks single-frame teleport while normal motion passes through', () => {
  const s = new OdomStabilizer()
  s.update(mk(0, 0, 0, 0), { known: true, speed: 0.2, yawSpeed: 0 })

  const step1 = s.update(mk(0.1, 0.05, 0.01, 0.5), { known: true, speed: 0.22, yawSpeed: 0.02 })
  assert.equal(step1.jumpRejected, false)
  assert.ok(Math.abs(step1.sample.x - 0.1) < 1e-6)
  assert.ok(Math.abs(step1.sample.y - 0.05) < 1e-6)

  // 非物理瞬移 12m
  const jump = s.update(mk(12.1, -4.0, 0.01, 1.0), { known: true, speed: 0.22, yawSpeed: 0 })
  assert.equal(jump.jumpRejected, true)
  assert.ok(Math.abs(jump.sample.x - 0.1) < 1e-6)
  assert.ok(Math.abs(jump.sample.y - 0.05) < 1e-6)
  assert.equal(s.jumpRejectedCount, 1)

  // 跳变后继续正常前进 0.1m，位移应连续递增而不是飞走
  const step2 = s.update(mk(12.2, -4.0, 0.01, 1.5), { known: true, speed: 0.22, yawSpeed: 0 })
  assert.equal(step2.jumpRejected, false)
  assert.ok(Math.abs(step2.sample.x - 0.2) < 1e-6)
  assert.ok(Math.abs(step2.sample.y - 0.05) < 1e-6)
})

test('resetToCurrent sets current position as new origin', () => {
  const s = new OdomStabilizer()
  s.update(mk(1, 2, 0.5, 0), { known: true, speed: 0.2, yawSpeed: 0 })
  s.update(mk(1.5, 2.3, 0.6, 1.0), { known: true, speed: 0.5, yawSpeed: 0.1 })
  s.resetToCurrent()
  const after = s.update(mk(1.6, 2.4, 0.65, 2.0), { known: true, speed: 0.2, yawSpeed: 0 })
  assert.ok(Math.abs(after.sample.x - 0.1) < 1e-6)
  assert.ok(Math.abs(after.sample.y - 0.1) < 1e-6)
  assert.ok(Math.abs(after.sample.yaw - 0.05) < 1e-6)
})

test('alignSensorCloud transforms XT-16 and utlidar points to base_footprint', () => {
  // XT-16 中 (0, -1, 0) 旋转 +90° 后对应车头前方 (+1.171, 0, 0.5408)
  const xt = alignSensorCloud(new Float32Array([0, -1, 0, 1, 0, -0.5408]), 'xt')
  assert.ok(Math.abs(xt[0] - 1.171) < 1e-5)
  assert.ok(Math.abs(xt[1] - 0.0) < 1e-5)
  assert.ok(Math.abs(xt[2] - 0.5408) < 1e-5)
  assert.ok(Math.abs(xt[3] - 0.171) < 1e-5)
  assert.ok(Math.abs(xt[4] - 1.0) < 1e-5)
  assert.ok(Math.abs(xt[5] - 0.0) < 1e-5)

  // 原厂雷达原点 (0, 0, 0) 落在 (0.21, 0.05, 0.445)
  const near = alignSensorCloud(new Float32Array([0, 0, 0]), 'near')
  assert.ok(Math.abs(near[0] - 0.21) < 1e-5)
  assert.ok(Math.abs(near[1] - 0.05) < 1e-5)
  assert.ok(Math.abs(near[2] - 0.445) < 1e-5)
})

test('shiftCloudToOrigin translates world clouds to local anchor', () => {
  const shifted = shiftCloudToOrigin(new Float32Array([10, -5, -0.45, 11, -4, 0.55]), 10, -5, 0.45)
  assert.deepEqual([...shifted].map((v) => Number(v.toFixed(4))), [0, 0, 0, 1, 1, 1])
})
