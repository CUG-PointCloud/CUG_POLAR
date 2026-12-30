import { useState, useMemo } from 'react'
import * as T from 'three'
import { Download } from 'lucide-react'
import { clock } from './bagTimeline'
import { AnalysisScene, type Mode } from './AnalysisScene'
import { poseAt, pointCount, sources, trajectoryCsv, type PoseTrack, type Result } from './analysisModel'
import { download } from './core'
import { toPCD } from './data'

function Profile({ m, t, seek }: { m: Result; t: number; seek: (to: number) => void }) {
  const chart = useMemo(() => {
    const highest = Math.max(0, ...m.poses.map((p) => p.v)),
      span = Math.max(0.01, m.zMax - m.zMin)
    const path = (y: (p: Result['poses'][number]) => number) =>
      m.poses
        .map(
          (a, i) =>
            (i === 0 || m.poses[i - 1].segment !== a.segment ? 'M' : 'L') +
            ((a.t / m.raw.duration) * 1000).toFixed(2) +
            ' ' +
            (46 - 42 * y(a)).toFixed(2),
        )
        .join(' ')
    const breaks = m.poses.filter((a, i) => i > 0 && a.segment !== m.poses[i - 1].segment)
    return {
      v: path((a) => a.v / (highest || 1)),
      z: path((a) => (a.p.z - m.zMin) / span),
      highest,
      breaks,
    }
  }, [m])
  const x = (t / m.raw.duration) * 1000
  return (
    <div className="resultProfile">
      <div>
        <b>速度峰值 {chart.highest.toFixed(2)} m/s</b>
        <b>
          局部 Z　{m.zMin.toFixed(2)} ～ {m.zMax.toFixed(2)} m
        </b>
        <span title="时间间隔超过 0.5 秒或位置突变均断开，红线为断点">
          断点 {m.segment} · 跳变 {m.jumps}
        </span>
      </div>
      <svg
        viewBox="0 0 1000 50"
        preserveAspectRatio="none"
        aria-label="速度与高程曲线"
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          seek(((e.clientX - rect.left) / rect.width) * m.raw.duration)
        }}
      >
        <path d="M0 46H1000 M0 25H1000 M0 4H1000" stroke="currentColor" opacity=".14" />
        <path d={chart.v} stroke="#169e88" fill="none" strokeWidth="2" />
        <path d={chart.z} stroke="#528afb" fill="none" strokeWidth="2" />
        {chart.breaks.map((p) => (
          <path
            key={p.t}
            d={'M' + (p.t / m.raw.duration) * 1000 + ' 0v50'}
            stroke="#ed6951"
            strokeWidth="2"
          />
        ))}
        <path d={'M' + x + ' 0v50'} stroke="currentColor" strokeWidth="2.5" />
      </svg>
    </div>
  )
}
type Props = {
  m: Result
  t: number
  tracks: PoseTrack[]
  select: (i: number) => void
  seek: (to: number) => void
}
export function AnalysisView({ m, t, tracks, select, seek }: Props) {
  const [mode, change] = useState<Mode>(!m.cuts.length && m.saved ? 'saved' : 'grow')
  const p = poseAt(m.poses, t)
  const e = p && new T.Euler().setFromQuaternion(p.q, 'ZYX')
  const mount = m.raw.mount
  const label = mount ? (mount.source === 'session' ? '任务外参' : '现用 R1 外参估算') : '外参缺失'
  const prefix = m.raw.name + '_' + m.track.source.replace(/[^\w-]+/g, '_')
  const end = mode === 'grow' ? pointCount(m.cuts, t) * 3 : m.preview.pts.length
  const file = mode === 'saved' ? m.saved : undefined
  return (
    <section className="panel analysisView">
      <div className="bagLine">
        <select
          aria-label="轨迹来源"
          value={tracks.indexOf(m.track)}
          onChange={(e) => select(+e.target.value)}
        >
          {tracks.map((v, i) => (
            <option value={i} key={i}>
              {sources[v.source] ?? v.source} · {v.rows.length} 条
            </option>
          ))}
        </select>
        <select aria-label="成果图层" value={mode} onChange={(e) => change(e.target.value as Mode)}>
          <option value="grow">{m.cuts.length ? '逐帧累积' : '轨迹'}</option>
          {!!m.cuts.length && <option value="whole">抽样全图</option>}
          {m.saved && <option value="saved">原始 PCD</option>}
        </select>
        <button onClick={() => seek(m.start)} title="跳至第一帧可配准点云或第一条位姿">
          跳到首帧
        </button>
        <button
          className="push"
          disabled={!m.poses.length}
          title="导出所选轨迹、分段、速度和里程"
          onClick={() => download(prefix + '_trajectory.csv', trajectoryCsv(m))}
        >
          <Download />
          轨迹
        </button>
        <button
          disabled={!file && !end}
          title={file ? '下载原始 PCD' : '导出当前可见的抽样点云'}
          onClick={() =>
            file
              ? download(m.raw.name + '_' + file.name.split('/').at(-1), file.data)
              : download(
                  prefix + '_' + (mode === 'grow' ? t.toFixed(2) : 'whole') + '_sample.pcd',
                  toPCD(m.preview.pts.subarray(0, end)),
                )
          }
        >
          <Download />
          {file ? '原图' : '抽样 PCD'}
        </button>
      </div>
      <div
        className="resultSource"
        title={
          m.track.source +
          ' → ' +
          m.track.frame +
          ' / ' +
          m.track.child +
          ' · 过滤无效消息 ' +
          m.raw.rejected
        }
      >
        {m.poses.length > 0 && (
          <span>
            {clock(m.poses[0].t).slice(0, 5)} – {clock(m.poses.at(-1)!.t).slice(0, 5)} · 有效{' '}
            {m.covered.toFixed(1)} s
          </span>
        )}
        {file ? (
          <span>{file.name}</span>
        ) : (
          <span>
            {m.cuts.length}/{m.raw.scans.length} 帧 · {label}
            {m.track.child === 'base_link' ? ' · 机身近似' : ''}
          </span>
        )}
        <span>
          {m.problem ||
            (m.saved ? '已关联原图' : m.raw.saved.length ? '原图坐标或任务不匹配' : '无匹配原图')}
        </span>
      </div>
      <AnalysisScene m={m} mode={mode} t={t} />
      <div className="resultMetrics">
        <span>
          轨迹长度{' '}
          <b>
            {p ? p.d.toFixed(2) : '—'} / {m.distance.toFixed(2)} m
          </b>
        </span>
        <span>
          速度 <b>{p ? p.v.toFixed(2) + ' m/s' : '—'}</b>
        </span>
        <span>
          局部 Z <b>{p ? p.p.z.toFixed(2) + ' m' : '—'}</b>
        </span>
        <span title="横滚 / 俯仰 / 航向">
          姿态{' '}
          <b>
            {e ? [e.x, e.y, e.z].map((v) => T.MathUtils.radToDeg(v).toFixed(1) + '°').join(' / ') : '—'}
          </b>
        </span>
      </div>
      {m.poses.length > 0 && <Profile m={m} t={t} seek={seek} />}
    </section>
  )
}
