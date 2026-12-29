import { useEffect, useRef, useState } from 'react'
import type { Snapshot } from './ExplorePreview'
import type { Feed } from './Live'

export type HumbleJob = {
  running: boolean
  phase: string
  preview?: Snapshot
  kind: 'explore' | 'start' | 'test' | ''
  verified: boolean
  blockers: string[]
  lio: boolean
  clockWarning: boolean
  directory: string
}

export type HumbleAction =
  | 'status'
  | 'test'
  | 'explore'
  | 'start'
  | 'stop'
  | 'plan'
  | 'navigate'
  | 'cancel'
  | 'estop'

export function useHumbleJob(feed: Feed) {
  const [job, setJob] = useState<HumbleJob>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const seq = useRef(0)
  const host = feed.conn.host
  const ready = feed.conn.connected

  async function runAction(
    action: HumbleAction,
    opts?: {
      pose?: number[]
      goal?: [number, number, number | null]
      enableMotion?: boolean
      confirmMotion?: boolean
      quiet?: boolean
    },
  ): Promise<HumbleJob | undefined> {
    if (!ready) return undefined
    const quiet = !!opts?.quiet
    const id = ++seq.current
    if (!quiet) setBusy(true)
    try {
      let body: Record<string, unknown> | undefined
      if (action === 'status') {
        body = undefined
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
        if (action === 'status' || action === 'test' || action === 'explore' || action === 'start' || action === 'stop') {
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
    if (!ready || !job?.running || busy) return
    const timer = setTimeout(
      () => void runAction('status', { quiet: true }),
      job.kind === 'explore' ? 15000 : 5000,
    )
    return () => clearTimeout(timer)
  }, [job, busy, ready])

  return { job, error, busy, ready, runAction }
}
