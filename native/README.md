# Go2-W · Lichtblick 原生工作台

## 启动

将发行包完整解压到本机，使用 Python 3 启动。浏览器需要支持 WebGL 2 和本地存储。以下操作无需外网。

- macOS 双击 `start.command`，Windows 双击 `start.bat`。
- Linux 或 macOS 也可在发行目录执行 `python3 start.py`。Windows 可运行 `py -3 start.py`。
- 启动器只监听本机回环地址。保持终端开启。如浏览器未自动打开，请访问 [原生工作台](http://127.0.0.1:8765/)。按 Ctrl+C 停止服务。

## 查看数据

首次启动自动加载 **Go2-W Survey** 扩展，以单面板布局打开 `web/Go2W-demo.mcap`。示例包含约 30 秒模拟数据。原生宿主菜单为英文，扩展面板为中文。

1. 点窗口底部的播放键，或拖动最下方的 Lichtblick 时间轴。面板随宿主帧更新，图像和惯导曲线使用各自采样频率。若出现高频话题提示，示例中的主 IMU 为 200 Hz。
2. 在 Go2-W 状态栏点 **原生面板**，再选 **3D**、**Image** 或 **Plot**。相邻区域分别显示地图点云、彩色图像或角速度曲线。示例对应 `/lidar_points` 的 `map` 坐标系、`/camera/color/image_raw/compressed` 和 `/camera/gyro_accel/sample.angular_velocity` 的三个分量。自有文件的话题或坐标系不同时，点击原生面板的齿轮修改设置。
3. 拖入自有 MCAP 文件切换数据源。扩展只读接收宿主消息，不能在宿主回放时控制实机。侧栏和布局会保存在当前浏览器。若移除了扩展面板，从左上角 **Add panel** 搜索并添加 **Go2-W Survey**。
4. 要体验完整五步模拟流程或使用机载管理服务，请点 Go2-W 状态栏的 **独立工作台**，或访问 [独立工作台](http://127.0.0.1:8765/Go2W.html)。也可直接双击 `web/Go2W.html` 离线演示。独立工作台有自己的数据源、录制与回放时间轴，不会自动接管原生宿主连接。通过文件路径和 HTTP 打开的浏览器存储相互独立，换电脑前请先导出数据。

## 构建与来源

原生包采用 [Lichtblick Web 1.32.1](https://github.com/lichtblick-suite/lichtblick/releases/tag/v1.32.1)。压缩包 `lichtblick-web.tar.gz` 的 SHA-256 为 `566996165056a81a2c191cb4117433b46dda37b247b8c031367c1bb38bffb210`。从项目源码目录完成 `node build.mjs` 后，可执行以下命令重新打包。第二个参数请使用可公开演示的模拟 MCAP，打包后该文件会作为本地默认示例随应用分发。

```bash
python3 native/package.py /path/to/lichtblick-web.tar.gz /path/to/Go2W-demo.mcap
```

入口使用上游默认布局变量。预装脚本按 1.32.1 的 IndexedDB 格式注册本地扩展，之后由 Lichtblick 自身的加载器读取 `.foxe`。首次运行默认收起左侧栏，后续保留已有布局及偏好。若浏览器已有手动安装的同名扩展，启动器不会覆盖。可在扩展管理中移除旧版后刷新。

Lichtblick 源代码版权归 Bayerische Motoren Werke Aktiengesellschaft (BMW AG) 及原贡献者所有，以 Mozilla Public License 2.0 许可分发。完整许可见 `LICENSE-MPL-2.0.txt`。上游对应版本可在 [v1.32.1 源代码](https://github.com/lichtblick-suite/lichtblick/tree/v1.32.1) 获取。本发行包保留上游原生脚本和运行资源，在入口 HTML 设置标题并加载本地预装脚本。变更源码随附于 `package.py` 与 `bootstrap.js`。本定制版由本地项目开发，未经上游官方认证。
