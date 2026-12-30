import { useMemo } from 'react'
import { unzlibSync } from 'fflate'
import type { Snapshot } from './ExplorePreview'

export type Quality = {
  ok: boolean
  nav_ready: boolean
  reason: string
  last_fault: string
  attitude?: number[] | null
  gap_ms?: number | null
  step_m?: number | null
  turn_deg?: number | null
  delays: Record<string, number>
  expansions: number
  limit_m: number
  calibrated: boolean
  rejected: number
  dropped: number
  queue: number
  interpolated: number
}

export function useGrid(frame?: Snapshot) {
  return useMemo(() => {
    if (!frame?.grid_z) return frame
    const n = frame.size
    try {
      if (!Number.isInteger(n) || n < 1 || n > 1280) throw Error('invalid size')
      const input = Uint8Array.from(atob(frame.grid_z), (c) => c.charCodeAt(0))
      const data = unzlibSync(input, { out: new Uint8Array(n * n + 1) })
      if (data.length !== n * n) throw Error('invalid grid')
      let bytes = ''
      for (let i = 0; i < data.length; i += 16384)
        bytes += String.fromCharCode(...data.subarray(i, i + 16384))
      return { ...frame, grid: btoa(bytes) }
    } catch {
      return { ...frame, grid: undefined, drift_warning: true, nav: false }
    }
  }, [frame])
}

// Keep only matched scans belonging to this job. Never re-anchor a previous session.
export function scanHistory() {
  let job = '',
    last = -1
  let frames: Float32Array[] = []
  let cloud = new Float32Array()
  return (m?: Snapshot) => {
    if (!m || (m.session ?? '') !== job) {
      job = m?.session ?? ''
      last = -1
      frames = []
      cloud = new Float32Array()
    }
    if (m?.quality?.ok && m.cloud_cm?.length && m.scan_id != null && m.scan_id > last) {
      last = m.scan_id
      frames.push(Float32Array.from(m.cloud_cm, (x) => x / 100))
      if (frames.length > 90) frames.shift()
      cloud = new Float32Array(frames.reduce((sum, f) => sum + f.length, 0))
      let offset = 0
      for (const f of frames) {
        cloud.set(f, offset)
        offset += f.length
      }
    }
    return cloud
  }
}

export function MappingQuality({ frame, stale }: { frame?: Snapshot; stale: boolean }) {
  const q = frame?.quality
  const status = !q ? '等待数据' : stale ? '数据延迟' : !q.ok ? '已暂停' : '同步正常'
  const unit = (n: number | null | undefined, u: string) => (n == null ? '—' : n + u)
  const extent = frame?.size && frame.res ? +(frame.size * frame.res).toFixed(2) : null
  const clock = (id: string) =>
    (frame?.ages?.[id] ?? Infinity) < 2 ? unit(q?.delays[id], ' ms') : '无数据'
  return (
    <details className="missionDetails mappingQuality" open={!!q && !q.ok}>
      <summary>
        定位质量 <b className={q?.ok && !stale ? 'synced' : ''}>{status}</b>
        <span>{extent ? extent + ' × ' + extent + ' m' : 'FAST-LIO2'}</span>
      </summary>
      {!q ? (
        <p>
          {frame?.ages ? '当前机载版本未提供同步诊断。' : '启动建图后显示时间同步、姿态与丢帧统计。'}
        </p>
      ) : (
        <>
          {(!q.ok || stale) && <p role="alert">{!q.ok ? q.reason : '数据延迟，保留最近一次观测'}</p>}
          {q.ok && !q.nav_ready && <p>等待地图发布或局部避障数据</p>}
          <dl>
            <div>
              <dt>最近位姿时间差</dt>
              <dd>{unit(q.gap_ms, ' ms')}</dd>
            </div>
            <div>
              <dt>插值 / 等待</dt>
              <dd>
                {q.interpolated} / {q.queue} 帧
              </dd>
            </div>
            <div>
              <dt>单帧位移 / 转角</dt>
              <dd>
                {unit(q.step_m, ' m')} / {unit(q.turn_deg, '°')}
              </dd>
            </div>
            <div>
              <dt>横滚 / 俯仰</dt>
              <dd>
                {unit(q.attitude?.[0], '°')} / {unit(q.attitude?.[1], '°')}
              </dd>
            </div>
            <div>
              <dt>拒绝位姿 / 丢弃点云</dt>
              <dd>
                {q.rejected} / {q.dropped} 帧
              </dd>
            </div>
            <div>
              <dt>XT16 / IMU 到达延迟</dt>
              <dd>
                {clock('2')} / {clock('4')}
              </dd>
            </div>
            <div>
              <dt>栅格扩展</dt>
              <dd>
                {q.expansions} 次 · 上限 {q.limit_m} m
              </dd>
            </div>
            <div>
              <dt>原厂避障雷达</dt>
              <dd>{frame?.required?.includes('3') ? '参与局部避障' : '本任务未订阅'}</dd>
            </div>
          </dl>
          <small>到达延迟包含传输耗时，无法单独证明硬件同步。目标范围仍为每轴 ±11 m。</small>
          {!q.calibrated && <p>IMU 外参或机身几何尚未确认</p>}
          {q.last_fault && q.ok && <small>最近异常 · {q.last_fault}</small>}
        </>
      )}
    </details>
  )
}
