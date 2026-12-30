import assert from 'node:assert/strict'
import test from 'node:test'
import { elevationLimits, elevationIndex, pickElevation } from '../src/cloudElevation'
test('height contrast clamps outliers without changing local Z', () => {
  const values = [-100, -4, -3, -2, -1, 1, 2, 3, 4, 100]
  const pts = new Float32Array(values.flatMap((z) => [0, 0, z]))
  const ranges = elevationLimits({ pts, minZ: -100, maxZ: 100 })
  assert.deepEqual(ranges.full, { low: -100, high: 100 })
  assert.deepEqual(ranges.enhanced, { low: -4, high: 4 })
  assert.deepEqual(ranges.strong, { low: -3, high: 3 })
  assert.equal(elevationIndex(-100, ranges.enhanced), 0)
  assert.equal(elevationIndex(100, ranges.enhanced), 255)
  assert.deepEqual(
    Array.from(pts).filter((_, i) => i % 3 === 2),
    values,
  )
})
test('flat cloud uses a single color', () => {
  const ranges = elevationLimits({ pts: new Float32Array([0, 0, 1]), minZ: 1, maxZ: 1 })
  assert.equal(elevationIndex(1, ranges.strong), 128)
})
test('pointer chooses frontmost coincident sample and excludes empty space', () => {
  const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  const positions = [0, 0, 0.8, 0, 0, -0.4, 0, 0, -2]
  assert.equal(pickElevation(positions, matrix, 100, 100, 51, 52)?.i, 3)
  assert.equal(pickElevation(positions, matrix, 100, 100, 61, 50), undefined)
})
