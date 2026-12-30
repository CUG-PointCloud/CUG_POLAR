import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectCloud } from '../src/mapCloud'
import { projectCloud } from '../src/patrolMapImport'
test('PCD binary with intensity and explicit floor projects in original XY frame', () => {
  const h = new TextEncoder().encode(
    'FIELDS x y z intensity\nSIZE 4 4 4 4\nTYPE F F F F\nPOINTS 2\nDATA binary\n',
  )
  const pts = new Float32Array([-1, -2, -0.5, 10, 1, 1, 0.2, 11])
  const cloud = inspectCloud(new Uint8Array([...h, ...new Uint8Array(pts.buffer)]).buffer, 'map.pcd')
  assert.equal(cloud.pts.length, 6)
  assert.deepEqual(cloud.span.slice(0, 2), [2, 3])
  const { prior } = projectCloud(cloud, 'map', -0.5)
  assert.equal(prior.ox, -1.05)
  assert.equal(prior.oy, -2.05)
  assert.equal(prior.grid[20], 0)
  assert.equal(prior.grid[30 * 21], 254)
})
test('OctoMap occupied centers exclude free leaves and reject truncated trees', () => {
  const h = new TextEncoder().encode('# Octomap OcTree binary file\nid OcTree\nsize 3\nres 0.1\ndata\n')
  const file = Uint8Array.from([...h, 9, 0]).buffer
  const cloud = inspectCloud(file, 'map.bt')
  assert.equal(cloud.pts.length, 3)
  assert(cloud.pts[0] > 0 && cloud.pts[1] < 0 && cloud.pts[2] < 0)
  assert.throws(() => inspectCloud(file.slice(0, -1), 'map.bt'))
})
