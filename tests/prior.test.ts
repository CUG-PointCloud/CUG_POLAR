import { test } from 'node:test'
import assert from 'node:assert/strict'
import { demoCloud, loadPrior, grid } from '../src/scene'
import { toPGM, toPCD } from '../src/data'
test('simulated office PGM and a YAML origin preserve coordinates and avoid obstacles', async () => {
  const file = new File([toPGM(grid())], 'map.pgm')
  const map = await loadPrior(file)
  assert.deepEqual(map.center, { x: 0, y: 0 })
  assert.ok(map.free({ x: 0, y: 0 }))
  assert.ok(!map.free({ x: 3.2, y: 0.6 }))
  assert.ok(map.plan({ x: 0, y: 0 }, { x: 5, y: 0 }, 'astar').length)
  const other = await loadPrior(file, new File(['resolution: 0.1\norigin: [0, 0, 0]'], 'map.yaml'))
  assert.deepEqual(other.center, { x: 12, y: 7 })
  assert.ok(other.free(other.center))
  assert.ok(!other.free({ x: 0, y: 0 }))
})
test('an exported ASCII office map supports a return route in free space', async () => {
  const map = await loadPrior(new File([toPCD(demoCloud())], 'map.pcd'))
  assert.ok(map.free({ x: 0, y: 0 }))
  const path = map.plan({ x: 0, y: 0 }, { x: 5, y: 0 }, 'dijkstra')
  assert.ok(path.length > 2)
  assert.ok(path.every((p) => map.free(p)))
})
test('binary on-board XYZ, bounds, and truncated data', async () => {
  const header =
    'FIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\nWIDTH   2\nHEIGHT 1\nPOINTS   2\nDATA binary\n'
  const map = await loadPrior(new File([header, new Float32Array([1, 2, 0, 3, 4, 1])], 'survey.pcd'))
  assert.deepEqual([...map.cloud], [1, 2, 0, 3, 4, 1])
  await assert.rejects(loadPrior(new File([header], 'broken.pcd')))
  await assert.rejects(loadPrior(new File(['P5\n100000 20000\n255\n'], 'broken.pgm')))
})
