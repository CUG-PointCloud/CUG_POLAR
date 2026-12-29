# Go2-W · Lichtblick 测绘工作台

这是基于 Lichtblick Web 1.32.1 和官方扩展接口开发的中文工作台。React 与 TypeScript 界面有两个入口，共用传感器显示、三维视口、数据模型和归档代码。无需登录或外网即可查看预打包版本。

## 在本机打开

完整包可在根目录双击 [start.command](start.command) 或 [start.bat](start.bat)。先看界面可打开 [原生版截图](previews/lichtblick.png)、[传感体检](previews/sensors.png)、[航点预览](previews/navigation.png) 和 [同步回放](previews/playback.png)。

| 目的 | 入口 | 操作 |
| --- | --- | --- |
| 使用定制 Lichtblick | [macOS 启动器](dist/Lichtblick/start.command) 或 [Windows 启动器](dist/Lichtblick/start.bat) | 解压整个项目，需要 Python 3。保持终端开启，默认打开本机 8765 端口。停止时在终端按 Ctrl+C |
| 快速演示五步操作、接入机载服务 | [Go2W.html](dist/Go2W.html) | 双击即可，不需要服务器。默认进入离线模拟体检。建议使用 Edge 或 Chrome |
| 已有 Lichtblick | [go2w-survey.foxe](dist/go2w-survey.foxe) | 将文件拖到宿主窗口安装，再在添加面板中选择 Go2-W Survey |
| 测试原生回放 | [Go2W-demo.mcap](dist/Lichtblick/web/Go2W-demo.mcap) | 原生包默认打开。可直接拖进自己的 Lichtblick |
| 部署 ROS 2 节点 | [机载部署与验收](onboard/README.md) | 复制源码到 Ubuntu 22.04 / ROS 2 Humble 后按文档编译，先不开建图 |

若系统无法双击启动脚本，可在项目根目录执行以下命令，浏览器打开 [本机工作台](http://127.0.0.1:8765/)。主程序保留英文菜单，扩展面板使用中文。原生宿主的本地安装方法与预装细节见 [原生包说明](native/README.md)。

```sh
python3 dist/Lichtblick/start.py
```

**动手前请区分数据来源。** 主机默认播放的 30 秒办公室示例是合成数据。原生面板只读接收宿主帧，底部时间轴属于 Lichtblick。点击状态栏中的“独立工作台”才会另开完整操作界面。独立工作台左上角的“离线演示”可以切换到有线或校园网连接。切换后示例点云不会混入实测帧。原生回放和独立工作台各有自己的时钟、数据源和操作锁。

**当前版本不控制底盘。** 路线预览没有运动输出，未实现物理急停。模拟界面的 E-STOP 和实机界面的“操作锁”只阻止本工作台再提交管理请求，无法停止其他控制器或直接制动。停止录制、停止建图和停止底盘是不同操作。继续使用原厂遥控器与原厂避障。未上机验证前，请勿把限速、心跳、零外参或模拟位置视为已生效的安全配置。

## 体验一趟作业

1. **硬件接入**。从演示默认值开始，检查 XT-16 地址、点时间、335L 采样率、DDS 和三组外参。外参按米、弧度、毫秒输入。修改后点击“应用并另存版本”，可导出 YAML。模拟握手不检测实机。实机保存只校验、版本化和归档配置，厂商驱动和外参仍须单独设置、核验。
2. **传感体检**。左键旋转，滚轮缩放，Shift 拖动平移，俯视模式直接拖动平移。图层可调，视口右上角可切换沉浸模式。切换 IMU，点击 X、Y、Z 分别隐藏各条曲线。Z 去重力只影响曲线，原始读数与 CSV 保留重力。σ 是最近四秒内原始 az 的总体标准差，运动时会包含运动分量。选择两路 IMU、点云或图像后开始录制，可自动或手动结束。示例图像保存为每秒一张 JPEG，点云为一份 XYZ 快照。
3. **算法方案**。选择“遥控建图”“未知探索”或“已知地图导航”预设。也可自由加减功能。选择规划而关闭代价图、关闭依赖的相机或关闭主惯导合并输出会阻止确认。机身 IMU 会给出震动提醒。确认后进入作业页，作业期间配置锁定。
4. **作业主台**。遥控模式可开始与停止保存。探索模式可预览前沿或点选目标。已知图模式支持多点、循环和返航预览。在“俯视”中点击地图，查看路线、距离和航点。导入自己的地图后先点击起点，再添加航点。底部抽屉可以查看六轴、示例障碍和日志。
5. **同步回放**。选“办公室回环”，拖动时间轴或点击 IMU 抖动书签。双 IMU 对比展示模拟漂移。可导出 MCAP、CSV、JSON、PCD、PGM 和任务 ZIP。原生宿主中可点击“原生面板”，并排查看 3D、Plot 或 Image。拖入实际 MCAP 时，请核对话题名与坐标系。

本机配置保存到 localStorage，模拟片段和文件导入保存在 IndexedDB。换浏览器、文件地址、HTTP 端口或电脑时，存储空间可能不同。请导出后再移交。若浏览器限制本地持久存储，请直接导出。模拟录制只在当前页面生效。真实任务由机载服务驻留，地面重连先读取快照，状态不明时不要重新启动。

## 自有地图与采集数据

- PCD 支持带浮点 x、y、z 的 ASCII 及小端 binary。上限 128 MiB、800 万点、200 万栅格。未支持 binary_compressed。投影用 0.1 m 栅格，以高度低分位估计地面，将相对地面 0.14–1.4 m 内的点视作障碍，并只在地面回波邻域补齐小间隙。适合水平地面的室内试算，坡道、台阶、玻璃、悬空和遮挡区域都可能失真。
- PGM 支持 8 位 P5/P2。可同时选取 ROS 地图 YAML，读取 resolution、origin、negate、free_thresh、occupied_thresh。没有 YAML 时读取本平台导出的分辨率注释，否则使用 0.05 m/格，地图中心为原点。PGM 本身不保存完整位姿，外部地图应保留原始 YAML。未知栅格禁止通过。离线路径用八邻域 A* 或 Dijkstra 和缓冲区计算，未接 Nav2 执行器。导出的路线 CSV 仅含预览平面 x、y。
- 独立工作台支持小于等于 32 MiB 的六轴 CSV 和 256 MiB 的未压缩 ROS 2 MCAP。CSV 表头为 `t,source,wx,wy,wz,ax,ay,az`，t 单位为秒。MCAP 识别本项目的常用 ROS 2 话题。图像转为预览帧，PCD 导出为一帧 XYZ。示例中的深度预览是伪彩图。归档内 preview.mcap 不保留全部原始字段、标定或深度数值。保留机载原包，大包或分块压缩包请用原生播放器。
- 有线桥允许管理服务和传感器预览。校园网桥只提供查询、状态、里程计、遥测、压缩画面和告警。两端均按 [Humble rosbridge_server 参数](https://github.com/RobotWebTools/rosbridge_suite/blob/humble/rosbridge_server/scripts/rosbridge_websocket.py) 显式限制服务和话题，使用本机回环和 SSH 端口转发。启动桥后请粘贴终端给出的完整随机路径。实际网卡、环境、时钟、话题与中间件版本必须在机上核对。

## 交付范围与验证

| 阶段 | 当前可以验证 | 仍需现场或外部接入 |
| --- | --- | --- |
| P1 | 版本化参数、六轴波形与统计、选源定时录制、导出和回读 | XT-16、335L、LowState 的驱动参数下发、PTP、真实外参与连续五分钟无断流 |
| P2 | 管理节点、启动幂等、任务锁、断流冻结、MCAP 进程监督、轨迹和二进制 PCD 写出 | 机载只允许已审批的 335L + FAST-LIO2 遥控建图。需有现成驱动和 fast_lio，实测拔线保活、两趟闭环与地图质量 |
| P3 | 五步流程、方案拦截、事件跳转、示例轨迹对比、归档和离线体素重建命令 | 对比轨迹为模拟。重建复用已配准的点云和里程计，未重新求解惯导或着色建模 |
| P4 | 本地两种搜索算法、地图导入、航点与路线导出、只读远程连接代码 | 前沿、识别框、匹配度为演示。无真实 YOLO、Patchwork++、PGO、FAST-LIVO2、自动重定位、弱网自适应或自主运动 |

已在 macOS 的 Edge 中测试原生预装、时间轴跳转、三种原生面板、独立 HTML 离线打开、录制和导入导出。原生宿主可能对 200 Hz 话题给出高频提示。界面有预览抽样，原始帧数以 MCAP 为准。未接入机器狗或 ROS 2 运行环境，也未实测 Windows 和 Linux 启动器。

## 二次开发

- `src/index.tsx` 同时是 [Lichtblick 扩展入口](https://lichtblick-suite.github.io/docs/docs/extensions/introduction/) 和独立版入口。使用 Shadow DOM 隔离样式。原生订阅、桥接、服务限制、邻接面板配置在 `src/link.ts`。
- `src/App.tsx` 管理五步流程。`src/defaults.json` 为默认硬件参数，`src/core.ts` 提供预检，`src/scene/` 是点云、机器人示意模型、坐标转换及规划，`src/data/` 负责序列化和归档。
- `onboard/` 包含两个 ROS 2 包。`native/` 为上游 Web 发行版定制脚本。预装依赖 Lichtblick 1.32.1 的本地存储格式，升级时需重新验证。
- `dist/` 已含可直接运行的构建产物。仅重新开发需要 Node.js 22.13+ 或 24、npm 及依赖缓存或网络。锁定依赖版本见 package-lock.json。macOS、Linux 在工程根目录运行以下命令。

```sh
npm ci
npm run check
npm test
npm run build
cd onboard/go2w_survey
python3 -B -m unittest discover -s test -v
```

Python 测试建议安装 NumPy 以运行全部几何和重建验证。可选浏览器回归需要 Playwright 及 Chromium，使用 `npm install --no-save playwright` 后指定 `BROWSER_BIN` 为本机 Chromium 或 Edge 可执行文件，并在根目录运行 `npm run test:browser`。生成的截图和数据会写入新的临时目录。

要更新原生包，请按 [原生构建说明](native/README.md) 获取上游同版本包，再运行以下命令。普通使用无需下载这些依赖。

```sh
python3 native/package.py /path/to/lichtblick-web.tar.gz dist/Lichtblick/web/Go2W-demo.mcap
```

执行 `python3 release.py` 可在项目上一级生成含源码和运行文件的 ZIP。

上游许可和来源见 [原生包文档](native/README.md) 与 [MPL-2.0](native/LICENSE-MPL-2.0.txt)。扩展与独立版的第三方依赖声明见 [THIRD_PARTY_NOTICES.txt](dist/THIRD_PARTY_NOTICES.txt)。

