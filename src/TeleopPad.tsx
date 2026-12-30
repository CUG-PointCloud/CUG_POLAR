import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronUp,
  Gamepad2,
  GripHorizontal,
  Lock,
  Mountain,
  OctagonX,
  RotateCcw,
  SlidersHorizontal,
  Unlock,
  X,
  Zap,
} from 'lucide-react'
import type { Feed, TeleopPosture, TeleopRunMode, TeleopStatus } from './Live'
import { useFloatingWindow } from './useFloatingWindow'

export type TeleopTierKey = 'slow' | 'normal' | 'fast' | 'turbo'

export const TELEOP_TIERS: Record<TeleopTierKey, { label: string; vx: number; wz: number }> = {
  slow: { label: '慢速', vx: 0.15, wz: 0.3 },
  normal: { label: '标准', vx: 0.25, wz: 0.45 },
  fast: { label: '中速', vx: 0.4, wz: 0.65 },
  turbo: { label: '高速', vx: 0.75, wz: 0.85 },
}

export const RUN_MODE_CAPS: Record<
  TeleopRunMode,
  {
    label: string
    short: string
    maxVx: number
    maxWz: number
    gait: 0 | 1 | 2
    speedLevel: -1 | 0 | 1
    apiHint: string
  }
> = {
  normal: {
    label: '常规模式',
    short: '常规',
    maxVx: 0.55,
    maxWz: 0.75,
    gait: 0,
    speedLevel: 0,
    apiHint: 'SwitchGait(1011,0) + SpeedLevel(1015,0)',
  },
  high_speed: {
    label: '高速运动模式',
    short: '高速运动',
    maxVx: 0.8,
    maxWz: 0.85,
    gait: 1,
    speedLevel: 1,
    apiHint: 'SwitchGait(1011,1) + SpeedLevel(1015,1) · 平地轮行高速',
  },
  terrain: {
    label: '地形模式',
    short: '地形模式',
    maxVx: 0.35,
    maxWz: 0.6,
    gait: 2,
    speedLevel: 0,
    apiHint: 'SwitchGait(1011,2) + SpeedLevel(1015,0) · 坡道/越障稳态',
  },
}

const KEY_SET = new Set([
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
])

const JOY_DEADZONE = 0.08
const JOY_RADIUS = 50

export function computeTeleopVelocity(
  keys: Set<string>,
  joy: { x: number; y: number },
  tierKey: TeleopTierKey,
  runMode: TeleopRunMode = 'normal',
): { vx: number; vy: number; wz: number; source: 'keyboard' | 'joystick' | 'idle' } {
  const tier = TELEOP_TIERS[tierKey]
  const cap = RUN_MODE_CAPS[runMode]
  const effVx = Math.min(tier.vx, cap.maxVx)
  const effWz = Math.min(tier.wz, cap.maxWz)
  const fwd =
    (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) -
    (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0)
  const turn =
    (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0) -
    (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0)
  const hasKey = fwd !== 0 || turn !== 0

  let jx = Number.isFinite(joy.x) ? joy.x : 0
  let jy = Number.isFinite(joy.y) ? joy.y : 0
  const mag = Math.hypot(jx, jy)
  if (mag > 1) {
    jx /= mag
    jy /= mag
  }
  if (Math.hypot(jx, jy) < JOY_DEADZONE) {
    jx = 0
    jy = 0
  }
  const hasJoy = jx !== 0 || jy !== 0

  if (hasKey) {
    return {
      vx: +(fwd * effVx).toFixed(3),
      vy: 0,
      wz: +(turn * effWz).toFixed(3),
      source: 'keyboard',
    }
  }
  if (hasJoy) {
    return {
      vx: +Math.max(-effVx, Math.min(effVx, jy * effVx)).toFixed(3),
      vy: 0,
      wz: +Math.max(-effWz, Math.min(effWz, -jx * effWz)).toFixed(3),
      source: 'joystick',
    }
  }
  return { vx: 0, vy: 0, wz: 0, source: 'idle' }
}

function isEditableTarget(el: EventTarget | null) {
  if (!(el instanceof HTMLElement)) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

export function TeleopPad({
  open,
  onClose,
  feed,
  halt,
  isDemo,
  msg,
}: {
  open: boolean
  onClose: () => void
  feed?: Feed
  halt: boolean
  isDemo?: boolean
  msg?: (text: string) => void
}) {
  const connected = Boolean(feed?.conn.connected && !feed.conn.offline)
  const [tier, setTier] = useState<TeleopTierKey>('normal')
  const [runMode, setRunMode] = useState<TeleopRunMode>('normal')
  const [gait, setGait] = useState<0 | 1 | 2>(1)
  const [speedLevel, setSpeedLevel] = useState<-1 | 0 | 1>(0)
  const [continuousGait, setContinuousGait] = useState(false)
  const [advOpen, setAdvOpen] = useState(false)
  const [advBusy, setAdvBusy] = useState(false)
  const [armed, setArmed] = useState(false)
  const [armBusy, setArmBusy] = useState(false)
  const [remote, setRemote] = useState<TeleopStatus>()
  const [localErr, setLocalErr] = useState('')
  const [activeKeys, setActiveKeys] = useState<string[]>([])
  const [joy, setJoy] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const { boxRef, rect, onDragStart, onResizeStart, reset } = useFloatingWindow({
    open,
    anchor: 'bottom-right',
    defaultWidth: 404,
    estimatedHeight: 440,
    minW: 320,
    maxW: 680,
    minH: 260,
    maxH: 860,
  })

  const keysRef = useRef(new Set<string>())
  const joyRef = useRef({ x: 0, y: 0 })
  const joyBaseRef = useRef<HTMLDivElement>(null)
  const joyDragRef = useRef<number | null>(null)
  const sendBusyRef = useRef(false)
  const prevNonZeroRef = useRef(false)
  const armedRef = useRef(false)
  armedRef.current = armed

  const keySet = useMemo(() => new Set(activeKeys), [activeKeys])
  const velocity = useMemo(
    () => computeTeleopVelocity(keySet, joy, tier, runMode),
    [keySet, joy, tier, runMode],
  )

  const syncRemote = useCallback((st: TeleopStatus) => {
    setRemote(st)
    if (typeof st.armed === 'boolean') setArmed(st.armed)
    if (st.runMode) setRunMode(st.runMode)
    if (st.gait === 0 || st.gait === 1 || st.gait === 2) setGait(st.gait)
    if (st.speedLevel === -1 || st.speedLevel === 0 || st.speedLevel === 1) {
      setSpeedLevel(st.speedLevel)
    }
    if (typeof st.continuousGait === 'boolean') setContinuousGait(st.continuousGait)
  }, [])

  const syncKeys = useCallback(() => {
    setActiveKeys(Array.from(keysRef.current))
  }, [])

  const clearInputs = useCallback(() => {
    keysRef.current.clear()
    joyRef.current = { x: 0, y: 0 }
    joyDragRef.current = null
    setActiveKeys([])
    setJoy({ x: 0, y: 0 })
  }, [])

  const sendStop = useCallback(() => {
    clearInputs()
    prevNonZeroRef.current = false
    if (feed && armedRef.current) {
      void feed.teleop({ action: 'stop' }).catch(() => {})
    }
  }, [clearInputs, feed])

  const doDisarm = useCallback(async () => {
    clearInputs()
    prevNonZeroRef.current = false
    setArmed(false)
    if (feed && connected) {
      try {
        const st = await feed.teleop({ action: 'disarm' })
        setRemote(st)
      } catch {
        // 忽略退出时的网络抖动
      }
    }
  }, [clearInputs, connected, feed])

  const ensureArmed = useCallback(async () => {
    if (!feed || !connected) return false
    if (armedRef.current) return true
    if (halt) {
      const m = '急停已触发，请先解除急停锁'
      setLocalErr(m)
      msg?.(m)
      return false
    }
    setArmBusy(true)
    setLocalErr('')
    try {
      const st = await feed.teleop({ action: 'arm', confirm: true, gait })
      syncRemote(st)
      const ok = Boolean(st.armed)
      setArmed(ok)
      if (!ok) {
        const m = st.error || st.reason || '机载手控守护进程未就绪'
        setLocalErr(m)
        msg?.('手控解锁失败：' + m)
      }
      return ok
    } catch (e) {
      setArmed(false)
      const m = e instanceof Error ? e.message : String(e)
      setLocalErr(m)
      msg?.('手控解锁失败：' + m)
      return false
    } finally {
      setArmBusy(false)
    }
  }, [connected, feed, gait, halt, msg, syncRemote])

  async function toggleArm() {
    if (!feed || !connected || armBusy) return
    if (halt) {
      msg?.('急停已触发，请先解除急停锁')
      return
    }
    setArmBusy(true)
    setLocalErr('')
    try {
      if (armed) {
        await doDisarm()
        msg?.('已锁定手动控制并发送停车指令')
      } else {
        const st = await feed.teleop({ action: 'arm', confirm: true, gait })
        syncRemote(st)
        setArmed(Boolean(st.armed))
        msg?.('已解锁实机手控（0.45s 心跳保护 · 按 Space 立即停车）')
      }
    } catch (e) {
      setArmed(false)
      const m = e instanceof Error ? e.message : String(e)
      setLocalErr(m)
      msg?.('手控解锁失败：' + m)
    } finally {
      setArmBusy(false)
    }
  }

  async function switchRunMode(next: TeleopRunMode) {
    if (advBusy) return
    const prof = RUN_MODE_CAPS[next]
    if (!connected) {
      setRunMode(next)
      setGait(prof.gait)
      setSpeedLevel(prof.speedLevel)
      if (next !== 'high_speed' && tier === 'turbo') setTier('fast')
      msg?.(`预演已切至「${prof.label}」（上限 ${prof.maxVx} m/s · 未连接实机）`)
      return
    }
    if (!feed) return
    setLocalErr('')
    if (!armedRef.current) {
      const ok = await ensureArmed()
      if (!ok) return
    }
    clearInputs()
    setAdvBusy(true)
    try {
      const st = await feed.teleop({ action: 'run_mode', mode: next })
      syncRemote(st)
      if (next !== 'high_speed' && tier === 'turbo') setTier('fast')
      msg?.(st.lastResult?.detail || `已切换至${prof.label}`)
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e)
      setLocalErr(m)
      msg?.(`${prof.label}切换失败：` + m)
      void feed.teleopStatus().then(syncRemote).catch(() => {})
    } finally {
      setAdvBusy(false)
    }
  }

  async function sendAdvanced(payload: {
    gait?: 0 | 1 | 2
    speedLevel?: -1 | 0 | 1
    continuousGait?: boolean
    posture?: TeleopPosture
    motionSwitcher?: 'check' | 'ai-w' | 'normal'
  }) {
    if (advBusy) return
    if (!connected) {
      if (payload.gait !== undefined) setGait(payload.gait)
      if (payload.speedLevel !== undefined) setSpeedLevel(payload.speedLevel)
      if (payload.continuousGait !== undefined) setContinuousGait(payload.continuousGait)
      msg?.('未连接实机：仅在前端预演切换参数')
      return
    }
    if (!feed) return
    setLocalErr('')
    if (!armedRef.current) {
      const ok = await ensureArmed()
      if (!ok) return
    }
    if (!payload.motionSwitcher || payload.motionSwitcher !== 'check') {
      clearInputs()
    }
    setAdvBusy(true)
    try {
      const st = await feed.teleop({ action: 'advanced', ...payload })
      syncRemote(st)
      msg?.(st.lastResult?.detail || '高级指令已执行')
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e)
      setLocalErr(m)
      msg?.('高级指令失败：' + m)
      void feed.teleopStatus().then(syncRemote).catch(() => {})
    } finally {
      setAdvBusy(false)
    }
  }

  // 打开面板且已连接实机时主动同步一次后端手控状态（包括已 armed 的会话）
  useEffect(() => {
    if (!open || !feed || !connected) return
    void feed
      .teleopStatus()
      .then((st) => syncRemote(st))
      .catch(() => {})
  }, [open, feed, connected, syncRemote])

  // 面板关闭、急停触发或实机断连时自动锁定与清零
  useEffect(() => {
    if (!open || halt || !connected) {
      clearInputs()
      if (armedRef.current) {
        void doDisarm()
      }
    }
  }, [open, halt, connected, clearInputs, doDisarm])

  // 键盘监听：同时支持 WASD、方向键和 Space 立即停车
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return
      if (e.code === 'Space') {
        e.preventDefault()
        sendStop()
        return
      }
      if (!KEY_SET.has(e.code)) return
      e.preventDefault()
      if (!keysRef.current.has(e.code)) {
        keysRef.current.add(e.code)
        syncKeys()
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (!KEY_SET.has(e.code)) return
      if (keysRef.current.delete(e.code)) {
        syncKeys()
      }
    }
    const onBlur = () => sendStop()
    const onVis = () => {
      if (document.hidden) sendStop()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [open, sendStop, syncKeys])

  // 实机 10 Hz 指令心跳发送；从非零回零立即发 stop
  useEffect(() => {
    if (!open || !armed || !feed || !connected || halt) return
    const id = setInterval(() => {
      const v = computeTeleopVelocity(keysRef.current, joyRef.current, tier, runMode)
      const nonZero = v.vx !== 0 || v.wz !== 0
      if (nonZero) {
        prevNonZeroRef.current = true
        if (sendBusyRef.current) return
        sendBusyRef.current = true
        void feed
          .teleop({ action: 'cmd', vx: v.vx, vy: 0, wz: v.wz, gait })
          .then((st) => {
            syncRemote(st)
          })
          .catch(() => {
            setArmed(false)
          })
          .finally(() => {
            sendBusyRef.current = false
          })
      } else if (prevNonZeroRef.current) {
        prevNonZeroRef.current = false
        void feed
          .teleop({ action: 'stop' })
          .then((st) => syncRemote(st))
          .catch(() => {})
      }
    }, 100)
    return () => clearInterval(id)
  }, [open, armed, feed, connected, halt, tier, gait, runMode, syncRemote])

  // 已解锁时定时轮询机载手控守护状态
  useEffect(() => {
    if (!open || !armed || !feed || !connected) return
    const id = setInterval(() => {
      void feed
        .teleopStatus()
        .then((st) => syncRemote(st))
        .catch(() => {})
    }, 500)
    return () => clearInterval(id)
  }, [open, armed, feed, connected, syncRemote])

  function updateJoyFromPointer(clientX: number, clientY: number) {
    const el = joyBaseRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const dx = clientX - (rect.left + rect.width / 2)
    const dy = rect.top + rect.height / 2 - clientY
    const nx = dx / JOY_RADIUS
    const ny = dy / JOY_RADIUS
    const len = Math.hypot(nx, ny)
    const capped = len > 1 ? { x: nx / len, y: ny / len } : { x: nx, y: ny }
    joyRef.current = capped
    setJoy(capped)
  }

  function pressVirtualKey(code: string, down: boolean) {
    if (down) keysRef.current.add(code)
    else keysRef.current.delete(code)
    syncKeys()
  }

  if (!open) return null

  const knobX = joy.x * JOY_RADIUS
  const knobY = -joy.y * JOY_RADIUS
  const visibleTiers: TeleopTierKey[] =
    runMode === 'high_speed' ? ['slow', 'normal', 'fast', 'turbo'] : ['slow', 'normal', 'fast']

  const vKey = (code: string, label: string) => {
    const active =
      keySet.has(code) ||
      (code === 'KeyW' && keySet.has('ArrowUp')) ||
      (code === 'KeyS' && keySet.has('ArrowDown')) ||
      (code === 'KeyA' && keySet.has('ArrowLeft')) ||
      (code === 'KeyD' && keySet.has('ArrowRight')) ||
      (code === 'ArrowUp' && keySet.has('KeyW')) ||
      (code === 'ArrowDown' && keySet.has('KeyS')) ||
      (code === 'ArrowLeft' && keySet.has('KeyA')) ||
      (code === 'ArrowRight' && keySet.has('KeyD'))
    return (
      <button
        type="button"
        className={'keyCap ' + (active ? 'on' : '')}
        aria-label={label}
        aria-pressed={active}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          pressVirtualKey(code, true)
        }}
        onPointerUp={() => pressVirtualKey(code, false)}
        onPointerCancel={() => pressVirtualKey(code, false)}
      >
        {label}
      </button>
    )
  }

  return (
    <section
      ref={boxRef}
      className="panel teleopDock"
      role="dialog"
      aria-label="手动控制面板"
      style={{
        left: rect.x,
        top: rect.y,
        width: rect.w,
        height: rect.h ?? undefined,
      }}
    >
      <div className="teleopHead" onPointerDown={onDragStart}>
        <GripHorizontal size={15} className="grip" />
        <Gamepad2 size={16} />
        <b>手动控制</b>
        <span className={'teleopState ' + (armed ? 'live' : '')}>
          {connected ? (armed ? '实机已解锁' : '实机已锁定') : isDemo ? '演示预演' : '未连接 · 输入预演'}
        </span>
        <button
          className="push icon"
          aria-label="重置手控窗口大小"
          title="恢复默认位置与大小"
          onClick={reset}
        >
          <RotateCcw size={13} />
        </button>
        <button className="icon" aria-label="关闭手动控制" onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      <div className="dockBody">
      <div className="teleopControls">
        <div className="joyWrap">
          <div
            ref={joyBaseRef}
            className="joyBase"
            aria-label="电子摇杆"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId)
              joyDragRef.current = e.pointerId
              updateJoyFromPointer(e.clientX, e.clientY)
            }}
            onPointerMove={(e) => {
              if (joyDragRef.current !== e.pointerId) return
              updateJoyFromPointer(e.clientX, e.clientY)
            }}
            onPointerUp={(e) => {
              if (joyDragRef.current !== e.pointerId) return
              joyDragRef.current = null
              joyRef.current = { x: 0, y: 0 }
              setJoy({ x: 0, y: 0 })
            }}
            onPointerCancel={() => {
              joyDragRef.current = null
              joyRef.current = { x: 0, y: 0 }
              setJoy({ x: 0, y: 0 })
            }}
          >
            <i className="joyAxisX" />
            <i className="joyAxisY" />
            <span className="joyLbl n">前</span>
            <span className="joyLbl s">后</span>
            <span className="joyLbl w">左</span>
            <span className="joyLbl e">右</span>
            <div
              className={'joyKnob ' + (velocity.source === 'joystick' ? 'on' : '')}
              style={{ transform: `translate(${knobX}px, ${knobY}px)` }}
            />
          </div>
          <small>拖拽摇杆 · 松手归零</small>
        </div>

        <div className="keyGroups">
          <div className="keyBlock">
            <small>WASD 键</small>
            <div className="keyGrid">
              <span />
              {vKey('KeyW', 'W')}
              <span />
              {vKey('KeyA', 'A')}
              {vKey('KeyS', 'S')}
              {vKey('KeyD', 'D')}
            </div>
          </div>
          <div className="keyBlock">
            <small>方向键</small>
            <div className="keyGrid">
              <span />
              {vKey('ArrowUp', '↑')}
              <span />
              {vKey('ArrowLeft', '←')}
              {vKey('ArrowDown', '↓')}
              {vKey('ArrowRight', '→')}
            </div>
          </div>
        </div>
      </div>

      <div className="teleopReadout mono">
        <div>
          <small>目标 Vx</small>
          <b>{velocity.vx.toFixed(2)} m/s</b>
        </div>
        <div>
          <small>目标 Wz</small>
          <b>{velocity.wz.toFixed(2)} rad/s</b>
        </div>
        <div>
          <small>输入源</small>
          <b>
            {velocity.source === 'keyboard'
              ? '键盘'
              : velocity.source === 'joystick'
                ? '摇杆'
                : '待机'}
          </b>
        </div>
        <div>
          <small>{armed ? '机载输出' : '底盘模式'}</small>
          <b>
            {armed
              ? `${(remote?.vx ?? 0).toFixed(2)} / ${(remote?.wz ?? 0).toFixed(2)}`
              : remote?.sportMode != null
                ? `M${remote.sportMode}`
                : '零输出'}
          </b>
        </div>
      </div>

      <div className="teleopBar">
        <div className="miniSeg" role="group" aria-label="速度档位">
          {visibleTiers.map((k) => (
            <button
              key={k}
              className={tier === k ? 'active' : ''}
              onClick={() => setTier(k)}
              title={`上限 ${Math.min(TELEOP_TIERS[k].vx, RUN_MODE_CAPS[runMode].maxVx)} m/s · ${Math.min(TELEOP_TIERS[k].wz, RUN_MODE_CAPS[runMode].maxWz)} rad/s`}
            >
              {TELEOP_TIERS[k].label}
            </button>
          ))}
        </div>
        <button
          className={'subtle teleopBtn ' + (advOpen ? 'active' : '')}
          aria-expanded={advOpen}
          onClick={() => setAdvOpen((v) => !v)}
        >
          <SlidersHorizontal size={13} />
          高级功能
          <span className="advBadge">{RUN_MODE_CAPS[runMode].short}</span>
          {advOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </button>
      </div>

      {advOpen && (
        <div className="teleopAdv" aria-label="高级功能控制区">
          {connected && !armed && (
            <div className="advNotice">
              <span>机载运控待激活：直接点击下方模式将自动解锁（零位移）</span>
              <button
                type="button"
                className="primary"
                disabled={armBusy || halt}
                onClick={() => void ensureArmed()}
              >
                {armBusy ? '解锁中…' : '立即解锁'}
              </button>
            </div>
          )}
          <div className="advModes" role="group" aria-label="运行模式">
            <button
              className={runMode === 'high_speed' ? 'primary' : ''}
              aria-pressed={runMode === 'high_speed'}
              disabled={advBusy || armBusy}
              onClick={() => void switchRunMode('high_speed')}
            >
              <Zap size={13} />
              高速运动模式
            </button>
            <button
              className={runMode === 'terrain' ? 'primary' : ''}
              aria-pressed={runMode === 'terrain'}
              disabled={advBusy || armBusy}
              onClick={() => void switchRunMode('terrain')}
            >
              <Mountain size={13} />
              地形模式
            </button>
            <button
              className={runMode === 'normal' ? 'primary' : ''}
              aria-pressed={runMode === 'normal'}
              disabled={advBusy || armBusy}
              onClick={() => void switchRunMode('normal')}
            >
              常规模式
            </button>
          </div>
          <small className="mono advHint">{RUN_MODE_CAPS[runMode].apiHint}</small>

          <div className="advRow">
            <small>步态 1011</small>
            <div className="miniSeg">
              {([0, 1, 2] as const).map((g) => (
                <button
                  key={g}
                  className={gait === g ? 'active' : ''}
                  disabled={advBusy || armBusy}
                  onClick={() => void sendAdvanced({ gait: g })}
                >
                  {g === 0 ? '常规(0)' : g === 1 ? '轮行(1)' : '地形(2)'}
                </button>
              ))}
            </div>
          </div>

          <div className="advRow">
            <small>速度档 1015</small>
            <div className="miniSeg">
              {([-1, 0, 1] as const).map((lv) => (
                <button
                  key={lv}
                  className={speedLevel === lv ? 'active' : ''}
                  disabled={advBusy || armBusy}
                  title={lv === -1 ? '部分 Go2-W ai-w 固件或步态不支持 -1 档，可改用上方慢速档' : undefined}
                  onClick={() => void sendAdvanced({ speedLevel: lv })}
                >
                  {lv === -1 ? '低(-1)' : lv === 0 ? '标准(0)' : '高(1)'}
                </button>
              ))}
            </div>
          </div>

          <div className="advRow">
            <label className="advCheck">
              <input
                type="checkbox"
                checked={continuousGait}
                disabled={advBusy || armBusy}
                onChange={(e) => void sendAdvanced({ continuousGait: e.target.checked })}
              />
              持续踏步 ContinuousGait(1019) <span className="muted">(部分固件未实现)</span>
            </label>
          </div>

          <div className="advRow wrap">
            <small>快捷姿态</small>
            <div className="advBtnRow">
              {(
                [
                  ['balance_stand', '平衡站立'],
                  ['stand_up', '站立'],
                  ['stand_down', '趴下'],
                  ['recovery_stand', '恢复站立'],
                ] as const
              ).map(([pKey, label]) => (
                <button
                  key={pKey}
                  disabled={advBusy || armBusy}
                  onClick={() => void sendAdvanced({ posture: pKey })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="advRow wrap">
            <small>运控服务</small>
            <div className="advBtnRow">
              <button disabled={advBusy || armBusy} onClick={() => void sendAdvanced({ motionSwitcher: 'check' })}>
                查模式(1001)
              </button>
              <button disabled={advBusy || armBusy} onClick={() => void sendAdvanced({ motionSwitcher: 'ai-w' })}>
                ai-w
              </button>
              <button disabled={advBusy || armBusy} onClick={() => void sendAdvanced({ motionSwitcher: 'normal' })}>
                normal
              </button>
            </div>
          </div>

          <div className="advReceipt mono">
            <div>
              实测状态：gait_type=<b>{remote?.gaitType ?? '—'}</b> · mode=
              <b>{remote?.sportMode ?? '—'}</b> · 运控=
              <b>{remote?.motionName || '—'}</b>
            </div>
            {remote?.lastResult && (
              <div className={remote.lastResult.ok ? 'good' : 'bad'}>
                回执：{remote.lastResult.detail}
              </div>
            )}
            {localErr && localErr !== remote?.lastResult?.detail && (
              <div className="bad">错误：{localErr}</div>
            )}
          </div>
        </div>
      )}
      </div>

      <div className="teleopFoot">
        {connected ? (
          <button
            className={armed ? '' : 'primary'}
            disabled={armBusy || halt}
            onClick={() => void toggleArm()}
          >
            {armed ? <Lock size={14} /> : <Unlock size={14} />}
            {armBusy ? '处理中…' : armed ? '锁定手控' : '解锁实机手控'}
          </button>
        ) : (
          <small>未连接实机：仅预演输入与速度上限</small>
        )}
        <button className="danger push" onClick={sendStop}>
          <OctagonX size={14} />
          立即停止 (Space)
        </button>
      </div>

      <div className="dockResize w" onPointerDown={onResizeStart('w')} aria-hidden="true" />
      <div className="dockResize e" onPointerDown={onResizeStart('e')} aria-hidden="true" />
      <div className="dockResize s" onPointerDown={onResizeStart('s')} aria-hidden="true" />
      <div
        className="dockResize se"
        data-resize="se"
        role="separator"
        aria-label="调整手控窗口大小"
        title="拖拽调整窗口大小"
        onPointerDown={onResizeStart('se')}
      />
    </section>
  )
}
