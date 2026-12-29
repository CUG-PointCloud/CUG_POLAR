import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaults, initialPlan, preflight, validate } from '../src/core'
import { Link, topics, pointcloud } from '../src/link'
test('algorithm dependencies and hard limits are enforced before real work', () => {
  assert.equal(preflight(initialPlan, defaults).status, 'READY')
  assert.equal(preflight({ ...initialPlan, imu: 'body' }, defaults).status, 'WARN')
  for (const plan of [
    { camera: false },
    { camera: false, imu: 'body', yolo: true },
    { planner: 'astar' },
    { planner: 'frontier' },
    { localizer: 'prior' },
    { diff: true },
  ]) {
    assert.equal(preflight({ ...initialPlan, ...plan }, defaults).status, 'BLOCKED')
  }
  const cfg = structuredClone(defaults)
  assert.equal(preflight(initialPlan, cfg, true).status, 'BLOCKED')
  cfg.tf.verified = true
  assert.equal(preflight(initialPlan, cfg, true).status, 'READY')
  assert.equal(preflight({ ...initialPlan, cost: true, planner: 'astar' }, cfg, true).status, 'BLOCKED')
  for (const invalid of [{ vx: 0.41 }, { wz: 0.55 }, { timeout: 0.6 }, { domain: 999 }])
    assert.ok(validate({ ...cfg, body: { ...cfg.body, ...invalid } }))
  const bad = structuredClone(cfg)
  bad.tf.lidar_imu[1] = NaN
  assert.ok(validate(bad))
})
test('rosbridge and native CDR views honor byte offset, row stride and finite points', () => {
  const pad = new Uint8Array(35)
  const data = new DataView(pad.buffer, 3)
  for (let i = 0; i < 3; i++) data.setFloat32(4 * i, i + 1, true)
  data.setFloat32(16, NaN, true)
  const msg = {
    data: pad.subarray(3),
    width: 1,
    height: 2,
    point_step: 12,
    row_step: 16,
    is_bigendian: false,
    fields: ['x', 'y', 'z'].map((name, i) => ({ name, offset: 4 * i, datatype: 7 })),
  }
  assert.deepEqual([...pointcloud(msg)], [1, 2, 3])
  const link = new Link()
  link.mode = 'host'
  link.ingest(topics.cloud, msg)
  assert.deepEqual([...link.cloud], [1, 2, 3])
  link.clear()
  assert.equal(link.cloud.length, 0)
})
class MockSocket {
  static OPEN = 1
  static sockets: MockSocket[] = []
  readyState = 1
  sent: any[] = []
  onmessage!: (evt: { data: string }) => void
  onopen!: () => Promise<void>
  onclose!: () => void
  constructor() {
    MockSocket.sockets.push(this)
  }
  send(s: string) {
    this.sent.push(JSON.parse(s))
  }
  close() {
    this.readyState = 3
  }
  answer(state: object) {
    const { id } = this.sent.at(-1)
    this.onmessage({
      data: JSON.stringify({
        op: 'service_response',
        id,
        result: true,
        values: { success: true, response_json: JSON.stringify(state) },
      }),
    })
  }
}
test('reconnect takes a snapshot only, remote viewing is read-only, history never replaces active state', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const old = globalThis.WebSocket
  globalThis.WebSocket = MockSocket as any
  const link = new Link()
  const status = {
    phase: 'mapping',
    active: true,
    id: 'A',
    elapsed: 12,
    topics,
    version: '2',
    config: defaults,
    plan: initialPlan,
  }
  try {
    for (const mode of ['wired', 'wired', 'campus'] as const) {
      link.connect(mode, 'ws://127.0.0.1:9090/example')
      const socket = MockSocket.sockets.at(-1)!
      const opening = socket.onopen()
      assert.deepEqual(
        socket.sent.map((m) => m.service),
        ['/survey/query'],
      )
      socket.answer(status)
      await opening
      assert.equal(link.snapshot?.id, 'A')
      assert.equal(link.state, 'ready')
      assert.ok(socket.sent.slice(1).every((m) => m.op === 'subscribe'))
      assert.ok(socket.sent.every((m) => !JSON.stringify(m).includes('cmd_vel')))
      if (mode === 'campus') {
        assert.ok(
          socket.sent
            .slice(1)
            .every((m) =>
              [
                topics.status,
                topics.alert,
                topics.telemetry,
                topics.odom,
                topics.image + '/compressed',
              ].includes(m.topic),
            ),
        )
        await assert.rejects(link.call('/survey/start', {}))
      }
      link.replay = true
      await assert.rejects(link.call('/recorder/segment', { action: 'stop', id: 'A' }))
      link.replay = false
      link.blocked = true
      await assert.rejects(link.call('/hardware/config', { config: defaults }))
      link.blocked = false
      const pending = link.call('/survey/query', { id: 'B' })
      socket.answer({ ...status, id: 'B', active: false })
      assert.equal((await pending).id, 'B')
      assert.equal(link.snapshot?.id, 'A')
      socket.onclose()
      assert.equal(link.state, 'lost')
      assert.equal(link.snapshot?.id, 'A')
      await assert.rejects(link.call('/survey/start', {}))
    }
  } finally {
    link.dispose()
    globalThis.WebSocket = old
  }
})
test('stale subscriptions cannot supply data to campus mode', () => {
  const link = new Link()
  link.mode = 'campus'
  link.ingest(topics.gemini, {
    angular_velocity: { x: 1, y: 2, z: 3 },
    linear_acceleration: { x: 0, y: 0, z: 9.8 },
  })
  assert.equal(link.imu.gemini.length, 0)
  link.ingest(topics.odom, { pose: { pose: { position: { x: 1, y: 2 } } } })
  assert.deepEqual(link.path, [{ x: 1, y: 2 }])
  link.ingest(topics.telemetry, { data: '{"battery":79,"roll":2}' })
  assert.equal(link.telemetry?.battery, 79)
})
