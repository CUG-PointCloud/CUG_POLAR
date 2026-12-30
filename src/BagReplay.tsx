import { useState, useEffect, useMemo } from 'react'
import { Database, RefreshCw, Play, Pause, SkipBack, Download } from 'lucide-react'
import { type Bag, type Listing, bytes, duration } from './BagLibrary'
import type { Feed } from './Live'
import { download } from './core'
import { toPCD } from './data'
import { AnalysisView } from './AnalysisView'
import { buildResult, options, type RawResult, type Result, type PoseTrack } from './analysisModel'
import { Stage } from './Stage'
import {
  clock,
  WINDOW,
  unpackCloud,
  sampleAt,
  spanRows,
  type Track,
  type VisualTrack,
  type VisualRow,
  visualAt,
  type Row,
  type WindowData,
} from './bagTimeline'

const text = (e: unknown) => (e instanceof Error ? e.message : String(e))
const elapsed = (r: Row | VisualRow | undefined, t: number) =>
  r ? clock(r[0]) + ' · ' + Math.round((t - r[0]) * 1000) + ' ms 前' : '当前无帧'

function useWindows(feed: Feed, id: string, block: number, playing: boolean, enabled = true) {
  const [cache, setCache] = useState<Map<number, WindowData>>(() => new Map())
  const [failed, fail] = useState<{ block: number; error: string }>()
  const [attempt, retry] = useState(0)
  const current = cache.get(block)
  const want = !enabled
    ? -1
    : !current
      ? block
      : playing && current.duration >= (block + 1) * WINDOW && !cache.has(block + 1)
        ? block + 1
        : -1
  useEffect(() => {
    if (want === -1 || failed?.block === want) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const data = await feed.api<WindowData>(
          '/api/bags/window',
          { id, block: want },
          controller.signal,
        )
        if (controller.signal.aborted) return
        if (data.block !== want || !Array.isArray(data.tracks)) throw Error('录包响应不完整，请重试')
        setCache((old) => {
          const next = new Map(old)
          next.set(want, data)
          while (next.size > 5) {
            const farthest = Array.from(next.keys()).sort(
              (a, b) => Math.abs(b - want) - Math.abs(a - want),
            )[0]
            next.delete(farthest)
          }
          return next
        })
      } catch (e) {
        if (!controller.signal.aborted) fail({ block: want, error: text(e) })
      }
    }, 140)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [feed, id, want, attempt, failed])
  return {
    current,
    previous: cache.get(block - 1),
    prefetch: want === block + 1 && want !== failed?.block,
    error: failed?.block === block ? failed.error : '',
    retry: () => {
      fail(undefined)
      retry((n) => n + 1)
    },
    cached: Array.from(cache.keys()),
  }
}

function Picture({
  row,
  track,
  label,
  t,
}: {
  row?: VisualRow
  track?: VisualTrack
  label: string
  t: number
}) {
  return (
    <div className="bagPicture">
      {row ? (
        <img alt={label + '录包画面'} src={'data:image/jpeg;base64,' + row[1]} />
      ) : (
        <span>{label} · 当前无帧</span>
      )}
      <b title={track?.name}>{label}</b>
      {row && <small data-time={row[0]}>{elapsed(row, t)}</small>}
    </div>
  )
}

function Graph({
  rows,
  t,
  offset,
  unit,
  name,
}: {
  rows: Row[]
  t: number
  offset: number
  unit: string
  name: string
}) {
  const latest = rows.at(-1)
  const max = Math.max(0.01, ...rows.flatMap((r) => r.slice(offset, offset + 3).map((n) => Math.abs(n))))
  const colors = ['#ed6951', '#12aa87', '#498bfa']
  return (
    <div className="bagWave">
      <div>
        <b>
          {name} · {unit}
        </b>
        {colors.map((color, i) => (
          <span key={i} style={{ color }}>
            {'XYZ'[i]} {latest && t - latest[0] <= 0.5 ? latest[offset + i].toFixed(2) : '—'}
          </span>
        ))}
      </div>
      <svg viewBox="0 0 360 64" preserveAspectRatio="none" aria-label={name + '曲线'}>
        <path d="M0 32H360" stroke="currentColor" opacity=".25" />
        {colors.map((color, i) => (
          <path
            key={color}
            d={rows
              .map(
                (r, k) =>
                  (!k || r[0] - rows[k - 1][0] > 0.15 ? 'M' : 'L') +
                  (360 + 90 * (r[0] - t)).toFixed(1) +
                  ' ' +
                  (32 - (30 * r[offset + i]) / max).toFixed(1),
              )
              .join(' ')}
            stroke={color}
            strokeWidth="1.5"
            fill="none"
          />
        ))}
      </svg>
    </div>
  )
}

type PlayerProps = { feed: Feed; bag: Bag; light: boolean }
function AnalysisLoader(props: PlayerProps) {
  const { feed, bag } = props
  const [raw, setRaw] = useState<RawResult>()
  const [error, fail] = useState(''),
    [attempt, retry] = useState(0),
    [index, select] = useState(0)
  useEffect(() => {
    const ctrl = new AbortController()
    fail('')
    const timer = setTimeout(() => {
      feed
        .api<RawResult>('/api/bags/analysis', { id: bag.id }, ctrl.signal)
        .then((data) => {
          if (ctrl.signal.aborted) return
          if (data.name !== bag.name || !data.duration || !options(data).length)
            throw Error('分析响应不完整')
          setRaw(data)
        })
        .catch((e) => {
          if (!ctrl.signal.aborted) fail(text(e))
        })
    }, 200)
    return () => {
      clearTimeout(timer)
      ctrl.abort()
    }
  }, [attempt, bag.id, bag.name, feed])
  const result = useMemo(() => {
    if (!raw) return
    try {
      const tracks = options(raw)
      return { m: buildResult(raw, tracks[index]), tracks }
    } catch (e) {
      return { error: text(e) }
    }
  }, [raw, index])
  if (result?.m) return <Player {...props} analysis={{ m: result.m, tracks: result.tracks, select }} />
  return (
    <div className="panel bagEmpty">
      {error || result?.error ? (
        <>
          <strong role="alert">{error || result?.error}</strong>
          <button
            onClick={() => {
              setRaw(undefined)
              select(0)
              retry((n) => n + 1)
            }}
          >
            重新分析
          </button>
        </>
      ) : (
        <span role="status">正在读取 {bag.name} 的位姿、雷达抽样和建图成果…</span>
      )}
    </div>
  )
}

function Player({
  feed,
  bag,
  light,
  analysis,
}: PlayerProps & { analysis?: { m: Result; tracks: PoseTrack[]; select: (i: number) => void } }) {
  // Open on the first complete 200 ms group, not an empty instant before the sensors start.
  const [t, setTime] = useState(analysis?.m.start ?? Math.min(0.25, bag.duration ?? 0))
  const [playing, play] = useState(false),
    [speed, rate] = useState(1)
  const [lidar, setLidar] = useState(''),
    [imu, setImu] = useState(''),
    [odom, setOdom] = useState('')
  const [solo, setSolo] = useState(false)
  const block = Math.floor(t / WINDOW)
  const { current, previous, error, retry, prefetch, cached } = useWindows(
    feed,
    bag.id,
    block,
    playing,
    !solo,
  )
  const total = current?.duration ?? analysis?.m.raw.duration ?? bag.duration ?? 0
  const channels = (type: string, first: string) =>
    bag.topics
      .filter((s) => s.type.endsWith('/' + type) && s.messages)
      .map((s) => s.name)
      .sort((a, b) => Number(b === first) - Number(a === first))
  const clouds = channels('PointCloud2', '/unitree/slam_lidar/points')
  const imus = channels('Imu', '/dog_imu_raw')
  const odoms = channels('Odometry', '/go2w/odom')
  const find = (key: string) =>
    current?.tracks.find((s): s is Track => (s.kind === 'imu' || s.kind === 'odom') && s.name === key)
  const laser = current?.tracks.find(
    (s): s is VisualTrack => s.kind === 'cloud' && s.name === (lidar || clouds[0]),
  )
  const rgb = current?.tracks.find((s): s is VisualTrack => s.kind === 'rgb')
  const depth = current?.tracks.find((s): s is VisualTrack => s.kind === 'depth')
  const gyro = find(imu || imus[0]),
    pose = find(odom || odoms[0])
  const visuals = visualAt([analysis ? undefined : laser, rgb, depth], t)
  const [cloud, color, range] = visuals
  const stamps = visuals.flatMap((row) => (row ? [row[0]] : []))
  const delta = stamps.length > 1 ? Math.round((Math.max(...stamps) - Math.min(...stamps)) * 1000) : null
  const position = sampleAt(pose, t),
    motion = sampleAt(gyro, t)
  const samples = spanRows(gyro, previous, t)
  const points = useMemo(() => unpackCloud(cloud), [cloud])
  useEffect(() => {
    if (!playing || (!current && !solo)) return
    let last = performance.now()
    const timer = setInterval(() => {
      const now = performance.now(),
        dt = Math.min(0.25, (now - last) / 1000)
      last = now
      setTime((v) => Math.min(total, solo ? total : (block + 1) * WINDOW, v + dt * speed))
    }, 40)
    return () => clearInterval(timer)
  }, [playing, current, total, speed, block, solo])
  useEffect(() => {
    if (t >= total || (error && !solo)) play(false)
  }, [t, total, error, solo])
  function seek(to: number) {
    play(false)
    setTime(Math.min(total, Math.max(0, to)))
  }
  function channel(label: string, choices: string[], value: string, set: (v: string) => void) {
    return (
      <select
        aria-label={label}
        value={value || choices[0] || ''}
        disabled={!choices.length}
        onChange={(e) => set(e.target.value)}
      >
        {!choices.length && <option value="">无{label}</option>}
        {choices.map((c) => (
          <option key={c}>{c}</option>
        ))}
      </select>
    )
  }
  return (
    <div className="bagPlayer" data-session={bag.name}>
      <div className={solo ? 'bagScenes analysisSolo' : 'bagScenes'}>
        {analysis ? (
          <AnalysisView
            key={analysis.tracks.indexOf(analysis.m.track)}
            {...analysis}
            select={(i) => {
              play(false)
              analysis.select(i)
            }}
            t={t}
            seek={seek}
          />
        ) : (
          <div className="panel bagCloud">
            <div className="bagLine">
              <b>雷达</b>
              {channel('点云话题', clouds, lidar, setLidar)}
              <small data-time={cloud?.[0]}>{elapsed(cloud, t)}</small>
              <button
                className="push"
                disabled={!points.length}
                title="导出当前抽样预览帧"
                onClick={() =>
                  download(bag.name + '_' + cloud?.[0].toFixed(3) + '_preview.pcd', toPCD(points))
                }
              >
                <Download />
                预览帧 PCD
              </button>
            </div>
            <Stage
              light={light}
              time={t}
              cloud={points}
              initialZoom={1.55}
              sensorFrame
              title="点云回放"
              lidarLabel="回放点云"
              subtitle={laser?.frame || '传感器坐标系'}
            />
            <div className="bagLine bagCoords">
              <b>里程计</b>
              {channel('里程计话题', odoms, odom, setOdom)}
              <span data-time={position?.[0]} title={elapsed(position, t)}>
                {position
                  ? 'X ' +
                    position[1].toFixed(2) +
                    '　Y ' +
                    position[2].toFixed(2) +
                    '　Z ' +
                    position[3].toFixed(2) +
                    ' m　航向 ' +
                    ((position[4] * 180) / Math.PI).toFixed(1) +
                    '°'
                  : '当前无位姿'}
              </span>
              {position && <small>{clock(position[0])}</small>}
            </div>
          </div>
        )}
        <div className="bagRight">
          <div className="bagPictures">
            <Picture label="RGB" track={rgb} row={color} t={t} />
            <Picture label="深度" track={depth} row={range} t={t} />
          </div>
          <section className="panel bagImu">
            <div className="bagLine">
              <b>IMU</b>
              {channel('惯导话题', imus, imu, setImu)}
              <small data-time={motion?.[0]}>{elapsed(motion, t)}</small>
            </div>
            <Graph rows={samples} t={t} name="角速度" unit="rad/s" offset={1} />
            <Graph rows={samples} t={t} name="加速度" unit="m/s²" offset={4} />
          </section>
        </div>
      </div>
      <section className="panel bagTimeline">
        <div className="bagLine">
          <button aria-label="回到开头" onClick={() => seek(0)}>
            <SkipBack />
          </button>
          <button aria-label="后退一秒" onClick={() => seek(t - 1)}>
            −1 s
          </button>
          <button
            className="primary"
            disabled={(!!error && !solo) || !total}
            aria-label={playing ? '暂停' : '播放'}
            onClick={() => {
              if (t >= total) setTime(0)
              play(!playing)
            }}
          >
            {playing ? <Pause /> : <Play />}
            {playing ? '暂停' : '播放'}
          </button>
          <button aria-label="前进一秒" onClick={() => seek(t + 1)}>
            +1 s
          </button>
          <strong className="mono">
            {clock(t)} / {clock(total)}
          </strong>
          <div className="bagScrub">
            <div>
              {cached.map((n) => (
                <i
                  key={n}
                  style={{
                    left: ((n * WINDOW) / total) * 100 + '%',
                    width: (Math.min(WINDOW, total - n * WINDOW) / total) * 100 + '%',
                  }}
                />
              ))}
            </div>
            <input
              aria-label="录包时间轴"
              type="range"
              step="any"
              min="0"
              max={total}
              value={t}
              onChange={(e) => seek(+e.target.value)}
            />
          </div>
          <select aria-label="回放倍速" value={speed} onChange={(e) => rate(+e.target.value)}>
            {[0.25, 0.5, 1, 1.5, 2, 4].map((v) => (
              <option value={v} key={v}>
                {v}×
              </option>
            ))}
          </select>
        </div>
        <div className="bagLine">
          {analysis && (
            <button aria-pressed={solo} onClick={() => setSolo((v) => !v)}>
              {solo ? '显示传感器' : '仅看三维'}
            </button>
          )}
          {solo ? (
            <b role="status">仅播放已加载的成果 · 已暂停读取图像和 IMU</b>
          ) : error ? (
            <>
              <strong role="alert">{error}</strong>
              <button onClick={retry}>重新读取</button>
            </>
          ) : !current ? (
            <b role="status">正在读取第 {block * WINDOW} 秒附近的机载数据…</b>
          ) : (
            <>
              <b className="bagReady" role="status">
                {current.tracks.length
                  ? prefetch
                    ? '正在预读下一段'
                    : '已同步'
                  : '此段没有支持的传感器消息'}
              </b>
              {delta !== null && (
                <span className="bagDelta">
                  {analysis ? '双图帧差' : '图像 / 点云帧差'} {delta} ms
                </span>
              )}
              <small>
                {analysis
                  ? '位姿与激光按采样时间对齐 · 图像和 IMU 按录包时间显示 · 深度近红远蓝'
                  : '按录包时间抽样 · 图像及点云 ≤ 5 Hz · IMU ≤ 50 Hz · 深度近红远蓝 · 超过 0.5 秒不沿用旧帧'}
              </small>
            </>
          )}
        </div>
        {!solo &&
          current &&
          Object.entries(current.warnings).map(([name, reason]) => (
            <small key={name}>
              {name}　{reason}
            </small>
          ))}
      </section>
    </div>
  )
}

export function BagReplay({
  feed,
  light,
  preferred,
  onPick,
  analysis = false,
}: {
  analysis?: boolean
  feed: Feed
  light: boolean
  preferred: string
  onPick: (id: string) => void
}) {
  const ready =
    !!feed.conn.connected &&
    !!feed.conn.bagReplay &&
    (!analysis || !!feed.conn.mappingAnalysis) &&
    !feed.conn.offline
  const [items, setItems] = useState<Bag[]>([]),
    [loading, load] = useState(true),
    [error, fail] = useState('')
  const [revision, refresh] = useState(0)
  useEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    load(true)
    fail('')
    feed
      .api<Listing>('/api/bags/list', {}, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setItems(list.items)
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(text(e))
      })
      .finally(() => {
        if (!controller.signal.aborted) load(false)
      })
    return () => controller.abort()
  }, [ready, feed, revision])
  if (!ready)
    return (
      <div className="panel bagEmpty">
        {!feed.conn.connected
          ? '连接机器狗后即可读取已保存的录包。也可以切换到本机文件。'
          : '请在采集任务结束后，在原工作台终端按 Control+C，重新打开 POLAR 工作台以启用机载回放和成果分析。'}
      </div>
    )
  const playable = items.filter((s) => s.status === 'ready' && s.messages && s.duration)
  const bag = playable.find((s) => s.id === preferred) ?? (!preferred ? playable[0] : undefined)
  return (
    <div className="bagReplay">
      <div className="panel bagLine bagSelect">
        <Database />
        <b>机载录包</b>
        <select aria-label="选择机载录包" value={bag?.id ?? ''} onChange={(e) => onPick(e.target.value)}>
          {!bag && (
            <option value="" disabled>
              {loading ? '正在读取…' : '选择已保存的录包'}
            </option>
          )}
          {items.map((s) => (
            <option key={s.id} value={s.id} disabled={!playable.includes(s)}>
              {s.name}　·　
              {s.status === 'ready'
                ? duration(s.duration)
                : s.status === 'recording'
                  ? '录制中'
                  : '未完成'}
              　·　{bytes(s.size)}
            </option>
          ))}
        </select>
        <button disabled={loading} onClick={() => refresh((n) => n + 1)}>
          <RefreshCw />
          刷新
        </button>
        {bag && (
          <small>
            {bag.files.length} 个 DB3　·　{bag.messages?.toLocaleString()} 条消息　·　{bag.topicCount}{' '}
            个话题{!bag.clockValid ? '　·　机载时钟未校准' : ''}
          </small>
        )}
      </div>
      {loading || error || !bag ? (
        <div className="panel bagEmpty">
          {loading
            ? '正在读取机载目录…'
            : error ||
              (preferred
                ? '未找到所选录包，请重新选择。'
                : '尚无已保存的录包，请在作业主台录制并保存。')}
        </div>
      ) : analysis ? (
        <AnalysisLoader key={bag.id} feed={feed} bag={bag} light={light} />
      ) : (
        <Player key={bag.id} feed={feed} light={light} bag={bag} />
      )}
    </div>
  )
}
