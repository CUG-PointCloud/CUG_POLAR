import defaults from './defaults.json'
export type Config = typeof defaults
export { defaults }
export const initialPlan = {
  imu: 'gemini',
  camera: true,
  localizer: 'fastlio',
  record: true,
  pcd: true,
  cost: false,
  color: false,
  planner: 'off',
  yolo: false,
  diff: false,
}
export type Plan = typeof initialPlan
export const imus: Record<string, string> = {
  gemini: 'Gemini 335L',
  body: 'Go2-W LowState',
  radar: '原厂雷达 IMU',
}
export const locs: Record<string, string> = {
  octomap: 'FAST-LIO2 + OctoMap 3D',
  fastlio: 'FAST-LIO2 + EKF',
  pgo: 'FAST-LIO2 + PGO',
  prior: '先验图 3D 重定位',
  livo: 'FAST-LIVO2',
}
export const planners: Record<string, string> = {
  off: '关闭 · 遥控建图',
  mppi3d: '3D A* + MPPI 避障',
  d1_3d: '3D A* + D1 跟踪',
  avoider: '近场反应式避障',
  astar: 'Nav2 · A*',
  dijkstra: 'Nav2 · Dijkstra',
  frontier: '未知前沿探索',
}
export const sourceNames: Record<string, string> = {
  gemini: '335L IMU',
  body: 'LowState',
  cloud: 'XT-16 点云',
  image: '335L 图像',
}
export function validate(c: Config) {
  const { lidar: l, camera: a, body: b, tf } = c
  if (
    [l.port, l.min, l.max, a.hz, a.fps, b.domain, b.vx, b.wz, b.timeout].some((n) => !Number.isFinite(n))
  )
    return '请完整填写数值参数'
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(l.ip) || l.ip.split('.').some((n) => +n > 255))
    return '设备 IPv4 地址格式有误'
  if (!Number.isInteger(l.port) || l.port < 1 || l.port > 65535) return 'UDP 端口应为 1–65535'
  if (!(l.min >= 0 && l.max > l.min && l.max <= 1000)) return '请检查测距裁剪上下限'
  if (!/^[\w.-]+$/.test(b.nic) || !Number.isInteger(b.domain) || b.domain < 0 || b.domain > 232)
    return '请填写有效网卡与域编号 0–232'
  if (!(b.vx >= 0 && b.vx <= 0.4 && b.wz >= 0 && b.wz <= 0.5 && b.timeout >= 0.001 && b.timeout <= 0.5))
    return '限速或心跳超出室内安全上限 0.4 m/s、0.5 rad/s、0.5 s'
  if (![100, 200, 500].includes(a.hz) || ![10, 20].includes(l.hz)) return '不支持的采样率'
  if (
    [tf.base_lidar, tf.base_camera, tf.lidar_imu].some(
      (row) =>
        row.length !== 7 ||
        row.some((x, i) => !Number.isFinite(x) || Math.abs(x) > (i === 6 ? 10000 : 10)),
    )
  )
    return '外参含无效数值'
  return ''
}
export function preflight(p: Plan, c: Config, live = false, direct = false) {
  const errors: string[] = [],
    warnings: string[] = []
  const err = validate(c)
  if (err && !direct) errors.push(err)
  if (direct) {
    if (!['fastlio', 'octomap'].includes(p.localizer))
      errors.push('当前实机已接入 FAST-LIO2 + EKF 与 FAST-LIO2 + OctoMap 3D')
    if (!['off', 'mppi3d', 'd1_3d', 'avoider'].includes(p.planner))
      errors.push('实机避障请选 3D A* + MPPI、D1 跟踪或近场反应式避障')
    if (['mppi3d', 'd1_3d'].includes(p.planner) && p.localizer !== 'octomap')
      errors.push('3D 避障规划依赖 OctoMap 3D 建图后端')
    if (p.planner === 'avoider')
      warnings.push('近场反应式避障无仅预览模式，需解锁真实运动控制后才能启动')
    if (p.localizer === 'octomap' && p.planner === 'off')
      warnings.push('仅运行 OctoMap 建图与 MPPI 预览，不主动下发运动')
    if (!c.tf.verified) warnings.push('工作台未勾选外参核实，将沿用机载已标定参数')
    return { errors, warnings, status: errors.length ? 'BLOCKED' : warnings.length ? 'WARN' : 'READY' }
  }
  if (p.planner !== 'off' && !['mppi3d', 'd1_3d', 'avoider'].includes(p.planner) && !p.cost)
    errors.push('启用规划前需输出 2D 代价图')
  if (!p.camera && (p.imu === 'gemini' || p.localizer === 'livo' || p.yolo || p.color))
    errors.push('选中项依赖 Gemini 335L，请启用相机')
  if (p.imu === 'gemini' && !c.camera.sync) errors.push('请开启加速度与角速度合并输出')
  if (p.imu === 'body') warnings.push('机身震动和 DDS 抖动可能降低定位精度')
  if (p.imu === 'radar') warnings.push('请核验原厂雷达 IMU 时钟与标定')
  if (p.localizer === 'prior' && ['off', 'frontier'].includes(p.planner))
    errors.push('先验图重定位需选择 A* 或 Dijkstra')
  if (p.diff && p.localizer !== 'prior') errors.push('地图差分需要先验图重定位')
  if (c.camera.domain === 'device' && p.imu === 'gemini') warnings.push('请核验 IMU 与激光雷达时钟偏移')
  if (live) {
    if (c.camera.domain !== 'system') errors.push('机载建图要求 system 时间域')
    if (!c.tf.verified) errors.push('实机需先核实并保存标定外参')
    if (
      p.localizer !== 'fastlio' ||
      p.imu !== 'gemini' ||
      !p.record ||
      !p.pcd ||
      !p.camera ||
      p.cost ||
      p.color ||
      p.planner !== 'off' ||
      p.yolo ||
      p.diff
    )
      errors.push('机载白名单仅支持 335L + FAST-LIO2 遥控建图、PCD 与录包')
  }
  return { errors, warnings, status: errors.length ? 'BLOCKED' : warnings.length ? 'WARN' : 'READY' }
}
export const fmt = (s: number) =>
  [Math.floor(s / 60), Math.floor(s % 60)].map((n) => String(Math.max(0, n)).padStart(2, '0')).join(':')
export function download(name: string, content: string | Uint8Array) {
  const url = URL.createObjectURL(
    new Blob([typeof content === 'string' ? content : new Uint8Array(content)], {
      type: 'application/octet-stream',
    }),
  )
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 20000)
}
export function load<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem('go2w.v1.' + key) ?? 'null') ?? fallback
  } catch {
    return fallback
  }
}
export function remember(key: string, v: unknown) {
  try {
    localStorage.setItem('go2w.v1.' + key, JSON.stringify(v))
    return true
  } catch {
    return false
  }
}
export function isoId() {
  return new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(2)
}
export const defaultLayers = {
  lidar: true,
  near: false,
  axes: false,
  fov: false,
  path: true,
  boxes: false,
  cost: false,
  compare: false,
}
export const names = ['硬件接入', '传感体检', '算法方案', '作业主台', '同步回放','地图巡检']
export type Page = 0 | 1 | 2 | 3 | 4 | 5
