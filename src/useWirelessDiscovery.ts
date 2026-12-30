import { useEffect, useState } from 'react'
import type { DiscoverResult, Feed } from './Live'

// Wait for /api/connection before sending any requests, including on the offline workbench.
export function useWirelessDiscovery(feed: Feed | undefined, busy: boolean) {
  const enabled = feed?.conn.offline === false && !feed.conn.connected && !feed.conn.connecting && !busy
  const [result, setResult] = useState<DiscoverResult>()
  const [attempt, setAttempt] = useState(0)
  const [searching, setSearching] = useState(false)

  useEffect(() => {
    if (!feed || !enabled) {
      setResult(undefined)
      setSearching(false)
      return
    }
    const controller = new AbortController()
    let timer: number
    let running = false
    const search = async () => {
      if (running || document.hidden || controller.signal.aborted) return
      window.clearTimeout(timer)
      running = true
      setSearching(true)
      let next: DiscoverResult
      try {
        next = await feed.discover(controller.signal)
      } catch {
        next = { wireless: [], message: '无线查找暂时不可用，请检查工作台服务。' }
      }
      if (controller.signal.aborted) return
      running = false
      setResult(next)
      setSearching(false)
      timer = window.setTimeout(search, next.wireless.length ? 15000 : 2500)
    }
    const wake = () => {
      if (document.hidden) setResult(undefined)
      else void search()
    }
    void search()
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('online', wake)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('online', wake)
    }
  }, [enabled, feed, attempt])

  const device = enabled ? result?.wireless[0] : undefined
  const message = device
    ? `CUG · ${device.host}:${device.port}${device.verified ? ' · 主机公钥已匹配' : ' · 连接时核验身份'}`
    : result?.message ||
      (result ? '暂未找到机器狗，请确认两端都已连接 CUG。' : '正在通过 CUG 查找机器狗…')
  return {
    device,
    searching,
    message: device && result?.hasCugKey === false ? message + ' · 缺少本机 SSH 密钥' : message,
    retry: () => {
      setResult(undefined)
      setAttempt((n) => n + 1)
    },
  }
}
