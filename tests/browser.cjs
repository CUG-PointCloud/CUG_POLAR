const { chromium } = require('playwright')
const output =
  process.env.GO2W_PREVIEWS ||
  require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'go2w-'))
console.log('Browser test output', output)
const path = require('path'),
  { pathToFileURL } = require('url'),
  assert = require('node:assert/strict')
;(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.BROWSER_BIN,
    args: ['--disable-background-networking', '--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
  })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true })
  const errors = []
  page.on('pageerror', (e) => {
    console.error('PAGE ERROR', e)
    errors.push(e)
  })
  page.on('request', (req) => {
    if (req.url().startsWith('http')) errors.push(req.url())
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.error(msg.text().slice(0, 150))
  })
  page.setDefaultTimeout(5000)
  const snap = async (name) => {
    await page.waitForTimeout(300)
    await page.screenshot({ path: output + '/' + name + '.png', fullPage: true })
  }
  const btn = (name) => page.getByRole('button', { name, exact: true })
  const click = async (n) => await btn(n).first().click()
  const download = async (n, file, base = page) => {
    const [d] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      base.getByRole('button', { name: n, exact: true }).first().click(),
    ])
    await d.saveAs(output + '/' + file)
  }
  try {
    await page.goto(pathToFileURL(path.resolve('dist/Go2W.html')).href)
    await snap('initial')
    await page.setViewportSize({ width: 1280, height: 720 })
    await snap('smaller')
    await page.setViewportSize({ width: 1440, height: 900 })
    await click('硬件接入')
    await snap('hardware')
    await page.getByLabel('采样率 · Hz', { exact: true }).selectOption('100')
    await click('应用并另存版本')
    await download('导出 YAML', 'hardware.yaml')
    await click('传感体检')
    await click('手动')
    await click('开始录制')
    await click('硬件接入')
    assert(await page.getByLabel('设备 IP').isDisabled())
    await click('传感体检')
    await page.waitForTimeout(900)
    await click('停止并保存')
    await snap('saved')
    await download('CSV', 'segment.csv')
    await click('关闭')
    await click('作业主台')
    await click('Nav2 · A*')
    assert(await btn('确认方案 · 进入作业主台').isDisabled())
    await snap('algorithm')
    await click('遥控建图')
    await click('确认方案 · 进入作业主台')
    await click('开始建图')
    await page.waitForTimeout(2400)
    await snap('mission')
    await click('停止并保存')
    await click('算法方案')
    await click('已知地图导航')
    await click('确认方案 · 进入作业主台')
    await click('俯视')
    const bb = await page.locator('.go2-scene').boundingBox()
    await page.mouse.click(bb.x + bb.width * 0.65, bb.y + bb.height * 0.5)
    await snap('prior')
    await download('PGM', 'map.pgm')
    await page.locator('input[type=file]').setInputFiles(output + '/map.pgm')
    await page
      .getByText(/map.pgm ·/)
      .first()
      .waitFor()
    await click('俯视')
    await snap('map-before')
    await page.mouse.click(bb.x + bb.width * 0.5, bb.y + bb.height * 0.5)
    await snap('map-pose')
    await page.mouse.click(bb.x + bb.width * 0.65, bb.y + bb.height * 0.5)
    await snap('map-goal')
    await download('路线 CSV', 'route.csv')
    assert(
      require('fs')
        .readFileSync(output + '/route.csv', 'utf8')
        .split('\n').length > 10,
    )
    await snap('user-map')
    await click('地图管理')
    await click('同步回放')
    await page.getByText('DEMO-OFFICE-01').click()
    await page.getByText('00:14 · IMU 抖动').click()
    await page.getByLabel('双 IMU 对比').click()
    await snap('replay')
    await download('MCAP', 'demo.mcap')
    await download('完整 ZIP', 'demo.zip')
    await page.locator('input[type=file]').setInputFiles(output + '/demo.mcap')
    await page.getByText(/^IMP-/).first().waitFor()
    await click('播放')
    await page.waitForTimeout(470)
    await click('暂停')
    await snap('import')
    await click('传感体检')
    await click('切换主题')
    await snap('light')
    await click('E-STOP')
    await click('关闭')
    assert(await btn('开始录制').isDisabled())
    await page.reload()
    await page.getByText('已保存 3').waitFor()
    await click('开始录制')
    await page.getByText('REC', { exact: false }).first().waitFor()
    await page.getByRole('dialog').waitFor({ timeout: 15000 })
    await download('CSV', 'timed.csv')
    assert.equal(
      require('fs')
        .readFileSync(output + '/timed.csv', 'utf8')
        .trim()
        .split('\n').length,
      2001,
    )
    await click('关闭')
    await page.setViewportSize({ width: 390, height: 844 })
    await snap('phone')
    console.log('END TO END OK', errors)
    assert.equal(errors.length, 0)
  } catch (e) {
    await snap('fail')
    throw e
  } finally {
    await browser.close()
  }
})()
