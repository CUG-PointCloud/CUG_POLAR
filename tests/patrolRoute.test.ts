import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cell, distance, getPrior, parseRoute, MAP_ID, type Route } from '../src/patrolGrid'
import { parsePgmBytes, parsePcdBuffer } from '../src/patrolMapImport'
import {
  corridor,
  ring,
  bend,
  atTime,
  routeReview,
  clearance,
  optimizeOrder,
  referenceCsv,
} from '../src/wheelRoute'

test('R2 corridor runs through every selected point, with no steering steps or mid-route stops', () => {
  const r = routeReview(corridor)
  assert.equal(r.reason, '')
  assert.equal(r.quality.turns, 0)
  assert.ok(r.quality.sum < 0.001 && r.before.turns > 100)
  assert.ok(Math.abs(r.quality.length - Math.hypot(10, 21)) < 1e-7)
  assert.ok(r.ref.slice(1, -1).every((q) => q.speed > 0 && q.speed <= 0.2))
  assert.equal(r.ref[0].speed, 0)
  assert.equal(r.ref.at(-1)?.speed, 0)
  assert.equal(referenceCsv(r.ref).split('\n').length, r.ref.length + 1)
})
test('the bend remains inside the combined map with a continuous rolling profile', () => {
  const p = getPrior(true)
  for (const preset of [corridor, bend]) {
    const r = routeReview(preset)
    assert.equal(r.reason, '')
    assert.ok(r.quality.peak < 1.25)
    assert.equal(r.quality.reversals, 0)
    for (const site of preset.sites) assert.ok(r.ref.some((q) => distance(q.p, site) < 1e-7))
    for (let i = 1; i < r.ref.length; i++) {
      const a = r.ref[i - 1],
        b = r.ref[i]
      assert.ok(b.at > a.at && b.time > a.time)
      assert.ok(b.clear >= preset.margin)
      assert.ok(Math.abs(b.speed - a.speed) / (b.time - a.time) <= 0.12001)
      assert.ok(p.grid[cell(b.p)] === 254)
      const mid = atTime(r.ref, (a.time + b.time) / 2)!
      assert.ok(mid.at > a.at && mid.at < b.at)
    }
  }
})
test('permutation optimization preserves the starting position, last inspection and observations', () => {
  const mixed = { ...corridor, sites: [0, 3, 1, 2, 4].map((i) => corridor.sites[i]) }
  const next = optimizeOrder(getPrior(true), mixed)
  assert.deepEqual(next.sites, corridor.sites)
  assert.ok(routeReview(next).quality.length < routeReview(mixed).quality.length)
  assert.deepEqual(optimizeOrder(getPrior(true), next), next)
})
test('blocked routes, backtracks and duplicated points cannot get a verified trajectory', () => {
  assert.ok(routeReview({ ...corridor, closed: true }).reason)
  assert.ok(routeReview({ ...corridor, sites: [corridor.sites[0], corridor.sites[0]] }).reason)
  // 真实碰撞高度切片后，三维大环线本身连通且零冲突
  const r3 = routeReview({ ...ring, projected: true })
  assert.equal(r3.interrupted, undefined)
  assert.equal(r3.reason, '')
  // 跨越未知区的目标必须被拦截
  assert.ok(
    routeReview({
      ...corridor,
      sites: [corridor.sites[0], { x: 0, y: -30, yaw: 0, name: '未知区' }],
    }).interrupted,
  )
  const r = routeReview(ring)
  assert.ok(r.reason && r.conflict)
  assert.equal(r.legs.length, 5)
  assert.ok(r.smoothed && r.before.turns > r.quality.turns)
  assert.ok(distance(r.ref[0].p, r.ref.at(-1)!.p) < 1e-8)
})
test('chord clearance rejects unknown space and tests the full segment', () => {
  const p = getPrior(true)
  const [a, b] = [ring.sites[0], ring.sites[2]]
  assert.ok(clearance(p, a, b, 0.45) < 0.45)
  assert.equal(clearance(p, { x: 800, y: 500 }, { x: 801, y: 501 }, 0.45), 0)
})
test('map-locked site files preserve the three-dimensional check and support older routes', () => {
  const restored = parseRoute({ ...corridor, map: MAP_ID })
  assert.equal(restored.projected, true)
  assert.equal(routeReview(restored).reason, '')
  assert.throws(() => parseRoute({ ...ring, map: 'other' }))
  assert.throws(() => parseRoute({ ...corridor, map: MAP_ID, projected: 'false' }))
  assert.equal(parseRoute({ ...ring, map: MAP_ID, projected: undefined }).projected, false)
})

function buildP5LCorridor(w: number, h: number) {
  const header = new TextEncoder().encode(`P5\n${w} ${h}\n255\n`)
  const pixels = new Uint8Array(w * h).fill(205)
  // 横向走廊 + 纵向走廊组成 L 形可通行区域，外围 2 格设为障碍墙
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const horiz = y >= 20 && y <= 80 && x >= 15 && x <= 145
      const vert = x >= 85 && x <= 145 && y >= 20 && y <= 145
      if (horiz || vert) pixels[y * w + x] = 254
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (pixels[y * w + x] !== 254) continue
      const near =
        pixels[(y - 1) * w + x] === 205 ||
        pixels[(y + 1) * w + x] === 205 ||
        pixels[y * w + x - 1] === 205 ||
        pixels[y * w + x + 1] === 205
      if (near) pixels[y * w + x] = 0
    }
  }
  const out = new Uint8Array(header.length + pixels.length)
  out.set(header)
  out.set(pixels, header.length)
  return out
}

test('custom P5 PGM + YAML imports deterministically and plans smooth wheel routes', () => {
  const w = 160,
    h = 160
  const pgm = buildP5LCorridor(w, h)
  const yaml = 'resolution: 0.05\norigin: [-2.0, -3.0, 0.0]\nnegate: 0\noccupied_thresh: 0.65\nfree_thresh: 0.196\n'
  const loaded1 = parsePgmBytes(pgm, 'l_corridor.pgm', yaml)
  const loaded2 = parsePgmBytes(pgm, 'l_corridor.pgm', yaml)
  assert.equal(loaded1.prior.id, loaded2.prior.id)
  assert.ok(loaded1.prior.id.startsWith('custom-'))
  assert.equal(loaded1.prior.hasProjection, false)
  assert.equal(loaded1.prior.width, w)
  assert.equal(loaded1.prior.height, h)

  const p = loaded1.prior
  const customRoute: Route = {
    margin: 0.4,
    closed: false,
    projected: false,
    sites: [
      { x: -0.5, y: 2.5, yaw: 0, name: '起点' },
      { x: 1.5, y: 2.5, yaw: 0, name: '横廊中点' },
      { x: 3.7, y: 0.5, yaw: -90, name: '纵廊入口' },
      { x: 3.7, y: -1.2, yaw: -90, name: '终点' },
    ],
  }
  const review = routeReview(customRoute, p, p)
  assert.equal(review.reason, '')
  assert.equal(review.quality.turns, 0)
  assert.equal(review.quality.reversals, 0)
  assert.ok(referenceCsv(review.ref).split('\n').length === review.ref.length + 1)

  const mixed = { ...customRoute, sites: [0, 2, 1, 3].map((i) => customRoute.sites[i]) }
  const reordered = optimizeOrder(p, mixed)
  assert.deepEqual(reordered.sites, customRoute.sites)

  const restored = parseRoute({ ...customRoute, map: p.id }, p)
  assert.equal(restored.sites.length, 4)
  assert.throws(() => parseRoute({ ...customRoute, map: MAP_ID }, p))
})

test('custom P2 ASCII PGM with comment resolution and rotated YAML origin round-trips coordinates', () => {
  const w = 40,
    h = 40
  const vals = Array.from({ length: w * h }, () => 254).join(' ')
  const p2 = new TextEncoder().encode(`P2\n# resolution 0.1 m/px\n${w} ${h}\n255\n${vals}\n`)
  const noYaml = parsePgmBytes(p2, 'plain.pgm')
  assert.equal(noYaml.prior.resolution, 0.1)
  assert.match(noYaml.notice, /未附带 YAML/)

  const yaw = Math.PI / 4
  const rotated = parsePgmBytes(p2, 'rot.pgm', `resolution: 0.1\norigin: [1.0, 2.0, ${yaw}]\n`)
  const idx = 20 * w + 20
  const pt = rotated.prior.world(idx)
  assert.equal(rotated.prior.cell(pt), idx)
  const r: Route = {
    margin: 0.3,
    closed: false,
    projected: false,
    sites: [
      { ...rotated.prior.world(20 * w + 10), yaw: 0, name: 'A' },
      { ...rotated.prior.world(20 * w + 30), yaw: 0, name: 'B' },
    ],
  }
  assert.equal(routeReview(r, rotated.prior, rotated.prior).reason, '')
})

test('custom ASCII PCD imports as 2D grid and supports smooth planning', () => {
  const pts: string[] = []
  for (let x = 0; x <= 6; x += 0.2) {
    for (let y = 0; y <= 3; y += 0.2) {
      pts.push(`${x.toFixed(2)} ${y.toFixed(2)} 0.00`)
      if (y === 0 || y >= 2.95) pts.push(`${x.toFixed(2)} ${y.toFixed(2)} 0.80`)
    }
  }
  const pcd = [
    '# .PCD v0.7',
    'VERSION 0.7',
    'FIELDS x y z',
    'SIZE 4 4 4',
    'TYPE F F F',
    'COUNT 1 1 1',
    `WIDTH ${pts.length}`,
    'HEIGHT 1',
    'VIEWPOINT 0 0 0 1 0 0 0',
    `POINTS ${pts.length}`,
    'DATA ascii',
    ...pts,
  ].join('\n')
  const buf = new TextEncoder().encode(pcd).buffer
  const { prior } = parsePcdBuffer(buf, 'hallway.pcd')
  assert.equal(prior.resolution, 0.1)
  const r: Route = {
    margin: 0.4,
    closed: false,
    projected: false,
    sites: [
      { x: 1.0, y: 1.5, yaw: 0, name: '起点' },
      { x: 5.0, y: 1.5, yaw: 0, name: '终点' },
    ],
  }
  const review = routeReview(r, prior, prior)
  assert.equal(review.reason, '')
  assert.equal(review.quality.turns, 0)
})

test('map import rejects corrupt headers and invalid YAML thresholds', () => {
  assert.throws(() => parsePgmBytes(new TextEncoder().encode('P3\n2 2\n255\n0 0 0 0'), 'bad.pgm'))
  const valid = new TextEncoder().encode('P5\n2 2\n255\n\xfe\xfe\xfe\xfe')
  assert.throws(() =>
    parsePgmBytes(valid, 'bad_thresh.pgm', 'occupied_thresh: 0.2\nfree_thresh: 0.8\n'),
  )
})

test('R2 room starts can exit through doorways to corridor at 0.22m margin', () => {
  const p2d = getPrior(false)
  const p3d = getPrior(true)
  for (const start of [
    { x: 0.1, y: 0.0, yaw: 0, name: '房间起点A' },
    { x: 0.4, y: 2.5, yaw: 0, name: '房间起点B' },
  ]) {
    const route: Route = {
      margin: 0.22,
      closed: false,
      projected: false,
      sites: [start, { x: -8.0, y: 0.8, yaw: 0, name: '主走廊' }],
    }
    const r2d = routeReview(route, p2d, p2d)
    assert.equal(r2d.interrupted, undefined, `${start.name} 2D interrupted`)
    assert.equal(r2d.canExecute, true, `${start.name} 2D execReason=${r2d.execReason}`)
    assert.equal(r2d.execReason, '')
    const parsed = parseRoute({ ...route, map: MAP_ID }, p2d)
    assert.equal(parsed.margin, 0.22)
    const r3d = routeReview({ ...route, projected: true }, p3d, p3d)
    assert.ok(r3d.interrupted === undefined, `${start.name} 3D interrupted`)
    assert.equal(r3d.canExecute, true, `${start.name} 3D execReason=${r3d.execReason}`)
  }
})

test('ring with projected 3D check is directly executable and PCD import retains 3D priorPoints', () => {
  const r3 = routeReview({ ...ring, projected: true })
  assert.equal(r3.canExecute, true)
  assert.equal(r3.reason, '')
  assert.ok(referenceCsv(r3.ref).split('\n').length === r3.ref.length + 1)

  const pts: string[] = []
  for (let x = 0; x <= 6; x += 0.25) {
    for (let y = 0; y <= 3; y += 0.25) {
      pts.push(`${x.toFixed(2)} ${y.toFixed(2)} 0.00`)
      if (y === 0 || y >= 2.9) pts.push(`${x.toFixed(2)} ${y.toFixed(2)} 0.70`)
    }
  }
  const pcd = [
    '# .PCD v0.7',
    'VERSION 0.7',
    'FIELDS x y z',
    'SIZE 4 4 4',
    'TYPE F F F',
    'COUNT 1 1 1',
    `WIDTH ${pts.length}`,
    'HEIGHT 1',
    'VIEWPOINT 0 0 0 1 0 0 0',
    `POINTS ${pts.length}`,
    'DATA ascii',
    ...pts,
  ].join('\n')
  const loaded = parsePcdBuffer(new TextEncoder().encode(pcd).buffer, 'room.pcd')
  assert.ok(loaded.prior.priorPoints && loaded.prior.priorPoints.length >= 300)

  const p2d = getPrior(false)
  const narrow: Route = {
    margin: 0.22,
    closed: false,
    projected: false,
    sites: [
      { x: 0.1, y: 0.0, yaw: 0, name: '房间起点A' },
      { x: -8.0, y: 0.8, yaw: 0, name: '主走廊' },
    ],
  }
  const rn = routeReview(narrow, p2d, p2d)
  assert.equal(rn.canExecute, true)
  assert.ok(rn.ref.length > 10)
  assert.ok(referenceCsv(rn.ref).split('\n').length === rn.ref.length + 1)
})
