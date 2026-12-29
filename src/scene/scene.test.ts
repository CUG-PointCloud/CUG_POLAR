import assert from 'node:assert/strict'
import { test } from 'node:test'
import { demoCloud, demoPose, free, frontier, grid, obstacles, plan, Viewport, type XY } from './index'
import { projector } from './cloud'

test('the example map, obstacle footprints, and poses share the same coordinates', () => {
  const points = demoCloud()
  assert.ok(points.length > 300_000)
  assert.equal(points.length % 3, 0)
  assert.ok(points.every(Number.isFinite))
  const { width, height, resolution, pixels } = grid()
  assert.equal(width * resolution, 24)
  assert.equal(height * resolution, 14)
  assert.equal(pixels.length, width * height)
  assert.equal(pixels[0], 0)
  assert.equal(pixels[Math.floor(height / 2) * width + Math.floor(width / 2)], 254)
  for (const { x, y } of obstacles) {
    assert.equal(free({ x, y }), false)
    const col = Math.floor((x + 12) / resolution),
      row = Math.floor((7 - y) / resolution)
    assert.equal(pixels[row * width + col], 0)
  }
  assert.deepEqual(demoPose(0.5), { x: 0, y: 0 })
  assert.deepEqual(demoPose(0), demoPose(1))
  for (let t = 0; t <= 1000; t++) assert.ok(free(demoPose(t / 1000)))
})

test('preview planners reject obstacles and route around the pedestrian', () => {
  const start = demoPose(0.5)
  const goal = { x: 7.25, y: 1.14 }
  for (const method of ['astar', 'dijkstra'] as const) {
    for (const end of [...obstacles, { x: 12, y: -7 }, { x: NaN, y: 0 }, { x: 13, y: 0 }]) {
      assert.deepEqual(plan(start, end, method), [])
      assert.deepEqual(plan(end, start, method), [])
    }
    for (const end of [goal, frontier(), demoPose(0)]) {
      const route = plan(start, end, method)
      assert.deepEqual(route[0], start)
      assert.deepEqual(route.at(-1), end)
      assert.ok(route.every(free))
      for (let i = 1; i < route.length; i++) {
        const a = route[i - 1],
          b = route[i]
        assert.ok(Math.hypot(b.x - a.x, b.y - a.y) < 0.22)
        for (let j = 1; j < 8; j++)
          assert.ok(free({ x: a.x + ((b.x - a.x) * j) / 8, y: a.y + ((b.y - a.y) * j) / 8 }))
      }
    }
  }
})

test('screen projections round trip to metric points in all views', () => {
  const viewport = new Viewport()
  const poses: XY[] = [demoPose(0.5), { x: -2.4, y: 0.12 }, { x: 1.34, y: -1.23 }]
  for (const view of ['top', 'orbit', 'follow'] as const) {
    viewport.reset(view)
    viewport.magnify(1.45)
    viewport.update(960, 570, poses[0], 0.41, true)
    viewport.pan(0, 0, 12, 5)
    viewport.update(960, 570, poses[0], 0.41, true)
    const project = projector(viewport.camera, 960, 570)
    for (const point of poses) {
      const screen = project(point.x, point.y)
      const result = viewport.pick(screen.x, screen.y)!
      assert.ok(Math.hypot(point.x - result.x, point.y - result.y) < 1e-8)
    }
  }
})
