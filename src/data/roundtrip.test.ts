import test from 'node:test'
import assert from 'node:assert/strict'
import { McapIndexedReader, TempBuffer } from '@mcap/core'
import { CdrReader, CdrWriter } from '@foxglove/cdr'
import {
  type Archive,
  demoSample,
  stats,
  importFile,
  toCSV,
  toJSON,
  toMCAP,
  toPCD,
  toPGM,
  trajectoryCSV,
} from './index'
import { readCloud } from './ros2'

function fixture(): Archive {
  const samples = Array.from({ length: 2000 }, (_, i) => demoSample(i / 200, 'gemini'))
  samples.splice(1, 0, demoSample(0, 'body'), demoSample(0, 'radar'))
  return {
    id: 'test',
    created: 1731234567890,
    duration: 10,
    sources: ['gemini', 'body', 'radar', 'cloud', 'image'],
    samples,
    config: { camera: { hz: 200 }, label: '走廊采集' },
    plan: { localizer: 'fastlio', planner: 'off' },
    events: [{ t: 8, label: '障碍物出现' }],
    cloud: new Float32Array([1.1, 2, 0, 0, -3.75, 2.1]),
    images: [{ t: 0.1, data: new Uint8Array([255, 216, 33, 25, 255, 217]) }],
    trajectory: [
      { t: 0, x: 0, y: 0, z: 0 },
      { t: 10, x: -2, y: 5, z: 0.4 },
    ],
  }
}

test('deterministic six-axis stream, measured interval, dropped sample and σ', () => {
  const samples = Array.from({ length: 60_000 }, (_, i) => demoSample(i / 200, 'gemini'))
  assert.deepEqual(samples[1234], demoSample(1234 / 200, 'gemini'))
  assert.notDeepEqual(samples[1234], demoSample(1234 / 200, 'body'))
  assert.equal(stats(samples, 200).hz, 200)
  assert.equal(stats(samples, 200).lost, 0)
  samples.splice(5000, 7)
  assert.equal(stats(samples, 200).lost, 7)
  assert.deepEqual(stats([], 200), { sigma: 0, hz: 0, dt: 0, lost: 0, meanAz: 0 })
  const rows = [9, 11].map((az, i) => ({ ...samples[i]!, az }))
  assert.deepEqual(stats(rows, 200), { sigma: 1, hz: 200, dt: 5, lost: 0, meanAz: 10 })
})

test('six-axis CSV round-trip, onboard epoch times and source-specific JSON summary', async () => {
  const a = fixture()
  const b = await importFile(new File([toCSV(a)], 'test.csv'))
  assert.deepEqual(b.samples, a.samples)
  assert.deepEqual(b.sources, ['gemini', 'body', 'radar'])
  const epoch =
    '\uFEFFt,source,wx,wy,wz,ax,ay,az\r\n1700000000,gemini,0,0,0,0,0,9.8\r\n1700000000.5,body,0,0,0,0,0,9.7'
  const c = await importFile(new File([epoch], 'onboard.CSV'))
  assert.equal(c.created, 1700000000000)
  assert.equal(c.duration, 0.5)
  const summary = JSON.parse(toJSON(a))
  assert.deepEqual(summary.config, a.config)
  assert(Math.abs(summary.imu.gemini.hz - 200) < 1e-9)
  assert.equal(summary.imu.gemini.count, 2000)
  assert.equal(summary.imu.body.count, 1)
  assert.equal(summary.counts.points, 2)
  assert.equal(summary.counts.images, 1)
})

test('indexed ros2msg MCAP with chronological CDR, metadata and multiple chunks', async () => {
  const a = fixture()
  // Cross the chunk boundary to exercise the stream reader's backing buffer.
  a.samples.push(...Array.from({ length: 2000 }, (_, i) => demoSample((2 * i + 1) / 400, 'body')))
  a.samples.sort((x, y) => x.t - y.t)
  const file = await toMCAP(a)
  const indexed = await McapIndexedReader.Initialize({ readable: new TempBuffer(file) })
  assert.equal(indexed.header.profile, 'ros2')
  assert.equal(indexed.channelsById.size, 7)
  assert.equal(indexed.schemasById.size, 5)
  assert(indexed.chunkIndexes.length > 1)
  for (const schema of indexed.schemasById.values()) {
    assert.equal(schema.encoding, 'ros2msg')
    if (schema.name !== 'std_msgs/msg/String') {
      assert.match(new TextDecoder().decode(schema.data), /={80}\nMSG: std_msgs\/Header\n/)
    }
  }
  let count = 0
  for await (const msg of indexed.readMessages({ topics: ['/camera/gyro_accel/sample'] })) {
    const v = new DataView(msg.data.buffer, msg.data.byteOffset, msg.data.byteLength)
    assert.equal(msg.logTime, BigInt(a.created) * 1000000n + BigInt(count) * 5000000n)
    assert.equal(v.getUint16(0), 1) // CDR_LE
    assert.equal(v.getUint32(12, true), 'gemini_imu'.length + 1)
    assert.equal(v.getFloat64(28 + 8 * 4, true), -1) // orientation unavailable
    assert.equal(v.getFloat64(28 + 8 * 13, true), demoSample(count / 200, 'gemini').wx)
    count++
  }
  assert.equal(count, 2000)
  const b = await importFile(new File([file], 'record.mcap'))
  assert.notEqual(b.id, a.id)
  for (const key of [
    'samples',
    'created',
    'duration',
    'config',
    'plan',
    'sources',
    'events',
    'cloud',
    'trajectory',
    'images',
  ] as const) {
    assert.deepEqual(b[key], a[key], key)
  }
})

test('timestamped cloud queue and image-only recordings do not fabricate IMU data', async () => {
  const a = fixture()
  a.sources = ['cloud', 'image']
  a.samples = []
  a.clouds = [
    { t: 1, points: a.cloud!, frame: 'map' },
    { t: 2, points: new Float32Array([4, 2, 0]), frame: 'map' },
  ]
  const b = await importFile(new File([await toMCAP(a)], 'clouds.mcap'))
  assert.deepEqual(b.clouds, a.clouds)
  assert.equal(b.samples.length, 0)
  const imageOnly: Archive = {
    id: a.id,
    created: a.created,
    duration: a.duration,
    sources: ['image'],
    config: null,
    samples: [],
    images: a.images,
  }
  const c = await importFile(new File([await toMCAP(imageOnly)], 'image.mcap'))
  assert.deepEqual(c.images, a.images)
  assert.equal(c.cloud, undefined)
  assert.equal(c.samples.length, 0)
})

test('PointCloud2 field offsets, padding, endianness, invalid coordinates', () => {
  const bytes = new Uint8Array(40)
  const view = new DataView(bytes.buffer)
  ;[3, 1, 2, 4, NaN, 0].forEach((value, i) =>
    view.setFloat32(Math.floor(i / 3) * 20 + 4 * (i % 3), value, false),
  )
  const w = new CdrWriter().uint32(2).uint32(1).sequenceLength(3)
  ;['z', 'x', 'y'].forEach((axis, i) =>
    w
      .string(axis)
      .uint32(4 * i)
      .uint8(7)
      .uint32(1),
  )
  w.uint8(1).uint32(16).uint32(20).uint8Array(bytes, true).uint8(0)
  assert.deepEqual(readCloud(new CdrReader(w.data)), new Float32Array([1, 2, 3]))
})

test('PCD, binary PGM and trajectory exports retain geometry', () => {
  const a = fixture()
  const pcd = toPCD(a.cloud!)
  assert.match(pcd, /WIDTH 2\nHEIGHT 1/)
  assert.deepEqual(
    new Float32Array(pcd.split('DATA ascii\n')[1]!.trim().split(/\s+/).map(Number)),
    a.cloud,
  )
  const pixels = new Uint8Array([0, 205, 254, 0])
  const pgm = toPGM({ width: 2, height: 2, resolution: 0.05, pixels })
  assert.match(new TextDecoder().decode(pgm.slice(0, -4)), /^P5\n# resolution 0\.05 m\/px\n2 2\n255\n$/)
  assert.deepEqual(pgm.slice(-4), pixels)
  assert.equal(trajectoryCSV(a), 't,x,y,z\n0,0,0,0\n10,-2,5,0.4\n')
})

test('reject malformed CSV, truncated MCAP, empty scans and invalid grids', async () => {
  const bad = 't,source,wx,wy,wz,ax,ay,az\n0,body,1,2,3,4,,6'
  await assert.rejects(importFile(new File([bad], 'invalid.csv')), /第 2 行/)
  const data = await toMCAP(fixture())
  await assert.rejects(importFile(new File([data.slice(0, -8)], 'truncated.mcap')))
  assert.throws(() => toPCD(new Float32Array([1, 2])))
  assert.throws(() => toPGM({ width: 5, height: 2, resolution: 0, pixels: new Uint8Array(4) }))
})

test('portable ZIP keeps paths confined and nested MCAP can be reopened', async () => {
  const { unzipSync, strFromU8 } = await import('fflate')
  const { load } = await import('js-yaml')
  const { archiveZip } = await import('./index')
  const a = fixture()
  a.id = '../../NUL'
  a.plan = { localizer: 'D:\\..\\fastlio/../../../' }
  a.config = { tf: { verified: false } }
  const files = unzipSync(await archiveZip(a))
  const paths = Object.keys(files)
  assert(paths.every((p) => p.startsWith('Go2W/') && !/\.\.|[\\:]/.test(p)))
  assert(paths.some((p) => p.endsWith('map.pcd')))
  assert(paths.some((p) => p.endsWith('traj.csv')))
  assert.deepEqual(load(strFromU8(files['Go2W/calibration/hardware.yaml']!)), a.config)
  assert.deepEqual(JSON.parse(strFromU8(files['Go2W/logs/events.json']!)), a.events)
  const b = await importFile(new File([new Uint8Array(files['Go2W/raw/preview.mcap']!)], 'preview.mcap'))
  assert.deepEqual(b.samples, a.samples)
  assert.deepEqual(b.cloud, a.cloud)
  const partial: Archive = {
    id: '测试',
    samples: a.samples,
    sources: ['gemini'],
    config: null,
    created: a.created,
    duration: a.duration,
  }
  const subset = unzipSync(await archiveZip(partial))
  assert(!Object.keys(subset).some((p) => p.endsWith('map.pcd')))
  assert.match(strFromU8(subset['测试/session.yaml']!), /point_cloud_snapshot/)
})

test('raw ROS Image conversion respects row padding, 8-bit channel order and allocation bounds', async () => {
  const { readRaster } = await import('./image')
  const input = (w: number, h: number, type: string, stride: number, values: number[]) =>
    new CdrReader(
      new CdrWriter()
        .uint32(h)
        .uint32(w)
        .string(type)
        .uint8(0)
        .uint32(stride)
        .uint8Array(values, true).data,
    )
  const bgr = readRaster(input(1, 2, 'bgr8', 4, [1, 2, 3, 99, 4, 5, 6, 99]))
  assert.deepEqual(bgr?.rgba, new Uint8ClampedArray([3, 2, 1, 255, 6, 5, 4, 255]))
  assert.deepEqual(
    readRaster(input(1, 1, 'rgb8', 3, [1, 2, 3]))?.rgba,
    new Uint8ClampedArray([1, 2, 3, 255]),
  )
  assert.deepEqual(
    readRaster(input(1, 1, 'mono8', 1, [43]))?.rgba,
    new Uint8ClampedArray([43, 43, 43, 255]),
  )
  assert.equal(readRaster(input(0xffffffff, 0xffffffff, 'rgb8', 0, [])), undefined)
  assert.equal(readRaster(input(1, 1, '16UC1', 2, [0, 0])), undefined)
  assert.throws(() => readRaster(input(640, 480, 'rgb8', 640 * 3, [])), /行跨度/)
})
