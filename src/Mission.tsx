import { MappingQuality } from './MappingQuality'
import { useState, useMemo, useRef } from 'react'
import {
  Route,
  Trash2,
  MapPin,
  Undo2,
  ScanLine,
  Square,
  Play,
  Check,
  ArrowLeft,
  Flag,
  TriangleAlert,
  BookOpenText,
  Activity,
  LocateFixed,
  Download,
  ShieldAlert,
  ShieldCheck,
  Navigation,
  RefreshCw,
  Maximize,
  Minimize,
  Crosshair,
  Disc,
  Box,
  Layers,
  Gamepad2,
  Power,
} from 'lucide-react'
import { defaultLayers, fmt, download, imus, locs, planners, type Config, type Plan } from './core'
import {
  free,
  frontier,
  demoPose,
  demoCloud,
  obstacles,
  grid,
  plan as routePlan,
  type XY,
  loadPrior,
  type Prior,
} from './scene'
import { toPCD, toPGM, type Sample } from './data'
import { alignSensorCloud, shiftCloudToOrigin } from './data/odom'
import { CameraFeed, Imu, Toggle } from './Instruments'
import { Stage } from './Stage'
import { ExploreMapCanvas, useExploreStream } from './ExplorePreview'
import { usePlan, PlanControls, mappers, planners as missionPlanners } from './MissionPlan'
import type { Link } from './link'
import type { Feed } from './Live'
import type { Message } from './Archive'

function LiveMission({
  cfg,
  feed,
  light,
  samples,
  source,
  set,
  msg,
  logs,
  expand,
  full,
  halt,
  teleopOpen,
  onToggleTeleop,
  sensorOpen,
  onToggleSensor,
}: {
  cfg: Config
  feed: Feed
  light: boolean
  samples: Sample[]
  source: string
  set: (v: string) => void
  msg: Message
  logs: string[]
  expand: () => void
  full: boolean
  motionUnlocked?: boolean
  onRequestUnlock?: () => void
  onLockMotion?: () => void
  halt: boolean
  teleopOpen?: boolean
  onToggleTeleop?: () => void
  sensorOpen?: boolean
  onToggleSensor?: () => void
}) {
  const { job, error: jobError, busy: jobBusy, ready, runAction, selection, independent, octo, description, blocked } = usePlan()
  const taskMode = independent ? 'mapping' : selection.planner === 'prior' ? 'prior' : 'explore'
  const mapperLabel = mappers[selection.mapper]
  const [savingMap, setSavingMap] = useState(false)
  const [savedMap, setSavedMap] = useState('')
  const [actionError, setActionError] = useState('')
  const mapping = !!job?.running && job.kind === 'mapping'
  const canStart = ready && !!job && !job.running && !jobBusy && !blocked && !halt
  const freshCloud = (feed.reg.length > 0 && feed.fresh('reg', 3500)) || (feed.map3d.length > 0 && feed.fresh('map3d', 3500))
  async function saveMap() {
    if (!mapping || savingMap || !ready) return
    setSavingMap(true)
    setActionError('')
    try {
      const result = await feed.api('/api/save_map', { name: selection.mapper + '_' + Date.now() })
      setSavedMap(result.lastMap)
      msg(result.message || '已保存地图')
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e))
    } finally {
      setSavingMap(false)
    }
  }
  const exploring = !!(job?.running && job.kind === 'explore')
  const priorRunning = !!(job?.running && job.kind === 'start')
  const { frame, stale, noData, delayed, matchedCloud } = useExploreStream(exploring, job?.preview)

  const [viewMode, setViewMode] = useState<'2d' | '3d'>('2d')
  const [dock, show] = useState(-1)
  const [busyNav, setBusyNav] = useState(false)
  const [busyRec, setBusyRec] = useState(false)
  const [autoPlan, setAutoPlan] = useState(true)
  const [goalX, setGoalX] = useState('')
  const [goalY, setGoalY] = useState('')
  const [goalYaw, setGoalYaw] = useState('')
  const [priorPose, setPriorPose] = useState<[string, string, string]>(['', '', ''])

  const recorderAlgo = feed.algorithms.find((a) => a.id === 'single_bag_record')
  const recording = !!recorderAlgo?.running

  const parsedGoal: [number, number] | null =
    goalX.trim() !== '' &&
    goalY.trim() !== '' &&
    Number.isFinite(Number(goalX)) &&
    Number.isFinite(Number(goalY))
      ? [Number(goalX), Number(goalY)]
      : null

  const firstReachable = frame?.candidates?.find((c) => c.reachable)
  const navReady = !!(exploring && frame?.nav && !noData && frame.quality?.nav_ready !== false && !stale('nav', 12))

  const locked = taskMode === 'explore' && exploring && !!frame?.quality
  const hasWorldCloud = locked ? !!matchedCloud.length : !!(feed.map3d.length || feed.reg.length)
  const rawWorldCloud = feed.map3d.length ? feed.map3d : feed.reg
  const cloud3d = locked ? matchedCloud : hasWorldCloud
    ? shiftCloudToOrigin(rawWorldCloud, frame?.anchor?.[0] ?? feed.ekfOrigin?.x ?? 0, frame?.anchor?.[1] ?? feed.ekfOrigin?.y ?? 0, 0.45)
    : alignSensorCloud(feed.xt, 'xt')
  const stablePose = feed.ekfOdom ?? feed.wheelOdom
  const pose3d: XY = locked || (hasWorldCloud && frame?.pose) ? {x:frame?.pose?.[0] ?? 0, y:frame?.pose?.[1] ?? 0}
    : hasWorldCloud && stablePose ? {x:stablePose.x, y:stablePose.y} : {x:0,y:0}
  const yaw3d = locked || (hasWorldCloud && frame?.pose) ? ((frame?.pose?.[2] ?? 0)*Math.PI/180)
    : hasWorldCloud ? (stablePose?.yaw ?? 0) : 0
  const route3d: XY[] = exploring ? (frame?.nav_path ?? []).map(([x,y]) => ({x,y})) : feed.plannedPath
  const lioTrail = useMemo(() => frame?.trail?.map(([x,y]) => ({x,y})), [frame?.trail])

  const navStateMap: Record<string, string> = {
    idle: '待机',
    planning: '正在规划…',
    planned: '规划成功',
    plan_failed: '规划失败',
    navigating: '导航前往中',
    succeeded: '已到达目标',
    cancelled: '已停止',
    aborted: '导航中止',
    estop: '急停锁定',
  }

  const priorInputOk =
    priorPose.every((v) => v.trim() !== '' && Number.isFinite(Number(v))) &&
    Math.abs(Number(priorPose[2])) <= 180

  async function sendNav(
    action: 'plan' | 'navigate' | 'cancel',
    enableMotion = false,
    explicitGoal?: [number, number],
  ) {
    if (!ready || busyNav) return
    if (action !== 'cancel' && !navReady) return
    const target = explicitGoal ?? parsedGoal
    if (action !== 'cancel' && target && frame?.size && target.some(v => Math.abs(v) > 11 || Math.abs(v) >= frame.size * frame.res / 2)) {
      msg('目标超出当前栅格或每轴 ±11 m 的导航范围')
      return
    }
    if ((action === 'plan' || action === 'navigate') && !target) {
      msg('请先点击左侧地图选点，或输入目标 X/Y 坐标')
      return
    }
    const yawVal =
      goalYaw.trim() === '' || !Number.isFinite(Number(goalYaw)) ? null : Number(goalYaw)
    if (yawVal !== null && Math.abs(yawVal) > 180) {
      msg('目标航向须在 -180° 至 180° 之间')
      return
    }
    if (enableMotion && (halt || feed.robotStatus?.estop || !window.confirm(`向实机发送导航目标 (${target?.join(', ')}) m？请确认场地安全且可随时急停。`))) return
    setBusyNav(true)
    try {
      await runAction(action, {
        goal: target ? [target[0], target[1], yawVal] : undefined,
        enableMotion,
        confirmMotion: enableMotion,
      })
      if (action === 'plan') msg(`已发起路径规划 → (${target![0]}, ${target![1]}) m`)
      else if (action === 'navigate') msg(`已开始导航前往 (${target![0]}, ${target![1]}) m`)
      else msg('已停止导航')
    } catch (e) {
      msg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyNav(false)
    }
  }

  function fillGoal(pt: [number, number], triggerAuto = true) {
    const gx = Number(pt[0].toFixed(2))
    const gy = Number(pt[1].toFixed(2))
    setGoalX(String(gx))
    setGoalY(String(gy))
    if (triggerAuto && autoPlan && navReady && ready && !busyNav && !halt) {
      void sendNav('plan', false, [gx, gy])
    }
  }

  function clearGoal() {
    setGoalX('')
    setGoalY('')
    setGoalYaw('')
  }

  async function sendTask(action: 'explore' | 'start' | 'stop' | 'test') {
    if (!ready || jobBusy) return
    try {
      const launching = action === 'explore' || action === 'start'
      if (launching && (!canStart || (!independent && !job?.verified))) return
      setActionError('')
      if (launching) {
        const response = await runAction('mission', { selection, pose: action === 'start' ? priorPose.map(Number) : undefined })
        if (response?.running) {
          feed.resetTrails()
          feed.reg = new Float32Array()
          clearGoal()
          setSavedMap('')
          msg(`已提交任务 · ${mapperLabel} · ${missionPlanners[selection.planner]}`)
        }
        return
      }
      await runAction(action)
      if (action === 'test') msg('已发起环境自检')
      else msg('已停止当前任务')
    } catch (e) {
      msg(e instanceof Error ? e.message : String(e))
    }
  }

  function toggleRecord() {
    if (!ready || busyRec) return
    setBusyRec(true)
    void feed
      .algoAction('single_bag_record', recording ? 'stop' : 'start')
      .then((r) => msg(r.message || (recording ? '已停止并保存录包' : '已开始多传感器同步录包')))
      .catch((e) => msg(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusyRec(false))
  }

  const filterText = (k: string) => {
    const item = frame?.filters?.[k]
    if (!item || stale(k)) return '等待更新'
    return `${item[1]} 点 · ${item[0] === 'near obstacle' ? '近障告警' : item[0] === 'ok' ? '正常' : item[0]}`
  }

  const badgeText = !ready
    ? '未连接'
    : halt
      ? '急停锁定'
      : mapping ? freshCloud ? '建图中' : '等待点云'
      : job?.kind === 'patrol' ? '巡检中'
      : exploring
        ? frame?.quality && !frame.quality.ok ? '建图暂停' : delayed ? '等待数据' : '建图中'
        : priorRunning
          ? '先验图定位中'
          : job?.running
            ? '自检中'
            : '待启动'
  const badgeClass = !ready ? 'idle' : halt || (exploring && noData) ? 'warn' : job?.running ? 'ready' : 'idle'

  const pathModeText =
    frame?.path_mode === 'safe'
      ? '标准安全净空'
      : frame?.path_mode === 'caution_start'
        ? '近障脱困预览（虚线）'
        : '受阻 / 无可达前沿'

  const navGuideText = !ready
    ? '请先连接机器狗'
    : !exploring
      ? '请先点击上方「开始建图」'
      : !navReady
        ? frame?.quality?.reason || '等待定位、局部避障与 Nav2 就绪'
        : '已就绪：点击左侧 2D 或 3D 地图任意位置即可自动规划路径'

  const showExplore2d = taskMode === 'explore' && viewMode === '2d'

  return (
    <div className={'mission liveMission ' + (full ? 'full' : '')}>
      <div className="missionStageWrap">
        <div className="panel missionTopBar">
          <PlanControls compact />
          {taskMode === 'explore' && (
            <div className="miniSeg" role="tablist" aria-label="视图切换">
              <button
                className={viewMode === '2d' ? 'active' : ''}
                onClick={() => setViewMode('2d')}
              >
                <Layers size={13} /> 2D 栅格选点
              </button>
              <button
                className={viewMode === '3d' ? 'active' : ''}
                onClick={() => setViewMode('3d')}
              >
                <Box size={13} /> 3D 点云视角
              </button>
            </div>
          )}
          <span className="push" />
          <button
            className="icon subtle"
            title={full ? '退出全屏' : '全屏画布'}
            aria-label={full ? '退出全屏' : '全屏画布'}
            onClick={expand}
          >
            {full ? <Minimize size={16} /> : <Maximize size={16} />}
          </button>
        </div>

        <div className="missionCanvasHost">
          {showExplore2d ? (
            exploring ? (
              <ExploreMapCanvas
                frame={frame}
                noData={noData}
                pickedGoal={parsedGoal}
                onPickGoal={(pt) => fillGoal(pt, true)}
                onClearGoal={clearGoal}
              />
            ) : (
              <div className="panel exploreMapWaiting">
                <div className="missionEmptyState">
                  <Crosshair size={28} />
                  <h3>未知环境建图与指定点导航</h3>
                  <p>
                    {!ready
                      ? '请先点击顶栏右上角「连接机器狗」，连上后即可直接开始建图。'
                      : job?.running && job.kind === 'start'
                        ? '当前正在运行先验地图重定位，停止后可切换至未知环境建图。'
                        : blocked || `使用 ${mapperLabel} 建图并运行 Nav2 MPPI。开始建图不会下发运动目标。`}
                  </p>
                  {ready && !job?.running && (
                    <div className="row" style={{ gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
                      {!job ? (
                        <button className="primary" disabled>
                          <RefreshCw size={15} /> 正在检查机载环境…
                        </button>
                      ) : job.verified ? (
                        <button
                          className="primary"
                          disabled={!canStart}
                          onClick={() => void sendTask('explore')}
                        >
                          <Play size={15} /> {jobBusy ? '正在启动…' : '开始建图'}
                        </button>
                      ) : (
                        <button
                          className="primary"
                          disabled={jobBusy}
                          onClick={() => void sendTask('test')}
                        >
                          <ShieldCheck size={15} /> {jobBusy ? '正在自检…' : '初始化建图环境'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )
          ) : (
            <Stage
              time={Date.now() / 1000}
              light={light}
              mode={taskMode === 'prior' ? 'prior' : 'explore'}
              title={locked ? 'FAST-LIO2 配准点云与轨迹' : taskMode === 'prior' ? '先验地图重定位' : hasWorldCloud ? '实时 3D 建图与轨迹' : 'XT-16 局部点云'}
              subtitle={
                locked ? (hasWorldCloud ? '已匹配扫描 · 最近 90 帧' : '等待已匹配的配准点云') : hasWorldCloud
                  ? `${feed.map3dSource === 'octomap' ? 'OctoMap 3D' : mapperLabel + ' 累积点云'} · 对齐原点`
                  : 'base_footprint · 已对齐机身'
              }
              expand={expand}
              fullscreen={full}
              layers={{
                ...defaultLayers,
                path: hasWorldCloud,
                compare: !locked && hasWorldCloud && !!feed.wheelPath.length,
                axes: true,
              }}
              cloud={cloud3d}
              grid2d={locked ? undefined : feed.map2d}
              pose={pose3d}
              yaw={yaw3d}
              liveTrail={locked ? lioTrail : hasWorldCloud ? feed.ekfPath : undefined}
              compareTrail={!locked && hasWorldCloud ? feed.wheelPath : undefined}
              route={hasWorldCloud ? route3d : []}
              waypoints={parsedGoal ? [{ x: parsedGoal[0], y: parsedGoal[1] }] : []}
              cmdVel={feed.cmdVel}
              onPick={
                taskMode === 'explore' && exploring
                  ? (pt: XY) => fillGoal([pt.x, pt.y], true)
                  : undefined
              }
            >
              <div className="legend">
                {hasWorldCloud && <span style={{ color: 'var(--green)' }}>━ 定位轨迹</span>}
                {!locked && hasWorldCloud && !!feed.wheelPath.length && (
                  <span style={{ color: 'var(--orange)' }}>╌ 轮腿 Odom</span>
                )}
                {route3d.length > 0 && <span style={{ color: '#34d399' }}>━ 规划路径</span>}
                {taskMode === 'explore' && exploring && <span>点击地面即可选点规划</span>}
              </div>
              <div className="dock">
                {dock === 0 && (
                  <Imu directFeed samples={samples} source={source} set={set} config={cfg} compact />
                )}
                {dock === 1 && (
                  <div className="dockBox mono">
                    <div className="row" style={{ gap: 18, flexWrap: 'wrap' }}>
                      <div>
                        <b>轮腿式里程计 (/go2w/odom)</b>
                        <div>
                          {feed.wheelOdom
                            ? `x=${feed.wheelOdom.x.toFixed(2)} y=${feed.wheelOdom.y.toFixed(2)} yaw=${((feed.wheelOdom.yaw * 180) / Math.PI).toFixed(1)}° 里程=${feed.wheelDist.toFixed(2)}m`
                            : '等待轮腿里程计数据…'}
                        </div>
                      </div>
                      <div>
                        <b>稳定相对位姿{feed.poseClamped ? '（静止锁定）' : ''}</b>
                        <div>
                          {feed.ekfOdom
                            ? `x=${feed.ekfOdom.x.toFixed(2)} y=${feed.ekfOdom.y.toFixed(2)} yaw=${((feed.ekfOdom.yaw * 180) / Math.PI).toFixed(1)}° 里程=${feed.ekfDist.toFixed(2)}m`
                            : '等待建图定位输出'}
                        </div>
                      </div>
                    </div>
                  </div>
                )}
                {dock === 2 && (
                  <div className="dockBox mono">
                    {logs.map((x, i) => (
                      <p key={i}>{x}</p>
                    ))}
                  </div>
                )}
                <div className="row dockBar">
                  {[Activity, LocateFixed, BookOpenText].map((I, i) => (
                    <button
                      className={dock === i ? 'chosen' : ''}
                      key={i}
                      onClick={() => show(i === dock ? -1 : i)}
                    >
                      <I />
                      {['六轴 IMU', '里程计', '系统日志'][i]}
                    </button>
                  ))}
                </div>
              </div>
            </Stage>
          )}
        </div>
      </div>

      {!full && (
        <section className="panel job">
          <div className="panelTitle">
            <Route />
            <h2>任务控制</h2>
            <span className={'push pillStatus ' + badgeClass}>
              <i />
              {badgeText}
            </span>
            {onToggleSensor && (
              <button
                className={'subtle teleopBtn ' + (sensorOpen ? 'active' : '')}
                aria-pressed={sensorOpen}
                aria-label="传感器启停"
                title="打开传感器启停控制面板"
                onClick={onToggleSensor}
              >
                <Power size={13} /> 传感器
              </button>
            )}
            {onToggleTeleop && (
              <button
                className={'subtle teleopBtn ' + (teleopOpen ? 'active' : '')}
                aria-pressed={teleopOpen}
                title="打开手动控制（WASD / 方向键 / 电子摇杆）"
                onClick={onToggleTeleop}
              >
                <Gamepad2 size={14} /> 手动控制
              </button>
            )}
            <button
              className="icon subtle"
              title="刷新机载状态"
              aria-label="刷新机载状态"
              disabled={!ready || jobBusy}
              onClick={() => { void runAction('status').catch(() => {}); void feed.refreshAlgorithms() }}
            >
              <RefreshCw size={15} />
            </button>
          </div>

          <div className="jobBody">
            {blocked && ready && <div className="note resultBad">{blocked}</div>}
            {!job?.running && job?.phase && /中止|失败|退出/.test(job.phase) && <div className="note resultBad">{job.phase}</div>}
            {job?.running && job.kind === 'patrol' ? <div className="note">地图巡检正在运行，请在「地图巡检」中管理任务。</div> :
            job?.running && job.kind === 'test' ? <div className="missionSection">
              <div className="note">{job.phase}</div>
              <button disabled={jobBusy} onClick={() => void sendTask('stop')}>停止自检</button>
            </div> : independent ? (
              <div className="missionSection">
                <strong>{mapperLabel}</strong>
                <p>{description}</p>
                {mapping ? (
                  <button className="danger big" disabled={jobBusy || savingMap} onClick={() => void sendTask('stop')}>
                    <Square size={15}/> 停止建图
                  </button>
                ) : (
                  <button className="primary big" disabled={!canStart} onClick={() => void sendTask('explore')}>
                    <Play size={15}/> {jobBusy ? '正在启动…' : '开始建图'}
                  </button>
                )}
                <div className="metrics compactMetrics">
                  <div>配准点数<b>{mapping && freshCloud ? Math.floor(feed.reg.length/3).toLocaleString() : '—'}</b></div>
                  <div>地图点数<b>{mapping && freshCloud ? Math.floor(feed.map3d.length/3).toLocaleString() : '—'}</b></div>
                  <div>轨迹长度<b>{mapping && feed.ekfOdom ? feed.ekfDist.toFixed(1) + ' m' : '—'}</b></div>
                </div>
                <div className="note">{!ready ? '请先连接机器狗。' : mapping ?
                  (freshCloud ? job?.phase : '等待配准点云，请检查数据订阅与机载节点。') :
                  selection.mapper === 'lio_sam' ? '先启动 XT-16、主 IMU 和轮腿里程计。LIO-SAM 仅支持独立建图。' :
                  '启动时保持静止，检查 XT-16 和主 IMU。停止前请先保存地图。'}</div>
                <button disabled={!mapping || savingMap || jobBusy || !freshCloud || (octo && !feed.robotStatus?.procs?.octomap)}
                  onClick={() => void saveMap()}><Download size={15}/>{savingMap ? '正在保存…' : octo ? '保存 OctoMap · BT' : '保存点云 · PCD'}</button>
                {savedMap && <div className="note resultOk wrapPath">{savedMap}</div>}
                {(jobError || actionError) && <div role="alert" className="note resultBad">{actionError || jobError}</div>}
              </div>
            ) : taskMode === 'explore' ? (
              <>
                <div className="missionSection">
                  {job?.running ? (
                    <button
                      className="danger big"
                      disabled={jobBusy}
                      onClick={() => void sendTask('stop')}
                    >
                      <Square size={15} />
                      {jobBusy ? '正在停止…' : '停止建图'}
                    </button>
                  ) : (
                    <button
                      className="primary big"
                      disabled={!canStart || !job?.verified}
                      onClick={() => void sendTask('explore')}
                    >
                      <Play size={15} />
                      {jobBusy ? '正在启动…' : '开始建图'}
                    </button>
                  )}

                  <div className="metrics compactMetrics">
                    <div>
                      已建面积
                      <b>{frame?.area != null ? `${frame.area} m²` : '—'}</b>
                    </div>
                    <div>
                      起步净空
                      <b className={frame?.start_blocked ? 'warn' : ''}>
                        {frame?.start_clearance_m != null
                          ? `${frame.start_clearance_m.toFixed(2)} m`
                          : '—'}
                      </b>
                    </div>
                    <div>
                      建图帧数
                      <b>{frame?.observations != null ? `${frame.observations}` : '—'}</b>
                    </div>
                  </div>

                  {!ready && <div className="note">尚未连接机器狗，请先点击顶栏连接设备。</div>}
                  {jobError && (
                    <div className="note resultBad" role="alert">
                      {jobError}
                    </div>
                  )}
                  {ready && job && !job.verified && !job.running && (
                    <div className="note row" style={{ gap: 8, flexWrap: 'wrap' }}>
                      <span className="grow">首次运行需初始化建图环境。</span>
                      <button disabled={jobBusy} onClick={() => void sendTask('test')}>
                        初始化
                      </button>
                    </div>
                  )}
                  <MappingQuality frame={frame} stale={delayed} />
                  {frame?.drift_warning && !frame.quality && <div className="note">机载端报告定位异常，已暂停新目标。</div>}
                </div>

                <div className="exploreGoalBox">
                  <div className="row" style={{ gap: 6 }}>
                    <Crosshair size={14} />
                    <strong>指定点规划与导航</strong>
                    <label className="autoPlanToggle push">
                      <input
                        type="checkbox"
                        checked={autoPlan}
                        onChange={(e) => setAutoPlan(e.target.checked)}
                      />
                      <span>点选自动规划</span>
                    </label>
                  </div>

                  <div className="navGuideTip">{navGuideText}</div>

                  <div className="exploreGoalInputs">
                    <label>
                      X (m)
                      <input
                        type="number"
                        step="0.1"
                        placeholder="点击地图"
                        value={goalX}
                        onChange={(e) => setGoalX(e.target.value)}
                      />
                    </label>
                    <label>
                      Y (m)
                      <input
                        type="number"
                        step="0.1"
                        placeholder="点击地图"
                        value={goalY}
                        onChange={(e) => setGoalY(e.target.value)}
                      />
                    </label>
                    <label>
                      航向 (°)
                      <input
                        type="number"
                        step="5"
                        placeholder="自动"
                        value={goalYaw}
                        onChange={(e) => setGoalYaw(e.target.value)}
                      />
                    </label>
                  </div>

                  <div className="exploreGoalBtnsGrid">
                    <button
                      className="primary"
                      disabled={!ready || busyNav || !parsedGoal || !navReady}
                      onClick={() => void sendNav('plan', false)}
                    >
                      <Route size={14} /> 规划路径
                    </button>
                    <button
                      className="goBtn"
                      disabled={!ready || busyNav || !parsedGoal || !navReady || halt}
                      onClick={() => void sendNav('navigate', true)}
                    >
                      <Navigation size={14} /> 开始导航前往
                    </button>
                    <button
                      disabled={!ready || busyNav || !exploring}
                      onClick={() => void sendNav('cancel', false)}
                    >
                      <Square size={13} /> 停止导航
                    </button>
                    <button
                      disabled={!firstReachable || !navReady || busyNav}
                      onClick={() => {
                        if (firstReachable) fillGoal([firstReachable.x, firstReachable.y], true)
                      }}
                    >
                      <Flag size={13} /> 选推荐前沿
                    </button>
                  </div>

                  <div className="exploreNavMeta mono">
                    <div>
                      状态：{navStateMap[frame?.nav_state || 'idle'] || frame?.nav_state}
                      {frame?.nav_path_length_m ? ` · 路径 ${frame.nav_path_length_m.toFixed(2)} m` : ''}
                      {frame?.nav_remaining_m != null ? ` · 剩余 ${frame.nav_remaining_m.toFixed(2)} m` : ''}
                    </div>
                    <div>
                      {frame?.nav_message || (exploring ? '点击地图选点即开始规划路径' : '点击上方「开始建图」后启用')}
                    </div>
                    <div>
                      目标速度：vx={(frame?.cmd_vel?.[0] ?? 0).toFixed(2)} m/s, wz=
                      {(frame?.cmd_vel?.[1] ?? 0).toFixed(2)} rad/s
                    </div>
                  </div>
                </div>

                <div className="row missionQuickRow">
                  <button
                    className={recording ? 'danger grow' : 'grow'}
                    disabled={!ready || busyRec || !recorderAlgo}
                    onClick={toggleRecord}
                  >
                    <Disc size={14} />
                    {busyRec ? '处理中…' : recording ? '停止并保存录包' : '同步录包'}
                  </button>
                  <button
                    className="grow"
                    onClick={() => {
                      feed.resetPoseOrigin()
                      msg('已将当前位置归零为原点 (0, 0)')
                    }}
                  >
                    <LocateFixed size={14} /> 位置归零
                  </button>
                </div>

                <details className="missionDetails">
                  <summary>传感器滤波与探索前沿详情</summary>
                  <div className="missionDetailBody mono">
                    <div>里程计来源：{frame?.odom_source || '等待更新'}</div>
                    <div>
                      前端防漂：{feed.poseClamped ? '静止零速锁定中' : '正常追踪'}
                      {feed.jumpRejectedCount > 0 ? ` · 已拦截瞬移 ${feed.jumpRejectedCount} 次` : ''}
                    </div>
                    <div>
                      建图统计：
                      {frame?.observations != null && frame?.edges != null
                        ? `${frame.observations} 帧 · 边界 ${frame.edges} 格`
                        : '等待首帧栅格'}
                    </div>
                    <div>XT-16：{filterText('xt16')}</div>
                    <div>原厂雷达：{frame?.required && !frame.required.includes('3') ? '本任务未订阅' : filterText('utlidar')}</div>
                    {frame?.mask_info && frame.mask_info.boxes > 0 && (
                      <div>
                        自点云掩码：{frame.mask_info.boxes} 盒
                      </div>
                    )}
                    <div>
                      Nav2 / MPPI：
                      {navReady
                        ? `已激活${frame?.planner_allow_unknown ? ' · 支持未知区规划' : ''}`
                        : '等待激活'}
                    </div>
                    <div>探索前沿：{exploring && !noData ? pathModeText : '暂未判定'}</div>
                    {frame?.candidates && frame.candidates.length > 0 && (
                      <div className="missionCandList">
                        {frame.candidates.map((c, idx) => (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => fillGoal([c.x, c.y], true)}
                            title="点击填入并规划到此候选点"
                          >
                            #{idx + 1} ({c.x}, {c.y})m · 簇{c.size}格 · {c.reachable ? '可达' : '受阻'}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </details>
              </>
            ) : (
              <>
                <div className="note">
                  {!ready
                    ? '请先连接机器狗后再执行先验地图重定位。'
                    : (job?.phase || '填写机器狗在先验地图中的初始位姿后启动。')}
                </div>
                {jobError && (
                  <div className="note resultBad" role="alert">
                    {jobError}
                  </div>
                )}
                {job?.priorSource && (
                  <div className="note" style={{overflowWrap:'anywhere'}}>
                    先验地图 · {job.priorSource.name}　地面 Z {job.priorSource.floor} m
                  </div>
                )}
                {job && job.blockers.length > 0 && (
                  <div className="note resultBad">
                    <b>启动前需确认 {job.blockers.length} 项：</b>
                    <div style={{ marginTop: 4 }}>{job.blockers.join(' · ')}</div>
                  </div>
                )}
                <div className="exploreGoalBox">
                  <strong>地图初始位姿</strong>
                  <div className="exploreGoalInputs">
                    {(['X (m)', 'Y (m)', '航向 (°)'] as const).map((label, i) => (
                      <label key={label}>
                        {label}
                        <input
                          type="number"
                          step="any"
                          placeholder={i === 2 ? '-180~180' : '0.0'}
                          disabled={jobBusy || job?.running}
                          value={priorPose[i]}
                          onChange={(e) =>
                            setPriorPose((prev) =>
                              prev.map((v, j) => (j === i ? e.target.value : v)) as [string, string, string],
                            )
                          }
                        />
                      </label>
                    ))}
                  </div>
                </div>
                {job?.running ? (
                  <button
                    className="danger big"
                    disabled={jobBusy}
                    onClick={() => void sendTask('stop')}
                  >
                    <Square size={15} /> 停止本任务
                  </button>
                ) : (
                  <div className="row" style={{ gap: 8 }}>
                    <button
                      className="primary grow"
                      disabled={!canStart || !job?.verified || !!job?.blockers.length || !priorInputOk}
                      onClick={() => void sendTask('start')}
                    >
                      <Play size={15} /> 启动先验图定位
                    </button>
                    <button
                      disabled={!ready || !job || jobBusy}
                      onClick={() => void sendTask('test')}
                    >
                      初始化检查
                    </button>
                  </div>
                )}
                <details className="missionDetails">
                  <summary>先验图文件与标定说明</summary>
                  <div className="missionDetailBody">
                    <p>
                      填写机器狗在所选先验地图中的初始位置与航向后，启动先验点云配准定位。
                    </p>
                    <p>
                      rig.yaml 记录 IMU 位姿与行驶机身高度；robot.yaml 记录双雷达外参、机身包络与自点云掩码。
                    </p>
                    {job?.directory && (
                      <p className="wrapPath mono">
                        机载目录：{job.directory}（参数在 cfg，prior.pcd / floor.yaml / nav.pgm / nav.yaml 在 site）
                      </p>
                    )}
                    {job?.clockWarning && (
                      <p style={{ color: 'var(--orange)' }}>
                        机载日期异常，仅对原厂雷达估计固定时间偏差；偏差不稳定时启动会自动中止。
                      </p>
                    )}
                  </div>
                </details>
              </>
            )}
          </div>
        </section>
      )}
    </div>
  )
}

export function Mission({
  plan: p,
  version,
  cfg,
  elapsed,
  active,
  link,
  feed,
  t,
  light,
  samples,
  source,
  set,
  msg,
  start,
  stop,
  back,
  locked,
  logs,
  expand,
  full,
  motionUnlocked = false,
  onRequestUnlock,
  onLockMotion,
  halt = false,
  teleopOpen,
  onToggleTeleop,
  sensorOpen,
  onToggleSensor,
}: {
  plan: Plan
  version: string
  cfg: Config
  elapsed: number
  active: boolean
  link: Link
  feed?: Feed
  t: number
  light: boolean
  samples: Sample[]
  source: string
  set: (v: string) => void
  msg: Message
  start: () => void
  stop: () => void
  back: () => void
  locked: boolean
  logs: string[]
  expand: () => void
  full: boolean
  motionUnlocked?: boolean
  onRequestUnlock?: () => void
  onLockMotion?: () => void
  halt?: boolean
  teleopOpen?: boolean
  onToggleTeleop?: () => void
  sensorOpen?: boolean
  onToggleSensor?: () => void
}) {
  if (feed) {
    return (
      <LiveMission
        cfg={cfg}
        feed={feed}
        light={light}
        samples={samples}
        source={source}
        set={set}
        msg={msg}
        logs={logs}
        expand={expand}
        full={full}
        motionUnlocked={motionUnlocked}
        onRequestUnlock={onRequestUnlock ?? (() => {})}
        onLockMotion={onLockMotion ?? (() => {})}
        halt={halt}
        teleopOpen={teleopOpen}
        onToggleTeleop={onToggleTeleop}
        sensorOpen={sensorOpen}
        onToggleSensor={onToggleSensor}
      />
    )
  }
  const demo = link.mode === 'demo',
    snap = link.snapshot
  const [waypoints, points] = useState<XY[]>([]),
    [pose, init] = useState<XY>(),
    [loop, cycle] = useState(false),
    [placing, place] = useState(false),
    [dock, show] = useState(-1)
  const [prior, assignPrior] = useState<Prior>(),
    [loading, pending] = useState(false)
  const files = useRef<HTMLInputElement>(null)
  function swap(map?: Prior) {
    assignPrior(map)
    points([])
    init(undefined)
    place(!!map)
    cycle(false)
    show(-1)
  }
  async function openMap(chosen: File[]) {
    const selected = chosen.filter((f) => /\.(pcd|pgm)$/i.test(f.name))
    if (selected.length !== 1) {
      msg('请选择一份 PCD 或 PGM，可同时选择一份 YAML')
      return
    }
    pending(true)
    try {
      const map = await loadPrior(
        selected[0],
        chosen.find((f) => /\.ya?ml$/i.test(f.name)),
      )
      swap(map)
      msg('已载入 ' + map.name + '，请先点选起点')
    } catch (e) {
      msg(e instanceof Error ? e.message : String(e))
    } finally {
      pending(false)
    }
  }
  const mode = p.planner === 'off' ? 'manual' : p.localizer === 'prior' ? 'prior' : 'explore'
  const labels = { manual: '遥控建图', prior: '已知地图导航', explore: '未知地图探索' }
  const progress = active && mode === 'manual' ? Math.min(1, elapsed / 30) : 0.5
  const home = pose ?? prior?.center ?? demoPose(0.5)
  const method = p.planner === 'dijkstra' ? 'dijkstra' : 'astar'
  function build(nodes: XY[]) {
    let origin = home
    const path: XY[] = []
    for (const end of loop && nodes.length ? [...nodes, home] : nodes) {
      const part = prior ? prior.plan(origin, end, method) : routePlan(origin, end, method)
      if (!part.length) return []
      path.push(...part)
      origin = end
    }
    return path
  }
  const route = useMemo(() => build(waypoints), [waypoints, pose, loop, method, prior])
  const distance = route.reduce(
    (sum, v, i) => (i ? sum + Math.hypot(v.x - route[i - 1].x, v.y - route[i - 1].y) : 0),
    0,
  )
  function pick(point: XY) {
    if (!(prior ? prior.free(point) : free(point)))
      return msg('目标位于障碍物或安全边界内，请选择空旷区域')
    if (placing || (prior && !pose)) {
      place(false)
      init(point)
      points([])
      return
    }
    const next = mode === 'prior' ? [...waypoints, point] : [point]
    if (build(next).length) points(next)
    else msg('当前目标不可达，请重新选点')
  }
  const phase = demo
    ? active
      ? elapsed < 1
        ? 'recording'
        : elapsed < 2
          ? 'initializing'
          : 'mapping'
      : 'idle'
    : snap?.phase
  const step = ['idle', 'recording', 'initializing', 'mapping'].indexOf(phase ?? '')
  const obstaclesOn = !prior && !!(p.yolo || p.diff)
  const actions = mode !== 'manual' && demo && !locked && !loading
  return (
    <div className={'mission ' + (full ? 'full' : '')}>
      <Stage
        key={prior?.name ?? 'builtin'}
        prior={prior}
        time={t}
        light={light}
        mode={mode}
        title={labels[mode]}
        subtitle={
          prior
            ? '本地地图 · 仅预览'
            : !demo
              ? link.registered
                ? '配准点云'
                : '传感器点云'
              : mode === 'manual'
                ? 'odom → base_link'
                : 'map → odom → base_link'
        }
        expand={expand}
        fullscreen={full}
        layers={{ ...defaultLayers, cost: !!p.cost, boxes: obstaclesOn }}
        cloud={demo ? prior?.cloud : (link.registered ?? link.cloud)}
        pose={demo ? pose : link.registered || link.track ? link.position : undefined}
        waypoints={waypoints}
        route={demo ? route : link.registered || link.track ? link.path : []}
        progress={progress}
        onPick={actions ? pick : undefined}
        detectionMask={[p.yolo, p.diff]}
      >
        <div className="dock">
          {dock === 0 && <Imu samples={samples} source={source} set={set} config={cfg} compact />}
          {dock === 1 && (
            <div className="dockBox">
              {demo && obstaclesOn
                ? obstacles.map(
                    (b, i) =>
                      (i ? p.diff : p.yolo) && (
                        <div key={i} className="row detection">
                          <CameraFeed demo t={t} box={!!i} />
                          <b>
                            0{i + 1} · {i ? '新增堆箱' : '行人'}
                          </b>
                          <span>{i ? '地图差分 · 92%' : 'YOLO · 96%'}</span>
                          <span>
                            map ({b.x}, {b.y})
                          </span>
                          <b>{Math.hypot(b.x - home.x, b.y - home.y).toFixed(2)} m</b>
                        </div>
                      ),
                  )
                : '暂无检测结果'}
            </div>
          )}
          {dock === 2 && (
            <div className="dockBox mono">
              {[link.alert, snap?.warning, ...logs].filter(Boolean).map((x, i) => (
                <p key={i}>{x}</p>
              ))}
            </div>
          )}
          <div className="row dockBar">
            {[Activity, TriangleAlert, BookOpenText].map((I, i) => (
              <button
                className={dock === i ? 'chosen' : ''}
                key={i}
                onClick={() => show(i === dock ? -1 : i)}
              >
                <I />
                {['六轴 IMU', '障碍识别', '系统日志'][i]}
              </button>
            ))}
          </div>
        </div>
      </Stage>
      {!full && (
        <section className="panel job">
          <div className="panelTitle">
            <Route />
            <h2>任务控制</h2>
            {onToggleSensor && (
              <button
                className={'push subtle teleopBtn ' + (sensorOpen ? 'active' : '')}
                aria-pressed={sensorOpen}
                aria-label="传感器启停"
                onClick={onToggleSensor}
              >
                <Power size={13} /> 传感器
              </button>
            )}
            {onToggleTeleop && (
              <button
                className={(onToggleSensor ? 'subtle' : 'push subtle') + ' teleopBtn ' + (teleopOpen ? 'active' : '')}
                aria-pressed={teleopOpen}
                onClick={onToggleTeleop}
              >
                <Gamepad2 size={14} /> 手动控制
              </button>
            )}
            <button className={onToggleTeleop || onToggleSensor ? 'subtle' : 'push subtle'} disabled={active} onClick={back}>
              <ArrowLeft /> 方案
            </button>
          </div>
          <div className="jobBody">
            <div className="row">
              <strong>{labels[mode]}</strong>
              <span className="push good">
                {active ? (phase === 'mapping' ? '建图中' : phase) : '方案已确认'}
              </span>
            </div>
            <div className="summary">
              {[
                ['定位', locs[p.localizer]],
                ['IMU', imus[p.imu]],
                ['规划', planners[p.planner]],
                ['硬件版本', version],
              ].map(([k, v]) => (
                <div className="row" key={k}>
                  {k}
                  <b className="push" title={v}>
                    {v.length > 18 ? v.slice(0, 12) + '…' : v}
                  </b>
                </div>
              ))}
            </div>
            {mode === 'manual' ? (
              <>
                <div className="row milestones">
                  {['预检', p.record ? '录制' : '免录制', '初始化', '建图中'].map((v, i) => (
                    <span key={i} className={step >= i ? 'good' : ''}>
                      {step > i ? <Check /> : <i />}
                      {v}
                    </span>
                  ))}
                </div>
                <div className="metrics">
                  <div>
                    作业时长<b>{fmt(active ? elapsed : 0)}</b>
                  </div>
                  <div>
                    MCAP {demo ? '估算' : ''}
                    <b>
                      {(demo
                        ? active && p.record
                          ? elapsed * 2.4
                          : 0
                        : (snap?.bytes ?? 0) / 1048576
                      ).toFixed(1)}{' '}
                      MB
                    </b>
                  </div>
                  <div>
                    累计点数
                    <b>
                      {(demo
                        ? active
                          ? Math.round(elapsed * cfg.lidar.hz * 32000)
                          : 0
                        : (snap?.points ?? 0)
                      ).toLocaleString()}
                    </b>
                  </div>
                </div>
                <div className="note">
                  {demo
                    ? '模拟原厂遥控沿办公室路线建图，保存后可在同步回放查看。'
                    : '地面断线不会停止机载任务。请用原厂遥控器接管运动。'}
                  {snap?.warning}
                </div>
                {snap?.path && <p className="wrapPath">{snap.path}</p>}
                <button
                  className={active ? 'danger big' : 'primary big'}
                  disabled={locked || phase === 'stopping'}
                  onClick={active ? stop : start}
                >
                  {active ? <Square /> : <Play />}
                  {active ? '停止并保存' : '开始建图'}
                </button>
              </>
            ) : (
              <>
                {mode === 'prior' ? (
                  <>
                    <div className="note wrapPath">
                      {prior ? (
                        <>
                          {prior.name} · {prior.grid.resolution.toFixed(3)} m/格
                          <br />
                          手动定位 · 未执行真实重定位
                        </>
                      ) : (
                        <>
                          办公室回环 · 模拟先验图
                          <br />
                          重定位演示　匹配度 96.8%
                        </>
                      )}
                    </div>
                    <input
                      type="file"
                      multiple
                      hidden
                      ref={files}
                      accept=".pcd,.pgm,.yaml,.yml"
                      onChange={(e) => {
                        const picked = [...(e.target.files ?? [])]
                        e.target.value = ''
                        if (picked.length) void openMap(picked)
                      }}
                    />
                    <div className="row">
                      <button
                        className="grow"
                        disabled={!actions}
                        onClick={() => files.current?.click()}
                      >
                        <ScanLine />
                        {loading ? '正在解析…' : '导入 PCD / PGM'}
                      </button>
                      {prior && <button onClick={() => swap()}>示例图</button>}
                    </div>
                    <button
                      className={placing ? 'selected' : ''}
                      onClick={() => place(prior && !pose ? true : !placing)}
                      disabled={!actions}
                    >
                      <LocateFixed />
                      {placing ? '点击地图设置起点' : '重设 2D 位姿'}
                    </button>
                  </>
                ) : (
                  <button disabled={!actions} onClick={() => pick(frontier())}>
                    <Flag /> 预览前沿探索
                  </button>
                )}
                <div className="row">
                  <MapPin /> {mode === 'prior' ? '巡检航点' : '目标点'}{' '}
                  <span className="push good">{distance.toFixed(2)} m</span>
                </div>
                {!waypoints.length && (
                  <p>
                    {placing
                      ? '请在空旷处点选起点，再依次添加航点。'
                      : '点击地图中的可行位置生成绕障路径'}
                  </p>
                )}
                {waypoints.map((v, i) => (
                  <div className="row mono" key={i}>
                    {i + 1}　({v.x.toFixed(2)}, {v.y.toFixed(2)}) m
                    <button
                      className="push icon"
                      aria-label="删除航点"
                      onClick={() => points(waypoints.filter((_, j) => i !== j))}
                    >
                      <Trash2 />
                    </button>
                  </div>
                ))}
                {mode === 'prior' && (
                  <div className="row">
                    循环预览
                    <Toggle label="循环预览" on={loop} change={cycle} />
                    <button
                      className="push"
                      disabled={!actions || !waypoints.length}
                      onClick={() => pick(home)}
                    >
                      <Undo2 />
                      返航预览
                    </button>
                  </div>
                )}
                <div className="row">
                  <button className="grow" disabled={!waypoints.length} onClick={() => points([])}>
                    清空航点
                  </button>
                  <button
                    disabled={!route.length}
                    onClick={() =>
                      download(
                        'preview-route.csv',
                        'x,y\n' + route.map((point) => point.x + ',' + point.y).join('\n'),
                      )
                    }
                  >
                    <Download /> 路线 CSV
                  </button>
                </div>
                <div className="row">
                  <button
                    onClick={() => download('preview-map.pcd', toPCD(prior?.cloud ?? demoCloud()))}
                  >
                    <Download /> PCD
                  </button>
                  <button onClick={() => download('preview-map.pgm', toPGM(prior?.grid ?? grid()))}>
                    <Download /> PGM
                  </button>
                </div>
                <div className="note">
                  {prior
                    ? '仅作本地试算。点云投影可能遗漏盲区与低矮障碍，禁止用于执行。'
                    : '仅在本地栅格试算，路线不会发送到底盘。'}
                </div>
              </>
            )}
          </div>
        </section>
      )}
    </div>
  )
}
