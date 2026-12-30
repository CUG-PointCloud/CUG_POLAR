import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeTeleopVelocity, TELEOP_TIERS } from '../src/TeleopPad'
import { clampWindowRect, computeInitialRect, resizeWindowRect } from '../src/useFloatingWindow'

test('WASD and arrow keys produce expected velocities and cancel opposites', () => {
  const forwardW = computeTeleopVelocity(new Set(['KeyW']), { x: 0, y: 0 }, 'normal')
  assert.equal(forwardW.vx, TELEOP_TIERS.normal.vx)
  assert.equal(forwardW.wz, 0)
  assert.equal(forwardW.source, 'keyboard')

  const backArrow = computeTeleopVelocity(new Set(['ArrowDown']), { x: 0, y: 0 }, 'slow')
  assert.equal(backArrow.vx, -TELEOP_TIERS.slow.vx)
  assert.equal(backArrow.wz, 0)

  const diag = computeTeleopVelocity(new Set(['KeyW', 'ArrowRight']), { x: 0, y: 0 }, 'fast')
  assert.equal(diag.vx, TELEOP_TIERS.fast.vx)
  assert.equal(diag.wz, -TELEOP_TIERS.fast.wz)

  const cancel = computeTeleopVelocity(new Set(['KeyW', 'KeyS', 'KeyA', 'KeyD']), { x: 0, y: 0 }, 'normal')
  assert.equal(cancel.vx, 0)
  assert.equal(cancel.wz, 0)
  assert.equal(cancel.source, 'idle')
})

test('joystick input applies deadzone, unit circle clamp and tier scaling', () => {
  const dead = computeTeleopVelocity(new Set(), { x: 0.04, y: -0.05 }, 'normal')
  assert.equal(dead.vx, 0)
  assert.equal(dead.wz, 0)
  assert.equal(dead.source, 'idle')

  const fullFwd = computeTeleopVelocity(new Set(), { x: 0, y: 2.0 }, 'slow')
  assert.equal(fullFwd.vx, TELEOP_TIERS.slow.vx)
  assert.equal(fullFwd.wz, 0)
  assert.equal(fullFwd.source, 'joystick')

  const leftTurn = computeTeleopVelocity(new Set(), { x: -0.5, y: 0 }, 'normal')
  assert.equal(leftTurn.vx, 0)
  assert.equal(leftTurn.wz, +(TELEOP_TIERS.normal.wz * 0.5).toFixed(3))
  assert.equal(leftTurn.source, 'joystick')

  const override = computeTeleopVelocity(new Set(['KeyS']), { x: 0, y: 1 }, 'normal')
  assert.equal(override.source, 'keyboard')
  assert.equal(override.vx, -TELEOP_TIERS.normal.vx)
})

test('run modes cap velocities appropriately for high_speed and terrain', () => {
  const high = computeTeleopVelocity(new Set(['KeyW']), { x: 0, y: 0 }, 'turbo', 'high_speed')
  assert.equal(high.vx, 0.75)

  const terrainCapped = computeTeleopVelocity(new Set(['KeyW', 'ArrowLeft']), { x: 0, y: 0 }, 'turbo', 'terrain')
  assert.equal(terrainCapped.vx, 0.35)
  assert.equal(terrainCapped.wz, 0.6)

  const normalCapped = computeTeleopVelocity(new Set(['KeyW']), { x: 0, y: 0 }, 'turbo', 'normal')
  assert.equal(normalCapped.vx, 0.55)
})

test('floating window initial, clamp and resize calculations stay inside viewport', () => {
  const vp = { w: 1280, h: 720 }
  const bounds = { minW: 290, maxW: 720, minH: 210, maxH: 820 }

  const left = computeInitialRect('bottom-left', 416, 400, vp, 20)
  assert.equal(left.x, 20)
  assert.equal(left.w, 416)
  assert.equal(left.h, null)
  assert.equal(left.y, 300)

  const right = computeInitialRect('bottom-right', 404, 440, vp, 20)
  assert.equal(right.x, 1280 - 404 - 20)
  assert.equal(right.w, 404)

  // 向右下角拖拽放大（受视口底边 y=300 约束：720-300-8=412）
  const grownCapped = resizeWindowRect(left, 380, 'se', 120, 80, bounds, vp)
  assert.equal(grownCapped.w, 536)
  assert.equal(grownCapped.h, 412)

  // 窗口在上方有充足空间时可正常放大到目标宽高
  const upper = { x: 20, y: 80, w: 416, h: null }
  const grown = resizeWindowRect(upper, 380, 'se', 120, 80, bounds, vp)
  assert.equal(grown.w, 536)
  assert.equal(grown.h, 460)

  // 向左上拖拽缩小到最小边界
  const shrunk = resizeWindowRect(left, 380, 'se', -500, -500, bounds, vp)
  assert.equal(shrunk.w, bounds.minW)
  assert.equal(shrunk.h, bounds.minH)

  // 右边缘拖拽 e / 底边缘拖拽 s
  const wider = resizeWindowRect(left, 380, 'e', 60, 40, bounds, vp)
  assert.equal(wider.w, 476)
  assert.equal(wider.h, null)
  const taller = resizeWindowRect(left, 380, 's', 60, -100, bounds, vp)
  assert.equal(taller.w, 416)
  assert.equal(taller.h, 280)

  // 左边缘拖拽 w 保持右边界锚定
  const rightEdge = right.x + right.w
  const leftPulled = resizeWindowRect(right, 400, 'w', -100, 0, bounds, vp)
  assert.equal(leftPulled.w, 504)
  assert.equal(leftPulled.x + leftPulled.w, rightEdge)

  // 超出小视口时夹紧
  const clamped = clampWindowRect({ x: -200, y: 900, w: 1200, h: 900 }, bounds, { w: 600, h: 500 })
  assert.equal(clamped.x, 8)
  assert.equal(clamped.w, 584)
  assert.equal(clamped.h, 476)
})
