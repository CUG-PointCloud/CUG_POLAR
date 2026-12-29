import { useState, useMemo, useEffect, useRef } from 'react'
import {
  Folder,
  FolderOpen,
  FileInput,
  Download,
  Play,
  Pause,
  SkipBack,
  Bookmark,
  ArrowUpRight,
  ChevronRight,
  CircleDot,
} from 'lucide-react'
import {
  demoSample,
  toMCAP,
  toJSON,
  toCSV,
  toPGM,
  toPCD,
  trajectoryCSV,
  archiveZip,
  importFile,
  type Archive,
  type Sample,
} from './data'
import {
  fmt,
  download,
  defaultLayers,
  initialPlan,
  defaults,
  sourceNames,
  type Config,
  type Plan,
} from './core'
import { demoCloud, demoPose, grid } from './scene'
import { frameAt } from './camera'
import { Stage } from './Stage'
import { Imu, CameraFeed, Toggle, Select } from './Instruments'
export type Message = (msg: string) => void
export type Capture = {
  id: string
  start: number
  duration: number
  sources: string[]
  config: Config
  plan?: Plan
}
export const hzFor = (s: string, c: Config) =>
  s === 'gemini' ? c.camera.hz : s === 'body' ? 100 : s === 'radar' ? 200 : s === 'image' ? 1 : 0
export function makeDemo(task: Capture, seconds: number): Archive {
  const { id, start, config, sources, plan } = task
  const duration = Math.max(0.01, seconds)
  const samples: Sample[] = []
  for (const key of sources.filter((s) => ['gemini', 'body', 'radar'].includes(s))) {
    const hz = hzFor(key, config)
    for (let i = 0; i < Math.round(duration * hz); i++) samples.push(demoSample(i / hz, key))
  }
  samples.sort((a, b) => a.t - b.t)
  const events = []
  for (let t = 14.5; t < duration; t += 30) if (samples.length) events.push({ t, label: 'IMU 抖动' })
  if (plan?.yolo && duration > 8) events.push({ t: 8, label: '行人出现' })
  if (plan?.diff && duration > 21) events.push({ t: 21, label: '新增堆箱' })
  return {
    id,
    created: start,
    duration,
    config,
    plan,
    samples,
    sources,
    cloud: sources.includes('cloud') ? demoCloud() : undefined,
    images: sources.includes('image')
      ? Array.from({ length: Math.ceil(duration) }, (_, i) => frameAt(i))
      : undefined,
    trajectory: plan
      ? Array.from({ length: Math.ceil(duration * 10) + 1 }, (_, i) => {
          const t = Math.min(i / 10, duration)
          return { ...demoPose(t / duration), t, z: 0 }
        })
      : undefined,
    events: events.sort((a, b) => a.t - b.t),
  }
}
export function example() {
  const a = makeDemo(
    {
      id: 'DEMO-OFFICE-01',
      duration: 30,
      start: Date.UTC(2026, 11, 28, 1),
      sources: Object.keys(sourceNames),
      config: defaults,
      plan: { ...initialPlan, yolo: true, diff: true, localizer: 'prior', planner: 'astar', cost: true },
    },
    30,
  )
  a.depthPreviews = Array.from({ length: 30 }, (_, i) => frameAt(i, true))
  a.telemetry = Array.from({ length: 301 }, (_, i) => {
    const t = i * 0.1
    return {
      t,
      data: JSON.stringify({
        state: '模拟回环',
        roll: 0.62 * Math.sin(t),
        pitch: -1.33 + 0.45 * Math.cos(t),
        yaw: 36.8 + 0.8 * Math.sin(t / 3),
        cpu: 38 + Math.round(3 * Math.sin(t / 2)),
        joint: 41,
        wheel: 39,
        rc: true,
        battery: 86,
      }),
    }
  })
  return a
}
export function Exports({ a, msg, small = false }: { a: Archive; msg: Message; small?: boolean }) {
  const [loading, set] = useState('')
  async function send(name: string, fn: () => Uint8Array | string | Promise<Uint8Array>) {
    try {
      set(name)
      await new Promise((r) => setTimeout(r, 40))
      download(a.id + '-' + name, await fn())
    } catch (e) {
      msg(String(e))
    } finally {
      set('')
    }
  }
  return (
    <div className="exports row wrap">
      {(
        [
          ['imu.csv', () => toCSV(a), a.samples.length, 'CSV'],
          ['summary.json', () => toJSON(a), true, 'JSON'],
          ['survey.mcap', () => toMCAP(a), true, 'MCAP'],
          ['map.pcd', () => toPCD(a.cloud!), !small && a.cloud?.length, 'PCD'],
          ['traj.csv', () => trajectoryCSV(a), !small && a.trajectory?.length, '轨迹 CSV'],
          ['map.pgm', () => toPGM(grid()), !small && a.id.startsWith('DEMO') && a.plan, 'PGM'],
          ['session.zip', () => archiveZip(a), !small, '完整 ZIP'],
        ] as const
      )
        .filter(([, , enabled]) => !!enabled)
        .map(([name, fn, _, label]) => (
          <button key={name} disabled={!!loading} onClick={() => send(name, fn)}>
            {loading === name ? '打包中…' : label}
          </button>
        ))}
    </div>
  )
}
export function Recorder({
  duration,
  setDuration,
  sources,
  setSources,
  active,
  saving,
  elapsed,
  frames,
  start,
  stop,
  locked,
  open,
  count,
  live,
}: {
  duration: number
  setDuration: (s: number) => void
  sources: string[]
  setSources: (s: string[]) => void
  active: boolean
  saving: boolean
  elapsed: number
  frames: number
  start: () => void
  stop: () => void
  locked: boolean
  open: () => void
  count: number
  live: boolean
}) {
  return (
    <section className="panel recorder">
      <div className="panelTitle">
        <CircleDot />
        <h2>片段录制</h2>
        <button className="push subtle" onClick={open}>
          <FolderOpen />
          {live ? '机载归档' : '已保存 ' + count}
          <ChevronRight />
        </button>
      </div>
      <div className="recBody">
        <div className="sourceChecks">
          {Object.keys(sourceNames).map((id) => (
            <label key={id}>
              <input
                type="checkbox"
                disabled={active || locked}
                checked={sources.includes(id)}
                onChange={() =>
                  setSources(sources.includes(id) ? sources.filter((k) => k !== id) : [...sources, id])
                }
              />
              {sourceNames[id]}
            </label>
          ))}
        </div>
        {active ? (
          <div className="progress">
            <div className="row mono">
              {fmt(elapsed)} {duration ? ' / ' + fmt(duration) : '手动'}
              <span className="push">{frames.toLocaleString()} 帧</span>
            </div>
            <progress max={duration || 1} value={duration ? elapsed : undefined} />
          </div>
        ) : (
          <div className="segments">
            {[10, 30, 60, 120, 0].map((s) => (
              <button
                key={s}
                disabled={locked}
                className={s === duration ? 'selected' : ''}
                onClick={() => setDuration(s)}
              >
                {s ? s + ' s' : '手动'}
              </button>
            ))}
          </div>
        )}
        <button
          className={active ? 'danger recBtn' : 'primary recBtn'}
          disabled={saving || locked || (!active && !sources.length)}
          onClick={active ? stop : start}
        >
          <i />
          {saving ? '正在处理…' : active ? '停止并保存' : '开始录制'}
        </button>
      </div>
    </section>
  )
}
export function Replay({
  all,
  current,
  set,
  add,
  msg,
  light,
  back,
}: {
  all: Archive[]
  current?: Archive
  set: (a: Archive) => void
  add: (a: Archive) => void
  msg: Message
  light: boolean
  back: () => void
}) {
  const sample = useMemo(example, []),
    archives = [...all, sample]
  const a = current ?? sample
  const [play, run] = useState(false),
    [t, seek] = useState(0),
    [speed, rate] = useState('1'),
    [compare, overlay] = useState(false),
    [src, choose] = useState(a.samples[0]?.source ?? 'gemini')
  const [importing, busy] = useState(false),
    [depth, depthMode] = useState(false),
    [voxel, setVoxel] = useState('0.05')
  const file = useRef<HTMLInputElement>(null)
  const simulated = a.id.startsWith('DEMO-'),
    demoMap = simulated && !!a.trajectory?.length
  const config = (a.config as Config)?.camera?.hz ? (a.config as Config) : defaults
  const pct = t / (a.duration || 1)
  const samples = useMemo(() => a.samples.filter((s) => s.source === src), [src, a])
  // Find the latest 4 seconds without scanning an entire recording on each frame.
  let lo = 0,
    hi = samples.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (samples[mid].t <= t) lo = mid + 1
    else hi = mid
  }
  const window = samples.slice(Math.max(0, lo - 2400), lo).filter((s) => s.t >= t - 4)
  const photo = (depth && a.depthPreviews?.length ? a.depthPreviews : a.images)?.findLast(
    (f) => f.t <= t,
  )
  const trail = a.trajectory?.filter((s, i) => (s.t ?? i / 10) <= t) ?? []
  const last = trail.at(-1)
  const cursor = a.clouds?.findLast((c) => c.t <= t)?.points
  const bias = demoMap
    ? Math.hypot(demoPose(pct).x - demoPose(pct, true).x, demoPose(pct).y - demoPose(pct, true).y)
    : 0
  useEffect(() => {
    if (!play) return
    let last = performance.now()
    const timer = setInterval(() => {
      const now = performance.now(),
        dt = (now - last) / 1000
      last = now
      seek((s) => Math.min(a.duration, s + dt * Number(speed)))
    }, 60)
    return () => clearInterval(timer)
  }, [play, a, speed])
  useEffect(() => {
    if (t >= a.duration) run(false)
  }, [t, a])
  function select(item: Archive) {
    run(false)
    seek(0)
    depthMode(false)
    choose(item.samples[0]?.source ?? 'gemini')
    overlay(false)
    set(item)
  }
  return (
    <div className="replay">
      <section className="panel browser">
        <div className="panelTitle">
          <Folder />
          <h2>任务归档</h2>
          <small className="push">{archives.length} 项</small>
        </div>
        <div className="archiveList">
          <input
            hidden
            ref={file}
            type="file"
            accept=".mcap,.csv"
            onChange={async (e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (!f) return
              try {
                busy(true)
                const item = await importFile(f)
                add(item)
                select(item)
              } catch (e) {
                msg(String(e))
              } finally {
                busy(false)
              }
            }}
          />
          <button disabled={importing} onClick={() => file.current?.click()}>
            <FileInput />
            {importing ? '正在解析…' : '导入 MCAP / CSV'}
          </button>
          {archives.map((b) => (
            <button
              key={b.id}
              className={'session ' + (b.id === a.id ? 'selected' : '')}
              onClick={() => select(b)}
            >
              <strong>{b.id}</strong>
              <small>
                {b === sample
                  ? '办公室回环 · 示例'
                  : b.id.startsWith('IMP')
                    ? '文件导入'
                    : b.plan
                      ? '模拟作业'
                      : '模拟片段'}
                　{fmt(b.duration)}
              </small>
            </button>
          ))}
          <details>
            <summary>归档目录</summary>
            <pre>
              {[
                'session.yaml',
                'calibration/',
                'raw/preview.mcap',
                a.cloud ? 'runs/…/map.pcd' : '',
                a.trajectory ? 'runs/…/traj.csv' : '',
                a.samples.length ? 'segments/imu.csv' : '',
                'segments/summary.json',
                'logs/events.json',
              ]
                .filter(Boolean)
                .join('\n')}
            </pre>
          </details>
          <div className="row">
            <Download /> 导出成果
          </div>
          <Exports a={a} msg={msg} />
          <details>
            <summary>离线重建设置</summary>
            <div className="rebuild">
              <p>用于机载已配准的任务目录。选择体素大小后导出参数，按机载说明运行 rebuild_survey。</p>
              <Select
                v={voxel}
                set={setVoxel}
                items={{ '0.02': '2 cm', '0.05': '5 cm', '0.1': '10 cm', '0.2': '20 cm' }}
              />
              <button onClick={() => download('rebuild.json', JSON.stringify({ voxel: +voxel }))}>
                导出重建参数
              </button>
            </div>
          </details>
          <button className="subtle" onClick={back}>
            返回方案配置 <ArrowUpRight />
          </button>
        </div>
      </section>
      <div className="playMain">
        <Stage
          light={light}
          time={t}
          progress={pct}
          detectionMask={[!!(a.plan as Plan)?.yolo && t >= 8, !!(a.plan as Plan)?.diff && t >= 21]}
          title={demoMap ? '轨迹回放' : '文件回放'}
          subtitle={simulated ? '模拟数据' : 'MCAP / CSV'}
          cloud={
            demoMap ? undefined : (cursor ?? (a.clouds?.length ? emptyCloud : (a.cloud ?? emptyCloud)))
          }
          layers={{ ...defaultLayers, compare, boxes: demoMap }}
          pose={demoMap ? undefined : last}
          route={demoMap ? [] : trail}
        >
          {demoMap && (
            <div className="compare row">
              双 IMU 对比
              <Toggle on={compare} change={overlay} label="双 IMU 对比" />
              {compare && <span>335L / LowState　偏差 {bias.toFixed(2)} m</span>}
            </div>
          )}
        </Stage>
        <section className="panel timeline">
          <div className="row">
            <button
              className="icon"
              onClick={() => {
                seek(0)
                run(false)
              }}
            >
              <SkipBack />
            </button>
            <button
              className="primary icon"
              aria-label={play ? '暂停' : '播放'}
              onClick={() => {
                if (t >= a.duration) seek(0)
                run(!play)
              }}
            >
              {play ? <Pause /> : <Play />}
            </button>
            <b>
              {fmt(t)} / {fmt(a.duration)}
            </b>
            <input
              aria-label="时间轴"
              className="grow"
              type="range"
              min="0"
              max={a.duration}
              step=".01"
              value={t}
              onChange={(e) => seek(+e.target.value)}
            />
            <Select v={speed} set={rate} items={{ '0.5': '0.5×', '1': '1×', '2': '2×', '4': '4×' }} />
          </div>
          <div className="row events">
            <Bookmark />{' '}
            {a.events?.length
              ? a.events.map((ev, i) => (
                  <button
                    key={i}
                    onClick={() => {
                      run(false)
                      seek(ev.t)
                    }}
                  >
                    {fmt(ev.t)} · {ev.label}
                  </button>
                ))
              : '无事件书签'}
          </div>
        </section>
      </div>
      <div className="playAside">
        <div className="replayFeed">
          <CameraFeed t={t} frame={photo?.data} depth={depth && !!a.depthPreviews?.length} />
          {!!a.depthPreviews?.length && (
            <button onClick={() => depthMode(!depth)}>{depth ? '切换 RGB' : '查看深度'}</button>
          )}
        </div>
        <Imu config={config} samples={window} source={src} set={choose} />
      </div>
    </div>
  )
}
const emptyCloud = new Float32Array(0)
