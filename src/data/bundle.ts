import { strToU8, zipSync, type Zippable } from 'fflate'
import { dump } from 'js-yaml'
import type { Archive } from './model'
import { toCSV, toJSON, toPCD, trajectoryCSV } from './formats'
import { toMCAP } from './mcap'

// Keep archive names portable, including on Windows. User-supplied names
// never get interpreted as paths, even after normalization or extraction.
function segment(value: unknown, fallback: string) {
  if (typeof value !== 'string') return fallback
  const name = value.normalize('NFKC').replace(/[^\p{L}\p{N}_-]+/gu, '_')
  const safe = Array.from(name)
    .slice(0, 60)
    .join('')
    .replace(/^_+|_+$/g, '')
  if (!safe || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(safe)) return fallback
  return safe
}

function yaml(value: unknown) {
  return strToU8(dump(value, { noRefs: true, lineWidth: 110, skipInvalid: true }))
}

/** A portable working copy, never a substitute for the onboard raw rosbag2.
 * Include only available products. session.yaml records every omission.
 */
export async function archiveZip(a: Archive): Promise<Uint8Array<ArrayBuffer>> {
  const root = segment(a.id, 'Go2W')
  const plan = a.plan as { localizer?: unknown } | undefined
  const config = a.config as { tf?: unknown } | undefined
  const run = 'runs/' + segment(plan?.localizer, 'preview') + '_001/'
  const files: Zippable = {}
  const missing: string[] = []
  if (a.config != null) files['calibration/hardware.yaml'] = yaml(a.config)
  else missing.push('hardware_config')
  if (config?.tf != null) files['calibration/extrinsics.yaml'] = yaml(config.tf)
  else missing.push('extrinsics')

  if (a.samples.length) files['segments/imu.csv'] = strToU8(toCSV(a))
  else missing.push('imu')
  files['segments/summary.json'] = strToU8(toJSON(a))
  if (a.trajectory?.length) files[run + 'traj.csv'] = strToU8(trajectoryCSV(a))
  else missing.push('trajectory')
  if (a.cloud?.length) files[run + 'map.pcd'] = strToU8(toPCD(a.cloud))
  else missing.push('point_cloud_snapshot')
  if (!a.images?.length) missing.push('images')
  if (
    a.samples.length ||
    a.cloud?.length ||
    a.clouds?.length ||
    a.trajectory?.length ||
    a.images?.length
  ) {
    files['raw/preview.mcap'] = [await toMCAP(a), { level: 0 }]
  } else missing.push('preview_mcap')
  files['logs/events.json'] = strToU8(JSON.stringify(a.events ?? [], null, 2))
  files['session.yaml'] = yaml({
    format: 'go2w-portable-preview-v1',
    id: a.id,
    created_epoch_ms: a.created,
    duration_s: a.duration,
    sources: a.sources,
    plan: a.plan ?? null,
    description:
      '离线预览归档。MCAP 由可用的预览数据编码，PCD 为单帧 XYZ 快照。原始观测与标定结果以机载归档为准。',
    time_reference: 'seconds_from_start',
    units: 'SI',
    files: Object.keys(files),
    missing,
  })
  return new Uint8Array(zipSync({ [root]: files }, { level: 3 }))
}
