import { useState, useRef, useEffect } from 'react'
import { RefreshCw, Download, Pencil, FolderOpen, Route, LocateFixed } from 'lucide-react'
import { download } from './core'
import type { Feed } from './Live'
import { bytesToBase64 } from './Patrol'
import type { Prior } from './patrolGrid'
import { projectCloud } from './patrolMapImport'
import { inspectCloud, type CloudData } from './mapCloud'
import { CloudViewport } from './CloudViewport'

type Entry = {
  id: string
  name: string
  algorithm: string
  size: number
  folder: string
  latest?: boolean
  file?: File
}
type Listing = { items: Entry[] }
type Loaded = { id: string; cloud?: CloudData; buffer?: ArrayBuffer; error?: string }
const readable = (e: unknown) => (e instanceof Error ? e.message : String(e))
const format = (n: number) =>
  n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : (n / 1024).toFixed(1) + ' KB'
const itemLabel = (e: Entry) => e.folder.split('/').pop() + ' / ' + e.name

function useCloud(item?: Entry) {
  const [loaded, set] = useState<Loaded>()
  const id = item?.id
  useEffect(() => {
    set(undefined)
    if (!item) return
    const controller = new AbortController()
    async function read(entry: Entry) {
      let buffer: ArrayBuffer | undefined
      try {
        if (entry.size > 128 * 1024 * 1024) throw Error('文件超过 128 MB')
        if (entry.file) buffer = await entry.file.arrayBuffer()
        else {
          const result = await fetch('/api/maps/read', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: entry.id }),
            signal: controller.signal,
          })
          if (!result.ok) throw Error((await result.json()).error || '传输失败')
          buffer = await result.arrayBuffer()
        }
        if (buffer.byteLength !== entry.size) {
          buffer = undefined
          throw Error('传输字节数不符，请刷新重试')
        }
        if (!controller.signal.aborted)
          set({ id: entry.id, buffer, cloud: inspectCloud(buffer, entry.name) })
      } catch (e) {
        if (!controller.signal.aborted) set({ id: entry.id, buffer, error: readable(e) })
      }
    }
    void read(item)
    return () => controller.abort()
  }, [id])
  return loaded?.id === id ? loaded : undefined
}

function Stats({ entry, data, tag }: { entry: Entry; data?: Loaded; tag: string }) {
  const c = data?.cloud
  return (
    <div className="mapFacts">
      <b title={entry.folder + '/' + entry.name}>
        {tag}　{entry.algorithm} · {entry.name}
      </b>
      {c ? (
        <>
          <strong>
            {(c.pts.length / 3).toLocaleString('en-US')} {c.bt ? '占据体素' : '点'}　·　
            {format(entry.size)}
          </strong>
          <span>XY 跨度　{c.span[0].toFixed(2)} × {c.span[1].toFixed(2)} m</span>
          <span className="cloudHeights">局部高程 Z　{c.minZ.toFixed(2)} 至 {c.maxZ.toFixed(2)} m　·　高差 {c.span[2].toFixed(2)} m</span>
        </>
      ) : (
        <span>{data?.error || '正在读取地图…'}</span>
      )}
    </div>
  )
}

function GridPreview({ map }: { map: Prior }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current!
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const frame = ctx.createImageData(map.width, map.height)
    const colors: Record<number, number[]> = {
      0: [255, 152, 82, 255],
      205: [23, 42, 60, 255],
      254: [203, 243, 242, 255],
    }
    for (let i = 0; i < map.grid.length; i++) frame.data.set(colors[map.grid[i]], 4 * i)
    ctx.putImageData(frame, 0, 0)
  }, [map])
  return (
    <div className="mapGridPreview">
      <canvas ref={ref} width={map.width} height={map.height} aria-label="二维投影预览" />
      <div>
        浅色 · 估算地面　橙色 · 障碍　深色 · 未知　{map.width} × {map.height} 格
      </div>
    </div>
  )
}

export function MapLibrary({
  feed,
  locked,
  patrol,
  prior,
}: {
  feed?: Feed
  locked: boolean
  patrol: (p: Prior) => void
  prior: (name: string) => void
}) {
  const online = !!feed?.conn.connected && !feed.conn.offline
  const ready = online && !!feed?.conn.mapLibrary
  const [remote, setRemote] = useState<Entry[]>([]),
    [local, setLocal] = useState<Entry[]>([])
  const [selected, select] = useState(''),
    [other, compare] = useState('')
  const [query, search] = useState(''),
    [editing, edit] = useState<string>()
  const [busy, work] = useState(''),
    [error, fail] = useState(''),
    [syncError, syncFail] = useState('')
  const [syncing, sync] = useState(false),
    [floor, height] = useState('')
  const seq = useRef(0),
    input = useRef<HTMLInputElement>(null)
  const all = [...local, ...remote]
  const a = all.find((e) => e.id === selected) ?? all[0]
  const b = all.find((e) => e.id === other && e.id !== a?.id)
  const first = useCloud(a),
    second = useCloud(b)
  const cloud = first?.cloud
  const z = Number(floor)
  const [preview, showPreview] = useState<Prior>()
  useEffect(() => {
    showPreview(undefined)
    fail('')
  }, [floor, cloud, b?.id])
  function project() {
    if (!cloud || cloud.bt || !a) throw Error('请选择 PCD 地图')
    if (!floor.trim() || !Number.isFinite(z) || z < cloud.minZ - 0.14 || z > cloud.maxZ)
      throw Error('请在点云 Z 范围内指定地面高度')
    return projectCloud(cloud, a.name, z).prior
  }
  async function refresh() {
    if (!ready || !feed || busy || syncing) return
    const n = ++seq.current
    sync(true)
    try {
      const list = await feed.api<Listing>('/api/maps/list', {})
      if (n === seq.current) {
        setRemote(list.items)
        syncFail('')
      }
    } catch (e) {
      if (n === seq.current) syncFail(readable(e))
    } finally {
      if (n === seq.current) sync(false)
    }
  }
  useEffect(() => {
    if (!ready) return
    void refresh()
    return () => {
      seq.current++
    }
  }, [ready])
  useEffect(() => {
    if (!ready || busy || syncing || editing !== undefined) return
    const id = setInterval(() => {
      if (!document.hidden) void refresh()
    }, 20000)
    return () => clearInterval(id)
  }, [ready, syncing, busy, editing])
  useEffect(() => {
    edit(undefined)
    fail('')
    if (a) select(a.id)
    if (a?.id === other) compare('')
  }, [a?.id])
  useEffect(() => height(cloud ? String(cloud.floor) : ''), [cloud])
  const entries = all.filter((e) =>
    [e.algorithm, e.name, e.folder].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
  )
  function open(files: File[]) {
    const list = files
      .filter((f) => /\.(pcd|bt)$/i.test(f.name))
      .map((file) => ({
        id: 'file-' + crypto.randomUUID(),
        name: file.name,
        size: file.size,
        folder: '本机',
        file,
        algorithm: /\.bt$/i.test(file.name)
          ? 'OctoMap'
          : /lio[_-]sam/i.test(file.name)
            ? 'LIO-SAM'
            : /fast_?lio/i.test(file.name)
              ? 'FAST-LIO'
              : '本机点云',
      }))
    if (!list.length) return fail('请打开 PCD 或 BT 文件')
    setLocal([...list, ...local])
    search('')
    select(list[0].id)
    compare(list[1]?.id || '')
  }
  async function act(action: 'rename' | 'patrol' | 'prior') {
    if (!a || busy || locked) return
    const n = ++seq.current
    sync(false)
    fail('')
    work(
      action === 'rename'
        ? '正在重命名…'
        : action === 'prior'
          ? '正在备份并写入机载先验地图…'
          : '正在生成巡检地图…',
    )
    try {
      if (action === 'rename') {
        if (!ready || !feed || a.file) return
        const result = await feed.api<Listing & { id: string }>('/api/maps/rename', {
          id: a.id,
          name: editing?.trim(),
        })
        if (seq.current === n) {
          setRemote(result.items)
          select(result.id)
          search('')
          edit(undefined)
        }
        return
      }
      if (!cloud || cloud.bt || locked) return
      const map = preview ?? project()
      if (!map.grid.includes(254) || !map.grid.includes(0))
        throw Error('未检测到有效地面或障碍物，请调整地面高度')
      if (action === 'patrol') {
        patrol(map)
        return
      }
      if (!ready || !feed || a.file) return
      await feed.api('/api/maps/prior', {
        id: a.id,
        floor: z,
        width: map.width,
        height: map.height,
        ox: map.ox,
        oy: map.oy,
        cells: bytesToBase64(map.grid),
      })
      if (seq.current === n) prior(a.name)
    } catch (e) {
      fail(readable(e))
    } finally {
      work('')
    }
  }
  return (
    <div className="mapLibrary">
      <section className="panel mapShelf">
        <div className="mapTools">
          <h2>地图列表 · {all.length}</h2>
          <button className="push" disabled={!!busy} onClick={() => input.current?.click()}>
            <FolderOpen />
            本机打开
          </button>
          <input
            ref={input}
            type="file"
            hidden
            multiple
            accept=".pcd,.bt"
            onChange={(e) => {
              open(Array.from(e.target.files || []))
              e.target.value = ''
            }}
          />
          <button
            disabled={!ready || !!busy || syncing}
            aria-label="刷新地图"
            title="刷新地图"
            onClick={() => void refresh()}
          >
            <RefreshCw />
          </button>
        </div>
        <input
          type="search"
          placeholder="搜索名称、算法或目录"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <div className="mapSync">
          {syncError ||
            (!online
              ? '连接机器狗后自动读取地图'
              : !ready
                ? '请先关闭旧工作台终端，重新打开工作台'
                : syncing
                  ? '正在读取机载目录…'
                  : '机载 ' + remote.length + ' 张 · 每 20 秒刷新')}
          {local.length ? '　本机 ' + local.length + ' 张' : ''}
        </div>
        <div className="mapItems">
          {entries.map((entry) => (
            <button
              key={entry.id}
              title={entry.folder + '/' + entry.name}
              aria-pressed={a?.id === entry.id}
              disabled={!!busy}
              onClick={() => select(entry.id)}
            >
              <span>
                <strong>{entry.algorithm}</strong>
                {entry.latest ? ' · 最近保存' : ''}
                <small>{format(entry.size)}</small>
              </span>
              <b>{entry.name}</b>
              <span>{entry.folder}</span>
            </button>
          ))}
          {!entries.length && (
            <div className="mapBlank">{query ? '没有匹配的地图' : '可从本机打开 PCD 或 BT 文件'}</div>
          )}
        </div>
      </section>
      <section className="panel mapDetail">
        {!a ? (
          <div className="mapBlank">选择地图以查看三维点云或对比建图成果</div>
        ) : (
          <>
            <div className="mapTools">
              <strong>成果对比</strong>
              <select
                aria-label="对比地图"
                value={b?.id || ''}
                disabled={!!busy}
                onChange={(e) => compare(e.target.value)}
              >
                <option value="">单图预览</option>
                {all
                  .filter((e) => e !== a)
                  .map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.algorithm} · {itemLabel(e)}
                    </option>
                  ))}
              </select>
              <button
                className="push"
                disabled={!!busy || !!a.file || !ready || locked}
                onClick={() => edit(a.name.slice(0, a.name.lastIndexOf('.')))}
              >
                <Pencil />
                重命名
              </button>
              <button
                disabled={!first?.buffer}
                onClick={() => first?.buffer && download(a.name, new Uint8Array(first.buffer))}
              >
                <Download />
                下载原图
              </button>
            </div>
            {editing !== undefined && (
              <form
                className="mapTools"
                onSubmit={(e) => {
                  e.preventDefault()
                  void act('rename')
                }}
              >
                <input
                  aria-label="新地图名"
                  autoFocus
                  maxLength={64}
                  required
                  value={editing}
                  onChange={(e) => edit(e.target.value)}
                />
                {a.name.slice(a.name.lastIndexOf('.'))}
                <button type="button" disabled={!!busy} onClick={() => edit(undefined)}>
                  取消
                </button>
                <button disabled={!!busy || locked} className="primary">
                  确认改名
                </button>
              </form>
            )}
            <div className="mapMetrics">
              <Stats entry={a} data={first} tag="A" />
              {b && <Stats entry={b} data={second} tag="B" />}
            </div>
            {preview ? (
              <GridPreview map={preview} />
            ) : cloud ? (
              <CloudViewport a={cloud} b={second?.cloud} />
            ) : (
              <div className="mapBlank">{first?.error || '正在加载三维地图…'}</div>
            )}
            {cloud && !preview && <div className="mapCompare">悬停读数　·　拖动旋转　·　滚轮缩放　·　右键平移　|　色带外的点使用端点色，Z 为地图局部坐标</div>}
            {b && !preview && (
              <div className="mapCompare">
                同尺度 · 按各图相对高度着色 · 未配准
                {cloud && second?.cloud && !cloud.bt && !second.cloud.bt
                  ? '　B 比 A ' +
                    (second.cloud.pts.length >= cloud.pts.length ? '多 ' : '少 ') +
                    (Math.abs(second.cloud.pts.length - cloud.pts.length) / 3).toLocaleString('en-US') +
                    ' 点'
                  : ''}
                {'　·　点数与范围不能代表定位精度'}
              </div>
            )}
            <div className="mapActions">
              {cloud?.bt ? (
                <div>BT 显示占据体素中心。巡检和重定位请使用带地面信息的原始 PCD。</div>
              ) : (
                <>
                  <div className="mapTools">
                    <label>
                      {b ? 'A 图 · ' : ''}地面 Z（米）{' '}
                      <input
                        type="number"
                        step="0.01"
                        value={floor}
                        disabled={!!busy}
                        onChange={(e) => height(e.target.value)}
                      />
                    </label>
                    <button
                      disabled={!cloud || !!busy}
                      onClick={() => {
                        try {
                          showPreview(preview ? undefined : project())
                          fail('')
                        } catch (e) {
                          fail(readable(e))
                        }
                      }}
                    >
                      {preview ? '返回三维' : '预览栅格'}
                    </button>
                    <button
                      className="push"
                      disabled={!cloud || !!busy || locked}
                      onClick={() => void act('patrol')}
                    >
                      <Route />
                      导入巡检
                    </button>
                    <button
                      className="primary"
                      disabled={!cloud || !!busy || locked || !ready || !!a.file}
                      onClick={() => void act('prior')}
                    >
                      <LocateFixed />
                      导入重定位
                    </button>
                  </div>
                  <div>
                    {b && '操作仅针对 A 图。'}
                    {locked
                      ? '任务进行中，暂停地图导入与改名。'
                      : a.file
                        ? '本机 PCD 可导入巡检。重定位请选择机载 PCD。'
                        : '重定位会备份并替换机载场地地图，不会启动任务。'}
                    {cloud && ' 请核对估算地面高度与 0.1 m 投影栅格。'}
                  </div>
                </>
              )}
              {(busy || error) && <strong role="status">{busy || error}</strong>}
            </div>
          </>
        )}
      </section>
    </div>
  )
}
