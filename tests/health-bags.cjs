// All requests and both live transports are intercepted before the page opens.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const html = fs.readFileSync(path.join(__dirname, '../dist/Go2W.html'), 'utf8')
  .replace('<div id="app"', '<div data-go2w-live="1" id="app"')
const origin = 'https://go2w-fixture.invalid'
const root = '/home/unitree/go2w_data/sessions'
const bag = {
  id: 'a'.repeat(64), name: 'T19700122_094915',
  path: root + '/T19700122_094915/raw/raw_bag', status: 'ready',
  files: ['raw_bag_0.db3'], size: 2024, messages: 12, duration: 1.5,
  topicCount: 1, topics: [{ name: '/Odometry', type: 'nav_msgs/msg/Odometry', messages: 12 }],
  modified: 111111, clockValid: false, profile: 'full',
}
const selection = { mapper: 'fastlio_go2w_r1', planner: 'off' }
const algorithms = [
  [selection.mapper, 'localization', 'FAST-LIO2 Go2-W R1 主 IMU 修复版'],
  ['single_bag_record', 'record', '单包多传感器同步录制'],
].map(([id, category, displayName]) => ({
  id, category, displayName, status: 'ready', statusText: 'Foxy 已就绪', rosTarget: 'ROS 2 Foxy',
  description: '', inputs: [], outputs: [], running: id === selection.mapper, canStart: true,
  path: '/home/unitree/go2w_algorithms/' + category + '/' + id,
}))
const xyz = (points) => Buffer.from(new Float32Array(points).buffer).toString('base64')
const cloud = xyz([0, 0, 0, 1, 0, 0, 0, 1, 0, 2, -1, 0.5])
const executablePath = [
  process.env.BROWSER_BIN,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((file) => file && fs.existsSync(file))

;(async () => {
  const browser = await chromium.launch({
    executablePath, headless: true,
    args: ['--disable-background-networking', '--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
  })
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
    const errors = [], posts = []
    await context.routeWebSocket('**/*', () => {})
    await context.route('**/*', async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      const endpoint = url.pathname
      const json = (data) => route.fulfill({ json: { ok: true, ...data } })
      if (req.method() === 'POST') posts.push({ endpoint, body: req.postDataJSON() })
      if (endpoint === '/') return route.fulfill({ contentType: 'text/html', body: html })
      if (endpoint === '/api/connection') return json({
        offline: false, connected: true, missionPlans: true, bagLibrary: true, bagReplay: true, mapLibrary: true,
        host: 'fixture.invalid', profile: 'cug_wireless', port: 22222, engine: 'python_sse', disabled: [],
      })
      if (endpoint === '/api/humble') return json({
        planVersion: 1, verified: true, running: true, kind: 'mapping', lio: true,
        phase: '建图中', blockers: [], selection,
      })
      if (endpoint === '/api/algorithms') return json({ algorithms })
      if (endpoint === '/api/bags/list') return json({ root, items: [bag] })
      if (endpoint === '/api/bags/window') return json({block:0,duration:1.5,warnings:{},tracks:[
        {kind:'odom',frame:'odom',name:'/Odometry',rows:[[.1,1.25,-.25,.1,0]]},
      ]})
      if (endpoint === '/api/vscode/open') return json({ remotePath: bag.path, message: '模拟打开成功' })
      return json({ mode: 'fastlio', enableMotion: false, estop: false, procs: { fastlio: true } })
    })
    const page = await context.newPage()
    page.on('pageerror', (err) => errors.push(err.message))
    page.setDefaultTimeout(10000)
    await page.addInitScript(() => {
      // Re-send the current sample to keep the mock stream fresh during UI waits.
      const streams = new Set()
      window.EventSource = class {
        constructor(url) {
          if (new URL(url, location.href).pathname === '/stream') streams.add(this)
        }
        close() { streams.delete(this) }
      }
      const tick = () => {
        if (!window.fixtureBatch) return
        for (const stream of streams) stream.onmessage?.({ data: JSON.stringify(window.fixtureBatch) })
      }
      window.fixturePush = (batch) => { window.fixtureBatch = batch; tick() }
      setInterval(tick, 150)
    })
    const publish = (t, x, y) => page.evaluate((batch) => window.fixturePush(batch), {
      xt: xyz([0, 0, 0]), xtCount: 1, frames: 1, reg: cloud, regCount: 1,
      map3d: cloud, map3dSource: 'fastlio_voxel', channels: [],
      ekfOdom: { x, y, z: 0, yaw: 0, vx: 1, vy: 0, wz: 0, t }, ekfOdomCount: 1,
    })
    const btn = (name) => page.getByRole('button', { name, exact: true })
    const missionPose = (pattern) => page.locator('.liveMission .dockBox').filter({ hasText: pattern }).waitFor()
    const healthPose = (pattern) => page.locator('.healthMapPosition:not(.warn)').filter({ hasText: pattern }).waitFor()
    const first = /1\.25[\s\S]*-0\.50?/
    const second = /2\.5(?:0)?[\s\S]*-1\.25/

    await page.goto(origin + '/#mission')
    await btn('停止建图').waitFor()
    await publish(100, 0, 0)
    await btn('里程计').click()
    await missionPose(/x=0\.00\s+y=0\.00/)
    await publish(101, 1.25, -0.5)
    await missionPose(first)
    await btn('传感体检').click()
    await page.getByRole('heading', { name: '实时建图点云', exact: true }).waitFor()
    await healthPose(first)
    await publish(102, 2.5, -1.25)
    await healthPose(second)
    await page.getByRole('button', { name: /切换\s*XT-16/ }).click()
    await page.getByRole('heading', { name: /XT-16.*点云/ }).waitFor()
    await btn('作业主台').click()
    await btn('停止建图').waitFor()
    await btn('里程计').click()
    await missionPose(second)

    await btn('算法方案').click()
    const recorder = page.locator('.scenarioCard').filter({ hasText: '单包多传感器同步录制' })
    await recorder.getByRole('button', { name: '录包管理' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('group', { name: '录包列表' }).getByText(bag.name, { exact: true }).waitFor()
    assert.equal(await dialog.getByLabel('机载录包路径').inputValue(), bag.path)
    await dialog.getByRole('button', { name: '用 VS Code 打开录包' }).click()
    await dialog.getByText('模拟打开成功').waitFor()
    assert(posts.some((p) => p.endpoint === '/api/bags/list'))
    assert.deepEqual(posts.filter((p) => p.endpoint !== '/api/bags/list'), [
      { endpoint: '/api/vscode/open', body: { scope: 'bag', id: bag.id } },
    ])
    await dialog.getByRole('button', {name:'同步回放'}).click()
    await page.getByText(/X 1.25.*Y -0.25/).waitFor()
    assert.equal(await page.getByLabel('选择机载录包').inputValue(),bag.id)
    assert(await btn('手动控制').isDisabled())
    assert.deepEqual(posts.at(-1),{endpoint:'/api/bags/window',body:{id:bag.id,block:0}})
    await btn('建图成果分析').click()
    await btn('本机归档').click()
    await btn('导入 MCAP / CSV').waitFor()
    assert.deepEqual(errors, [])
    console.log('PASS mission and health coordinates, XT-16 switch, recording list and VS Code request')
  } finally {
    await browser.close()
  }
})().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
