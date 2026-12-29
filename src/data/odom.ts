// Go2-W 位姿防漂稳定器与传感器点云坐标对齐工具

export interface OdomSampleLike {
  x: number
  y: number
  z: number
  yaw: number
  vx: number
  vy: number
  wz: number
  t: number
}

export interface BodyMotionHint {
  speed?: number
  yawSpeed?: number
  known: boolean
}

export interface StabilizeResult<T extends OdomSampleLike> {
  sample: T
  clamped: boolean
  jumpRejected: boolean
  driftOffsetM: number
}

function wrapAngle(rad: number): number {
  let a = rad
  while (a > Math.PI) a -= Math.PI * 2
  while (a < -Math.PI) a += Math.PI * 2
  return a
}

/**
 * 位姿防漂稳定器：
 * 1. 静止零速钳位（ZUPT）：本体静止（|v| < 0.025 m/s 且 |wz| < 0.03 rad/s）时，
 *    将原始里程计的抖动或缓慢漂移吸收为 bias，对外输出保持稳定不动；
 * 2. 单帧异常瞬移过滤：相邻两帧位移 > 1.5 m 或等效线速 > 2.8 m/s 时，
 *    拒绝该非物理跳变并吸收到 bias，防止 3D 动画狗突然飞出视口；
 * 3. 支持手动将当前位置归零为任务原点 (0, 0, 0)。
 */
export class OdomStabilizer {
  private lastRaw?: OdomSampleLike
  private lastOut?: OdomSampleLike
  private biasX = 0
  private biasY = 0
  private biasZ = 0
  private biasYaw = 0
  private originX = 0
  private originY = 0
  private originZ = 0
  private originYaw = 0
  private initialized = false

  clamped = false
  jumpRejectedCount = 0

  update<T extends OdomSampleLike>(raw: T, body?: BodyMotionHint): StabilizeResult<T> {
    if (!this.initialized || !this.lastRaw || !this.lastOut) {
      this.initialized = true
      this.lastRaw = { ...raw }
      this.originX = raw.x
      this.originY = raw.y
      this.originZ = raw.z
      this.originYaw = raw.yaw
      this.biasX = 0
      this.biasY = 0
      this.biasZ = 0
      this.biasYaw = 0
      const out = { ...raw, x: 0, y: 0, z: 0, yaw: 0 } as T
      this.lastOut = out
      this.clamped = false
      return { sample: out, clamped: false, jumpRejected: false, driftOffsetM: 0 }
    }

    const dx = raw.x - this.lastRaw.x
    const dy = raw.y - this.lastRaw.y
    const dz = raw.z - this.lastRaw.z
    const dyaw = wrapAngle(raw.yaw - this.lastRaw.yaw)
    const step = Math.hypot(dx, dy)
    const dt = raw.t - this.lastRaw.t

    const bodySpeed = body?.speed ?? 0
    const bodyYawSpeed = Math.abs(body?.yawSpeed ?? 0)
    const isStationary = !!body?.known && bodySpeed < 0.025 && bodyYawSpeed < 0.03
    const isJump = step > 1.5 || (dt > 0.01 && step / dt > 2.8)

    this.lastRaw = { ...raw }

    if (isJump) {
      this.biasX += dx
      this.biasY += dy
      this.biasZ += dz
      this.biasYaw = wrapAngle(this.biasYaw + dyaw)
      this.jumpRejectedCount += 1
      this.clamped = false
      const held = {
        ...raw,
        x: this.lastOut.x,
        y: this.lastOut.y,
        z: this.lastOut.z,
        yaw: this.lastOut.yaw,
      } as T
      return {
        sample: held,
        clamped: false,
        jumpRejected: true,
        driftOffsetM: Math.hypot(this.biasX, this.biasY),
      }
    }

    if (isStationary) {
      this.biasX += dx
      this.biasY += dy
      this.biasZ += dz
      this.biasYaw = wrapAngle(this.biasYaw + dyaw)
      this.clamped = true
      const held = {
        ...raw,
        x: this.lastOut.x,
        y: this.lastOut.y,
        z: this.lastOut.z,
        yaw: this.lastOut.yaw,
        vx: 0,
        vy: 0,
        wz: 0,
      } as T
      return {
        sample: held,
        clamped: true,
        jumpRejected: false,
        driftOffsetM: Math.hypot(this.biasX, this.biasY),
      }
    }

    this.clamped = false
    const out = {
      ...raw,
      x: raw.x - this.biasX - this.originX,
      y: raw.y - this.biasY - this.originY,
      z: raw.z - this.biasZ - this.originZ,
      yaw: wrapAngle(raw.yaw - this.biasYaw - this.originYaw),
    } as T
    this.lastOut = out
    return {
      sample: out,
      clamped: false,
      jumpRejected: false,
      driftOffsetM: Math.hypot(this.biasX, this.biasY),
    }
  }

  /** 将当前最新位姿重设为原点 (0, 0, 0)。 */
  resetToCurrent() {
    if (!this.lastRaw) {
      this.clear()
      return
    }
    this.originX = this.lastRaw.x
    this.originY = this.lastRaw.y
    this.originZ = this.lastRaw.z
    this.originYaw = this.lastRaw.yaw
    this.biasX = 0
    this.biasY = 0
    this.biasZ = 0
    this.biasYaw = 0
    this.clamped = false
    this.lastOut = { ...this.lastRaw, x: 0, y: 0, z: 0, yaw: 0 }
  }

  clear() {
    this.lastRaw = undefined
    this.lastOut = undefined
    this.biasX = 0
    this.biasY = 0
    this.biasZ = 0
    this.biasYaw = 0
    this.originX = 0
    this.originY = 0
    this.originZ = 0
    this.originYaw = 0
    this.initialized = false
    this.clamped = false
    this.jumpRejectedCount = 0
  }
}

// 源自 Go2W_Humble/config/robot.yaml 与 rig.yaml (base_height = 0.45 m)
const BASE_HEIGHT = 0.45
const XT16_TX = 0.171
const XT16_TZ = 0.0908 + BASE_HEIGHT

// utlidar 欧拉角 (-2.918857, -0.127421, -1.057536) 对应 ZYX 旋转矩阵
const UT_R00 = 0.487039, UT_R01 = -0.835845, UT_R02 = 0.253291
const UT_R10 = -0.864086, UT_R11 = -0.503344, UT_R12 = 0.000498
const UT_R20 = 0.127076, UT_R21 = -0.219108, UT_R22 = -0.96739
const UT_TX = 0.21, UT_TY = 0.05, UT_TZ = -0.005 + BASE_HEIGHT

/** 将局部雷达点云变换到 base_footprint（+X 朝车头，地面 z = 0）。 */
export function alignSensorCloud(pts: Float32Array, sensor: 'xt' | 'near'): Float32Array {
  if (!pts.length) return pts
  const out = new Float32Array(pts.length)
  if (sensor === 'xt') {
    for (let i = 0; i < pts.length; i += 3) {
      const x = pts[i], y = pts[i + 1], z = pts[i + 2]
      // yaw = +pi/2: Rz(pi/2) * [x, y, z] = [-y, x, z]
      out[i] = -y + XT16_TX
      out[i + 1] = x
      out[i + 2] = z + XT16_TZ
    }
  } else {
    for (let i = 0; i < pts.length; i += 3) {
      const x = pts[i], y = pts[i + 1], z = pts[i + 2]
      out[i] = UT_R00 * x + UT_R01 * y + UT_R02 * z + UT_TX
      out[i + 1] = UT_R10 * x + UT_R11 * y + UT_R12 * z + UT_TY
      out[i + 2] = UT_R20 * x + UT_R21 * y + UT_R22 * z + UT_TZ
    }
  }
  return out
}

/** 将世界坐标建图点云平移至局部任务原点 (-ox, -oy, +ozOffset)。 */
export function shiftCloudToOrigin(
  pts: Float32Array,
  ox: number,
  oy: number,
  ozOffset = 0,
): Float32Array {
  if (!pts.length) return pts
  if (ox === 0 && oy === 0 && ozOffset === 0) return pts
  const out = new Float32Array(pts.length)
  for (let i = 0; i < pts.length; i += 3) {
    out[i] = pts[i] - ox
    out[i + 1] = pts[i + 1] - oy
    out[i + 2] = pts[i + 2] + ozOffset
  }
  return out
}
