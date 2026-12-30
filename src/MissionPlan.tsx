import { createContext, useContext, useState } from 'react'
import { load, remember } from './core'
import type { Feed } from './Live'
import { useHumbleJob } from './HumbleLaunch'
import { useMappingView } from './useMappingView'

export const mappers = {
  fastlio_live: 'FAST-LIO2 实时版',
  fastlio_go2w_r1: 'FAST-LIO2 R1 · 主 IMU',
  fast_lio: 'FAST-LIO2 旧版',
  lio_sam: 'LIO-SAM · XT-16',
}
export const planners = {
  off: '纯点云建图',
  explore: '未知环境 · Nav2 MPPI',
  prior: '先验定位 · FAST-LIO Split',
  octo_mppi: 'OctoMap · 3D MPPI 预览',
  octo_d1: 'OctoMap · D1 预览',
}
type Mapper = keyof typeof mappers
type Planner = keyof typeof planners
export type Selection = { mapper: Mapper; planner: Planner }
const descriptions = {
  off: '只运行定位建图，查看配准点云与轨迹，保存 PCD 地图。',
  explore: '生成二维栅格，支持选点规划。实机导航需单独确认。',
  prior: '使用先验点云、导航底图和初始位姿，在隔离环境中重定位。',
  octo_mppi: '构建三维占据地图并运行 MPPI 控制器预览。底盘运动关闭。',
  octo_d1: '构建三维占据地图并运行 D1 控制器预览。底盘运动关闭。',
}
const defaults: Selection = { mapper: 'fastlio_live', planner: 'explore' }
const key = 'mission.selection.v1'
export function validSelection(v: Selection | undefined): v is Selection {
  return (
    !!v &&
    typeof v.mapper === 'string' && typeof v.planner === 'string' &&
    Object.keys(mappers).includes(v.mapper) &&
    Object.keys(planners).includes(v.planner) &&
    (v.mapper !== 'lio_sam' || v.planner === 'off')
  )
}

export function useMissionPlan(feed: Feed | undefined, showMap = false) {
  const runtime = useHumbleJob(feed)
  const { job, ready, busy } = runtime
  const view = useMappingView(showMap ? feed : undefined, job)
  const [bagSession, showBags] = useState<string>()
  function openSavedBag() {
    const detail = feed?.algorithms.find((a) => a.id === 'single_bag_record')?.runtimeDetail
    showBags(detail?.match(/\bT\d{8}_\d{6}(?:_\d+)?\b/)?.[0] ?? '')
  }
  const [draft, setDraft] = useState(() => {
    const v = load<Selection>(key, defaults)
    return validSelection(v) ? v : defaults
  })
  const locked = !!job?.running || busy
  const legacy = !!job?.running && !validSelection(job.selection)
  const selection: Selection =
    job?.running && validSelection(job.selection)
      ? job.selection
      : legacy && (job?.kind === 'explore' || job?.kind === 'start')
        ? { mapper: 'fastlio_live', planner: job.kind === 'start' ? 'prior' : 'explore' }
        : draft
  const { mapper, planner } = selection
  const octo = planner.startsWith('octo_')
  const independent = planner === 'off' || octo
  const library = feed?.algorithms ?? []
  const module = library.find((a) => a.id === mapper)
  const consumer =
    planner === 'off'
      ? ''
      : octo
        ? 'go2w_3d_nav'
        : planner === 'prior'
          ? 'fastlio_split'
          : 'go2w_unknown_explore'
  const dependency = library.find((a) => a.id === consumer)
  const blocked = !ready
    ? '连接机器狗后核对机载算法。'
    : !job
      ? runtime.error || '正在读取机载状态…'
      : job.running
        ? ''
        : job.planVersion !== 1 || !feed?.conn.missionPlans
          ? '请重启工作台服务并检查机载方案版本。'
          : !library.length
            ? '等待读取机载算法目录，请刷新目录。'
            : !module
              ? '机载目录缺少 ' + mapper
              : module.status !== 'ready' || module.motionControl
                ? module.statusText
                : consumer && !dependency
                  ? '机载目录缺少 ' + consumer
                  : dependency?.status === 'missing_deps' && planner !== 'prior'
                    ? dependency.statusText
                    : octo && feed.conn.humbleOnly
                      ? '请在标准工作台预览三维规划。'
                      : feed.robotStatus?.estop
                        ? '急停已锁定。'
                        : ''
  function choose(next: Selection) {
    if (locked || !validSelection(next)) return
    setDraft(next)
    remember(key, next)
  }
  return {
    ...runtime,
    view,
    bagSession,
    showBags,
    openSavedBag,
    selection,
    choose,
    locked,
    legacy,
    independent,
    octo,
    blocked,
    consumer,
    description: descriptions[planner],
    module,
    library,
  }
}
export const MissionContext = createContext<ReturnType<typeof useMissionPlan> | undefined>(undefined)
export function usePlan() {
  const plan = useContext(MissionContext)
  if (!plan) throw Error('缺少作业方案')
  return plan
}

export function PlanControls({ compact = false }: { compact?: boolean }) {
  const { locked, selection, choose, library, legacy, job } = usePlan()
  const { mapper, planner } = selection
  if (legacy)
    return (
      <strong>
        当前任务 ·{' '}
        {job?.kind === 'patrol' ? '地图巡检' : job?.kind === 'test' ? '环境自检' : '原有作业入口'}
      </strong>
    )
  return (
    <div className={'planFields' + (compact ? ' compact' : '')}>
      <label>
        定位与建图
        <select
          aria-label="定位与建图"
          value={mapper}
          disabled={locked}
          onChange={(e) => {
            const next = e.target.value as Mapper
            choose({ mapper: next, planner: next === 'lio_sam' ? 'off' : planner })
          }}
        >
          {(Object.keys(mappers) as Mapper[]).map((id) => {
            const item = library.find((a) => a.id === id)
            const reason =
              library.length && !item ? '未安装' : item?.status === 'missing_deps' ? '缺少依赖' : ''
            return (
              <option key={id} value={id} disabled={!!reason}>
                {mappers[id]}
                {reason && ' · ' + reason}
              </option>
            )
          })}
        </select>
      </label>
      <label>
        作业与规划
        <select
          aria-label="作业与规划"
          value={planner}
          disabled={locked}
          onChange={(e) => choose({ mapper, planner: e.target.value as Planner })}
        >
          {(Object.keys(planners) as Planner[]).map((id) => (
            <option key={id} value={id} disabled={mapper === 'lio_sam' && id !== 'off'}>
              {planners[id]}
            </option>
          ))}
        </select>
      </label>
    </div>
  )
}
