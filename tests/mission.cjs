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
    const ids = [
      'fastlio_live',
      'fastlio_go2w_r1',
      'lio_sam',
      'fast_lio',
      'fastlio_split',
      'go2w_unknown_explore',
      'go2w_3d_nav',
    ]
    const algorithms = ids.map((id, i) => ({
      id,
      displayName: [
        'FAST-LIO2 实时版',
        'FAST-LIO2 Go2-W R1 主 IMU 修复版',
        'LIO-SAM 紧耦合定位建图',
        'FAST-LIO2 旧版',
        'FAST-LIO Split',
        '未知环境建图与指定点导航',
        'OctoMap 三维建图',
      ][i],
      status: 'ready',
      statusText: 'Foxy 已就绪',
      rosTarget: 'ROS 2 Foxy',
      category: i < 5 ? 'localization' : 'planning',
      description: '',
      inputs: [],
      outputs: [],
      path: '/home/unitree/go2w_algorithms/' + id,
    }))
    let selection = null
    await page.routeWebSocket('**/*', () => {})
    await page.route('**/*', async (route) => {
      const req = route.request(),
        path = new URL(req.url()).pathname
      const json = (data) => route.fulfill({ json: { ok: true, ...data } })
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: html })
      if (req.method() !== 'GET') {
        const body = req.postDataJSON()
        posts.push({ path, body })
        if (body.action === 'mission') selection = { mapper: body.mapper, planner: body.planner }
        if (body.action === 'stop') selection = null
      }
      if (path === '/api/connection')
        return json({
          offline: false,
          connected: true,
          missionPlans: true,
          host: '172.27.21.95',
          profile: 'cug_wireless',
          disabled: [],
          port: 22222,
        })
      if (path === '/api/humble')
        return json({
          planVersion: 1,
          verified: true,
          phase: selection ? '正在启动' : '已停止',
          running: !!selection,
          kind: selection ? 'mapping' : '',
          blockers: ['尚未指定场地地图'],
          selection,
        })
      if (path === '/api/algorithms') return json({ algorithms })
      return json({ procs: {} })
    })
    await page.goto(origin + '/#algorithms')
    const select = (label) => page.getByRole('combobox', { name: label, exact: true })
    const mapper = select('定位与建图'),
      planner = select('作业与规划')
    const btn = (name) => page.getByRole('button', { name, exact: true })
    await page.getByText('已匹配机载目录').waitFor()
    await mapper.selectOption('fastlio_go2w_r1')
    await planner.selectOption('off')
    if (process.env.SNAP) await page.screenshot({ path: 'algorithms.png' })
    await btn('进入作业主台').click()
    assert.equal(await mapper.inputValue(), 'fastlio_go2w_r1')
    assert.equal(await planner.inputValue(), 'off')
    await mapper.selectOption('lio_sam')
    assert.equal(await mapper.inputValue(),"lio_sam")
    await planner.locator('option[value="explore"][disabled]').waitFor({state:"attached"})
    await mapper.selectOption('fast_lio')
    await planner.selectOption('prior')
    assert(await btn('启动先验图定位').isDisabled())
    await planner.selectOption('octo_d1')
    await mapper.selectOption('fastlio_go2w_r1')
    await page.reload()
    await page.getByText('已匹配机载目录').waitFor()
    await btn('进入作业主台').click()
    assert.equal(await mapper.inputValue(), 'fastlio_go2w_r1')
    assert.equal(await planner.inputValue(), 'octo_d1')
    assert.equal(posts.length, 0)
    if (process.env.SNAP) await page.screenshot({ path: 'mission.png' })
    await btn('开始建图').click()
    await btn('停止建图').waitFor()
    assert(await mapper.isDisabled())
    assert(await planner.isDisabled())
    assert.deepEqual(posts, [
      {
        path: '/api/humble',
        body: { action: 'mission', mapper: 'fastlio_go2w_r1', planner: 'octo_d1' },
      },
    ])
    await btn('停止建图').click()
    await btn('开始建图').waitFor()
    assert.equal(posts[1].body.action, 'stop')
    assert.deepEqual(errors, [])
    console.log(
      'PASS selector, shared plan, persistence, compatibility, manual start/stop, no automatic motion',
    )
  } finally {
    await browser.close()
  }
})().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
