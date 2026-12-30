import { build } from 'esbuild'
import fs from 'node:fs'
import { zipSync, strToU8 } from 'fflate'
const manifest = JSON.parse(fs.readFileSync('package.json'))
const opts = {
  entryPoints: ['src/index.tsx'],
  bundle: true,
  minify: true,
  legalComments: 'inline',
  target: 'es2022',
  loader: { '.css': 'text', '.png': 'dataurl', '.svg': 'text' },
  write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
}
fs.mkdirSync('dist', { recursive: true })
function collectNotices() {
  const lock = JSON.parse(fs.readFileSync('package-lock.json'))
  const entries = []
  for (const [dir, meta] of Object.entries(lock.packages)) {
    if (meta.dev || !dir) continue
    const names = fs.readdirSync(dir).filter((n) => /^(license|copyrightnotice)(\..+)?$/i.test(n))
    entries.push(
      [
        dir.replace('node_modules/', '') + ' ' + meta.version + ' · ' + meta.license,
        ...names.map((n) => fs.readFileSync(dir + '/' + n, 'utf8')),
      ].join('\n'),
    )
  }
  return entries.join('\n\n')
}
const notices = collectNotices()
const mark = fs
  .readFileSync('src/assets/polar-frontend-transparent.svg', 'utf8')
  .replace(/viewBox="0 0 \d+ 280"/, 'viewBox="0 0 280 280"')
  .replace(/width="\d+"/, 'width="280"')
  .replace(/<g id="wordmark-polar">[\s\S]*?<\/g>/, '')
  .replace(
    '<g id="polar-mark">',
    `<style>@media(prefers-color-scheme:dark){
    [fill="#0A2E6E"]{fill:#DCEBFF}[fill="#1A56C4"]{fill:#38BDF8}[fill="#FF4D1A"]{fill:#FF5A26}[fill="#FF7A2F"]{fill:#FF8A4C}
  }</style><g id="polar-mark">`,
  )
const favicon = Buffer.from(mark).toString('base64')
fs.writeFileSync('dist/polar-icon.svg', mark)
fs.writeFileSync('dist/THIRD_PARTY_NOTICES.txt', notices)
async function compile() {
  const [web, ext] = await Promise.all(
    [true, false].map((standalone) =>
      build({
        ...opts,
        format: standalone ? 'iife' : 'cjs',
        define: { ...opts.define, STANDALONE: String(standalone) },
      }),
    ),
  )
  const html =
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>POLAR · 测绘工作台</title><meta name="description" content="' +
    manifest.description.replaceAll('&', '&amp;') +
    '"><link rel="icon" type="image/svg+xml" href="data:image/svg+xml;base64,' +
    favicon +
    '"><style>html,body,#app{margin:0;height:100%;background:#f5f5f7}</style></head><body><div id="app"></div><script>' +
    web.outputFiles[0].text.replaceAll(/<\\?\/script/gi, '<\\/script') +
    '</script><template id="third-party-notices">' +
    notices.replaceAll('&', '&amp;').replaceAll('<', '&lt;') +
    '</template></body></html>'
  fs.writeFileSync('dist/Go2W.html', html)
  const js = ext.outputFiles[0].contents
  fs.writeFileSync('dist/extension.js', js)
  const { name, version, publisher, description, displayName, main } = manifest
  const meta = { name, version, publisher, description, displayName, main }
  const pkg = zipSync({
    'THIRD_PARTY_NOTICES.txt': strToU8(notices),
    'package.json': strToU8(JSON.stringify(meta, null, 2)),
    [main]: js,
  })
  fs.writeFileSync('dist/go2w-survey.foxe', pkg)
  console.log('Built Go2W.html + go2w-survey.foxe')
}
await compile()
if (process.argv.includes('--watch')) {
  let timer
  fs.watch('src', { recursive: true }, () => {
    clearTimeout(timer)
    timer = setTimeout(() => compile().catch(console.error), 160)
  })
}
