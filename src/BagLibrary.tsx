import { useEffect, useId, useRef, useState } from 'react'
import { CircleAlert, Copy, Database, FileBox, FolderCode, RefreshCw, Search, X } from 'lucide-react'

export type Bag = {
  id: string
  name: string
  path: string
  status: 'ready' | 'recording' | 'incomplete'
  files: string[]
  size: number
  messages: number | null
  duration: number | null
  topicCount: number | null
  topics: { name: string; type: string; messages: number }[]
  modified: number
  clockValid: boolean
  profile: string
}

export type Listing = { root: string; items: Bag[] }
const status = { ready: '已保存', recording: '录制中', incomplete: '未完成' }
const number = (value: number | null) => value?.toLocaleString('zh-CN') ?? '—'
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export function bytes(value: number) {
  const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, value)) / 10))
  return (value / 1024 ** unit).toFixed(unit ? 2 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]
}

export function duration(seconds: number | null) {
  if (seconds === null) return '—'
  if (seconds < 60) return seconds.toFixed(2) + ' 秒'
  const time = Math.floor(seconds)
  return [Math.floor(time / 3600), Math.floor(time / 60) % 60, time % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
}

async function post<T>(url: string, body: object, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  const data = await response.json().catch(() => null)
  if (response.ok && !data) throw Error('服务未返回有效的录包信息')
  if (!response.ok || !data?.ok) {
    throw Error(data?.error || data?.message || '请求失败，HTTP ' + response.status)
  }
  return data
}

function Badge({ bag }: { bag: Bag }) {
  return (
    <span className="bagBadge" data-state={bag.status}>
      {status[bag.status]}
    </span>
  )
}

function BagInfo({ bag }: { bag: Bag }) {
  const path = useRef<HTMLInputElement>(null)
  const [hint, setHint] = useState('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(bag.path)
      setHint('已复制机载路径')
    } catch {
      path.current?.focus()
      path.current?.select()
      setHint('路径已选中，请按 Ctrl+C 或 ⌘C 复制')
    }
  }

  return (
    <>
      <div className="bagName">
        <h3 className="mono">{bag.name}</h3>
        <Badge bag={bag} />
      </div>
      <div className="bagMeta">
        <span>
          {bag.clockValid
            ? '修改于 ' + new Date(bag.modified * 1000).toLocaleString('zh-CN', { hour12: false })
            : '机载时钟未校准'}
        </span>
        {bag.profile && <span>录制配置　{bag.profile}</span>}
      </div>
      <div className="bagStats">
        <span>
          大小<strong>{bytes(bag.size)}</strong>
        </span>
        <span>
          录制时长<strong>{duration(bag.duration)}</strong>
        </span>
        <span>
          话题数<strong>{number(bag.topicCount)}</strong>
        </span>
        <span>
          消息总数<strong>{number(bag.messages)}</strong>
        </span>
      </div>
      <div className="bagPath">
        <input
          ref={path}
          className="mono"
          readOnly
          aria-label="机载录包路径"
          value={bag.path}
          title={bag.path}
          onFocus={(e) => e.currentTarget.select()}
        />
        <button type="button" onClick={copy}>
          <Copy />
          复制路径
        </button>
      </div>
      <div role="status" className="bagCopyHint">
        {hint}
      </div>
      {bag.status !== 'ready' && (
        <div className="bagNotice">
          <CircleAlert />
          {bag.status === 'recording'
            ? '数据仍在写入。停止并保存后，请刷新查看完整统计。'
            : '录包未完成，分片或元数据可能缺失。请检查机载目录。'}
        </div>
      )}
      <details className="bagFiles" open={bag.files.length <= 3}>
        <summary>数据分片 · {bag.files.length}</summary>
        {bag.files.length ? (
          bag.files.map((f) => (
            <div className="mono" key={f}>
              <FileBox />
              {f}
            </div>
          ))
        ) : (
          <p>尚未发现 .db3 分片</p>
        )}
      </details>
      <h3 className="bagSection">话题明细</h3>
      {bag.topics.length ? (
        <table className="bagTopics" aria-label="录包话题明细">
          <thead>
            <tr>
              <th scope="col">话题 / 消息类型</th>
              <th scope="col">消息数</th>
            </tr>
          </thead>
          <tbody>
            {bag.topics.map((t) => (
              <tr key={t.name + ':' + t.type}>
                <td className="mono">
                  {t.name}
                  <small>{t.type}</small>
                </td>
                <td>{number(t.messages)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>暂无可读取的话题统计</p>
      )}
    </>
  )
}

export function BagLibrary({
  onClose,
  preferredSession,
  onReplay,
}: {
  onClose: () => void
  preferredSession?: string
  onReplay: (id: string) => void
}) {
  const title = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const selectedRow = useRef<HTMLButtonElement>(null)
  const opener = useRef<AbortController>()
  const [listing, setListing] = useState<Listing>()
  const [selected, select] = useState('')
  const [query, search] = useState('')
  const [revision, refresh] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [opening, setOpening] = useState(false)
  const [notice, setNotice] = useState<{ text: string; failed?: boolean }>()

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => {
      opener.current?.abort()
      element.close()
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30000)
    let active = true
    setLoading(true)
    setError('')
    post<Listing>('/api/bags/list', {}, controller.signal)
      .then((data) => {
        if (!active) return
        // Keep the robot's active-first order, including when its clock resets.
        setListing(data)
        select(
          (id) =>
            data.items.find((b) => b.id === id)?.id ??
            data.items.find((b) => b.name === preferredSession)?.id ??
            data.items[0]?.id ??
            '',
        )
      })
      .catch((e) => {
        if (active)
          setError(controller.signal.aborted ? '读取机载目录超时，请检查连接后重试' : message(e))
      })
      .finally(() => {
        clearTimeout(timer)
        if (active) setLoading(false)
      })
    return () => {
      active = false
      clearTimeout(timer)
      controller.abort()
    }
  }, [revision, preferredSession])

  async function openFolder(bag?: Bag) {
    if (opener.current) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30000)
    opener.current = controller
    setOpening(true)
    setNotice(undefined)
    try {
      const result = await post<{ message?: string }>(
        '/api/vscode/open',
        { scope: 'bag', id: bag?.id ?? '' },
        controller.signal,
      )
      setNotice({ text: result.message || '已请求 VS Code 打开 ' + (bag?.name ?? '录包根目录') })
    } catch (e) {
      setNotice({
        text: controller.signal.aborted ? '打开目录超时，请检查 VS Code 连接' : message(e),
        failed: true,
      })
    } finally {
      clearTimeout(timer)
      opener.current = undefined
      setOpening(false)
    }
  }

  const match = query.trim().toLowerCase()
  const rows =
    listing?.items.filter((b) =>
      [b.name, b.profile, ...b.topics.map((t) => t.name)].some((text) =>
        text.toLowerCase().includes(match),
      ),
    ) ?? []
  const current = rows.find((b) => b.id === selected) ?? rows[0]
  useEffect(() => {
    selectedRow.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [current?.id])
  return (
    <dialog
      ref={dialog}
      className="bagLibrary"
      aria-labelledby={title}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onKeyDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        if (e.target !== e.currentTarget) return
        const r = e.currentTarget.getBoundingClientRect()
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
          onClose()
      }}
    >
      <div className="bagTop">
        <Database />
        <h2 id={title}>机载同步录包</h2>
        {listing && <small>共 {listing.items.length} 个</small>}
        <button
          className="push"
          type="button"
          disabled={loading}
          onClick={() => {
            setNotice(undefined)
            refresh((r) => r + 1)
          }}
        >
          <RefreshCw className={loading ? 'bagSpin' : ''} />
          {loading ? '刷新中' : '刷新'}
        </button>
        <button
          type="button"
          className="icon"
          aria-label="关闭录包库"
          title="关闭（Esc）"
          onClick={onClose}
        >
          <X />
        </button>
      </div>
      {error && (
        <div className="bagAlert" role="alert">
          <CircleAlert />
          {listing ? '刷新失败，仍显示上次结果。' : '无法读取机载录包。'}
          {error}
        </div>
      )}
      {listing?.items.length ? (
        <div className="bagMain" aria-busy={loading}>
          <div className="bagSidebar">
            <label className="bagSearch">
              <Search />
              <input
                type="search"
                aria-label="搜索会话、配置或话题"
                placeholder="搜索会话、配置或话题"
                value={query}
                onChange={(e) => search(e.target.value)}
              />
            </label>
            <div
              className="bagList"
              role="group"
              aria-label="录包列表"
              onKeyDown={(e) => {
                const row = e.target as HTMLButtonElement
                const target =
                  e.key === 'Home'
                    ? e.currentTarget.firstElementChild
                    : e.key === 'End'
                      ? e.currentTarget.lastElementChild
                      : e.key === 'ArrowDown' || e.key === 'ArrowRight'
                        ? row.nextElementSibling
                        : e.key === 'ArrowUp' || e.key === 'ArrowLeft'
                          ? row.previousElementSibling
                          : null
                if (target instanceof HTMLButtonElement) {
                  e.preventDefault()
                  target.focus()
                  target.click()
                }
              }}
            >
              {rows.map((bag) => (
                <button
                  type="button"
                  className="bagRow"
                  key={bag.id}
                  ref={bag.id === current?.id ? selectedRow : undefined}
                  tabIndex={bag.id === current?.id ? 0 : -1}
                  aria-pressed={bag.id === current?.id}
                  onClick={() => {
                    select(bag.id)
                    setNotice(undefined)
                  }}
                >
                  <strong className="mono">{bag.name}</strong>
                  <span>
                    <Badge bag={bag} />
                    {bytes(bag.size)}
                    <small>{duration(bag.duration)}</small>
                  </span>
                </button>
              ))}
            </div>
          </div>
          {current ? (
            <div
              key={current.id}
              className="bagDetails"
              tabIndex={0}
              role="region"
              aria-label="录包详情"
            >
              <div className="bagActions">
                <button
                  type="button"
                  className="primary"
                  disabled={
                    loading || current.status !== 'ready' || !current.duration || !current.messages
                  }
                  onClick={() => onReplay(current.id)}
                >
                  同步回放
                </button>
                <button type="button" disabled={opening} onClick={() => void openFolder(current)}>
                  <FolderCode />用 VS Code 打开录包
                </button>
              </div>
              <BagInfo bag={current} />
            </div>
          ) : (
            <div className="bagBlank" role="status">
              未找到匹配的录包
              <button type="button" onClick={() => search('')}>
                清除搜索
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="bagBlank" role="status">
          <Database />
          {loading ? '正在读取机载录包…' : error ? '请检查机器狗连接，然后刷新。' : '机载目录中暂无录包'}
        </div>
      )}
      {notice && (
        <div className={notice.failed ? 'bagAlert' : 'bagResponse'} role="status">
          {notice.text}
        </div>
      )}
      {listing && (
        <div className="bagRoot">
          <span className="mono" title={listing.root}>
            {listing.root}
          </span>
          <button type="button" disabled={opening} onClick={() => void openFolder()}>
            <FolderCode />用 VS Code 打开根目录
          </button>
        </div>
      )}
    </dialog>
  )
}
