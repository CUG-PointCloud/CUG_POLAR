import type { CdrReader } from '@foxglove/cdr'
import { readBytes, readString } from './ros2'

type Raster = { width: number; height: number; rgba: Uint8ClampedArray<ArrayBuffer> }

// Covers the configured Gemini profiles up to 1920×1080 with room for padding.
// Bound allocation independently of the compressed byte count or MCAP file size.
const maxPixels = 2048 * 1536

export function readRaster(r: CdrReader): Raster | undefined {
  const height = r.uint32(),
    width = r.uint32(),
    encoding = readString(r).toLowerCase()
  r.uint8() // endianness does not affect the supported 8-bit channels
  const stride = r.uint32()
  const raw = readBytes(r)
  const channels = encoding === 'mono8' ? 1 : encoding === 'rgb8' || encoding === 'bgr8' ? 3 : 0
  if (!channels || !width || !height || width > 4096 || height > 4096 || width * height > maxPixels) {
    return undefined
  }
  if (stride < width * channels || stride * height > raw.length) throw new Error('ROS 图像行跨度无效。')
  const rgba = new Uint8ClampedArray(width * height * 4)
  let dst = 0
  const bgr = encoding === 'bgr8'
  for (let y = 0; y < height; y++) {
    let src = y * stride
    for (let x = 0; x < width; x++, src += channels) {
      rgba[dst++] = raw[src + (bgr ? 2 : 0)]!
      rgba[dst++] = raw[src + (channels === 1 ? 0 : 1)]!
      rgba[dst++] = raw[src + (bgr || channels === 1 ? 0 : 2)]!
      rgba[dst++] = 255
    }
  }
  return { width, height, rgba }
}

// Process a single frame at a time, releasing the canvas's backing store before
// the next frame arrives. Never hold the original RGB frame in IndexedDB.
export async function previewJPEG(r: CdrReader): Promise<Uint8Array | undefined> {
  if (typeof document === 'undefined') return undefined
  const raster = readRaster(r)
  if (!raster) return undefined
  const canvas = document.createElement('canvas')
  try {
    canvas.width = raster.width
    canvas.height = raster.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    ctx.putImageData(new ImageData(raster.rgba, raster.width, raster.height), 0, 0)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8))
    return blob ? new Uint8Array(await blob.arrayBuffer()) : undefined
  } finally {
    canvas.width = canvas.height = 0
  }
}
