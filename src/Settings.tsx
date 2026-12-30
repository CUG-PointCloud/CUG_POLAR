import { useContext } from 'react'
import { MissionContext, PlanControls } from './MissionPlan'
import { useState } from 'react'
import { dump } from 'js-yaml'
import {
  Check,
  ChevronRight,
  Download,
  History,
  Box,
  ScanLine,
  Camera,
  Cpu,
  Move3d,
  ShieldCheck,
  SlidersHorizontal,
  Crosshair,
  Map,
  Route,
  Save,
  Radio,
  FileCode2,
  RefreshCw,
  Copy,
  Play,
  Square,
  Disc,
  FolderOpen,
  Wrench,
  Power,
  Code2,
  FolderCode,
} from 'lucide-react'
import { type Config, type Plan, download, validate, preflight, imus, locs, planners } from './core'
import { Toggle, Select } from './Instruments'
import { topics } from './link'
import type { AlgorithmDetail, AlgorithmItem, Feed } from './Live'
export type Revision = { config: Config; version: string; date: string }
const opts = (data: any[]) =>
  Object.fromEntries(data.map((n) => [String(n), String(n).replace('x', ' × ')]))
const groups = [
  {
    k: 'lidar',
    name: '主测绘雷达',
    brand: 'Hesai XT-16',
    icon: ScanLine,
    items: [
      ['ip', '设备 IP'],
      ['port', 'UDP 端口'],
      ['hz', '旋转频率 · Hz', opts([10, 20])],
      ['echo', '回波模式', { dual: '双回波', farthest: '最远', strongest: '最强' }],
      ['clock', '时钟同步源', opts(['Host', 'PTP'])],
      ['time', '点时间格式', { relative: '帧内相对', absolute: '绝对时间' }],
      ['min', '最小测距 · m'],
      ['max', '最大测距 · m'],
    ],
  },
  {
    k: 'camera',
    name: '视觉与主 IMU',
    brand: 'Gemini 335L',
    icon: Camera,
    items: [
      ['hz', '采样率 · Hz', opts([100, 200, 500])],
      ['g', '加速度量程 · ±g', opts([4, 8, 16])],
      ['dps', '陀螺量程 · ±dps', opts([500, 1000, 2000])],
      ['domain', '时间域', opts(['system', 'device'])],
      ['rgb', 'RGB 分辨率', opts(['640x480', '1280x720', '1920x1080'])],
      ['depth', '深度分辨率', opts(['640x480', '848x480', '1280x720'])],
      ['fps', '帧率 · fps', opts([15, 30, 60])],
      ['exposure', '曝光模式', { manual: '手动', auto: '自动' }],
      ['enable_imu', '启用 335L IMU（重启生效）'],
      ['sync', '合并输出 IMU'],
      ['align', 'RGB-D 对齐'],
    ],
  },
  {
    k: 'body',
    name: '本体与通信',
    brand: 'CycloneDDS',
    icon: Cpu,
    items: [
      ['nic', '物理网卡'],
      ['domain', 'ROS_DOMAIN_ID'],
      ['channel', '状态通道', opts(['rt/lowstate', 'rt/lf/lowstate'])],
      ['observe', '原厂雷达观察'],
      ['vx', '线速度上限 · m/s'],
      ['wz', '角速度上限 · rad/s'],
      ['timeout', '心跳超时 · s'],
    ],
  },
] as const
const pairs = {
  base_lidar: 'base_link ← XT-16',
  base_camera: 'base_link ← 335L',
  lidar_imu: 'XT-16 ← 335L IMU',
}
export function Hardware({
  config,
  locked,
  version,
  revisions,
  live,
  feed,
  apply,
  test,
  next,
  msg,
  sensorOpen,
  onToggleSensor,
}: {
  config: Config
  locked: boolean
  version: string
  revisions: Revision[]
  live: boolean
  feed?: Feed
  apply: (v: Config) => void
  test: () => void
  next: () => void
  msg?: (t: string) => void
  sensorOpen?: boolean
  onToggleSensor?: () => void
}) {
  const [draft, write] = useState(config),
    [pair, choose] = useState<keyof typeof pairs>('base_lidar'),
    [history, show] = useState(false)
  const [scriptOpen, setScriptOpen] = useState(false)
  const [scriptTab, setScriptTab] = useState<'script' | 'yaml'>('script')
  const [generated, setGenerated] = useState<{ yaml: string; script: string }>()
  const [applyBusy, setApplyBusy] = useState(false)
  const [applyResult, setApplyResult] = useState<{ ok: boolean; text: string; detail?: string }>()
  const [x, y, z, r, p, yaw] = draft.tf[pair],
    error = validate(draft)
  const changed = JSON.stringify(config) !== JSON.stringify(draft)
  const update = (group: string, k: string, value: unknown) =>
    write({ ...draft, [group]: { ...draft[group as keyof Config], [k]: value } })
  const shift = (i: number, v: number) =>
    write({
      ...draft,
      tf: { ...draft.tf, verified: false, [pair]: draft.tf[pair].map((n, j) => (i === j ? v : n)) },
    })

  async function doPreview() {
    if (!feed) {
      download('Go2W-' + (changed ? 'draft' : version) + '.yaml', dump(draft))
      return
    }
    setApplyBusy(true)
    try {
      const res = await feed.previewSensorScript(draft)
      setGenerated({ yaml: res.yaml, script: res.script })
      setScriptOpen(true)
      msg?.('已生成传感器启动脚本，可预览或一键上传重启')
    } catch (e) {
      msg?.(e instanceof Error ? e.message : String(e))
    } finally {
      setApplyBusy(false)
    }
  }

  async function doApplyRemote(restart: boolean) {
    if (!feed) return
    if (!feed.conn.connected) {
      msg?.('请先点击右上角「连接机器狗」')
      return
    }
    setApplyBusy(true)
    setApplyResult(undefined)
    try {
      const res = await feed.applySensorConfig(draft, restart)
      if (res.yaml && res.script) setGenerated({ yaml: res.yaml, script: res.script })
      const detail = [res.xtLog ? 'XT-16: ' + res.xtLog : '', res.camLog ? '335L: ' + res.camLog : '']
        .filter(Boolean)
        .join('\n')
      setApplyResult({ ok: true, text: res.message || (restart ? '传感器已重启生效' : '已保存脚本到机载'), detail })
      msg?.(res.message || '操作已完成')
      void feed.loadSensorConfig()
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e)
      setApplyResult({ ok: false, text: err })
      msg?.(err)
    } finally {
      setApplyBusy(false)
    }
  }
  return (
    <div className="wizard">
      <div className="pageTitle">
        <div>
          <h1>硬件接入与调参</h1>
          <p>
            {locked
              ? '当前只读，采集或作业期间禁止切换配置'
              : live
                ? '机载服务仅校验并归档参数，厂商驱动与安装尺寸须单独核验。'
                : '离线配置 · 地址与外参为示例，请使用实测值校准。'}
          </p>
        </div>
        <button className="push" onClick={() => show(!history)}>
          <History /> 版本记录
        </button>
        {onToggleSensor && (
          <button
            className={'teleopBtn ' + (sensorOpen ? 'active' : '')}
            aria-pressed={sensorOpen}
            aria-label="传感器启停"
            onClick={onToggleSensor}
          >
            <Power size={14} /> 传感器启停
          </button>
        )}
        {feed && (
          <button onClick={() => void doPreview()} disabled={applyBusy || !!error}>
            <FileCode2 /> 预览生成脚本
          </button>
        )}
        <button
          onClick={() => download('Go2W-' + (changed ? 'draft' : version) + '.yaml', dump(draft))}
          disabled={!!error}
        >
          <Download /> 导出 YAML
        </button>
      </div>
      {applyResult && (
        <div className={'note ' + (applyResult.ok ? 'resultOk' : 'resultBad')}>
          <b>{applyResult.text}</b>
          {applyResult.detail && <pre className="scriptLog mono">{applyResult.detail}</pre>}
        </div>
      )}
      {scriptOpen && generated && (
        <section className="panel scriptPreview">
          <div className="panelTitle">
            <FileCode2 />
            <h2>生成的机载配置与重启脚本</h2>
            <div className="views row push">
              <button
                className={scriptTab === 'script' ? 'chosen' : ''}
                onClick={() => setScriptTab('script')}
              >
                restart_sensors.sh
              </button>
              <button
                className={scriptTab === 'yaml' ? 'chosen' : ''}
                onClick={() => setScriptTab('yaml')}
              >
                sensor_config.yaml
              </button>
            </div>
            <button
              className="subtle"
              onClick={() => {
                void navigator.clipboard?.writeText(scriptTab === 'script' ? generated.script : generated.yaml)
                msg?.('已复制到剪贴板')
              }}
            >
              <Copy /> 复制
            </button>
            <button
              className="subtle"
              onClick={() =>
                download(
                  scriptTab === 'script' ? 'restart_sensors.sh' : 'sensor_config.yaml',
                  scriptTab === 'script' ? generated.script : generated.yaml,
                )
              }
            >
              <Download /> 下载
            </button>
            <button className="subtle" onClick={() => setScriptOpen(false)}>
              收起
            </button>
          </div>
          <pre className="scriptCode mono">
            {scriptTab === 'script' ? generated.script : generated.yaml}
          </pre>
        </section>
      )}
      {history && (
        <div className="row note wrap">
          载入历史草稿{' '}
          {revisions.length === 0
            ? '尚无本地版本'
            : revisions.map((r) => (
                <button
                  key={r.version}
                  disabled={locked}
                  onClick={() => {
                    write(r.config)
                    show(false)
                  }}
                >
                  {r.version} · {r.date}
                </button>
              ))}
        </div>
      )}
      <div className="devices">
        {groups.map((g) => (
          <section key={g.k} className="panel">
            <div className="panelTitle">
              <g.icon />
              <h2>{g.name}</h2>
              <small className="push">{g.brand}</small>
            </div>
            <div className="fields">
              {g.items.map(([k, label, options]) => {
                const value = (draft[g.k] as any)[k],
                  set = (v: any) =>
                    update(
                      g.k,
                      k,
                      typeof (config[g.k] as any)[k] === 'number' && v !== '' ? Number(v) : v,
                    )
                return (
                  <div className="field" key={k}>
                    <span>{label}</span>
                    {options ? (
                      <Select
                        label={label}
                        v={String(value)}
                        items={options}
                        set={set}
                        disabled={locked}
                      />
                    ) : typeof value === 'boolean' ? (
                      <Toggle label={label} on={value} change={set} disabled={locked} />
                    ) : (
                      <input
                        aria-label={label}
                        disabled={locked}
                        step="any"
                        value={value}
                        type={typeof (config[g.k] as any)[k] === 'number' ? 'number' : 'text'}
                        onChange={(e) => set(e.target.value)}
                      />
                    )}
                  </div>
                )
              })}
            </div>
          </section>
        ))}
        <section className="panel extrinsics">
          <div className="panelTitle">
            <Move3d />
            <h2>外参与时间偏移</h2>
            <small className="push">REP-105</small>
          </div>
          <div className="fields">
            <div className="row">
              <Select v={pair} items={pairs} set={(s) => choose(s as keyof typeof pairs)} />
              <small className="push">m / rad / ms</small>
            </div>
            <svg className="sketch" viewBox="0 0 250 98">
              <defs>
                <pattern id="floor" width="12" height="12" patternUnits="userSpaceOnUse">
                  <path d="M12 0H0V12" stroke="currentColor" strokeOpacity=".14" fill="none" />
                </pattern>
              </defs>
              <rect width="250" height="98" fill="url(#floor)" />
              <path d="M56 79L195 79M121 88V12M89 92L170 47" stroke="currentColor" opacity=".5" />
              <text x="16" y="82" fill="currentColor" fontSize="10">
                base
              </text>
              <g
                transform={
                  'translate(' +
                  (121 + 85 * x - 32 * y) +
                  ' ' +
                  (79 - 85 * z - 18 * y) +
                  ') rotate(' +
                  (p - yaw + r * 0.4) * 57.3 +
                  ')'
                }
              >
                <path d="M0 0L76 -28V28Z" fill="var(--blue)" opacity=".16" />
                <path d="M0 0h44" stroke="var(--red)" strokeWidth="2" />
                <path d="M0 0v-34" stroke="var(--blue)" strokeWidth="2" />
                <path d="M0 0l-24 -16" stroke="var(--green)" strokeWidth="2" />
                <circle r="6" fill="var(--green)" />
              </g>
            </svg>
            <div className="offsets">
              {['tx', 'ty', 'tz', 'roll', 'pitch', 'yaw', '时偏'].map((n, i) => (
                <label key={n}>
                  {n}
                  <input
                    type="number"
                    disabled={locked}
                    step={i === 6 ? 0.1 : 0.001}
                    value={Number.isFinite(draft.tf[pair][i]) ? draft.tf[pair][i] : ''}
                    onChange={(e) => shift(i, e.target.valueAsNumber)}
                  />
                </label>
              ))}
            </div>
            <label className="row">
              <input
                type="checkbox"
                disabled={locked}
                checked={draft.tf.verified}
                onChange={(e) => update('tf', 'verified', e.target.checked)}
              />{' '}
              已核实三组安装外参与时钟
            </label>
          </div>
        </section>
      </div>
      <footer className="panel row">
        <span className={error ? 'bad' : 'muted'}>
          {error ||
            (feed
              ? feed.conn.connected
                ? `已连接 ${feed.conn.host} · 停机态可生成脚本并重启传感器`
                : '当前未连接机器狗 · 可预览和导出重启脚本'
              : changed
                ? '草稿有改动，请保存后继续'
                : '当前版本 · ' + version)}
        </span>
        {feed ? (
          <>
            <button
              className="push"
              onClick={() => void doPreview()}
              disabled={applyBusy || !!error}
            >
              <FileCode2 /> 预览脚本
            </button>
            <button
              onClick={() => void doApplyRemote(false)}
              disabled={applyBusy || locked || !!error || !feed.conn.connected}
            >
              <Save /> 仅保存到机载
            </button>
            <button
              className="primary"
              onClick={() => void doApplyRemote(true)}
              disabled={applyBusy || locked || !!error || !feed.conn.connected}
            >
              <RefreshCw /> {applyBusy ? '正在应用并重启…' : '生成脚本并重启传感器'}
            </button>
          </>
        ) : (
          <>
            <button className="push" onClick={test} disabled={locked || !!error || changed}>
              <Radio /> 测试硬件握手
            </button>
            <button onClick={() => apply(draft)} disabled={locked || !!error}>
              <Save /> 应用并另存版本
            </button>
            <button className="primary" disabled={changed || !!error} onClick={next}>
              传感体检 <ChevronRight />
            </button>
          </>
        )}
      </footer>
    </div>
  )
}
export function Algorithms({
  config,
  version,
  plan: p,
  set,
  locked,
  live,
  directLive = false,
  feed,
  msg,
  confirm,
  onLaunchTask,
}: {
  config: Config
  version: string
  plan: Plan
  set: (p: Plan) => void
  locked: boolean
  live: boolean
  directLive?: boolean
  feed?: Feed
  msg?: (t: string) => void
  confirm: () => void
  motionUnlocked?: boolean
  halt?: boolean
  onRequestUnlock?: () => void
  onLaunchTask?: () => void
}) {
  const check = preflight(p, config, live, directLive)
  const [cat, setCat] = useState<string>('all')
  const [debugMode, setDebugMode] = useState(false)
  const [busyAlgo, setBusyAlgo] = useState('')
  const [vscodeBusy, setVscodeBusy] = useState('')
  const [expanded, setExpanded] = useState<string>('')
  const [detailTab, setDetailTab] = useState<'readme' | 'params' | 'log'>('readme')
  const [detailMap, setDetailMap] = useState<Record<string, AlgorithmDetail>>({})
  const [detailLoading, setDetailLoading] = useState<string>('')
  const algos: AlgorithmItem[] = feed?.algorithms ?? []
  const catLabel: Record<string, string> = {
    all: '全部',
    running: '运行中',
    localization: '定位与建图',
    planning: '规划与探索',
    perception: '感知与滤波',
    record: '数据录制',
    tools: '工具与桥接',
  }
  const catKeys = [
    'all',
    'running',
    ...Array.from(
      new Set([
        ...['localization', 'planning', 'perception', 'record', 'tools'].filter((k) =>
          algos.some((a) => a.category === k),
        ),
        ...algos.map((a) => a.category),
      ]),
    ),
  ]
  const activeCat = catKeys.includes(cat) ? cat : 'all'
  const filteredAlgos = algos.filter((a) =>
    activeCat === 'all' ? true : activeCat === 'running' ? a.running : a.category === activeCat,
  )

  async function loadDetail(id: string, force = false) {
    if (!feed) return
    if (!force && detailMap[id]) return
    setDetailLoading(id)
    try {
      const d = await feed.getAlgorithmDetail(id)
      setDetailMap((prev) => ({ ...prev, [id]: d }))
    } catch (e) {
      msg?.(e instanceof Error ? e.message : String(e))
    } finally {
      setDetailLoading((cur) => (cur === id ? '' : cur))
    }
  }

  async function openVscode(
    opts: { scope?: 'root' | 'algo'; id?: string; target?: 'algo' | 'workspace' },
    busyKey: string,
  ) {
    if (!feed || !feed.conn.connected || feed.conn.offline || vscodeBusy) return
    setVscodeBusy(busyKey)
    try {
      const res = await feed.openInVscode(opts)
      msg?.(res.message || `已在 VS Code 打开：${res.remotePath}`)
    } catch (e) {
      msg?.('调用 VS Code 失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setVscodeBusy('')
    }
  }

  const mission = useContext(MissionContext)
  if (directLive && feed && mission) {
    const { selection, blocked, job, description, module, consumer, legacy } = mission
    const recAlgo = algos.find((a) => a.id === 'single_bag_record')
    const runningCount = algos.filter((a) => a.running).length

    return (
      <div className="wizard algorithms">
        <div className="pageTitle">
          <div>
            <h1>作业方案与算法库</h1>
            <p>
              选择建图与规划算法，进入作业主台后手动启动。两页共享同一份方案。
            </p>
          </div>
          <button
            className="push"
            disabled={!feed.conn.connected || busyAlgo === '_refresh'}
            onClick={() => {
              setBusyAlgo('_refresh')
              void feed.refreshAlgorithms().finally(() => setBusyAlgo(''))
            }}
          >
            <RefreshCw /> 刷新机载目录
          </button>
        </div>

        <section className="scenarioGrid" aria-label="常用作业方案">
          <article className="panel scenarioCard primaryCard planCard">
            <div className="algoCardMeta">
              <h3>{job?.running ? '运行中的方案' : '配置作业方案'}</h3>
              <span className={'pillStatus ' + (blocked ? 'idle' : 'ready')}>
                <i />{job?.running ? job.phase : blocked ? '待核对' : '已匹配机载目录'}
              </span>
            </div>
            <PlanControls />
            {!legacy && <>
              <p>{description} {selection.mapper === 'lio_sam' ? 'LIO-SAM 使用独立坐标系，需要轮腿里程计，暂不接导航。' :
                selection.mapper === 'fastlio_live' ? '实时版可自动拉起雷达和主 IMU。' : '请先启动 XT-16 和机身主 IMU。'}</p>
              <div className="scenarioTags mono">
                <span>{selection.mapper}</span>
                {consumer && <span>{consumer}</span>}
                <span>{module?.rosTarget || 'ROS 2 Foxy'}</span>
              </div>
            </>}
            {blocked && <div className="planReason">{blocked}</div>}
            <button className="primary" onClick={onLaunchTask}>
              进入作业主台 <ChevronRight size={15} />
            </button>
          </article>

          <article className="panel scenarioCard">
            <div className="algoCardMeta">
              <span className="pillTag">可并行附加</span>
              <span className={'pillStatus ' + (recAlgo?.running ? 'ready' : 'idle')}>
                <i />
                {recAlgo?.running ? '录制中' : '未录制'}
              </span>
            </div>
            <h3>单包多传感器同步录制</h3>
            <p>
              与建图或导航任务并行记录雷达、相机与里程计数据，生成单个标准化回放包供离线复现和算法调优。
            </p>
            <div className="scenarioTags mono">
              <span title="机载存储根目录">/home/unitree/go2w_data/sessions</span>
            </div>
            <div className="row wrap recordingActions">
            <button
              className={recAlgo?.running ? 'danger' : ''}
              disabled={!feed.conn.connected || !recAlgo || busyAlgo === 'single_bag_record'}
              onClick={() => {
                if (!recAlgo) return
                setBusyAlgo('single_bag_record')
                void feed
                  .algoAction('single_bag_record', recAlgo.running ? 'stop' : 'start')
                  .then((r) => {
                    msg?.(r.message || (recAlgo.running ? '已停止并保存录包' : '已开始同步录包'))
                    if (recAlgo.running) mission.openSavedBag()
                  })
                  .catch((e) => msg?.(String(e)))
                  .finally(() => setBusyAlgo(''))
              }}
            >
              <Disc size={15} />
              {recAlgo?.running ? '停止并保存' : '开始同步录包'}
            </button>
            <button disabled={!feed.conn.connected || feed.conn.offline} onClick={() => mission.showBags('')}>
              <FolderOpen size={15} /> 录包管理
            </button>
            </div>
          </article>
        </section>

        <section className="panel algoLibrary">
          <div className="panelTitle algoLibHeader">
            <Cpu />
            <h2>机载算法库</h2>
            <small className="mono">
              /home/unitree/go2w_algorithms · {algos.length} 项（运行中 {runningCount}）
            </small>
            <div className="views row push wrap">
              {catKeys.map((k) => (
                <button key={k} className={activeCat === k ? 'chosen' : ''} onClick={() => setCat(k)}>
                  {catLabel[k] ?? k}
                </button>
              ))}
            </div>
            <button
              className="vscodeBtn"
              disabled={!feed.conn.connected || feed.conn.offline || Boolean(vscodeBusy)}
              title={
                feed.conn.connected
                  ? '用本机 VS Code Remote-SSH 打开 /home/unitree/go2w_algorithms，便于新增与管理算法'
                  : '请先连接机器狗'
              }
              onClick={() => void openVscode({ scope: 'root' }, '_root')}
            >
              <FolderCode size={14} /> {vscodeBusy === '_root' ? '打开中…' : 'VS Code 打开算法库'}
            </button>
            <button
              className={'debugToggle ' + (debugMode ? 'active' : '')}
              onClick={() => setDebugMode((v) => !v)}
            >
              <Wrench size={14} /> 高级：单模块调试
            </button>
          </div>

          {debugMode && (
            <div className="algoDebugBanner">
              高级调试模式已开启：日常作业请直接通过上方场景前往作业主台一键自动启动，此处仅用于单模块排障。
            </div>
          )}

          {!feed.conn.connected ? (
            <div className="algoEmpty">
              连接机器狗后，这里将动态展示 /home/unitree/go2w_algorithms 下的全部算法模块及其运行状态。
            </div>
          ) : !filteredAlgos.length ? (
            <div className="algoEmpty">
              {activeCat === 'running'
                ? '当前没有运行中的机载算法模块。'
                : '暂无该分类下的机载算法模块。向机器狗目录新增算法后点击右上角「刷新机载目录」。'}
            </div>
          ) : (
            <div className="algoGrid">
              {filteredAlgos.map((a) => {
                const detail = detailMap[a.id]
                const isExpanded = expanded === a.id
                const selected = !legacy && (a.id === selection.mapper || a.id === consumer)
                const startLabel = a.category === 'record' ? '开始录制' : '启动算法'
                const stopLabel = a.category === 'record' ? '停止并保存' : '停止算法'
                return (
                  <article
                    className={
                      'algoCard ' +
                      (a.recommended ? 'recommended ' : '') +
                      (a.source === 'imported_bundle' ? 'imported ' : '') +
                      (a.deprecated ? 'deprecated ' : '')
                    }
                    key={a.id}
                  >
                    <div className="algoCardMeta">
                      <div className="row wrap" style={{ gap: 5 }}>
                        {selected && <span className="pillTag blue">当前方案</span>}
                        {a.recommended && <span className="pillTag good">推荐</span>}
                        {a.deprecated && <span className="pillTag muted">旧版</span>}
                        {a.motionControl && <span className="pillTag warn">运动锁定</span>}
                        <span className="pillTag">{catLabel[a.category] ?? a.category}</span>
                      </div>
                      <span className={'pillStatus ' + (a.running ? 'ready' : a.status)}>
                        <i />
                        {a.running
                          ? '运行中'
                          : a.statusText.replace('见顶部先验图预览', '请在作业主台切换')}
                      </span>
                    </div>
                    <div className="algoCardTitle">
                      <strong>{a.displayName}</strong>
                      <small className="mono">
                        {a.id} · {a.rosTarget}
                      </small>
                    </div>
                    <p>{a.description}</p>
                    {a.runtimeDetail && <div className="algoRuntime mono">{a.runtimeDetail}</div>}
                    <div className="row wrap" style={{ marginTop: 'auto', gap: 6 }}>
                      <button
                        className="subtle"
                        onClick={() => {
                          if (isExpanded) {
                            setExpanded('')
                          } else {
                            setExpanded(a.id)
                            setDetailTab('readme')
                            void loadDetail(a.id)
                          }
                        }}
                      >
                        {isExpanded ? '收起详情' : '说明 / 参数 / 日志'}
                      </button>
                      <button
                        className="vscodeBtn compact"
                        disabled={!feed.conn.connected || feed.conn.offline || Boolean(vscodeBusy)}
                        title={
                          feed.conn.connected
                            ? `用本机 VS Code 打开远程目录 ${a.path}`
                            : '请先连接机器狗'
                        }
                        onClick={() =>
                          void openVscode({ scope: 'algo', id: a.id, target: 'algo' }, `${a.id}:algo`)
                        }
                      >
                        <Code2 size={13} />
                        {vscodeBusy === `${a.id}:algo` ? '打开中…' : 'VS Code'}
                      </button>
                      {debugMode ? (
                        a.motionControl ? (
                          <span className="push algoLockHint">涉及底盘控制，静止模式锁定</span>
                        ) : a.canStart || a.running ? (
                          <button
                            className={'push ' + (a.running ? 'danger' : 'primary')}
                            disabled={busyAlgo === a.id || (locked && !a.running) || (mission.locked && ['planning','localization'].includes(a.category))}
                            onClick={() => {
                              setBusyAlgo(a.id)
                              void feed
                                .algoAction(a.id, a.running ? 'stop' : 'start')
                                .then((r) => {
                                  msg?.(r.message || '操作已完成')
                                  if (a.id === 'single_bag_record' && a.running) mission.openSavedBag()
                                  if (isExpanded) void loadDetail(a.id, true)
                                })
                                .catch((e) => msg?.(String(e)))
                                .finally(() => setBusyAlgo(''))
                            }}
                          >
                            {a.running ? <Square /> : <Play />}
                            {a.running ? stopLabel : startLabel}
                          </button>
                        ) : (
                          <span className="push algoAutoHint">仅排障查看</span>
                        )
                      ) : (
                        <span className="push algoAutoHint">
                          随场景自动管理
                        </span>
                      )}
                    </div>
                    {isExpanded && (
                      <div className="algoDetail mono">
                        <div className="algoPathRow">
                          <div className="algoPathText">
                            <strong>路径：</strong>
                            <span>{a.path}</span>
                          </div>
                          <div className="algoPathActions">
                            <button
                              className="vscodeBtn compact"
                              disabled={!feed.conn.connected || feed.conn.offline || Boolean(vscodeBusy)}
                              title={`用本机 VS Code 打开远程目录 ${a.path}`}
                              onClick={() =>
                                void openVscode(
                                  { scope: 'algo', id: a.id, target: 'algo' },
                                  `${a.id}:detail-algo`,
                                )
                              }
                            >
                              <Code2 size={12} /> 打开目录
                            </button>
                            {a.workspacePath && (
                              <button
                                className="vscodeBtn compact"
                                disabled={!feed.conn.connected || feed.conn.offline || Boolean(vscodeBusy)}
                                title={`用本机 VS Code 打开源码工作空间 ${a.workspacePath}`}
                                onClick={() =>
                                  void openVscode(
                                    { scope: 'algo', id: a.id, target: 'workspace' },
                                    `${a.id}:workspace`,
                                  )
                                }
                              >
                                <FolderCode size={12} /> 打开源码工作空间
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="algoTabs row wrap">
                          <button
                            className={detailTab === 'readme' ? 'chosen' : ''}
                            onClick={() => setDetailTab('readme')}
                          >
                            说明 (README)
                          </button>
                          <button
                            className={detailTab === 'params' ? 'chosen' : ''}
                            onClick={() => setDetailTab('params')}
                          >
                            参数 ({detail?.paramsFile || a.paramsFile || 'params.yaml'})
                          </button>
                          <button
                            className={detailTab === 'log' ? 'chosen' : ''}
                            onClick={() => {
                              setDetailTab('log')
                              void loadDetail(a.id, true)
                            }}
                          >
                            运行日志
                          </button>
                          <button
                            className="subtle push"
                            disabled={detailLoading === a.id}
                            onClick={() => void loadDetail(a.id, true)}
                          >
                            <RefreshCw /> {detailLoading === a.id ? '加载中…' : '刷新日志'}
                          </button>
                        </div>
                        {detailLoading === a.id && !detail ? (
                          <pre>正在读取机载目录详情…</pre>
                        ) : detailTab === 'readme' ? (
                          <pre>{detail?.readme || a.readme || '暂无 README.md 说明'}</pre>
                        ) : detailTab === 'params' ? (
                          <pre>{detail?.params || '暂无参数文件'}</pre>
                        ) : (
                          <>
                            {detail?.logPath && <div className="algoLogPath">日志：{detail.logPath}</div>}
                            <pre>{detail?.log || '暂无运行日志（尚未通过工作台启动或日志为空）'}</pre>
                          </>
                        )}
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          )}
        </section>
      </div>
    )
  }
  const toggle = (k: keyof Plan, text: string) => (
    <div className="field">
      <span>{text}</span>
      <Toggle label={text} on={!!p[k]} disabled={locked} change={(value) => set({ ...p, [k]: value })} />
    </div>
  )
  const choice = (k: 'imu' | 'localizer' | 'planner', list: Record<string, string>) =>
    Object.entries(list).map(([key, label]) => (
      <button
        className={'option ' + (p[k] === key ? 'selected' : '')}
        key={key}
        disabled={locked}
        onClick={() => set({ ...p, [k]: key })}
      >
        <i />
        {label}
        {key === 'livo' && <small>预留</small>}
        {key === 'mppi3d' && <small>推荐</small>}
        {key === 'octomap' && <small>推荐</small>}
        {key === 'avoider' && <small>需解锁</small>}
        {p[k] === key && <Check className="push" />}
      </button>
    ))
  return (
    <div className="wizard algorithms">
      <div className="pageTitle">
        <div>
          <h1>算法方案配置</h1>
          <p>
            {locked
              ? '方案已锁定'
              : directLive
                ? '已接入机载 Go2-W（FAST-LIO2 / OctoMap 3D / 3D A* + MPPI / 近场避障），默认以仅预览模式启动。'
                : live
                  ? '实机方案将由机载服务再次核验。'
                  : '选择定位源、地图产品和规划方式。离线方案只在模拟场景中生效。'}
          </p>
        </div>
        <div className="push row presets">
          {directLive ? (
            <>
              <button
                disabled={locked}
                onClick={() =>
                  set({
                    ...p,
                    localizer: 'fastlio',
                    planner: 'off',
                    cost: false,
                    diff: false,
                    yolo: false,
                  })
                }
              >
                纯遥控建图
              </button>
              <button
                disabled={locked}
                onClick={() =>
                  set({
                    ...p,
                    localizer: 'octomap',
                    planner: 'mppi3d',
                    cost: true,
                    yolo: false,
                    diff: false,
                  })
                }
              >
                3D 建图 + MPPI 避障
              </button>
              <button
                disabled={locked}
                onClick={() =>
                  set({
                    ...p,
                    localizer: 'octomap',
                    planner: 'avoider',
                    cost: true,
                    yolo: false,
                    diff: false,
                  })
                }
              >
                近场反应式避障
              </button>
            </>
          ) : (
            <>
              <button
                disabled={locked}
                onClick={() =>
                  set({ ...p, localizer: 'fastlio', planner: 'off', cost: false, diff: false, yolo: false })
                }
              >
                遥控建图
              </button>
              <button
                disabled={locked}
                onClick={() =>
                  set({
                    ...p,
                    localizer: 'fastlio',
                    planner: 'frontier',
                    cost: true,
                    yolo: true,
                    diff: false,
                  })
                }
              >
                未知探索
              </button>
              <button
                disabled={locked}
                onClick={() =>
                  set({ ...p, localizer: 'prior', planner: 'astar', cost: true, yolo: true, diff: true })
                }
              >
                已知地图导航
              </button>
            </>
          )}
        </div>
      </div>
      <div className="devices">
        {[
          [
            SlidersHorizontal,
            '传感器与主 IMU',
            <>
              <div className="row good">
                <ScanLine /> XT-16 · {config.lidar.hz} Hz
              </div>
              {choice('imu', imus)}
              {toggle('camera', '335L 相机与 RGB-D')}
            </>,
          ],
          [
            Crosshair,
            '定位与建图后端',
            <>
              {choice('localizer', directLive ? { octomap: locs.octomap, fastlio: locs.fastlio } : locs)}
              {toggle('record', 'rosbag2 · MCAP 录制')}
            </>,
          ],
          [
            Map,
            '地图与地形产品',
            <>
              {toggle('pcd', '3D 点云 · PCD / OctoMap .bt')}
              {toggle('cost', '2D 占据栅格地图')}
              {toggle('color', '离线着色与建模')}
              <div className="note">
                {directLive
                  ? '作业主台支持 3D 与 2D 实时地图一键切换，并叠加轮腿里程计 /go2w/odom 轨迹对比。'
                  : '导出组合会保存在任务方案中。着色与建模需另接离线处理器。'}
              </div>
            </>,
          ],
          [
            Route,
            '规划与自动避障',
            <>
              {choice(
                'planner',
                directLive
                  ? {
                      off: planners.off,
                      mppi3d: planners.mppi3d,
                      d1_3d: planners.d1_3d,
                      avoider: planners.avoider,
                    }
                  : planners,
              )}
              {toggle('yolo', 'YOLO 视觉识别')}
              {toggle('diff', '先验地图空间差分')}
            </>,
          ],
        ].map(([Icon, name, body], i) => {
          const I = Icon as typeof Box
          return (
            <section key={i} className="panel">
              <div className="panelTitle">
                <I />
                <h2>{String(name)}</h2>
                <small className="push">0{i + 1}</small>
              </div>
              <div className="fields">{body as React.ReactNode}</div>
            </section>
          )
        })}
      </div>
      <div className="contract panel">
        <div className="panelTitle">
          <Box />
          <h2>话题与坐标系</h2>
          <small>{version}</small>
        </div>
        <div className="row wrap">
          <span>XT-16　{directLive ? '/unitree/slam_lidar/points' : topics.cloud}</span>
          <span>
            IMU　{directLive ? '/dog_imu_raw（建图自动补齐）' : topics[p.imu]}
          </span>
          {directLive && <span>轮腿里程计　/go2w/odom</span>}
          {directLive && <span>定位/规划　/odometry/filtered · /planned_path · /projected_map</span>}
          <span>TF　{p.planner !== 'off' ? 'map → ' : ''}odom → base_link</span>
        </div>
      </div>
      <footer className="panel row">
        <ShieldCheck />
        <b className={check.status === 'BLOCKED' ? 'bad' : check.status === 'WARN' ? 'warn' : 'good'}>
          {check.status}
        </b>
        <div className="grow">
          {check.errors.concat(check.warnings).join(' · ') ||
            (directLive ? '配置兼容，启动时默认保持仅预览 Dry-run。' : '配置兼容，路径保持仅预览。')}
        </div>
        <button className="primary" disabled={locked || !!check.errors.length} onClick={confirm}>
          确认方案 · 进入作业主台
          <ChevronRight />
        </button>
      </footer>
    </div>
  )
}
