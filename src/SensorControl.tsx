import { useEffect, useState } from 'react'
import { GripHorizontal, Power, RefreshCw, RotateCcw, RotateCw, ShieldAlert, X } from 'lucide-react'
import type { Feed, SensorAction, SensorTarget } from './Live'
import { useFloatingWindow } from './useFloatingWindow'

const ITEMS: {
  id: SensorTarget
  name: string
  topic: string
  procKey: string
  feedKey: string
  hint: string
}[] = [
  {
    id: 'xt16',
    name: 'XT-16 激光雷达',
    topic: '/unitree/slam_lidar/points',
    procKey: 'xt16_driver',
    feedKey: 'xt',
    hint: 'UDP 2368 独立点云驱动',
  },
  {
    id: 'camera',
    name: 'Gemini 335L 相机',
    topic: '/camera/color/image_raw',
    procKey: 'orbbec_camera_node',
    feedKey: 'color',
    hint: 'RGB / 深度双目驱动',
  },
  {
    id: 'unitree_slam',
    name: 'SLAM / 主 IMU',
    topic: '/dog_imu_raw',
    procKey: 'unitree_slam',
    feedKey: 'dogImu',
    hint: '托管 unitree_slam 与 XT-16',
  },
  {
    id: 'wheel_odom',
    name: '轮腿里程计',
    topic: '/go2w/odom',
    procKey: 'wheel_odom',
    feedKey: 'wheelOdom',
    hint: '基于低层状态计算里程计',
  },
  {
    id: 'utlidar',
    name: '原厂避障雷达 (4D LiDAR L1)',
    topic: '/utlidar/switch',
    procKey: 'utlidar_active',
    feedKey: 'cloud',
    hint: '官方开关 ON / OFF',
  },
]

export function SensorControl({
  open,
  onClose,
  feed,
  msg,
}: {
  open: boolean
  onClose: () => void
  feed?: Feed
  msg?: (text: string) => void
}) {
  const [busyKey, setBusyKey] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const { boxRef, rect, onDragStart, onResizeStart, reset } = useFloatingWindow({
    open,
    anchor: 'bottom-left',
    defaultWidth: 416,
    estimatedHeight: 400,
    minW: 290,
    maxW: 720,
    minH: 210,
    maxH: 820,
  })
  const connected = Boolean(feed?.conn.connected && !feed.conn.offline)
  const procs = feed?.robotStatus?.procs ?? {}

  // 打开面板且已连接实机时自动刷新一次机载进程状态
  useEffect(() => {
    if (!open || !feed || !connected) return
    void feed.refreshStatus()
  }, [open, feed, connected])

  async function refresh() {
    if (!feed || !connected || refreshing) return
    setRefreshing(true)
    try {
      await feed.refreshStatus()
    } finally {
      setRefreshing(false)
    }
  }

  async function run(target: SensorTarget, name: string, action: SensorAction) {
    if (!feed || !connected || busyKey) return
    const key = `${target}:${action}`
    setBusyKey(key)
    const label = action === 'start' ? '启动' : action === 'stop' ? '关闭' : '重启'
    try {
      const res = await feed.sensorPower(target, action)
      msg?.(res.message || `${name}已${label}`)
    } catch (e) {
      msg?.(`${name}${label}失败：` + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusyKey('')
    }
  }

  if (!open) return null

  return (
    <section
      ref={boxRef}
      className="panel sensorDock"
      role="dialog"
      aria-label="传感器启停面板"
      style={{
        left: rect.x,
        top: rect.y,
        width: rect.w,
        height: rect.h ?? undefined,
      }}
    >
      <div className="teleopHead" onPointerDown={onDragStart}>
        <GripHorizontal size={15} className="grip" />
        <Power size={15} />
        <b>传感器启停</b>
        <span className={'teleopState ' + (connected ? 'live' : '')}>
          {connected ? '直控机载驱动' : feed?.conn.offline ? '离线只读' : '待连接'}
        </span>
        <button
          className="push icon"
          aria-label="重置传感器窗口大小"
          title="恢复默认位置与大小"
          onClick={reset}
        >
          <RotateCcw size={13} />
        </button>
        <button
          className="icon"
          aria-label="刷新传感器状态"
          title="刷新机载进程状态"
          disabled={!connected || refreshing}
          onClick={() => void refresh()}
        >
          <RefreshCw size={14} className={refreshing ? 'spin' : ''} />
        </button>
        <button className="icon" aria-label="关闭传感器启停" onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      <div className="dockBody">
      <div className="scList">
        {ITEMS.map((item) => {
          const hasProc = Object.prototype.hasOwnProperty.call(procs, item.procKey)
          const alive = hasProc ? Boolean(procs[item.procKey]) : false
          const fresh = connected && Boolean(feed?.fresh(item.feedKey, 3500))
          const isBusy = busyKey.startsWith(item.id + ':')
          const statusText = !connected
            ? '待连接'
            : hasProc
              ? alive
                ? fresh
                  ? '运行中 · 收流'
                  : '运行中'
                : '已停止'
              : fresh
                ? '收流中'
                : '状态未知'
          return (
            <div className="scRow" key={item.id}>
              <div className="scMeta">
                <div className="scTitle">
                  <b>{item.name}</b>
                  <span
                    className={
                      'scBadge ' + (alive || fresh ? 'on' : connected && hasProc ? 'off' : '')
                    }
                  >
                    {statusText}
                  </span>
                </div>
                <small className="mono">{item.topic} · {item.hint}</small>
              </div>
              <div className="scActions">
                {item.id === 'utlidar' && !hasProc ? (
                  <>
                    <button
                      className="primary"
                      disabled={!connected || Boolean(busyKey)}
                      title={connected ? '向 /utlidar/switch 下发 ON 开启自带避障雷达' : '请先连接机器狗'}
                      onClick={() => void run('utlidar', item.name, 'start')}
                    >
                      <Power size={13} />
                      {busyKey === 'utlidar:start' ? '开启中' : '开启'}
                    </button>
                    <button
                      className="danger"
                      disabled={!connected || Boolean(busyKey)}
                      title={connected ? '向 /utlidar/switch 下发 OFF 关闭自带避障雷达' : '请先连接机器狗'}
                      onClick={() => void run('utlidar', item.name, 'stop')}
                    >
                      <Power size={13} />
                      {busyKey === 'utlidar:stop' ? '关闭中' : '关闭'}
                    </button>
                  </>
                ) : alive ? (
                  <>
                    <button
                      disabled={!connected || Boolean(busyKey)}
                      title={connected ? `重启${item.name}` : '请先连接机器狗'}
                      onClick={() => void run(item.id, item.name, 'restart')}
                    >
                      <RotateCw size={13} />
                      {busyKey === `${item.id}:restart` ? '重启中' : '重启'}
                    </button>
                    <button
                      className="danger"
                      disabled={!connected || Boolean(busyKey)}
                      title={connected ? `关闭${item.name}` : '请先连接机器狗'}
                      onClick={() => void run(item.id, item.name, 'stop')}
                    >
                      <Power size={13} />
                      {busyKey === `${item.id}:stop` ? '关闭中' : '关闭'}
                    </button>
                  </>
                ) : (
                  <button
                    className="primary"
                    disabled={!connected || Boolean(busyKey)}
                    title={connected ? `启动${item.name}` : '请先连接机器狗'}
                    onClick={() => void run(item.id, item.name, 'start')}
                  >
                    <Power size={13} />
                    {isBusy ? '启动中' : '启动'}
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>

      <div className="scNote">
        <ShieldAlert size={14} />
        <span>原厂避障雷达通过官方 /utlidar/switch 直接控制启停；如需在工作台查看点云请在“数据订阅”中勾选。</span>
      </div>
      </div>

      <div className="dockResize w" onPointerDown={onResizeStart('w')} aria-hidden="true" />
      <div className="dockResize e" onPointerDown={onResizeStart('e')} aria-hidden="true" />
      <div className="dockResize s" onPointerDown={onResizeStart('s')} aria-hidden="true" />
      <div
        className="dockResize se"
        data-resize="se"
        role="separator"
        aria-label="调整传感器窗口大小"
        title="拖拽调整窗口大小"
        onPointerDown={onResizeStart('se')}
      />
    </section>
  )
}
