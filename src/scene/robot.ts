import * as T from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'

/** Schematic wheel-legged robot, +X forward, +Y left. Decorative dimensions only. */
export function robot() {
  const model = new T.Group()
  const ceramic = new T.MeshStandardMaterial({ color: 0xcedbe8, roughness: 0.42, metalness: 0.25 })
  const metal = new T.MeshStandardMaterial({ color: 0x485767, roughness: 0.42, metalness: 0.32 })
  const tyre = new T.MeshStandardMaterial({ color: 0x10151b, roughness: 0.83 })
  const black = new T.MeshStandardMaterial({ color: 0x1a212b, roughness: 0.22, metalness: 0.37 })
  const status = new T.MeshBasicMaterial({ color: 0x40ffed })
  const gold = new T.MeshBasicMaterial({ color: 0xffbc47 })
  const lens = new T.MeshBasicMaterial({ color: 0x4296ed })
  const section = (mat: T.Material, geometry: T.BufferGeometry, x: number, y: number, z: number) => {
    const m = new T.Mesh(geometry, mat)
    m.position.set(x, y, z)
    model.add(m)
    return m
  }
  const box = (
    mat: T.Material,
    x: number,
    y: number,
    z: number,
    w: number,
    d: number,
    h: number,
    r = 0.008,
  ) => section(mat, r ? new RoundedBoxGeometry(w, d, h, 1, r) : new T.BoxGeometry(w, d, h), x, y, z)
  const drum = (mat: T.Material, x: number, y: number, z: number, r: number, h: number, up = false) => {
    const m = section(mat, new T.CylinderGeometry(r, r, h, 20), x, y, z)
    if (up) m.rotation.x = Math.PI / 2
  }
  box(black, 0, 0, 0.375, 0.624, 0.175, 0.158, 0.042)
  box(ceramic, -0.025, 0, 0.432, 0.573, 0.21, 0.11, 0.037)
  box(black, 0.269, 0, 0.411, 0.109, 0.175, 0.134, 0.031)
  box(metal, 0, 0, 0.495, 0.338, 0.164, 0.033)
  box(black, 0.314, 0, 0.452, 0.057, 0.165, 0.042)
  box(status, -0.31, 0, 0.421, 0.012, 0.118, 0.018)
  drum(black, 0.047, 0, 0.562, 0.054, 0.097, true)
  drum(metal, 0.047, 0, 0.615, 0.055, 0.016, true)
  drum(gold, 0.047, 0, 0.586, 0.0546, 0.007, true)
  for (const side of [-1, 1]) {
    box(status, 0.182, 0.103 * side, 0.449, 0.079, 0.009, 0.019)
    box(lens, 0.343, 0.062 * side, 0.453, 0.011, 0.023, 0.023)
    for (let j = 0; j < 5; j++)
      box(metal, -0.135 + 0.021 * j, 0.106 * side, 0.44, 0.012, 0.005, 0.044, 0)
    for (const end of [-1, 1]) {
      const x = end * 0.221
      drum(metal, x, 0.136 * side, 0.39, 0.066, 0.079)
      drum(ceramic, x, 0.175 * side, 0.39, 0.049, 0.019)
      const limb = (
        mat: T.Material,
        x1: number,
        z1: number,
        x2: number,
        z2: number,
        w: number,
        b: number,
      ) => {
        const m = box(
          mat,
          (x1 + x2) / 2,
          side * b,
          (z1 + z2) / 2,
          w,
          0.046,
          Math.hypot(x2 - x1, z2 - z1) + 0.018,
          0.016,
        )
        m.rotation.y = Math.atan2(x1 - x2, z1 - z2)
      }
      limb(ceramic, x, 0.39, x - 0.103, 0.235, 0.071, 0.162)
      drum(metal, x - 0.103, 0.163 * side, 0.235, 0.042, 0.058)
      limb(metal, x - 0.103, 0.234, x, 0.092, 0.042, 0.163)
      drum(tyre, x, 0.193 * side, 0.084, 0.084, 0.061)
      drum(ceramic, x, 0.225 * side, 0.084, 0.061, 0.006)
      drum(black, x, 0.229 * side, 0.084, 0.047, 0.012)
      drum(metal, x, 0.236 * side, 0.084, 0.023, 0.012)
    }
  }
  return model
}
