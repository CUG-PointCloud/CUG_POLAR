import { decodePcd } from './patrolMapImport'

function decodeBt(buffer: ArrayBuffer) {
  const head = new TextDecoder('latin1').decode(buffer.slice(0, 4096))
  const end = /^data\r?\n/m.exec(head)
  const res = Number(/^res +([\d.e+-]+)/im.exec(head)?.[1])
  const count = Number(/^size +(\d+)/m.exec(head)?.[1])
  if (!end || !/^id OcTree\r?$/m.test(head) || !(res > 0 && res <= 10) || !(count > 0 && count <= 8e6))
    throw Error('需要标准 OctoMap OcTree 二进制地图')
  const bytes = new Uint8Array(buffer, end.index + end[0].length)
  const pts = new Float32Array(3 * count)
  let i = 0,
    j = 0,
    nodes = 1
  // Each internal node packs eight 2-bit child states, then its subtrees in order.
  function walk(x: number, y: number, z: number, depth: number) {
    if (depth > 16 || i + 2 > bytes.length) throw Error('BT 树结构异常')
    const flags = bytes[i++] | (bytes[i++] << 8)
    const delta = res * 2 ** (15 - depth)
    for (let k = 0; k < 8; k++) {
      const state = (flags >> (2 * k)) & 3
      if (!state) continue
      if (++nodes > count) throw Error('BT 节点数量异常')
      const a = x + (k & 1 ? delta : -delta),
        b = y + (k & 2 ? delta : -delta),
        c = z + (k & 4 ? delta : -delta)
      if (state === 3) walk(a, b, c, depth + 1)
      if (state === 2) {
        pts[j++] = a
        pts[j++] = b
        pts[j++] = c
      }
    }
  }
  walk(0, 0, 0, 1)
  if (nodes !== count || i !== bytes.length || !j) throw Error('BT 数据不完整或没有占据体素')
  return pts.subarray(0, j)
}

export function inspectCloud(buffer: ArrayBuffer, name: string) {
  if (buffer.byteLength > 128 * 1024 * 1024) throw Error('单张地图最大 128 MB')
  const bt = /\.bt$/i.test(name)
  const pts = bt ? decodeBt(buffer) : decodePcd(buffer).pts
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity
  const bands = new Map<number, number>()
  for (let i = 0; i < pts.length; i += 3) {
    const x = pts[i],
      y = pts[i + 1],
      z = pts[i + 2]
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minY = Math.min(minY, y)
    maxY = Math.max(maxY, y)
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z)
    const band = Math.round(z * 10)
    if (z <= 0 && z >= -2 && x * x + y * y < 25) bands.set(band, (bands.get(band) ?? 0) + 1)
  }
  const floor = ([...bands].sort((a, b) => b[1] - a[1])[0]?.[0] ?? Math.round(minZ * 10)) / 10
  const span = [maxX - minX, maxY - minY, maxZ - minZ]
  return { pts, minX, minY, minZ, maxX, maxY, maxZ, bt, floor, span }
}
export type CloudData = ReturnType<typeof inspectCloud>
