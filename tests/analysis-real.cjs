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
        (req.method() === 'POST' &&
          ['/api/bags/list', '/api/bags/window', '/api/bags/analysis'].includes(u.pathname))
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
    const choose = async (name) => {
      const opt = pick.locator('option').filter({ hasText: name })
      await pick.selectOption(await opt.getAttribute('value'))
    }
    const panel = page.locator('.resultStage')
    const count = async () => Number(await panel.getAttribute('data-point-count'))
    const robot = async () => await panel.getAttribute('data-robot')
    const check = async () => {
      await ready()
      console.log(
        'cursor',
        await time.inputValue(),
        'points',
        await count(),
        'robot',
        await robot(),
        await page.locator('.resultSource').innerText(),
        await page.locator('.resultMetrics').innerText(),
      )
    }
    const getFile = async (name) => {
      const wait = page.waitForEvent('download')
      await btn(name).click()
      return fs.readFileSync(await (await wait).path())
    }
    await page.goto(origin + '/#analysis')
    await choose(process.env.BAG_LONG || 'T19700122_094915')
    await check()
    assert(await btn('手动控制').isDisabled())
    const first = await count()
    assert(first > 0)
    assert.equal(await robot(), 'true')
    await label('回放倍速').selectOption('2')
    await btn('播放').click()
    await page.waitForFunction(
      () =>
        Number(
          document.querySelector('#app>div').shadowRoot.querySelector('.resultStage').dataset.pointCount,
        ) > 1400,
    )
    await btn('暂停').click()
    await seek(120.45)
    await check()
    const middle = await count()
    assert(middle > first)
    assert.equal(await page.locator('.bagPicture img').count(), 2)
    assert.equal(await page.locator('.bagWave').count(), 2)
    if (process.env.SNAP) await page.screenshot({ path: 'result.png' })
    await btn('跟随').click()
    if (process.env.SNAP) await page.screenshot({ path: 'follow.png' })
    assert((await getFile('抽样 PCD')).toString().includes('POINTS ' + middle + '\n'))
    const csv = (await getFile('轨迹')).toString().split('\n')
    assert.equal(csv.length, 1022)
    assert.equal(csv[1].split(',')[1], 'camera_init')
    await btn('仅看三维').click()
    const reads = requests.length
    await time.evaluate((el) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 210)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.waitForTimeout(350)
    assert.equal(requests.length, reads)
    assert((await count()) > middle)
    await btn('俯视').click()
    if (process.env.SNAP) await page.screenshot({ path: 'solo.png' })
    await btn('显示传感器').click()
    await seek(18.2)
    assert.equal(await count(), 0)
    assert.equal(await robot(), 'false')
    await label('成果图层').selectOption('whole')
    assert.equal(await count(), 264600)
    await label('轨迹来源').selectOption('1')
    assert.match(await page.locator('.resultProfile').innerText(), /跳变 10/)
    await label('轨迹来源').selectOption('2')
    assert.equal(await robot(), 'true')
    assert.equal(await label('成果图层').locator('option[value=saved]').count(), 0)
    await choose(process.env.BAG_MAP || 'T19700120_105713')
    await label('成果图层').selectOption('saved')
    await check()
    assert.equal(await count(), 1663)
    assert((await getFile('原图')).toString().includes('POINTS 1663'))
    await label('轨迹来源').selectOption('1')
    assert.equal((await getFile('轨迹')).toString().split('\n').length, 744)
    await label('成果图层').selectOption('saved')
    await seek(22.5)
    assert.equal(await count(), 1663)
    assert.equal(await robot(), 'true')
    if (process.env.SNAP) await page.screenshot({ path: 'saved.png' })
    await btn('同步回放').click()
    await label('点云话题').waitFor()
    await ready()
    assert.equal(await label('点云话题').inputValue(), '/unitree/slam_lidar/points')
    assert(
      requests.every((x) => ['/api/bags/list', '/api/bags/window', '/api/bags/analysis'].includes(x)),
    )
    assert.deepEqual(errors, [])
    console.log('PASS real result analysis and return to replay')
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
