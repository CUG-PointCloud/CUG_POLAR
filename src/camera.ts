// Procedural calibration target for the offline preview. Both passes project the same surfaces.
export function drawCamera(canvas: HTMLCanvasElement, time: number, depth = false) {
  const c = canvas.getContext('2d')!
  canvas.width = 640
  canvas.height = 360
  const sx = Math.sin(time * 0.29) * 0.17,
    sy = Math.sin(time * 0.86) * 2
  const p = (x: number, y: number, z: number) => [
    311 + (390 * (x - sx)) / z,
    156 + sy - ((y - 1.07) * 390) / z,
  ]
  const palette = (z: number) => {
    const t = Math.min(1, Math.max(0, (z - 1.4) / 8))
    return 'hsl(' + (278 - 277 * Math.pow(1 - t, 1.7)) + ' 96% ' + (t > 0.84 ? 43 : 53) + '%)'
  }
  type Pt = number[]
  function poly(coords: Pt[], color: string | CanvasGradient) {
    const a = coords[0],
      b = coords[coords.length - 1]
    c.beginPath()
    for (const [x, y, z] of coords) {
      const [u, v] = p(x, y, z)
      c.lineTo(u, v)
    }
    c.closePath()
    if (depth && a[2] !== b[2]) {
      const aa = p(...(a as [number, number, number])),
        bb = p(...(b as [number, number, number]))
      const g = c.createLinearGradient(...(aa as [number, number]), ...(bb as [number, number]))
      for (let i = 0; i <= 16; i++) {
        const t = i / 16
        g.addColorStop(t, palette(1 / ((1 - t) / a[2] + t / b[2])))
      }
      c.fillStyle = g
    } else c.fillStyle = depth ? palette(a[2]) : color
    c.fill()
  }
  const wall = (x: number, y: number, h: number, z: number, end: number, color: string) =>
    poly(
      [
        [x, y, z],
        [x, h, z],
        [x, h, end],
        [x, y, end],
      ],
      color,
    )
  const slab = (
    y: number,
    x: number,
    end: number,
    z: number,
    far: number,
    color: string | CanvasGradient,
  ) =>
    poly(
      [
        [x, y, z],
        [end, y, z],
        [end, y, far],
        [x, y, far],
      ],
      color,
    )
  const face = (x: number, X: number, y: number, Y: number, z: number, color: string) =>
    poly(
      [
        [x, y, z],
        [X, y, z],
        [X, Y, z],
        [x, Y, z],
      ],
      color,
    )
  const g = c.createLinearGradient(0, 170, 0, 360)
  g.addColorStop(0, '#edece4')
  g.addColorStop(1, '#878b90')
  face(-10, 10, -10, 10, 15, '#edf5fe')
  slab(0, -3, 3, 1.4, 15, g)
  slab(3.1, -3, 3, 1.4, 15, '#c6c6c2')
  for (let i = 0; i < 12; i++) {
    const z = i + 2
    slab(0, -2, 2, z, z + 0.009, '#7c868a')
    slab(3.1, -2, 2, z, z + 0.02, '#80847f')
    slab(3.08, -0.55, 0.55, z + 0.12, z + 0.69, '#fbffff')
    if (!depth) {
      c.save()
      c.globalAlpha = 0.29
      slab(0.001, -0.55, 0.55, z + 0.12, z + 0.69, '#ffffff')
      c.restore()
    }
  }
  for (let x = -2; x < 2; x += 0.8) {
    slab(0, x, x + 0.007, 1.5, 15, '#737c81')
    slab(3.09, x, x + 0.012, 1.5, 15, '#7e8081')
  }
  for (const side of [-1, 1]) {
    const X = side * 2
    wall(X, 0, 3.1, 1.3, 15, side === 1 ? '#eeeeea' : '#acb0b0')
    wall(X, 0, 0.13, 1.3, 15, '#41474b')
    wall(X, 0.96, 1.01, 1.3, 15, '#285677')
    for (const z of [11, 7.5, 4.25, 2.05]) {
      wall(X, 0, 2.45, z, z + 1.72, '#263241')
      wall(X, 0.035, 2.4, z + 0.06, z + 1.66, side === 1 ? '#627781' : '#936947')
      wall(X, 0.98, 2.26, z + 0.16, z + 1.55, side === 1 ? '#abd1e0' : '#56707c')
      wall(X, 1.26, 1.46, z + 0.16, z + 1.55, '#dde7ea')
      wall(X, 0, 2.4, z + 0.82, z + 0.91, '#364854')
      wall(X, 0.82, 1.2, z + 0.73, z + 0.78, '#d8d4ca')
      wall(X, 1.47, 1.85, z - 0.48, z - 0.1, '#0d4864')
      wall(X, 1.68, 1.71, z - 0.43, z - 0.15, '#c5ecef')
      face(X * 0.92, X, 0, 2.55, z - 0.05, side === 1 ? '#cccac1' : '#c4c6c2')
    }
  }
  for (const x of [-1.35, -0.45, 0.45, 1.35]) face(x - 0.035, x + 0.035, 0, 3.1, 14.9, '#454b50')
  face(-1.95, 1.95, 2.42, 2.54, 14.82, '#454b50')
  face(-0.38, 0.38, 2.52, 2.84, 6.8, '#175746')
  face(-0.26, 0.26, 2.64, 2.72, 6.78, '#edfffa')
  for (const [x, y, z] of [
    [1.03, 0, 4.3],
    [1.08, 0.56, 4.5],
    [-1.85, 0, 7.8],
  ]) {
    wall(x, y, y + 0.55, z, z + 0.7, '#86613b')
    slab(y + 0.55, x, x + 0.64, z, z + 0.7, '#e2c58e')
    face(x, x + 0.64, y, y + 0.55, z, '#c09866')
    face(x + 0.24, x + 0.39, y, y + 0.55, z - 0.01, '#d8b47d')
    face(x + 0.03, x + 0.21, y + 0.29, y + 0.42, z - 0.015, '#f8eedb')
  }
  if (!depth) {
    const v = c.createRadialGradient(310, 145, 55, 315, 180, 380)
    v.addColorStop(0, '#efffff22')
    v.addColorStop(1, '#07172966')
    c.fillStyle = v
    c.fillRect(0, 0, 640, 360)
  }
}
export function frameAt(t: number, depth = false) {
  const canvas = document.createElement('canvas')
  drawCamera(canvas, t, depth)
  return {
    t,
    data: Uint8Array.from(atob(canvas.toDataURL('image/jpeg', 0.72).split(',')[1]), (s) =>
      s.charCodeAt(0),
    ),
  }
}
