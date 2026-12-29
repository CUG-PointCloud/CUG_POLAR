import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  Camera,
  ChevronDown,
  CircleGauge,
  RadioTower,
  Video,
  SlidersHorizontal,
} from 'lucide-react'
import { stats, type Sample } from './data'
import { imus, type Config } from './core'
import { drawCamera } from './camera'
import type { Link } from './link'

export function Toggle({
  on,
  change,
  label,
  disabled = false,
}: {
  on: boolean
  change: (on: boolean) => void
  label: string
  disabled?: boolean
}) {
  return (
    <button
      className="toggle"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => change(!on)}
    >
      <i />
    </button>
  )
}
export function Select({
  v,
  items,
  set,
  disabled = false,
  label,
}: {
  v: string
  items: Record<string, string>
  set: (s: string) => void
  disabled?: boolean
  label?: string
}) {
  return (
    <label className="select">
      <select aria-label={label} disabled={disabled} value={v} onChange={(e) => set(e.target.value)}>
        {Object.entries(items).map(([k, n]) => (
          <option key={k} value={k}>
            {n}
          </option>
        ))}
      </select>
      <ChevronDown size={13} />
    </label>
  )
}
const axes = ['x', 'y', 'z'] as const
const colors = ['var(--blue)', 'var(--green)', 'var(--orange)']
function Wave({
  samples,
  kind,
  gravity,
  show,
  setShow,
}: {
  samples: Sample[]
  kind: 'w' | 'a'
  gravity: boolean
  show: boolean[]
  setShow: (v: boolean[]) => void
}) {
  const latest = samples.at(-1),
    unit = kind === 'w' ? 'rad/s' : 'm/s²'
  const data = axes.map((key, i) =>
    samples.map((s) => s[(kind + key) as 'ax'] - (kind === 'a' && i === 2 && gravity ? 9.80665 : 0)),
  )
  const range =
    Math.max(kind === 'w' ? 0.08 : 0.26, ...data.flatMap((a, i) => (show[i] ? a.map(Math.abs) : []))) *
    1.08
  const size = range > 1 ? range.toFixed(1) : range.toFixed(2)
  const norm = latest ? Math.hypot(...axes.map((key) => latest[(kind + key) as 'ax'])).toFixed(3) : '—'
  return (
    <div className="wave">
      <div className="row">
        <strong>{kind === 'w' ? '角速度' : '加速度'}</strong>
        <small>{unit}</small>
        <span className="push mono">
          |{kind === 'w' ? 'ω' : 'a'}| {norm}
        </span>
      </div>
      <div className="axes">
        {axes.map((axis, i) => (
          <button
            key={axis}
            style={{ color: colors[i] }}
            aria-pressed={show[i]}
            onClick={() => setShow(show.map((s, j) => (i === j ? !s : s)))}
          >
            <i />
            {axis.toUpperCase()}
            <b>{latest ? latest[(kind + axis) as 'ax'].toFixed(3) : '—'}</b>
          </button>
        ))}
      </div>
      <div className="chart">
        <aside>
          <span>{size}</span>
          <span>0</span>
          <span>−{size}</span>
        </aside>
        <svg viewBox="0 0 400 80" preserveAspectRatio="none">
          {Array.from({ length: 9 }, (_, i) => (
            <path key={i} d={'M' + i * 50 + ' 0v80'} className="gridline" />
          ))}
          {[0, 20, 40, 60, 80].map((i) => (
            <path key={i} d={'M0 ' + i + 'h400'} className={i === 40 ? 'centerline' : 'gridline'} />
          ))}
          {data.map(
            (arr, i) =>
              show[i] && (
                <path
                  key={i}
                  fill="none"
                  stroke={colors[i]}
                  strokeWidth="1.35"
                  vectorEffect="non-scaling-stroke"
                  d={arr
                    .map((v, j) => {
                      const t = samples[j].t - (latest?.t ?? 0)
                      return (
                        (j ? 'L' : 'M') +
                        (400 + t * 100).toFixed(2) +
                        ',' +
                        (40 - (v / range) * 39).toFixed(2)
                      )
                    })
                    .join('')}
                />
              ),
          )}
        </svg>
        {!latest && <span className="empty">暂无样本</span>}
      </div>
    </div>
  )
}
export function Imu({
  samples,
  source,
  set,
  config,
  compact = false,
  stale = false,
  directFeed = false,
}: {
  samples: Sample[]
  source: string
  set: (k: string) => void
  config: Config
  compact?: boolean
  stale?: boolean
  directFeed?: boolean
}) {
  const [gravity, zero] = useState(true),
    [showA, axesA] = useState([true, true, true]),
    [showW, axesW] = useState([true, true, true]),
    [info, more] = useState(false)
  const { hz, dt, lost, sigma } = stats(
    samples,
    source === 'gemini' ? config.camera.hz : source === 'body' ? 100 : 200,
  )
  const a = config.camera
  return (
    <section className={'panel imu ' + (compact ? 'compact' : '')}>
      <div className="panelTitle">
        <Activity />
        <h2>六轴 IMU</h2>
        {stale ? (
          <em>断流</em>
        ) : (
          <span className="good mono">{hz ? hz.toFixed(1) + ' Hz' : '— Hz'}</span>
        )}
        <span className="push" />
        <Select
          v={source}
          set={set}
          items={{...imus,dogImu:'主 IMU · /dog_imu_raw'}}
          label="IMU 数据源"
        />
        <button
          className="icon"
          title="只读采样参数"
          aria-label="只读采样参数"
          onClick={() => more(!info)}
        >
          <SlidersHorizontal />
        </button>
      </div>
      {info && (
        <div className="note">
          只读配置　
          {source === 'gemini'
            ? a.hz +
              ' Hz · ±' +
              a.g +
              ' g · ±' +
              a.dps +
              ' dps · ' +
              a.domain +
              ' · 时偏 ' +
              (config.tf?.lidar_imu?.[6] ?? '—') +
              ' ms'
            : '备用源，采样率以实测为准'}
        </div>
      )}
      <div className="waves">
        <Wave samples={samples} kind="w" gravity={gravity} show={showW} setShow={axesW} />
        <Wave samples={samples} kind="a" gravity={gravity} show={showA} setShow={axesA} />
      </div>
      <div className="strip">
        <span>
          σ az <b>{samples.length ? sigma.toFixed(3) : '—'}</b>
        </span>
        <span>
          间隔 <b>{dt ? dt.toFixed(2) + ' ms' : '—'}</b>
        </span>
        <span>
          {directFeed ? (
            <>
              样本 <b>{samples.length}</b>
            </>
          ) : (
            <>
              丢帧 <b>{samples.length ? lost : '—'}</b>
            </>
          )}
        </span>
        <span className="push row">
          Z 去重力 <Toggle on={gravity} change={zero} label="Z 去重力" />
        </span>
      </div>
    </section>
  )
}
export function CameraFeed({
  t,
  depth = false,
  url = '',
  demo = false,
  frame,
  box = false,
}: {
  t: number
  depth?: boolean
  url?: string
  demo?: boolean
  frame?: Uint8Array
  box?: boolean
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  const src = useMemo(
    () => (frame ? URL.createObjectURL(new Blob([new Uint8Array(frame)], { type: 'image/jpeg' })) : url),
    [url, frame],
  )
  useEffect(
    () => () => {
      if (frame) URL.revokeObjectURL(src)
    },
    [src, frame],
  )
  useEffect(() => {
    if (demo && ref.current) drawCamera(ref.current, t, depth)
  }, [demo, Math.floor(t * 6), depth])
  return (
    <div className="feed">
      {demo ? (
        <canvas ref={ref} />
      ) : src ? (
        <img src={src} alt={depth ? '深度图' : '彩色图'} />
      ) : (
        <span className="empty">
          <Video size={18} /> 无图像
        </span>
      )}
      <span className="camLabel">{depth ? 'DEPTH' : 'RGB'}</span>
      {depth && (
        <span className="depthKey">
          0 <i /> 6 m
        </span>
      )}
      {box && demo && !depth && <div className="bbox">箱体 92%</div>}
    </div>
  )
}
export function Vision({
  link,
  t,
  cfg,
  enlarge,
}: {
  link: Link
  t: number
  cfg: Config
  enlarge?: (k: 'image' | 'depth') => void
}) {
  const [box, on] = useState(false),
    demo = link.mode === 'demo'
  return (
    <section className="panel vision">
      <div className="panelTitle">
        <Camera />
        <h2>双目视觉</h2>
        <small>Gemini 335L</small>
        <span className="push row">
          {demo && (
            <>
              检测框
              <Toggle on={box} change={on} label="检测框" />
            </>
          )}
        </span>
      </div>
      <div
        className="cameraPair"
        style={enlarge ? { cursor: 'zoom-in' } : undefined}
        onClick={(e) => {
          const el = (e.target as HTMLElement).closest('.feed')
          if (el) enlarge?.(el === e.currentTarget.firstElementChild ? 'image' : 'depth')
        }}
      >
        <CameraFeed demo={demo} url={link.image} t={t} box={box} />
        <CameraFeed demo={demo} url={link.depth} t={t} depth />
      </div>
      <div className="strip">
        {demo || link.snapshot?.config ? (
          <>
            <span>
              {cfg.camera.rgb.replace('x', ' × ')} · {cfg.camera.fps} fps
            </span>
            <span className="push">{cfg.camera.align ? 'RGB-D 已配置对齐' : '未配置对齐'}</span>
          </>
        ) : (
          <span>{enlarge ? '点击图像放大 · 深度近红远蓝' : '预览流 · 分辨率与帧率以源数据为准'}</span>
        )}
      </div>
    </section>
  )
}
export function Body({ link, t, details, temps }: { link: Link; t: number; details?:()=>void; temps?:number[] }) {
  const info =
    link.mode === 'demo'
      ? {
          roll: 0.62 * Math.sin(t),
          pitch: -1.33 + 0.45 * Math.cos(t),
          yaw: 36.8 + 0.8 * Math.sin(t / 3),
          cpu: 38 + Math.round(3 * Math.sin(t / 2)),
          joint: 41,
          wheel: 39,
          battery:86, rc: true,
        }
      : link.telemetry
  const nums = [info?.roll, info?.pitch, info?.yaw]
  return (
    <section className="panel body" role={details?'button':undefined} aria-label={details?'本体姿态与温度详情':undefined} tabIndex={details?0:undefined} onClick={details} onKeyDown={e=>{if(details&&['Enter',' '].includes(e.key)){e.preventDefault();details()}}}>
      <div className="panelTitle">
        <CircleGauge />
        <h2>本体姿态</h2>{details&&<span style={{color:'var(--accent)'}}>温度详情 ›</span>}
        <span className="push row">
          <RadioTower size={14} />
          {info?.rc ? '遥控在线' : info?.rc === false ? '遥控离线' : '遥控未知'}
        </span>
      </div>
      <div className="pose">
        <svg viewBox="0 0 128 128" className="gauge" aria-label="姿态地平仪">
          <defs>
            <clipPath id="scope">
              <circle cx="64" cy="64" r="52" />
            </clipPath>
          </defs>
          <g clipPath="url(#scope)" transform={'rotate(' + -(info?.roll ?? 0) + ' 64 64)'}>
            <rect width="128" height="128" fill="#4f8ed6" />
            <g transform={'translate(0 ' + (info?.pitch ?? 0) * 2 + ')'}>
              <rect y="64" width="128" height="128" fill="#8d8278" />
              <path d="M0 64h128" stroke="#ffffff" strokeWidth="1.5" />
              {[-3, -2, -1, 1, 2, 3].map((i) => (
                <path
                  key={i}
                  d={'M' + (i % 2 ? 54 : 46) + ' ' + (64 + i * 9) + 'h' + (i % 2 ? 20 : 36)}
                  stroke="#f0f4f8"
                  strokeOpacity="0.85"
                />
              ))}
            </g>
          </g>
          {Array.from({ length: 60 }, (_, i) => (
            <path
              key={i}
              transform={'rotate(' + i * 6 + ' 64 64)'}
              d={'M64 3v' + (i % 5 ? 4 : 8)}
              stroke="#98a2b3"
            />
          ))}
          <path d="M30 64h20l5 5 9-8 9 8 5-5h20" stroke="#ff9500" strokeWidth="3" fill="none" />
          <path d="M60 8h8l-4 6Z" fill="#ff9500" />
        </svg>
        <div className="grow">
          {['Roll', 'Pitch', 'Yaw'].map((n, i) => (
            <div className="row" key={n}>
              {n}
              <b className="push">{nums[i]?.toFixed(2) ?? '—'}°</b>
            </div>
          ))}
        </div>
      </div>
      <div className="strip">
        {temps?.some(Number.isFinite)?<span>电机最高 {Math.max(...temps.filter(Number.isFinite))}°C</span>:link.snapshot?.temperatures?.length ? (
          <span title={link.snapshot.temperatures.map((n, i) => i + '号 ' + n + '°C').join(' · ')}>
            电机最高 {Math.max(...link.snapshot.temperatures)}°C
          </span>
        ) : (
          <>
            <span>关节 {info?.joint ?? '—'}°</span>
            <span>轮端 {info?.wheel ?? '—'}°</span>
          </>
        )}
        <span>电量 {info?.battery ?? '—'}%</span>
      </div>
    </section>
  )
}
