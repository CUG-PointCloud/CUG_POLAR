import type { Selection } from './MissionPlan'
import { useEffect, useRef, useState } from 'react'
import type { Snapshot } from './ExplorePreview'
import type { Feed } from './Live'

export type HumbleJob = {
  running: boolean
  phase: string
  preview?: Snapshot
  selection?: Selection
  planVersion?: number
  kind: 'mapping' | 'patrol' | 'explore' | 'start' | 'test' | ''
  verified: boolean
  blockers: string[]
  priorSource?: { name: string; floor: number }
  lio: boolean
  clockWarning: boolean
  directory: string
}

export type HumbleAction =
  | 'mission'
  | 'status'
  | 'test'
  | 'explore'
  | 'start'
  | 'stop'
  | 'plan'
  | 'navigate'
  | 'cancel'
  | 'estop'

export function useHumbleJob(feed?: Feed) {
  const [job, setJob] = useState<HumbleJob>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const seq = useRef(0)
  const host = feed?.conn.host
  const ready = !!feed?.conn.connected && !feed.conn.offline

  async function runAction(
    action: HumbleAction,
    opts?: {
      selection?: Selection
      pose?: number[]
      goal?: [number, number, number | null]
      enableMotion?: boolean
      confirmMotion?: boolean
      quiet?: boolean
    },
  ): Promise<HumbleJob | undefined> {
    if (!feed || !ready) return undefined
    const quiet = !!opts?.quiet
    const id = ++seq.current
    if (!quiet) setBusy(true)
    try {
      let body: Record<string, unknown> | undefined
      if (action === 'status') {
        body = undefined
      } else if (action === 'mission') {
        body = { action, ...opts?.selection, pose: opts?.pose }
      } else if (action === 'start') {
        body = { action, pose: opts?.pose }
      } else if (action === 'plan' || action === 'navigate') {
        body = { action, goal: opts?.goal }
        if (action === 'navigate') {
          body.enableMotion = !!opts?.enableMotion
          if (opts?.enableMotion) body.confirmMotion = !!opts?.confirmMotion
        }
      } else {
        body = { action }
      }
      const data = await feed.api<HumbleJob>('/api/humble', body)
      if (id === seq.current) {
        if (
          action === 'mission' ||
          action === 'status' ||
          action === 'test' ||
          action === 'explore' ||
          action === 'start' ||
          action === 'stop'
        ) {
          setJob(data)
        }
        setError('')
        if (action !== 'status' && action !== 'plan' && action !== 'navigate' && action !== 'cancel') {
          void feed.refreshAlgorithms()
        }
      }
      return data
    } catch (e) {
      const msg = e instanceof Error ? e.message : '检查机载环境失败'
      if (id === seq.current) {
        setError(msg)
        if (action === 'status' && !quiet) setJob(undefined)
      }
      if (!quiet) throw e
      return undefined
    } finally {
      if (id === seq.current && !quiet) setBusy(false)
    }
  }

  useEffect(() => {
    setJob(undefined)
    setError('')
    setBusy(false)
    if (ready) void runAction('status', { quiet: true })
    return () => {
      seq.current++
    }
  }, [ready, host])

  useEffect(() => {
    if (!ready || busy) return
    const timer = setInterval(
      () => void runAction('status', { quiet: true }),
      job?.running ? (job.phase === '正在启动' ? 1800 : 6000) : 12000,
    )
    return () => clearInterval(timer)
  }, [job, busy, ready, host])

  return { job, error, busy, ready, runAction }
}
