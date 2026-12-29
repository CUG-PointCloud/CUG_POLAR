import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { deflateSync } from 'node:zlib'
import type { Snapshot } from '../src/ExplorePreview'
import { scanHistory, useGrid, MappingQuality } from '../src/MappingQuality'

const frame = {
  session: 'one',
  cloud_cm: [100, 200, -300],
  scan_id: 1,
  size: 516,
  res: 0.05,
  required: ['0', '1', '2'],
  quality: { ok: true, nav_ready: true, calibrated: false, delays: {}, expansions: 2, limit_m: 64 },
} as unknown as Snapshot

test('3D history skips duplicate and rejected messages and resets for a new session', () => {
  const history = scanHistory()
  assert.deepEqual([...history(frame)], [1, 2, -3])
  assert.equal(history(frame).length, 3)
  assert.equal(history({ ...frame, scan_id: 2, quality: { ...frame.quality!, ok: false } }).length, 3)
  assert.equal(history({ ...frame, scan_id: 3 }).length, 6)
  assert.equal(history({ ...frame, session: 'two' }).length, 3)
  assert.equal(history().length, 0)
})

test('large grid decodes Python-compatible zlib data and rejects malformed dimensions', () => {
  const bytes = Buffer.alloc(frame.size ** 2, 255)
  bytes[100] = 100
  function Read({ size }: { size: number }) {
    const m = useGrid({ ...frame, size, grid_z: deflateSync(bytes).toString('base64') })
    return m?.grid ? (Buffer.from(m.grid, 'base64').equals(bytes) ? 'same' : 'different') : 'blocked'
  }
  assert.equal(renderToStaticMarkup(createElement(Read, { size: frame.size })), 'same')
  assert.equal(renderToStaticMarkup(createElement(Read, { size: frame.size + 2 })), 'blocked')
})

test('quality panel distinguishes pause, disabled lidar and transport delay', () => {
  const ui = (m: Snapshot, stale = false) =>
    renderToStaticMarkup(createElement(MappingQuality, { frame: m, stale }))
  assert.match(ui(frame), /同步正常/)
  assert.match(ui(frame), /本任务未订阅/)
  assert.match(ui(frame), /25.8 × 25.8 m/)
  assert.match(ui(frame, true), /数据延迟/)
  assert.match(
    ui({ ...frame, quality: { ...frame.quality!, ok: false, reason: '位姿突变' } }),
    /位姿突变/,
  )
})
