// Explicit read-only integration test. Only a loopback workbench and bag reads are allowed.
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const fs = require('node:fs')
const origin = process.argv[2]
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
;(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.BROWSER_BIN,
    headless: true,
    args: ['--disable-background-networking', '--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = [],
      requests = [],
      frames = new Map()
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(70000)
    await page.routeWebSocket('**/*', () => {})
    await page.route('**/*', async (route) => {
      const req = route.request(),
        u = new URL(req.url())
      if (u.origin !== origin) return route.abort()
      if (req.method() === 'POST') requests.push(u.pathname)
      if (
        (req.method() === 'GET' && ['/', '/api/connection'].includes(u.pathname)) ||
        (req.method() === 'POST' && ['/api/bags/list', '/api/bags/window'].includes(u.pathname))
      )
        return route.continue()
      return route.fulfill({ json: { ok: true, procs: {} } })
    })
    page.on('response', async (res) => {
      if (res.url().endsWith('/api/bags/window')) {
        const data = await res.json().catch(() => null)
        if (!data?.ok) return console.log('read error', data?.error)
        const { id, block } = res.request().postDataJSON()
        frames.set(id + '/' + block, data)
        console.log(
          'DB3 block',
          block,
          'duration',
          data.duration,
          'samples',
          data.tracks.map((track) => track.name + '=' + track.rows.length).join(' '),
          'warnings',
          data.warnings,
        )
      }
    })
    const btn = (name) => page.getByRole('button', { name, exact: true })
    const label = (name) => page.getByLabel(name, { exact: true })
    const time = label('录包时间轴'),
      pick = label('选择机载录包')
    const ready = async () => {
      await page
        .locator('.bagTimeline [role=status]')
        .filter({ hasText: /已同步|正在预读/ })
        .waitFor()
    }
    async function seek(t) {
      await time.evaluate((el, v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }, t)
      await ready()
    }
    async function check() {
      await ready()
      const t = Number(await time.inputValue())
      const data = frames.get((await pick.inputValue()) + '/' + Math.floor(t / 6))
      assert(data)
      const channels = [
        await label('点云话题').inputValue(),
        await label('里程计话题').inputValue(),
        '/camera/color/image_raw',
        '/camera/depth/image_raw',
        await label('惯导话题').inputValue(),
      ]
      const actual = await page
        .locator('.bagPlayer [data-time]')
        .evaluateAll((els) => els.map((e) => +e.dataset.time))
      const rows = channels.map((n) => data.tracks.find((s) => s.name === n))
      const release = Math.max(
        ...rows.flatMap(
          (track) =>
            track?.rows
              .filter((r) => ['rgb', 'depth', 'cloud'].includes(track.kind) && r[3] <= t)
              .map((r) => r[3]) || [],
        ),
      )
      const expected = rows
        .map(
          (track) =>
            track?.rows
              .filter(
                (r) =>
                  r[0] <= t &&
                  t - r[0] <= 0.5 &&
                  (!['rgb', 'depth', 'cloud'].includes(track.kind) || r[3] === release),
              )
              .at(-1)?.[0],
        )
        .filter((n) => n !== undefined)
      assert(expected.every((s) => s <= t))
      for (const track of data.tracks.filter((s) => ['rgb', 'depth', 'cloud'].includes(s.kind))) {
        for (const row of track.rows) assert(row[3] >= row[0] && row[3] - row[0] < 0.2)
      }
      assert.deepEqual(actual, expected)
      await page.locator('.bagPicture img').evaluateAll((els) =>
        Promise.all(
          els.map(async (e) => {
            await e.decode()
            if (!e.naturalWidth) throw Error('No image')
          }),
        ),
      )
      console.log('cursor', t, 'source stamps', actual)
      assert(actual.length >= 2)
      return actual
    }
    await page.goto(origin + '/#replay')
    const recorded = pick
      .locator('option')
      .filter({ hasText: process.env.BAG_LONG || 'T19700122_094915' })
    await pick.selectOption(await recorded.getAttribute('value'))
    await ready()
    console.log(
      'catalog',
      await pick.locator('option').count(),
      await pick.locator('option:checked').innerText(),
    )
    assert(await btn('手动控制').isDisabled())
    const first = await check()
    assert.equal(first.length, 5)
    if (process.env.SNAP) await page.screenshot({ path: 'real-replay.png' })
    const d = page.waitForEvent('download')
    await btn('预览帧 PCD').click()
    const pcd = fs.readFileSync(await (await d).path(), 'utf8')
    assert.match(pcd, /POINTS [1-9]\d+/)
    console.log('pcd', pcd.match(/POINTS \d+/)[0])
    const firstPhoto = await page.getByAltText('RGB录包画面').getAttribute('src')
    await btn('播放').click()
    await page.waitForFunction(
      () =>
        Number(
          document.querySelector('#app>div').shadowRoot.querySelector('[aria-label="录包时间轴"]').value,
        ) > 6.3,
    )
    await btn('暂停').click()
    assert.notDeepEqual(first, await check())
    await seek(6.5)
    await check()
    assert.notEqual(await page.getByAltText('RGB录包画面').getAttribute('src'), firstPhoto)
    if (process.env.SNAP) await page.screenshot({ path: 'actual-playback.png' })
    await label('回放倍速').selectOption('2')
    await seek(120.45)
    await check()
    await label('里程计话题').selectOption('/odometry/filtered')
    await label('惯导话题').selectOption('/utlidar/imu')
    await check()
    await seek(251.72)
    await check()
    await btn('播放').click()
    await btn('播放').waitFor()
    assert(Math.abs(Number(await time.inputValue()) - Number(await time.getAttribute('max'))) < 0.001)
    const option = pick
      .locator('option')
      .filter({ hasText: process.env.BAG_SHORT || 'T19700121_065702' })
    await pick.selectOption(await option.getAttribute('value'))
    await seek(6.4)
    await check()
    assert.equal(await page.getByAltText('深度录包画面').count(), 0)
    await seek(8.1)
    await check()
    await label('点云话题').selectOption('/utlidar/cloud')
    await check()
    assert(requests.every((path) => ['/api/bags/list', '/api/bags/window'].includes(path)))
    assert.deepEqual(errors, [])
    console.log('PASS real ROS 2 replay', requests.length, 'read requests')
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
