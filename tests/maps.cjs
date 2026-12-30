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
    const fixture = Array.from({ length: 100 }, (_, i) =>
      [i % 10, Math.floor(i / 10), i % 3 ? 0 : 0.4].join(' '),
    ).join('\n')
    const sample = Buffer.from(
      'VERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\nWIDTH 100\nHEIGHT 1\nPOINTS 100\nDATA ascii\n' +
        fixture,
    )
    const read = (key) => (process.env[key] ? fs.readFileSync(process.env[key]) : sample)
    const a = read('R1'),
      b = read('SAM')
    const items = [
      {
        id: 'a',
        name: 'fastlio_go2w_r1_1798604870784.pcd',
        folder: 'fastlio_ws/maps',
        algorithm: 'FAST-LIO2 R1',
        size: a.length,
        latest: true,
      },
      {
        id: 'b',
        name: 'GlobalMap.pcd',
        folder: 'lidar_maps/lio_sam_conv',
        algorithm: 'LIO-SAM',
        size: b.length,
      },
    ]
    let source
    await page.routeWebSocket('**/*', () => {})
    await page.route('**/*', async (route) => {
      const req = route.request(),
        path = new URL(req.url()).pathname
      const json = (data) => route.fulfill({ json: { ok: true, ...data } })
      if (path === '/') return route.fulfill({ contentType: 'text/html', body: html })
      if (req.method() !== 'GET') {
        const body = req.postDataJSON()
        posts.push({ path, body })
        if (path === '/api/maps/list') return json({ items })
        if (path === '/api/maps/read')
          return route.fulfill({
            contentType: 'application/octet-stream',
            body: body.id === 'b' ? b : a,
          })
        if (path === '/api/maps/rename') {
          items[0] = { ...items[0], id: 'new', name: body.name + '.pcd' }
          return json({ items, id: 'new' })
        }
        if (path === '/api/maps/prior') {
          source = { name: items[0].name, floor: body.floor }
          return json({})
        }
      }
      if (path === '/api/connection')
        return json({
          offline: false,
          connected: true,
          missionPlans: true,
          mapLibrary: true,
          host: 'go2w',
          profile: 'cug_wireless',
          disabled: [],
          port: 22222,
        })
      if (path === '/api/humble')
        return json({
          planVersion: 1,
          running: false,
          kind: '',
          verified: true,
          phase: '已停止',
          blockers: ['等待核实标定'],
          priorSource: source,
        })
      if (path === '/api/algorithms') return json({ algorithms })
      return json({ procs: {} })
    })
    const btn = (name) => page.getByRole('button', { name, exact: true })
    await page.goto(origin + '/#maps')
    await btn('俯视').click()
    await btn('复位 3D').click()
    const tone = page.getByLabel('高程色带')
    assert.equal(await tone.inputValue(), 'enhanced')
    await page.getByText(/局部高程 Z.*高差/).waitFor()
    const ramp = page.locator('.cloudRamp')
    const initial = await ramp.innerText()
    await tone.selectOption('full')
    if (process.env.R1) assert.match(await ramp.innerText(), /-4.70.*5.91/s)
    await tone.selectOption('strong')
    if (process.env.R1) assert.notEqual(await ramp.innerText(), initial)
    await tone.selectOption('enhanced')
    if (process.env.R1) {
      const rect = await page.locator('.cloudStage canvas').boundingBox()
      for (let n = 0; n < 15; n++) {
        await page.mouse.move(rect.x + rect.width * 0.5, rect.y + rect.height * (0.38 + 0.02 * n))
        await page.waitForTimeout(65)
        if (await page.locator('.cloudReading').textContent()) break
      }
      assert.match(await page.locator('.cloudReading').textContent(), /局部高程 Z.*X.*Y/)
    }
    if (process.env.SNAP) await page.screenshot({ path: 'map.png' })
    await page.getByLabel('对比地图').selectOption('b')
    await page.getByText(/B 比 A/).waitFor()
    assert.equal(await ramp.count(), 2)
    if (process.env.SNAP) await page.screenshot({ path: 'compare.png' })
    const d = page.waitForEvent('download')
    await btn('下载原图').click()
    assert.deepEqual(fs.readFileSync(await (await d).path()), a)
    await btn('重命名').click()
    await page.getByLabel('新地图名').fill('西区教学楼')
    await btn('确认改名').click()
    await page.getByText('西区教学楼.pcd', { exact: true }).waitFor()
    await btn('预览栅格').click()
    await page.getByLabel('二维投影预览').waitFor()
    await btn('导入巡检').click()
    await page.getByLabel('西区教学楼.pcd 巡检点编辑地图').waitFor()
    await btn('地图管理').click()
    await btn('导入重定位').click()
    await page.getByText(/先验地图 · 西区教学楼/).waitFor()
    assert.equal(await page.getByLabel('作业与规划', { exact: true }).inputValue(), 'prior')
    assert(await btn('启动先验图定位').isDisabled())
    const payload = posts.find((p) => p.path === '/api/maps/prior').body
    assert.equal(payload.id, 'new')
    assert.equal(Buffer.from(payload.cells, 'base64').length, payload.width * payload.height)
    await btn('地图管理').click()
    await btn('同步回放').click()
    await page.getByText(/回放模式 · 已禁用/).waitFor()
    await btn('地图与点云').click()
    await btn('地图巡检').click()
    await page.getByLabel('西区教学楼.pcd 巡检点编辑地图').waitFor()
    assert(posts.every((p) => p.path.startsWith('/api/maps/')))
    assert.deepEqual(errors, [])
    console.log('PASS map preview, compare, download, rename, patrol, prior, replay, no motion')
  } finally {
    await browser.close()
  }
})().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
