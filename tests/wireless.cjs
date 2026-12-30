// Run against an isolated copy of the live page. Never forward a connect or control request.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const html = fs
  .readFileSync('dist/Go2W.html', 'utf8')
  .replace('<div id="app"', '<div data-go2w-live="1" id="app"')
const origin = 'http://127.0.0.1:18876'
;(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.BROWSER_BIN,
    headless: true,
    args: ['--disable-background-networking', '--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = [],
      posts = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(8000)
    let connected = false,
      offline = false,
      count = 0,
      host = '172.27.21.95'
    await page.routeWebSocket('**/*', () => {})
    await page.route('**/*', async (route) => {
      const req = route.request()
      const path = new URL(req.url()).pathname
      const json = (data) => route.fulfill({ json: { ok: true, ...data } })
      if (req.method() !== 'GET') {
        posts.push({ path, body: req.postDataJSON() })
        if (path === '/api/connect') connected = true
        return json({ connected, profile: 'cug_wireless', host, port: 22222, user: 'unitree' })
      }
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: html })
      if (path === '/api/connection')
        return json({
          offline,
          connected,
          connecting: false,
          profile: 'wired',
          host: '192.168.123.18',
          port: 22,
          user: 'unitree',
          disabled: [],
        })
      if (path === '/api/connect/discover') {
        count++
        if (count === 1) return json({ wireless: [], message: '暂未找到机器狗' })
        await new Promise((resolve) => setTimeout(resolve, 180))
        return json({ wireless: [{ host, port: 22222, verified: true }], hasCugKey: true })
      }
      return json({ algorithms: [], procs: {} })
    })
    const card = page.locator('.connectCard'),
      button = card.locator('.primary')
    await page.goto(origin)
    await card.getByText(/暂未找到/).waitFor()
    assert(await button.isDisabled())
    await card.getByText(/主机公钥已匹配/).waitFor()
    assert(await button.isEnabled())
    assert.equal(posts.length, 0)
    if (process.env.SNAP) await page.screenshot({ path: process.env.SNAP })
    await card.getByText('连接设置').click()
    const field = page.locator('.connForm input').first()
    assert.equal(await field.inputValue(), host)
    await page.getByText('有线直连', { exact: true }).first().click()
    assert.equal(await field.inputValue(), '192.168.123.18')
    await page.getByText('自定义', { exact: true }).first().click()
    await field.fill('local-device')
    host = '172.27.21.124'
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await card.getByText(/21\.124/).waitFor({ state: 'attached' })
    assert.equal(await field.inputValue(), 'local-device')
    await page.getByText('校园网无线', { exact: true }).first().click()
    assert.equal(await field.inputValue(), host)
    await page.keyboard.press('Escape')
    assert.equal(posts.length, 0)
    await button.click()
    await card.waitFor({ state: 'detached' })
    assert.deepEqual(posts, [
      {
        path: '/api/connect',
        body: {
          host,
          port: 22222,
          profile: 'cug_wireless',
          user: 'unitree',
          installKey: false,
          password: '',
          autoNetwork: false,
        },
      },
    ])
    const before = count
    await page.reload()
    await page.locator('.connPill.on').waitFor()
    connected = false
    offline = true
    await page.reload()
    await page
      .locator('.connPill')
      .getByText('离线工作台')
      .or(page.locator('.connPill:disabled'))
      .first()
      .waitFor()
    await page.waitForTimeout(400)
    assert.equal(count, before)
    assert.equal(posts.length, 1)
    assert.deepEqual(errors, [])
    console.log(
      'PASS startup, retry, change of IP, wired/custom isolation, click-only login, connected and offline guards',
    )
  } finally {
    await browser.close()
  }
})().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
