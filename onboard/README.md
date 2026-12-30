# Go2-W 机载采集、建图与离线重建

这部分运行在机载 Ubuntu 22.04 / ROS 2 Humble 上。桌面离线演示不需要安装它。软件分成两个 ROS 包，`go2w_survey_interfaces` 定义服务，`go2w_survey` 提供任务管理、受限桥接和离线重建三个命令。

**先做静态体检，再开建图。** 本版只在真实设备上开放 Gemini 335L 同步 IMU + XT-16 + FAST-LIO2 遥控建图。Web 端不会获取底盘控制权。机载程序只发布任务状态、遥测、告警及可选的机身 IMU，未实现运动、物理制动、遥控器接管判定或解锁。界面中的限速和心跳值用于校验、归档。保留原厂避障和遥控器，不启动其他导航控制程序。

## 1 · 安装和自检

在开发机上运行单元测试只需要 Python 3.9 以上。安装 NumPy 后可以覆盖点云转换和体素重建，测试从仓库的 `src/defaults.json` 读取前端配置样例。

```bash
cd Go2W_Lichtblick/onboard/go2w_survey
python3 -B -m unittest discover -s test -v
```

部署时将整个 `Go2W_Lichtblick` 项目复制到机载机，例如放在 `~/Go2W_Lichtblick`。先安装或离线准备 ROS 2 Humble、colcon、相机和雷达驱动、匹配本机的 FAST-LIO2。保留已验证的 CycloneDDS、ROS 域、物理网卡与传感器时钟设置。以下命令假定已配置 Ubuntu 的 ROS 软件源，离线机可使用提前准备的对应软件包。

```bash
sudo apt install python3-colcon-common-extensions python3-numpy python3-yaml \
  ros-humble-ros2bag ros-humble-rosbag2-py ros-humble-rosbag2-storage-mcap \
  ros-humble-rosbridge-server
source /opt/ros/humble/setup.bash
mkdir -p "$HOME/go2w_survey_ws" "$HOME/go2w_cfg"
cd "$HOME/go2w_survey_ws"
colcon build --base-paths "$HOME/Go2W_Lichtblick/onboard" --packages-up-to go2w_survey
source install/setup.bash
ros2 interface show go2w_survey_interfaces/srv/Survey
ros2 pkg executables go2w_survey
ros2 bag record --help
cp -n "$HOME/Go2W_Lichtblick/onboard/go2w_survey/profile.json" "$HOME/go2w_cfg/profile.json"
```

每个机载终端应加载同一套 ROS、设备和工作空间环境。先核实 `ros2 topic list -t` 和 `ros2 topic info -v /lidar_points`。用实测话题名修改 `~/go2w_cfg/profile.json`，保留所有字段。初次运行保持 `approvedVersion` 和 `fastlioParams` 为空，这样可以独立进行体检、录制与配置归档。

| 数据流 | 示例话题 | 格式与检查 |
|---|---|---|
| 335L | `/camera/gyro_accel/sample` | `sensor_msgs/msg/Imu`，角速度 rad/s，加速度 m/s²。确认同步合并和系统时间 |
| 机身备用 | `/go2w/body/imu` | `sensor_msgs/msg/Imu`，可用下文的只读转换器 |
| 原厂雷达备用 | `/utlidar/imu` | `sensor_msgs/msg/Imu`，只观察 |
| XT-16 | `/lidar_points` | `sensor_msgs/msg/PointCloud2`，检查 XYZ、ring 和 t、time、timestamp、offset_time 中的一种。点时间单位和含义还需与驱动、算法核对 |
| RGB / 深度 | `/camera/color/image_raw`、`/camera/depth/image_raw` | `sensor_msgs/msg/Image`，同级 `camera_info` 提供内参。校园网预览另需提供 `/camera/color/image_raw/compressed` |
| 位姿 | `/Odometry` | `nav_msgs/msg/Odometry`，默认父系 `camera_init`，子系 `body` |
| 已配准点云 | `/cloud_registered` | `sensor_msgs/msg/PointCloud2`，同一世界系下的单帧，避免重复累加整幅图 |
| 快照 / 遥测 / 告警 | `/survey/status`、`/go2w/telemetry`、`/go2w/alert` | `std_msgs/msg/String`，前两项是 JSON，末项是文字 |

配置内每个外参依次取 tx、ty、tz、roll、pitch、yaw、时间偏移，单位是 m、rad、ms。`base_lidar`、`base_camera`、`lidar_imu` 均采用“左侧坐标系 ← 右侧传感器”的变换。默认零值仅作占位。需另行核实 335L 光学系与 IMU 轴、相机时间偏移正负号及 FAST-LIO 的外参约定。已有工程 `Go2W_MPPI/fastlio_split/rig.yaml` 也使用 `camera_init/body`。导出的轨迹处于该原生坐标系；如需 REP-105 的 `odom → base_link`，另行使用实测安装变换和已有 TF 适配器。

## 2 · 启动服务与连接地面端

先启动机载传感器驱动。通过机载本地终端或独立的 tmux 会话运行管理节点，避免 SSH 会话断开时结束进程。新窗口中执行

```bash
source "$HOME/go2w_survey_ws/install/setup.bash"
ros2 run go2w_survey survey_manager_node
```

若已加载宇树 `unitree_go` 消息工作空间，可在上述命令后加 `--ros-args -p enable_lowstate:=true`。转换器按配置从 `/lowstate` 或 `/lf/lowstate` 读取数据，对应 DDS 的 `rt/lowstate` 或 `rt/lf/lowstate`。由于 [LowState 消息](https://github.com/unitreerobotics/unitree_ros2/blob/master/cyclonedds_ws/src/unitree/unitree_go/msg/LowState.msg) 没有标准 ROS Header，转换后的 IMU 使用机载接收时间。只用于对比。状态提供电量、原始电机温度数组和姿态，暂不推断轮端索引和遥控器在线状态。未启用该选项时可独立提供 `/go2w/body/imu`，避免重复发布。

在另一个机载终端检查服务，再启动有线桥接

```bash
source "$HOME/go2w_survey_ws/install/setup.bash"
ros2 service call /survey/query go2w_survey_interfaces/srv/Survey "{request_json: '{}'}"
ros2 run go2w_survey survey_bridge wired
```

在地面电脑的独立终端转发本地端口，将 `user@onboard` 换成实际 SSH 用户和机载主机名。

```bash
ssh -N -L 127.0.0.1:9090:127.0.0.1:9090 user@onboard
```

在地面端选择有线模式，粘贴机载桥接进程打印的完整 `ws://127.0.0.1:9090/随机路径`。随机路径每次启动桥接时更新。校园网只读模式使用 `ros2 run go2w_survey survey_bridge campus`，将 SSH 命令中两处 9090 换为 9091，地面端选择校园网并粘贴该进程显示的地址。

桥接按 [Humble rosbridge_server 的命令行定义](https://github.com/RobotWebTools/rosbridge_suite/blob/humble/rosbridge_server/scripts/rosbridge_websocket.py) 检查所需开关，仅监听回环接口。两种模式都显式禁止话题发布和 Action，使用独立的订阅和服务白名单。校园网只开放查询、状态、遥测、告警、位姿和压缩图像。部分 rosbridge 版本会额外允许 `/rosapi/*`，此启动器不启动 rosapi。请勿同时启动未限制权限的另一套桥接或将端口暴露到校园网。随机路径不能替代身份认证，SSH 通道仅交给受信的操作人员。若运行时报告桥接版本不兼容，安装支持这些开关的 Humble 版本后再检查。

## 3 · 录制与遥控建图

1. 在硬件页核对参数并保存，再执行握手。保存会校验配置、生成版本，并在启用 LowState 转换器时切换只读通道。厂商驱动、DDS 网卡、设备时钟与标定仍需单独配置和验证。时钟落后超过 500 ms、超前超过 100 ms，消息字段不全或时间戳倒退时不计为新鲜数据。
2. 在传感体检页先勾选主 IMU，采集 10 秒。逐步加入备用 IMU、点云、图像。图像会同时录 RGB 和深度。定时由机载端管理，手动录制由同一任务编号显式停止。请以 `saved` 及文件检查为完成标志。录制使用 [ros2 bag record](https://github.com/ros2/rosbag2/blob/humble/ros2bag/ros2bag/verb/record.py) 输出 MCAP，以 2 GiB 为分段阈值。磁盘接近 `reserveGB` 时请求收尾。未压缩 RGB-D 数据量较大，先用短片估算持续写入带宽和剩余时长。
3. 建图前，停机检查 `~/Go2W_Data/configs/current.json` 的版本号和相应 `.yaml`。逐项比对实际驱动设置、时间、外参、话题和本机已调通的 FAST-LIO 参数。实测确认后在硬件页标记外参已核验并保存最终版本。将**最终版本号**填入 `~/go2w_cfg/profile.json` 的 `approvedVersion`，将实际 FAST-LIO 参数 YAML 的绝对路径填入 `fastlioParams`，随后重启管理节点。每次另存配置都会产生新版本。勿把模拟值当作实测外参。
4. 确认 `ros2 pkg executables fast_lio` 包含 `fastlio_mapping`，参数文件读入同一雷达及 335L IMU，输出约定的位姿和单帧世界点云。关闭其他 FAST-LIO 实例，保留传感器驱动。工作台选择 335L、RGB-D、FAST-LIO2、录包、PCD 和关闭规划。管理节点先拉起录包进程，在发现 MCAP 文件后调用本机 `fast_lio/lib/fast_lio/fastlio_mapping`，传入本次冻结的参数。定位确认后再进行原厂遥控建图。
5. 主 IMU、XT-16 或定位输出超时后，状态进入 `degraded`，地图停止增长，保留原始录制，直至人工停止或磁盘达到保留阈值。恢复数据流不会自动恢复本次建图。失败记录保留供诊断。地面掉线不影响机载进程，重连先查快照。若机载进程本身异常退出，保留的 `active.json` 会拦截新任务。核对日志、残留进程和原始包后，停机将该标记另行归档，再重新启动。系统不会擅自重新建图。

## 4 · 成果与重建

默认数据根目录为 `~/Go2W_Data`，可用 ROS 参数 `output` 修改。每次体检和建图都会生成独立目录。机载的 YAML 文档使用 YAML 1.2 支持的 JSON 语法。将整个任务目录复制回地面机，可用 Lichtblick 打开原始 MCAP。

| 任务内相对路径 | 内容 |
|---|---|
| `session.yaml` | 编号、版本、方案、状态、告警、每话题消息数、有效帧频、最大间隔与延时。payloadBytes 只统计图像和雷达 data 长度 |
| `calibration/` | 硬件快照、profile、可用的相机内参以及建图时的 FAST-LIO 参数。缺失内参记录在 missingIntrinsics |
| `raw/` | MCAP 分段及 metadata.yaml，收尾检查所选话题是否非空 |
| `segments/` | 片段摘要 summary.json、所选 IMU 的 imu.csv。时间列为秒，噪声 σ 为原始 az 的总体标准差 |
| `runs/fastlio_001/` | 世界系下累计的二进制 XYZ map.pcd 与 traj.csv，位姿列为 t,x,y,z,qx,qy,qz,qw |
| `logs/` | 阶段切换、告警、录制和定位进程输出 |

选择本版正常收尾的建图任务，在安装了 ROS 2 Humble 工作空间的机器上执行。按需要在下面两种方式中选择一种。

```bash
source "$HOME/go2w_survey_ws/install/setup.bash"
TASK="$HOME/Go2W_Data/替换为任务编号"
ros2 run go2w_survey rebuild_survey "$TASK" --voxel 0.05
ros2 run go2w_survey rebuild_survey "$TASK" --options "$HOME/Downloads/rebuild.json"
```

选项文件只接受 `{"voxel":0.05}` 这一个键，单位为米，范围 0.02 到 0.5。工具使用 [rosbag2_py 的顺序读取接口](https://github.com/ros2/rosbag2/blob/humble/rosbag2_py/test/test_sequential_reader.py) 读取本次 MCAP 中已配准的 `/cloud_registered` 和 `/Odometry`，不发布任何消息。每个体素取所有入格点的加权质心，使用 SQLite 临时索引控制内存占用。程序不会重新估计惯性轨迹、重新定位或为点云着色。每次写入新的 `runs/rebuild_时间_编号/`，保留原始结果。质量摘要中的 `endToStartM` 表示轨迹首尾距离，是否存在闭环误差须结合实际起终点判断。

## 5 · 服务与验收

服务类型均为 `go2w_survey_interfaces/srv/Survey`。请求字段 `request_json` 和响应字段 `response_json` 都是字符串。成功时返回快照，失败时 `success=false` 并返回含 `error` 的对象。

| 服务 | JSON 请求 |
|---|---|
| `/hardware/config` | `{"test":true}` 或 `{"config":<硬件对象>}`。测试结果看 healthy 各项 |
| `/recorder/segment` | `{"action":"start","sources":["gemini","body","cloud","image"],"duration":10}` 或 `{"action":"stop","id":"任务编号"}`。时长可选 0、10、30、60、120 秒，0 为手动 |
| `/survey/start` | `{"plan":<方案对象>,"version":"已核验版本","requestId":"本次唯一编号"}`。同一编号和参数重复提交只查询原任务，编号冲突会被拒绝 |
| `/survey/stop` | `{"id":"当前建图编号"}`。异步收尾期间继续查询 |
| `/survey/query` | `{}` 查当前，`{"id":"任务编号"}` 查历史，`{"history":true}` 列最近 100 个任务 |

交付前的本地单测使用可控时钟、模拟进程和已解码的样本，覆盖 300 秒模拟 IMU、两次任务、重连幂等、故障冻结、错误组合和离线体素融合。**真实 ROS 编译、驱动和设备性能还需上机验收。** 建议保留以下记录。

- 在静止设备上连续采集至少 5 分钟，检查实际帧率、时间偏移、最大采样间隔、USB 与磁盘负载，比较 CSV 采样数与 `ros2 bag info "$TASK/raw"` 计数。
- 分两趟采图并复查轨迹和墙面重影，拔开地面网线后从机载端验证 MCAP 仍增长，重新连接确认编号不变。
- 在受控测试数据上模拟主 IMU 断流，检查地图冻结、原始录制继续、收尾状态失败。用校园网只读端确认不能配置、启停或订阅高频原始数据。
