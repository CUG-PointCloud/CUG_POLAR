import { parseCSV } from './formats'
import { readMCAP } from './mcap'
import type { Archive } from './model'

export { demoSample, stats, type Archive, type Pose, type Sample } from './model'
export { toCSV, toJSON, trajectoryCSV, toPCD, toPGM } from './formats'
export { toMCAP } from './mcap'
export { listArchives, saveArchive, deleteArchive } from './storage'

export async function importFile(file: File): Promise<Archive> {
  const csv = /\.csv$/i.test(file.name)
  if (!csv && !/\.mcap$/i.test(file.name)) throw new Error('请选择 CSV 或 MCAP 文件。')
  const limitMiB = csv ? 32 : 256
  if (file.size > limitMiB * 1024 * 1024) {
    throw new Error(`文件超过 ${limitMiB} MiB，请截取片段或使用 Lichtblick 原生回放。`)
  }
  if (csv) return parseCSV(await file.text())
  try {
    return await readMCAP(file)
  } catch (e) {
    if (e instanceof Error && /compress/i.test(e.message)) {
      throw new Error('此 MCAP 使用压缩分块，请在 Lichtblick 原生播放器中打开。')
    }
    throw e
  }
}

export { archiveZip } from './bundle'
