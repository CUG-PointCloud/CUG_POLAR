import { MapLibrary } from './MapLibrary'
import type { Prior } from './patrolGrid'
import { MissionContext, useMissionPlan } from './MissionPlan'
import { useEffect, useMemo, useState, useRef } from 'react'
import {
  PlugZap,
  Activity,
  SlidersHorizontal,
  Compass,
  Map as MapIcon,
  ChevronDown,
  Sun,
  Moon,
  ShieldCheck,
  OctagonX,
  BatteryFull,
  HardDrive,
  Lock,
  Clock3,
  ChevronRight,
  X,
  Box,
  Image as Pic,
  ChartSpline,
  TriangleAlert,
  MonitorPlay,
  Link2,
  Gamepad2,
  Power,
} from 'lucide-react'
import {
  defaults,
  initialPlan,
  names,
  load,
  remember,
  isoId,
  fmt,
  preflight,
  validate,
  defaultLayers,
  type Page,
  type Config,
  type Plan,
} from './core'
import { Link } from './link'
import { Patrol } from './Patrol'
import { Route as PatrolIcon } from 'lucide-react'
import { Diagnostics, readableTemps } from './Diagnostics'
import { Subscriptions } from './Subscriptions'
import { SensorControl } from './SensorControl'
import { TeleopPad } from './TeleopPad'
import { feeds, type Feed } from './Live'
import { useWirelessDiscovery } from './useWirelessDiscovery'
import { Stage } from './Stage'
import { Vision, Body, Imu, Select } from './Instruments'
import { Hardware, Algorithms, type Revision } from './Settings'
import { Brand } from './Brand'
import { Mission } from './Mission'
import { Recorder, Replay, Exports, hzFor, makeDemo, type Capture } from './Archive'
import { saveArchive, listArchives, stats, demoSample, type Archive } from './data'
import { alignSensorCloud } from './data/odom'
import { BagLibrary } from './BagLibrary'
import { BagReplay } from './BagReplay'

const icons = [PlugZap, Activity, SlidersHorizontal, Compass, MapIcon,PatrolIcon]
const deviceModes = {
  direct: '有线实机 · 只读',
  demo: '离线演示',
  wired: '有线直连',
  campus: '校园网只读',
  host: 'Lichtblick 数据源',
}
const localRevision = { config: defaults, date: '初始值', version: 'V1.0' }
const ts = (time: number) => new Date(time).toLocaleTimeString('zh-CN', { hour12: false })
export default function App({ link, feed }: { link: Link; feed?: Feed }) {
  const [manualSource, setCloudSrc] = useState<'xt' | 'near' | 'map'>()
  const [healthMapMode, setHealthMapMode] = useState<'3d' | '2d'>('3d')
  const [zoom, enlarge] = useState<'image' | 'depth'>()
  const [motionUnlocked, setMotionUnlocked] = useState(false)
  const [unlockChecks, setUnlockChecks] = useState([false, false, false])
  const [teleopOpen, setTeleopOpen] = useState(false)
  const [sensorOpen, setSensorOpen] = useState(false)
  const realtime = !!feed || link.nativeLive
  const [, setFeedRev] = useState(0)
  useEffect(() => {
    if (!feed) return
    const off = feed.onChange(() => setFeedRev((n) => n + 1))
    const unsub = feed.subscribe(link)
    return () => {
      off()
      unsub()
    }
  }, [link, feed])
  const [connProfile, setConnProfile] = useState<'cug_wireless' | 'wired' | 'custom'>('cug_wireless')
  const [manualHost, setConnHost] = useState<string>()
  const [connPort, setConnPort] = useState('22222')
  const [connUser, setConnUser] = useState('unitree')
  const [connPass, setConnPass] = useState('')
  const [connInstallKey, setConnInstallKey] = useState(true)
  const [connAutoNet, setConnAutoNet] = useState(true)
  const [connBusy, setConnBusy] = useState(false)
  const [probeInfo, setProbeInfo] = useState<import('./Live').ProbeResult>()
  const [joining, setJoining] = useState(false)
  const wireless = useWirelessDiscovery(feed, joining)
  const pending = joining || !!feed?.conn.connecting
  const connHost = manualHost ?? (connProfile === 'cug_wireless' ? wireless.device?.host ?? '' : '')
  const quickReady = !!wireless.device && !connBusy && !pending
  const wirelessText = pending ? '正在连接机器狗…' : wireless.message
  const [page, go] = useState<Page>(() => {
      if(location.hash==='#patrol')return 5
      if (['#maps', '#replay', '#analysis'].includes(location.hash)) return 4
      if (!feed) return 1
      if (location.hash === '#mission') return 3
      if (location.hash === '#algorithms') return 2
      if (location.hash === '#hardware') return 0
      if (location.hash === '#health') return 1
      return 1
    }),
    [now, tick] = useState(Date.now()),
    [origin] = useState(now - 5100),
    [light, theme] = useState(() => load('theme.v2', true)),
    [full, expand] = useState(false)
  const [replayView, showReplay] = useState(location.hash === '#replay' || location.hash === '#analysis')
  const [localPlayback, localMode] = useState(!feed || location.hash === '#analysis')
  const [archiveMode, showArchive] = useState(false)
  const [bagId, selectBag] = useState('')
  const [customMap, setCustomMap] = useState<Prior>()
  const missionPlan = useMissionPlan(
    page === 1 || page === 2 || page === 3 || (page === 4 && !replayView) ? feed : undefined,
    page === 1 || page === 3,
  )
  const world = missionPlan.view
  const cloudSrc = manualSource ?? (world.mapping ? 'map' : 'xt')
  const near = cloudSrc === 'near'
  const showingMap = !!feed && cloudSrc === 'map'
  const healthPoints = useMemo(() => {
    if (page !== 1 || !realtime || showingMap) return link.cloud
    return near ? alignSensorCloud(link.nearCloud ?? new Float32Array(), 'near')
      : alignSensorCloud(link.cloud, 'xt')
  }, [page, realtime, showingMap, near, link.nearCloud, link.cloud])
  const [revisions, history] = useState<Revision[]>(() => load('revisions', [localRevision]))
  const [draft, propose] = useState<Plan>(() =>
      feed
        ? { ...initialPlan, localizer: 'octomap', planner: 'mppi3d', cost: true }
        : initialPlan,
    ),
    [accepted, accept] = useState<Plan>(),
    [source, choose] = useState(feed ? 'body' : 'gemini')
  useEffect(() => {
    if (link.nativeLive) choose(link.muted.has('radar')?'body':'radar')
  }, [link.nativeLive])
  const [dlg, modal] = useState('')
  const pendingSubscriptions=useRef(location.hash==='#subscriptions'&&!!feed)
  useEffect(()=>{
    if(pendingSubscriptions.current&&feed?.conn.disabled){
      pendingSubscriptions.current=false;modal('subscriptions')
    }
  },[feed?.conn.disabled])
  const [url, address] = useState('ws://127.0.0.1:9090'),
    [mode, pickMode] = useState('demo')
  const [msg, notice] = useState(''),
    [logs, log] = useState<string[]>([feed ? '工作台就绪' : '工作台就绪 · 仅预览安全锁已启用']),
    clear = useRef<ReturnType<typeof setTimeout>>()
  const [remote, remoteList] = useState<string[]>([]),
    [details, inspect] = useState<import('./link').Snapshot>()
  const [all, archive] = useState<Archive[]>([]),
    [current, select] = useState<Archive>(),
    [sources, sensors] = useState(['gemini', 'body']),
    [duration, length] = useState(10)
  const [capture, record] = useState<Capture>(),
    [busy, lock] = useState(false),
    [halt, estop] = useState(false)
  const isDemo = link.mode === 'demo',
    host = !!link.host,
    online = link.state === 'ready',
    snap = link.snapshot
  const config = isDemo
      ? revisions[0].config
      : feed
        ? (feed.sensorConfig ?? defaults)
        : (snap?.config ?? defaults),
    version = isDemo
      ? revisions[0].version
      : feed
        ? feed.sensorConfigSource === 'robot'
          ? '机载自定义'
          : '出厂默认'
        : snap?.version || '未归档'
  const active = isDemo ? !!capture : !!snap?.active,
    job = isDemo ? capture?.plan : snap?.active ? snap.plan : undefined
  const actual = job ?? accepted
  const elapsed = isDemo ? (capture ? (now - capture.start) / 1000 : 0) : (snap?.elapsed ?? 0)
  const locked = busy || !online || halt || (!isDemo && link.mode !== 'wired')
  const playback = page === 4 && replayView
  useEffect(() => {
    if (playback) {
      setTeleopOpen(false)
      setSensorOpen(false)
    }
  }, [playback])
  link.replay = playback
  link.blocked = halt
  const recording = active && (isDemo ? !job || job.record : snap?.recording)
  const recSources = capture?.sources ?? (snap?.active ? snap.sources : sources) ?? []
  const count = isDemo
    ? recSources.reduce(
        (n, k) => n + Math.floor(Math.max(0, elapsed) * hzFor(k, config)),
        recSources.includes('cloud') ? 1 : 0,
      )
    : (snap?.frames ?? 0)
  const time = Math.max(0, (now - (capture?.start ?? origin)) / 1000)
  const samples = useMemo(() => {
    if (!isDemo) {
      const list = link.imu[source] ?? [],
        last = list.at(-1)?.t ?? 0
      return list.filter((s) => s.t >= last - 4)
    }
    const hz = hzFor(source, config),
      end = Math.floor(time * hz)
    return Array.from({ length: Math.min(hz * 4, end) + 1 }, (_, i) =>
      demoSample((i + Math.max(0, end - 4 * hz)) / hz, source),
    )
  }, [now, source, config, isDemo])
  useEffect(() => {
    let ok = true
    listArchives()
      .then((list) => {
        if (ok) archive((prev) => [...prev, ...list.filter((a) => !prev.some((b) => b.id === a.id))])
      })
      .catch(() => say('浏览器存储不可用，请及时导出文件'))
    const timer = setInterval(() => tick(Date.now()), 120)
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        enlarge(undefined)
        modal('')
        expand(false)
      }
    }
    document.addEventListener('keydown', key)
    return () => {
      ok = false
      clearInterval(timer)
      clearTimeout(clear.current)
      document.removeEventListener('keydown', key)
      link.dispose()
    }
  }, [])
  useEffect(() => {
    if (capture && capture.duration && elapsed >= capture.duration && !busy) void finish()
  }, [capture, elapsed, busy])
  useEffect(() => {
    if (snap?.active && snap.plan) {
      accept(snap.plan)
      propose(snap.plan)
    }
  }, [snap?.id, snap?.active])
  useEffect(() => {
    if (link.state === 'lost') accept(undefined)
  }, [link.state])
  useEffect(() => {
    if (!isDemo && snap?.version) accept(undefined)
  }, [snap?.version])
  function say(text: string) {
    notice(text)
    log((items) => [ts(Date.now()) + '　' + text, ...items].slice(0, 60))
    clearTimeout(clear.current)
    clear.current = setTimeout(() => notice(''), 3000)
  }
  function navigate(next: Page, archiveView = false) {
    if (next === 1 && page !== 1) setCloudSrc(undefined)
    if (next === 4) {
      showReplay(archiveView)
      if (archiveView) { localMode(true); showArchive(true) }
    }
    if (next === 3 && !feed && !actual) {
      next = 2
      say('请先确认本次作业方案')
    }
    if (next !== 2 || actual || feed) notice('')
    go(next)
    expand(false)
    modal('')
  }
  async function command(fn: () => Promise<void>) {
    if (busy) return
    lock(true)
    try {
      await fn()
    } catch (e) {
      say(e instanceof Error ? e.message : String(e))
    } finally {
      lock(false)
    }
  }
  function add(a: Archive) {
    archive((items) => [a, ...items.filter((b) => b.id !== a.id)])
    select(a)
    saveArchive(a).catch(() => say('当前浏览器未能持久保存，请立即导出归档'))
  }
  function apply(c: Config) {
    void command(async () => {
      if (locked || active || validate(c)) throw Error('配置被锁定或参数无效')
      if (isDemo) {
        const v = {
          version: 'V1.' + ((Number(version.split('.')[1]) || 0) + 1),
          config: c,
          date: new Date().toLocaleString('zh-CN'),
        }
        const list = [v, ...revisions].slice(0, 50)
        if (!remember('revisions', list)) say('浏览器存储不可用，请导出 YAML')
        else say('已保存配置 ' + v.version)
        history(list)
      } else {
        const state = await link.call('/hardware/config', { config: c })
        say('机载已归档 ' + state.version + '，请单独核验驱动参数')
      }
      accept(undefined)
    })
  }
  function test() {
    void command(async () => {
      if (isDemo) {
        say('模拟握手通过 · 未检测实机硬件')
        return
      }
      const { healthy } = await link.call('/hardware/config', { test: true })
      say(
        '服务在线 · XT-16 ' +
          (healthy?.cloud ? '有数据' : '无数据') +
          ' · 335L IMU ' +
          (healthy?.gemini ? '有数据' : '无数据'),
      )
    })
  }
  function start(plan?: Plan) {
    void command(async () => {
      if (locked || active || playback || (!plan && !sources.length)) return
      if (plan && preflight(plan, config, !isDemo).errors.length)
        throw Error('预检未通过，请重新配置方案')
      const selected = plan
        ? [...new Set([plan.imu, 'body', 'cloud', ...(plan.camera ? ['image'] : [])])]
        : sources
      if (isDemo) {
        const start = Date.now()
        record({
          id: 'DEMO-' + (plan ? 'RUN-' : 'SEG-') + isoId(),
          start,
          duration: plan ? 0 : duration,
          sources: selected,
          config,
          plan,
        })
        tick(start)
      } else if (plan)
        await link.call('/survey/start', { plan, requestId: crypto.randomUUID(), version })
      else await link.call('/recorder/segment', { action: 'start', duration, sources })
      say(plan ? '已启动遥控建图流程' : '已开始片段录制')
    })
  }
  async function finish() {
    if (busy) return
    await command(async () => {
      if (isDemo && capture) {
        const seconds = Math.max(
          0.01,
          Math.min(capture.duration || Infinity, (Date.now() - capture.start) / 1000),
        )
        record(undefined)
        const a = makeDemo(capture, seconds)
        add(a)
        say('已保存 ' + a.id + ' · ' + a.samples.length + ' 组 IMU 样本')
        if (!capture.plan && page === 1) modal('archive')
      } else if (!isDemo && snap?.active && !playback) {
        await link.call(
          job ? '/survey/stop' : '/recorder/segment',
          job ? { id: snap.id } : { action: 'stop', id: snap.id },
        )
        say('已请求机载收尾，请查看状态和成果路径')
      }
    })
  }
  function connect() {
    try {
      if (active && isDemo) return say('请先保存当前模拟录制')
      link.connect(mode as 'demo' | 'wired' | 'campus', url)
      accept(undefined)
      propose(initialPlan)
      navigate(1)
      choose('gemini')
      say(mode === 'demo' ? '切换至模拟数据' : '正在查询机载状态，未发送启动请求')
    } catch (e) {
      say(String(e))
    }
  }
  const battery = isDemo ? 86 : link.telemetry?.battery,
    storage = isDemo ? 128.6 : (feed?.robotStatus?.freeGB ?? snap?.freeGB)
  const stamp = isDemo ? now : host && link.clock ? link.clock * 1000 : link.last
  const warnings = feed
    ? !feed.conn.connected
      ? ''
      : !feed.expectedCoreFeeds.length?'当前未选择核心传感器':link.state === 'lost'
        ? '数据流中断 · 正在等待机器狗恢复连接'
        : link.state === 'connecting'
          ? '正在接收实机数据…'
          : feed.active < feed.expectedCoreFeeds.length
            ? Date.now() - feed.conn.lastConnectedAt < 4000
              ? '正在同步机载传感器话题…'
              : '部分话题未更新 · ' +
                feed.active +
                '/' +
                feed.expectedCoreFeeds.length +
                '（' +
                feed.missingCoreNames.join('、') +
                '）'
            : ''
    : link.state === 'lost'
      ? '连接中断 · 数据冻结于 ' + ts(stamp) + ' · ' + link.error
      : link.state === 'connecting'
        ? '正在查询机载快照…'
        : link.error || snap?.warning || link.alert
  function browse() {
    modal('archive')
    inspect(undefined)
    remoteList([])
    if (!isDemo && !host && !feed && online)
      void command(async () =>
        remoteList((await link.call('/survey/query', { history: true })).history ?? []),
      )
  }
  function connection() {
    if(feed?.conn.offline)return say('当前为离线开发版，不会连接机器狗')
    if (feed?.conn.connected) {
      setConnHost(feed.conn.host)
      setConnPort(String(feed.conn.port))
      setConnUser(feed.conn.user)
      setConnProfile(feed.conn.profile)
    } else if (connProfile === 'cug_wireless') {
      setConnHost(undefined)
    }
    setProbeInfo(undefined)
    pickMode(link.mode)
    modal('connection')
  }

  async function joinRobot(quick = false) {
    if (!feed || feed.conn.offline || pending || connBusy || (quick && !quickReady)) return
    const profile = quick ? 'cug_wireless' : connProfile
    const host = quick ? wireless.device?.host : connHost.trim()
    if (!host) return
    setJoining(true)
    setConnBusy(true)
    setConnPass('')
    try {
      const r = await feed.connect({
        host,
        user: quick ? 'unitree' : connUser,
        port: quick ? wireless.device!.port : Number(connPort) || (profile === 'cug_wireless' ? 22222 : 22),
        profile,
        password: profile === 'cug_wireless' ? '' : connPass,
        installKey: profile !== 'cug_wireless' && connInstallKey,
        autoNetwork: profile === 'wired' && connAutoNet,
      })
      say(r.message || '已连接机器狗')
      modal('')
    } catch (e) {
      say(String(e))
    } finally {
      setJoining(false)
      setConnBusy(false)
    }
  }
  const liveSegment = active && !job
  return (
    <div
      className={
        'go2w ' + (host ? 'host ' : '') + (light ? 'light' : 'dark') + (full ? ' immersive' : '')
      }
    >
      <header>
        <Brand light={light} />
        <nav>
          {names.map((n, i) => {
            const Icon = icons[i]
            return (
              <button key={i} className={page === i ? 'active' : ''} onClick={() => navigate(i as Page)}>
                <Icon />
                <span>{n}</span>
              </button>
            )
          })}
        </nav>
        <div className="row controls">
          {feed && (
            <button
              disabled={feed.conn.offline || pending || connBusy}
              className={'connPill ' + (feed.conn.connected ? 'on' : '')}
              title={quickReady ? wirelessText : '连接设置'}
              onClick={() => quickReady ? void joinRobot(true) : connection()}
            >
              <span className="dot" />
              {feed.conn.offline?'离线工作台':feed.conn.connected ? feed.conn.host : pending ? '正在连接…' : quickReady ? '连接机器狗' : '连接设置'}
            </button>
          )}
          <button
            className="icon"
            title="切换主题"
            aria-label="切换主题"
            onClick={() => {
              theme(!light)
              remember('theme.v2', !light)
            }}
          >
            {light ? <Moon /> : <Sun />}
          </button>
          <button
            disabled={feed?.conn.offline}
            title={feed?.conn.offline?'离线预览无法控制设备':undefined}
            className={'estop ' + (halt ? 'halt' : '')}
            onClick={() => {
              estop(true)
              setMotionUnlocked(false)
              link.blocked = true
              if (feed) {
                void feed
                  .api('/api/estop', { engaged: true })
                  .then((r) => say(r.message || '已触发机载急停'))
                  .catch((e) => say('急停请求失败：' + String(e)))
              } else {
                say('操作已锁定，请使用原厂遥控器接管')
              }
              modal('halt')
            }}
          >
            <OctagonX />
            {feed?.conn.offline ? '控制已禁用' : feed ? 'E-STOP' : isDemo ? 'E-STOP' : '操作锁'}
          </button>
        </div>
      </header>
      <div className="telemetry">
        <button className={'link ' + (feed && !feed.conn.connected ? 'idle' : !online ? 'bad' : '')} onClick={connection}>
          <span className="dot" />
          {feed
            ? feed.conn.connected
              ? `${feed.conn.profile === 'cug_wireless' ? '校园网无线' : '有线直连'} · ${feed.active}/${feed.expectedCoreFeeds.length}`
              :feed.conn.offline?'离线模式 · 不连接设备':pending ? '正在连接…' : wireless.device ? `CUG · ${wireless.device.host} · 连接设置` : '查找机器狗中 · 连接设置'
            : link.nativeLive
              ? 'Lichtblick · 实机只读'
              : deviceModes[link.mode]}
          <ChevronDown />
        </button>
        <span className="status">
          <BatteryFull />
          {battery == null ? '—' : battery + '%'}
        </span>
        <span className="status">
          <Activity />
          {isDemo ? '静止' : (link.telemetry?.state ?? '运动未知')}
        </span>
        <span className="status">
          <HardDrive />
          {feed
            ? feed.conn.connected
              ? `${feed.conn.host}:${feed.conn.port}`
              : storage == null
                ? '—'
                : Number(storage).toFixed(1) + ' GB'
            : storage == null
              ? '—'
              : Number(storage).toFixed(1) + ' GB'}
        </span>
        {recording && <strong className="rec mono">● REC　{fmt(elapsed)}</strong>}
        {host && (
          <button className="subtle" onClick={connection}>
            <Box /> 原生面板
          </button>
        )}
        {host && location.origin === 'http://127.0.0.1:8765' && (
          <button className="subtle" onClick={() => window.open('/Go2W.html', '_blank', 'noopener')}>
            <MonitorPlay /> 独立工作台
          </button>
        )}
        {(feed||host||link.mode==='wired'||link.mode==='campus')&&<button className="subtle" onClick={()=>modal('subscriptions')}><SlidersHorizontal size={16}/>数据订阅</button>}
        <button
          className={'subtle teleopBtn ' + (sensorOpen ? 'active' : '')}
          disabled={playback}
          aria-pressed={sensorOpen}
          title="打开传感器启停控制面板（XT-16 / 335L / SLAM 主 IMU / 轮腿里程计）"
          onClick={() => setSensorOpen((v) => !v)}
        >
          <Power size={14} /> 传感器启停
        </button>
        <button
          className={'subtle teleopBtn ' + (teleopOpen ? 'active' : '')}
          disabled={playback}
          aria-pressed={teleopOpen}
          title="打开手动控制（WASD / 方向键 / 电子摇杆）"
          onClick={() => setTeleopOpen((v) => !v)}
        >
          <Gamepad2 size={15} /> 手动控制
        </button>
        {feed && feed.conn.connected && (
          <div className="transportBar">
            <span className={'enginePill ' + (feed.conn.engine === 'cpp_bin' ? 'cpp' : '')}>
              {feed.conn.engine === 'cpp_bin' ? 'C++ 二进制' : 'Python 兼容'}
              {typeof feed.conn.kbps === 'number' && feed.conn.kbps > 0
                ? ` · ${feed.conn.kbps.toFixed(0)} KB/s`
                : ''}
            </span>
            {feed.conn.engine === 'cpp_bin' && (
              <>
                <div className="miniSeg">
                  <button
                    className={(feed.conn.transportMode || 'health') === 'health' ? 'active' : ''}
                    onClick={() =>
                      void feed
                        .setTransportMode({ mode: 'health' })
                        .then(() => say('已切换至体检全量模式'))
                        .catch((e) => say(String(e)))
                    }
                  >
                    体检全量
                  </button>
                  <button
                    className={feed.conn.transportMode === 'mapping' ? 'active' : ''}
                    onClick={() =>
                      void feed
                        .setTransportMode({ mode: 'mapping' })
                        .then(() => say('已切换至建图极速模式（增量点云 + 降级图传）'))
                        .catch((e) => say(String(e)))
                    }
                  >
                    建图极速
                  </button>
                </div>
                <button
                  className="miniChip"
                  onClick={() => {
                    const cur = feed.conn.videoMode || 'auto'
                    const next = cur === 'auto' ? 'on' : cur === 'on' ? 'low' : cur === 'low' ? 'off' : 'auto'
                    void feed
                      .setTransportMode({ video: next })
                      .then(() =>
                        say(
                          '图传档位：' +
                            ({ auto: '自动', on: '开', low: '低频', off: '关' } as const)[next],
                        ),
                      )
                      .catch((e) => say(String(e)))
                  }}
                >
                  图传 {({ auto: '自动', on: '开', low: '低频', off: '关' } as const)[feed.conn.videoMode || 'auto']}
                </button>
              </>
            )}
          </div>
        )}
        <span className="push" />
        {!feed && (
          <button
            onClick={() => {
              if (halt) modal('halt')
              else modal('safety')
            }}
            className={'safety ' + (halt ? 'bad' : '')}
          >
            <ShieldCheck />
            {halt ? '已触发急停' : '仅路径预览'}
          </button>
        )}
        <span className="status mono">
          <Clock3 />
          {ts(stamp)}
        </span>
      </div>
      {!playback && warnings && (
        <div className="banner">
          <TriangleAlert />
          {warnings}
          {feed?.conn.connected &&
            (feed.missingCoreNames.includes('RGB') || feed.missingCoreNames.includes('深度')) && (
              <button
                onClick={() => {
                  say('正在按稳态低内存参数重启 Gemini 335L 相机…')
                  void feed
                    .api('/api/camera/restart', {})
                    .then((r) => say(r.message || '相机已重启'))
                    .catch((e) => say('相机重启失败：' + String(e)))
                }}
              >
                重启 335L 相机
              </button>
            )}
          {!host && <button onClick={connection}>连接设置</button>}
        </div>
      )}
      {halt && (
        <div className="banner">
          操作已锁定 · 请用原厂遥控器接管。此按钮不能物理制动。
          <button onClick={() => modal('halt')}>查看</button>
        </div>
      )}
      {playback && (
        <div className="playLock">
          <Lock />
          回放模式 · 已禁用实机启停{active && ' · 机载或模拟采集仍在进行'}
        </div>
      )}
      {page === 4 && <div className="mapTabs">
        <button aria-pressed={!playback} onClick={() => showReplay(false)}>地图与点云</button>
        <button aria-pressed={playback && (!feed || !localPlayback)} onClick={() => {
          localMode(!feed)
          showReplay(true)
        }}>同步回放</button>
        {feed && <button aria-pressed={playback && localPlayback && !archiveMode} onClick={()=>{
          localMode(true)
          showReplay(true)
          showArchive(false)
        }}>建图成果分析</button>}
        {feed && playback && localPlayback && <button className="push" aria-pressed={archiveMode} onClick={()=>showArchive(true)}>本机归档</button>}
      </div>}
      <main key={page}>
        {page === 0 && (
          <Hardware
            key={link.mode + version + (feed?.sensorConfigSource ?? '')}
            config={config}
            version={version}
            revisions={isDemo ? revisions : []}
            locked={feed ? false : locked || active}
            live={!isDemo}
            feed={feed}
            apply={apply}
            test={test}
            msg={say}
            sensorOpen={sensorOpen}
            onToggleSensor={() => setSensorOpen((v) => !v)}
            next={() => navigate(1)}
          />
        )}
        {page === 1 && (
          <div className={'health ' + (full ? 'full' : '')}>
            <div className="leftCol">
              <Stage
                time={time}
                light={light}
                expand={() => expand(!full)}
                fullscreen={full}
                allowMapToggle={realtime}
                mapMode={realtime ? healthMapMode : '3d'}
                onMapModeChange={setHealthMapMode}
                key={realtime ? (near ? 'near' : cloudSrc === 'map' ? 'map' : 'xt') : 'normal'}
                initialZoom={realtime ? (near ? 2.4 : 1.35) : 1}
                lidarLabel={realtime ? (near ? '原厂雷达' : cloudSrc === 'map' ? '建图点云' : 'XT-16') : undefined}
                layers={{
                  ...defaultLayers,
                  near: !realtime && config.body.observe,
                  path: !realtime || cloudSrc === 'map',
                  compare: showingMap && !!world.compare?.length,
                }}
                cloud={isDemo ? undefined : showingMap ? world.cloud : healthPoints}
                grid2d={showingMap ? world.grid : undefined}
                liveTrail={showingMap ? world.trail : undefined}
                compareTrail={showingMap ? world.compare : undefined}
                route={showingMap ? world.route : undefined}
                cmdVel={feed?.cmdVel}
                nearCloud={realtime ? undefined : link.nearCloud}
                pose={showingMap ? world.pose : feed ? { x: 0, y: 0 } : link.track ? link.position : undefined}
                yaw={showingMap ? world.yaw : feed ? 0 : undefined}
                title={
                  realtime
                    ? cloudSrc === 'map'
                      ? '实时建图点云'
                      : near
                        ? '原厂雷达点云'
                        : 'XT-16 激光点云'
                    : link.mode === 'campus'
                      ? '远程轨迹'
                      : link.worldCloud
                        ? '地图点云'
                        : '原始点云'
                }
                subtitle={
                  realtime
                    ? cloudSrc === 'map'
                      ? world.locked ? '探索建图 · 匹配点云'
                        : !world.cloud.length ? '等待配准点云'
                        : feed?.map3dSource === 'octomap' ? '/octomap_occupied_markers' : '/cloud_registered'
                      : near
                        ? feeds.cloud
                        : feeds.xt
                    : link.mode === 'campus'
                      ? '里程计'
                      : isDemo
                        ? 'XT-16 · ' + config.lidar.hz + ' Hz'
                        : link.cloudFrame || 'XT-16'
                }
              >
                {link.mode === 'campus' ? (
                  <div className="legend">
                    {link.position
                      ? 'X ' + link.position.x.toFixed(2) + ' · Y ' + link.position.y.toFixed(2) + ' m'
                      : '等待里程计'}
                    　{snap?.phase}
                  </div>
                ) : (
                  <div className="legend" style={realtime ? { pointerEvents: 'auto' } : undefined}>
                    {showingMap && (
                      <span className={'healthMapPosition mono' + (world.live ? '' : ' warn')}>
                        {world.pose ? `${world.live ? '实时' : '上次定位'} · X ${world.pose.x.toFixed(2)} · Y ${world.pose.y.toFixed(2)} m · ${(world.yaw * 180 / Math.PI).toFixed(1)}°` : '等待建图定位'}
                      </span>
                    )}
                    {realtime && (
                      <>
                        {cloudSrc !== 'xt' && <button onClick={() => setCloudSrc('xt')}>切换 XT-16</button>}
                        {!near && feed?.isEnabled('cloud') && <button onClick={() => setCloudSrc('near')}>切换原厂雷达</button>}
                        {feed && !showingMap && <button onClick={() => setCloudSrc('map')}>切换建图点云</button>}
                      </>
                    )}
                    <span>{isDemo ? '高度' : '相对高度'}</span>
                    <b>0 m</b>
                    <i />
                    <b>3 m</b>
                  </div>
                )}
                {feed?.conn.offline && (
                  <div className="connectOverlay">
                    <div className="connectCard">
                      <ShieldCheck size={24}/>
                      <h3>离线预览</h3>
                      <p>当前没有实机数据。可以预设订阅、查看温度示例或在 R2 地图上规划巡检路线。</p>
                      <div className="row wrap" style={{justifyContent:'center'}}>
                        <button onClick={()=>modal('subscriptions')}>配置订阅</button>
                        <button onClick={()=>modal('temperatures')}>查看节点</button>
                        <button className="primary" onClick={()=>navigate(5)}>编辑巡检路线</button>
                      </div>
                    </div>
                  </div>
                )}
                {feed && !feed.conn.connected && !feed.conn.offline && (
                  <div className="connectOverlay">
                    <div className="connectCard">
                      <Link2 size={24} />
                      <h3>{pending ? '正在连接 Go2-W' : wireless.device ? '已找到 Go2-W' : '正在查找 Go2-W'}</h3>
                      <p role="status">{wirelessText}{!wireless.device && !pending && ' 将自动重试。'}</p>
                      <div className="row" style={{ gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
                        <button className="primary" disabled={!quickReady} onClick={() => void joinRobot(true)}>
                          {pending ? '正在连接…' : '连接机器狗'}
                        </button>
                        <button onClick={connection} disabled={pending}>连接设置</button>
                        <button onClick={() => navigate(0)}>配置传感器脚本</button>
                      </div>
                    </div>
                  </div>
                )}
              </Stage>
              {!full && (
                <div className="lower">
                  <Vision t={time} link={link} cfg={config} enlarge={realtime ? enlarge : undefined} />
                  <Body link={link} t={time} details={()=>modal('temperatures')} temps={readableTemps(link,feed)} />
                </div>
              )}
            </div>
            {!full && (
              <div className="rightCol">
                <Imu
                  directFeed={realtime}
                  stale={!isDemo && !host && !!link.seen[source] && now - link.seen[source] > 1200}
                  samples={samples}
                  source={source}
                  set={choose}
                  config={config}
                />
                {feed ? (
                  <section className="panel signals liveSignals">
                    <div className="panelTitle">
                      <Activity />
                      <h2>轮腿里程计与话题</h2>
                      <button
                        className={'push subtle teleopBtn ' + (sensorOpen ? 'active' : '')}
                        aria-pressed={sensorOpen}
                        aria-label="传感器启停"
                        title="打开传感器启停面板"
                        onClick={() => setSensorOpen((v) => !v)}
                      >
                        <Power size={13} /> 传感器
                      </button>
                      <button
                        className={'subtle teleopBtn ' + (teleopOpen ? 'active' : '')}
                        aria-pressed={teleopOpen}
                        onClick={() => setTeleopOpen((v) => !v)}
                      >
                        <Gamepad2 size={14} /> 手动控制
                      </button>
                    </div>
                    <div className="odomCard mono">
                      <div>
                        <small>X / Y (m)</small>
                        <b>
                          {feed.wheelOdom
                            ? `${feed.wheelOdom.x.toFixed(2)} / ${feed.wheelOdom.y.toFixed(2)}`
                            : '— / —'}
                        </b>
                      </div>
                      <div>
                        <small>Yaw (°)</small>
                        <b>
                          {feed.wheelOdom
                            ? ((feed.wheelOdom.yaw * 180) / Math.PI).toFixed(1)
                            : '—'}
                        </b>
                      </div>
                      <div>
                        <small>Vx / Wz</small>
                        <b>
                          {feed.wheelOdom
                            ? `${feed.wheelOdom.vx.toFixed(2)} / ${feed.wheelOdom.wz.toFixed(2)}`
                            : '— / —'}
                        </b>
                      </div>
                      <div>
                        <small>累计(m)</small>
                        <b>{feed.wheelDist.toFixed(2)}</b>
                      </div>
                    </div>
                    {!feed.conn.humbleOnly && !feed.fresh('wheelOdom', 2000) && (
                      <button
                        onClick={() =>
                          void feed
                            .api('/api/wheel_odom', {})
                            .then((r) => say(r.message || '已启动轮腿里程计'))
                            .catch((e) => say(String(e)))
                        }
                      >
                        启动轮腿里程计 /go2w/odom
                      </button>
                    )}
                    {['xt', 'color', 'depth', 'cloud', 'radar', 'body', 'sport', 'wheelOdom', 'dogImu', 'ekfOdom'].map(
                      (k) => (
                        <div key={k} className="row mono">
                          <span>{feeds[k as keyof typeof feeds]}</span>
                          <b
                            className="push"
                            style={{
                              color: feed.fresh(k, 3500) ? 'var(--green)' : 'var(--muted)',
                            }}
                          >
                            {!feed.isEnabled(k)?'已停订':feed.fresh(k, 3500) ? '接收中' : '未启动'}
                          </b>
                        </div>
                      ),
                    )}
                  </section>
                ) : host ? (
                  <section className="panel hostControls">
                    <div className="panelTitle">
                      <MonitorPlay />
                      <h2>原生数据源</h2>
                      <small className="push">只读</small>
                    </div>
                    <p>
                      {link.nativeLive
                        ? '有线实机 · 点击下方按钮并排查看原生面板。'
                        : '跟随 Lichtblick 时间轴。可并排查看原生面板，实机采集请使用独立工作台。'}
                    </p>
                    <div className="row">
                      {[Box, Pic, ChartSpline].map((Icon, i) => (
                        <button key={i} onClick={() => link.openPanel(['3D', 'Image', 'Plot'][i])}>
                          <Icon />
                          {['3D', 'Image', 'Plot'][i]}
                        </button>
                      ))}
                    </div>
                  </section>
                ) : (
                  <Recorder
                    sources={recSources}
                    setSources={sensors}
                    saving={busy}
                    active={liveSegment}
                    duration={!isDemo && liveSegment ? (snap?.duration ?? 0) : duration}
                    setDuration={length}
                    elapsed={elapsed}
                    frames={count}
                    count={all.length}
                    live={!isDemo}
                    locked={locked || !!job}
                    start={() => start()}
                    stop={finish}
                    open={browse}
                  />
                )}
              </div>
            )}
          </div>
        )}
        <MissionContext.Provider value={missionPlan}>
        {page === 2 && (
          <Algorithms
            version={version}
            config={config}
            plan={draft}
            set={(v) => {
              propose(v)
              accept(undefined)
            }}
            locked={halt || busy || active || (locked && !feed)}
            live={!isDemo && !feed}
            directLive={!!feed}
            feed={feed}
            msg={say}
            motionUnlocked={motionUnlocked}
            halt={halt}
            onRequestUnlock={() => {
              setUnlockChecks([false, false, false])
              modal('unlock')
            }}
            onLaunchTask={() => navigate(3)}
            confirm={() => {
              accept(draft)
              if (!feed) choose(draft.imu)
              go(3)
              notice('')
              log((items) => [ts(Date.now()) + '　方案已确认 · 已同步到作业主台', ...items].slice(0, 60))
            }}
          />
        )}
        {page === 3 &&
          (feed || actual ? (
            <Mission
              key={link.mode}
              plan={actual ?? draft}
              version={version}
              cfg={config}
              elapsed={elapsed}
              active={!!job}
              link={link}
              feed={feed}
              t={time}
              light={light}
              samples={samples}
              source={source}
              set={choose}
              msg={say}
              start={() => start(actual)}
              stop={finish}
              back={() => navigate(2)}
              locked={locked || liveSegment}
              logs={logs}
              expand={() => expand(!full)}
              full={full}
              motionUnlocked={motionUnlocked}
              halt={halt}
              teleopOpen={teleopOpen}
              onToggleTeleop={() => setTeleopOpen((v) => !v)}
              sensorOpen={sensorOpen}
              onToggleSensor={() => setSensorOpen((v) => !v)}
              onRequestUnlock={() => {
                setUnlockChecks([false, false, false])
                modal('unlock')
              }}
              onLockMotion={() => {
                setMotionUnlocked(false)
                if (feed) {
                  void feed
                    .api('/api/estop', { engaged: true })
                    .then(() => say('已锁定回仅预览模式并停止导航输出'))
                    .catch((e) => say(String(e)))
                }
              }}
            />
          ) : (
            <button onClick={() => navigate(2)}>重新确认方案</button>
          ))}
        {page===5&&<Patrol customMap={customMap} setCustomMap={setCustomMap} feed={feed} teleopOpen={teleopOpen} onToggleTeleop={() => setTeleopOpen((v) => !v)} sensorOpen={sensorOpen} onToggleSensor={() => setSensorOpen((v) => !v)}/>}
        </MissionContext.Provider>
        {page === 4 && !playback && (
          <MapLibrary
            key={feed?.conn.connected ? feed.conn.host : 'offline'}
            feed={feed}
            locked={missionPlan.locked || halt || active}
            patrol={(map) => {
              setCustomMap(map)
              navigate(5)
              say('已导入 ' + map.name + '，请核对投影并设置起点')
            }}
            prior={(name) => {
              const mapper = missionPlan.selection.mapper
              missionPlan.choose({mapper: mapper === 'lio_sam' ? 'fastlio_live' : mapper, planner: 'prior'})
              void missionPlan.runAction('status', {quiet:true})
              navigate(3)
              say('已导入 ' + name + '，请核对初始位姿与机载自检')
            }}
          />
        )}
        {playback && feed && (!localPlayback || !archiveMode) && (
          <BagReplay analysis={localPlayback} key={feed.conn.connected ? feed.conn.host : 'offline'} feed={feed} light={light} preferred={bagId} onPick={selectBag}/>
        )}
        {playback && ((localPlayback && archiveMode) || !feed) && (
          <Replay
            all={all}
            current={current}
            set={select}
            add={add}
            msg={say}
            light={light}
            back={() => navigate(2)}
          />
        )}
      </main>
      {zoom && (
        <div className="veil" role="dialog" onClick={() => enlarge(undefined)}>
          <div className="panel cameraZoom">
            <div className="panelTitle">
              <h2>{zoom === 'image' ? 'Gemini 335L · 彩色图' : 'Gemini 335L · 深度预览 · 近红远蓝'}</h2>
              <button className="push">关闭</button>
            </div>
            {link[zoom] ? <img src={link[zoom]} alt="相机预览" /> : '等待相机数据'}
          </div>
        </div>
      )}
      {dlg && (
        <div
          className="veil"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) modal('')
          }}
        >
          <section role="dialog" className={'panel dialog'+(['subscriptions','temperatures'].includes(dlg)?' subDialog':'')}>
            <div className="panelTitle">
              <h2>
                {
                  {
                    temperatures:'本体姿态与节点温度',
                    subscriptions: '数据订阅',
                    connection: '数据连接',
                    archive: '已保存数据片段与作业',
                    safety: '路径预览安全锁',
                    unlock: '安全确认 · 解锁真实运动控制',
                    halt: '请立即使用原厂遥控器接管',
                  }[dlg]
                }
              </h2>
              <button className="push icon" aria-label="关闭" onClick={() => modal('')}>
                <X />
              </button>
            </div>
            <div className="dialogBody">
              {dlg==='temperatures'&&<Diagnostics link={link} feed={feed}/>}
              {dlg==='subscriptions'&&<Subscriptions feed={feed} link={link} applied={msg=>{
                const allowed=(k:string)=>feed?feed.isEnabled(k):!link.muted.has(k)
                if(!allowed(source))choose(['body','dogImu','gemini','radar'].find(allowed)??'body')
                if(feed&&!allowed('cloud')&&near)setCloudSrc('xt')
                modal('');say(msg)
              }}/>}
              {dlg === 'connection' &&
                (feed ? (
                  <>
                    <div className="segControl">
                      {(
                        [
                          ['cug_wireless', '校园网无线'],
                          ['wired', '有线直连'],
                          ['custom', '自定义'],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          className={connProfile === id ? 'active' : ''}
                          onClick={() => {
                            if (id === connProfile) return
                            setConnProfile(id)
                            setProbeInfo(undefined)
                            setConnPass('')
                            setConnUser('unitree')
                            setConnHost(id === 'wired' ? '192.168.123.18' :
                              id === 'cug_wireless' && feed.conn.connected && feed.conn.profile === id ? feed.conn.host : undefined)
                            setConnPort(id === 'cug_wireless' ? '22222' : '22')
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    <div className="connForm">
                      <label>
                        机器狗地址
                        <input
                          type="text"
                          value={connHost}
                          onChange={(e) => setConnHost(e.target.value)}
                          placeholder={connProfile === 'cug_wireless' ? '等待自动查找，也可手动填写' : '192.168.123.18'}
                        />
                      </label>
                      <div className="row" style={{ gap: 10 }}>
                        <label className="grow">
                          SSH 端口
                          <input
                            type="text"
                            value={connPort}
                            onChange={(e) => setConnPort(e.target.value)}
                          />
                        </label>
                        <label className="grow">
                          用户名
                          <input
                            type="text"
                            value={connUser}
                            onChange={(e) => setConnUser(e.target.value)}
                          />
                        </label>
                      </div>
                      {connProfile !== 'cug_wireless' && (
                        <label>
                          SSH 密码（已免密可留空 · 仅本次认证使用，不保存）
                          <input
                            type="password"
                            value={connPass}
                            onChange={(e) => setConnPass(e.target.value)}
                            placeholder="首次连接输入一次即可自动绑定免密"
                          />
                        </label>
                      )}
                      {connProfile !== 'cug_wireless' && (
                        <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={connInstallKey}
                            onChange={(e) => setConnInstallKey(e.target.checked)}
                          />
                          <span>首次连接自动配置免密公钥（下次一点即连）</span>
                        </label>
                      )}
                      {connProfile === 'wired' && (
                        <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={connAutoNet}
                            onChange={(e) => setConnAutoNet(e.target.checked)}
                          />
                          <span>Mac 自动配置有线网卡 192.168.123.99/24</span>
                        </label>
                      )}
                    </div>

                    {probeInfo && (
                      <div className={'note ' + (probeInfo.sshPortOk ? 'resultOk' : 'resultBad')}>
                        Ping：{probeInfo.pingOk ? `连通 (${probeInfo.pingMs ?? '—'} ms)` : '未响应'} · SSH 端口 {probeInfo.port}：
                        {probeInfo.sshPortOk ? `开放 (${probeInfo.sshMs ?? '—'} ms)` : '不可达'} · 免密：
                        {probeInfo.hasPasswordless ? '已就绪' : '未配置'}
                        {probeInfo.networkNote ? ` · ${probeInfo.networkNote}` : ''}
                      </div>
                    )}
                    {connProfile === 'cug_wireless' && !feed.conn.connected && (
                      <div className="note" role="status">
                        {manualHost !== undefined ? '使用手动地址，点击「重新查找」恢复自动填写。' : wirelessText}
                      </div>
                    )}
                    {feed.conn.error && !feed.conn.connected && (
                      <div className="note resultBad">{feed.conn.error}</div>
                    )}

                    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                      {connProfile === 'cug_wireless' && !feed.conn.connected && (
                        <button
                          disabled={connBusy || pending || (wireless.searching && manualHost === undefined)}
                          onClick={() => {
                            setConnHost(undefined)
                            setConnPort('22222')
                            setConnUser('unitree')
                            setProbeInfo(undefined)
                            wireless.retry()
                          }}
                        >
                          {wireless.searching && manualHost === undefined ? '查找中…' : '重新查找'}
                        </button>
                      )}
                      <button
                        disabled={connBusy || pending || !connHost.trim()}
                        onClick={() => {
                          setConnBusy(true)
                          void feed
                            .probe({
                              host: connHost,
                              user: connUser,
                              port: Number(connPort) || 22,
                              profile: connProfile,
                              autoNetwork: connAutoNet,
                            })
                            .then(setProbeInfo)
                            .catch((e) => say(String(e)))
                            .finally(() => setConnBusy(false))
                        }}
                      >
                        检测连通
                      </button>
                      <button
                        className="primary push"
                        disabled={connBusy || pending || !connHost.trim()}
                        onClick={() => void joinRobot()}
                      >
                        <Link2 />
                        {pending ? '正在连接…' : feed.conn.connected ? '重新连接' : '连接机器狗'}
                      </button>
                    </div>

                    {feed.conn.connected && (
                      <div className="connActions">
                        <button
                          disabled={connBusy}
                          onClick={() => {
                            setConnBusy(true)
                            void feed
                              .startSensors()
                              .then((r) => say(r.message || '外接传感器已启动'))
                              .catch((e) => say(String(e)))
                              .finally(() => setConnBusy(false))
                          }}
                        >
                          启动外接传感器
                        </button>
                        <button
                          disabled={connBusy}
                          onClick={() => {
                            setConnBusy(true)
                            void feed
                              .api('/api/stop', { target: 'everything' })
                              .then((r) => say(r.message || '已停止机载全部进程'))
                              .catch((e) => say(String(e)))
                              .finally(() => setConnBusy(false))
                          }}
                        >
                          停止机载全部进程
                        </button>
                        <button
                          className="danger push"
                          disabled={connBusy}
                          onClick={() => {
                            setConnBusy(true)
                            void feed
                              .disconnect()
                              .then(() => {
                                say('已断开机器狗连接')
                                modal('')
                              })
                              .finally(() => setConnBusy(false))
                          }}
                        >
                          断开
                        </button>
                      </div>
                    )}
                  </>
                ) : host ? (
                  <>
                    <p>
                      面板只读订阅 Lichtblick 当前帧。打开 MCAP
                      后，用宿主时间轴播放或拖动。可在旁边添加原生面板。
                    </p>
                    <div className="row">
                      {[Box, Pic, ChartSpline].map((Icon, i) => (
                        <button
                          key={i}
                          onClick={() => {
                            link.openPanel(['3D', 'Image', 'Plot'][i])
                            modal('')
                          }}
                        >
                          <Icon />
                          {['3D', 'Image', 'Plot'][i]}
                        </button>
                      ))}
                    </div>
                  </>
                ) : (
                  <>
                    <Select
                      v={mode}
                      items={{ demo: '离线演示', wired: '有线直连', campus: '校园网只读' }}
                      set={(v) => {
                        pickMode(v)
                        if (v !== link.mode)
                          address('ws://127.0.0.1:' + (v === 'campus' ? '9091' : '9090'))
                      }}
                      label="连接模式"
                    />
                    {mode === 'demo' ? (
                      <p>
                        使用模拟办公室点云、六轴信号与合成画面。数据保存在本机浏览器，导出后可跨电脑查看。
                      </p>
                    ) : (
                      <>
                        <label>
                          机载 rosbridge 地址
                          <input
                            aria-label="rosbridge 地址"
                            type="text"
                            value={url}
                            onChange={(e) => address(e.target.value)}
                          />
                        </label>
                        <p>
                          通过 SSH 转发后，粘贴机载桥终端输出的完整地址，含随机路径。
                          {mode === 'campus'
                            ? '校园网仅订阅状态、里程计、压缩画面与告警。'
                            : '连接后先查询快照。离线或断开连接不会停止机载任务。'}
                        </p>
                      </>
                    )}
                    {snap && (
                      <div className="note wrapPath">
                        {snap.phase}　{snap.id}　{snap.path}
                      </div>
                    )}
                    <button
                      className="primary"
                      disabled={(active && isDemo) || playback}
                      onClick={connect}
                    >
                      <Link2 />
                      {mode === 'demo' ? '使用模拟数据' : '连接并查询状态'}
                    </button>
                  </>
                ))}
              {dlg === 'halt' && (
                <>
                  <p>
                    {feed
                      ? '已向机载下发 /go2w_nav/estop=true、停止导航并终止避障节点，同时已恢复仅预览安全锁。请同时确认原厂遥控器接管。'
                      : '已锁定本工作台的操作请求。平台没有底盘控制权限，无法物理制动。采集和建图仍可能在机载端继续运行。'}
                  </p>
                  <button
                    onClick={() => {
                      estop(false)
                      link.blocked = false
                      if (feed) {
                        void feed
                          .api('/api/estop', { engaged: false })
                          .then(() => say('已解除急停锁，底盘仍保持仅预览安全锁'))
                          .catch((e) => say(String(e)))
                      } else {
                        say('已恢复工作台操作，底盘指令仍禁用')
                      }
                      modal('')
                    }}
                  >
                    已确认接管，解除急停锁
                  </button>
                </>
              )}
              {dlg === 'unlock' && (
                <>
                  <p>
                    解锁后，作业主台将允许通过安全卫士以受控低速（vx ≤ 0.20 m/s，|wz| ≤ 0.45 rad/s）执行 Nav2 MPPI 导航前往。请逐项确认：
                  </p>
                  {[
                    '实验场地空旷且无无关人员、无台阶跌落风险',
                    '原厂遥控器在手，随时可以强行接管并急停',
                    '已知晓切换至仅预览或点 E-STOP 会立即停止避障指令',
                  ].map((label, i) => (
                    <label className="row" key={i} style={{ gap: 8, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={unlockChecks[i]}
                        onChange={(e) =>
                          setUnlockChecks((prev) => prev.map((v, j) => (j === i ? e.target.checked : v)))
                        }
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                  <button
                    className="danger"
                    disabled={!unlockChecks.every(Boolean)}
                    onClick={() => {
                      setMotionUnlocked(true)
                      modal('')
                      say('已解锁真实运动控制（请保持遥控器随时接管）')
                    }}
                  >
                    确认解锁运动控制
                  </button>
                </>
              )}
              {dlg === 'safety' && (
                <>
                  <p>
                    {feed && motionUnlocked
                      ? '当前已解锁真实运动控制。你可以随时锁定回仅预览模式并停止避障。'
                      : '当前版本只预览路径，未提供运动指令或解锁入口。请始终使用原厂遥控器控制与制动。'}
                  </p>
                  {feed && motionUnlocked && (
                    <button
                      className="primary"
                      onClick={() => {
                        setMotionUnlocked(false)
                        modal('')
                        void feed.api('/api/estop', { engaged: true }).catch(() => {})
                        say('已锁定回仅预览安全锁')
                      }}
                    >
                      立即锁定回仅预览
                    </button>
                  )}
                </>
              )}
              {dlg === 'archive' && (
                <>
                  {!isDemo && (
                    <>
                      <div className="note wrapPath">
                        机载文件保存在任务目录。请复制 MCAP 或 CSV 到地面端后导入。
                        <br />
                        {snap?.path}
                      </div>
                      {!!remote.length && (
                        <>
                          <strong>机载历史 · 最近 {remote.length} 项</strong>
                          <Select
                            v={details?.id ?? ''}
                            items={{
                              '': '查看任务快照',
                              ...Object.fromEntries(remote.map((id) => [id, id])),
                            }}
                            disabled={busy}
                            set={(id) => {
                              if (!id) inspect(undefined)
                              else
                                void command(async () =>
                                  inspect(await link.call('/survey/query', { id })),
                                )
                            }}
                          />
                          {details && (
                            <div className="note wrapPath">
                              {details.phase} · {details.elapsed.toFixed(1)} s · {details.frames} 帧 ·{' '}
                              {(details.bytes / 1048576).toFixed(2)} MB
                              <br />
                              {details.path}
                              <br />
                              {details.warning}
                            </div>
                          )}
                        </>
                      )}
                    </>
                  )}
                  {!all.length && <p>暂无本机记录。可以在同步回放中查看办公室回环示例或导入文件。</p>}
                  {all.map((a) => {
                    const group = a.samples.filter((s) => s.source === a.samples[0]?.source),
                      s = stats(group, 0)
                    return (
                      <div className="archiveRecord" key={a.id}>
                        <div className="row">
                          <b>{a.id}</b>
                          <button
                            className="push subtle"
                            onClick={() => {
                              select(a)
                              navigate(4, true)
                            }}
                          >
                            回放
                            <ChevronRight />
                          </button>
                        </div>
                        <p>
                          {a.duration.toFixed(2)} s　{a.samples.length} 组 IMU　
                          {group.length
                            ? '首路 az 均值 ' + s.meanAz.toFixed(3) + ' · σ ' + s.sigma.toFixed(3)
                            : ''}
                        </p>
                        <Exports small a={a} msg={say} />
                      </div>
                    )
                  })}
                  <button onClick={() => navigate(4, true)}>
                    全部归档与导入
                    <ChevronRight />
                  </button>
                </>
              )}
            </div>
          </section>
        </div>
      )}
      {missionPlan.bagSession !== undefined && (
        <BagLibrary preferredSession={missionPlan.bagSession} onReplay={(id)=>{
          missionPlan.showBags(undefined)
          selectBag(id)
          navigate(4,true)
          localMode(false)
        }} onClose={() => missionPlan.showBags(undefined)} />
      )}
      <SensorControl
        open={sensorOpen && !playback}
        onClose={() => setSensorOpen(false)}
        feed={feed}
        msg={say}
      />
      <TeleopPad
        open={teleopOpen && !playback}
        onClose={() => setTeleopOpen(false)}
        feed={feed}
        halt={halt}
        isDemo={isDemo}
        msg={say}
      />
      {msg && (
        <button role="status" className="toast" onClick={() => notice('')}>
          {msg}
          <X />
        </button>
      )}
    </div>
  )
}
