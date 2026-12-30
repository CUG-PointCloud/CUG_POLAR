const { chromium } = require('../.cache/browser-tools/node_modules/playwright-core')
const fs = require('fs'),
  assert = require('node:assert/strict'),
  path = require('path')
const { pathToFileURL } = require('url')
const { spawn } = require('child_process')
const executablePath = [
  process.env.BROWSER_BIN,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((x) => x && fs.existsSync(x))
const root = path.resolve(process.argv[2] || '.')
async function run() {
  const b = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--disable-background-networking'],
  })
  let child
  try {
    const p = await b.newPage({ viewport: { width: 1440, height: 860 } })
    p.setDefaultTimeout(16000)
    p.on('pageerror', (e) => console.log('error', e.message.slice(0, 110)))
    await p.route('**/*', (r) =>
      /^(file:|http:\/\/127\.0\.0\.1:18765\/)/.test(r.request().url()) ? r.continue() : r.abort(),
    )
    await p.goto(pathToFileURL(path.join(root, 'dist', 'Go2W.html')).href)
    assert.match(await p.title(), /^POLAR/)
    assert.match(await p.locator('link[rel=icon]').getAttribute('href'), /^data:image\/svg/)
    const img = p.locator('img.brandLogo')
    for (let i = 0; i < 2; i++) {
      await img.waitFor()
      await img.evaluate((el) => el.decode())
      const name = await p
        .locator('.go2w')
        .first()
        .evaluate((el) => (el.classList.contains('light') ? 'light' : 'dark'))
      console.log(name, await img.getAttribute('aria-label'), await img.boundingBox())
      assert.equal(await img.getAttribute('alt'), 'CUG-POLAR')
      await p.screenshot({
        path: '.cache/polar-' + name + '.png',
        clip: { x: 0, y: 0, width: 1440, height: 85 },
      })
      if (!i) await p.getByRole('button', { name: '切换主题' }).click()
    }
    child = spawn(
      process.platform === 'win32' ? 'python' : 'python3',
      [
        '-u',
        '-B',
        '-c',
        "import importlib.util; s=importlib.util.spec_from_file_location('player','dist/Lichtblick/start.py'); m=importlib.util.module_from_spec(s);s.loader.exec_module(m);m.PORT=18765;m.main()",
        '--no-browser',
      ],
      { cwd: root, windowsHide: true },
    )
    child.stderr.on('data', (d) => console.log(String(d).slice(0, 140)))
    await new Promise((res, rej) => {
      child.once('exit', () => rej(Error('player quit')))
      child.stdout.once('data', res)
    })
    await p.goto('http://127.0.0.1:18765/', { waitUntil: 'domcontentloaded' })
    try {
      await img.waitFor()
      await img.evaluate((el) => el.decode())
      assert.match(await p.title(), /^POLAR/)
      console.log('Lichtblick', await p.title(), await img.getAttribute('alt'))
    } catch (e) {
      console.log((await p.locator('body').innerText()).slice(0, 260))
      throw e
    }
  } finally {
    if (child) child.kill()
    await b.close()
  }
}
run().catch((e) => {
  console.error(e.message.slice(0, 300))
  process.exitCode = 1
})
