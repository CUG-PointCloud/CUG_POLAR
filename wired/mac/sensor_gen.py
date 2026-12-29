"""Go2-W 传感器参数强类型校验、YAML 配置与机载重启脚本生成器。

纯 Python 标准库实现，零 shell 注入风险：所有写入脚本的值均来自严格白名单枚举或校验后的数字。
"""
import ipaddress
import json
import math
import re
from typing import Any, Dict, Tuple

DEFAULT_CONFIG: Dict[str, Any] = {
    "lidar": {
        "ip": "192.168.123.20",
        "port": 2368,
        "hz": 10,
        "echo": "strongest",
        "clock": "Host",
        "time": "relative",
        "min": 0.5,
        "max": 80.0,
    },
    "camera": {
        "hz": 200,
        "g": 8,
        "dps": 1000,
        "sync": True,
        "enable_imu": False,
        "domain": "system",
        "rgb": "640x480",
        "depth": "640x480",
        "fps": 15,
        "exposure": "auto",
        "align": False,
    },
    "body": {
        "nic": "eth0",
        "domain": 0,
        "channel": "rt/lf/lowstate",
        "observe": False,
        "vx": 0.4,
        "wz": 0.5,
        "timeout": 0.5,
    },
    "tf": {
        "base_lidar": [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        "base_camera": [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        "lidar_imu": [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        "verified": False,
    },
}

_ECHO_SET = {"strongest", "farthest", "dual"}
_CLOCK_SET = {"Host", "PTP"}
_TIME_SET = {"relative", "absolute"}
_RGB_SET = {"640x480", "1280x720", "1920x1080"}
_DEPTH_SET = {"640x480", "848x480", "1280x720"}
_EXP_SET = {"auto", "manual"}
_DOMAIN_SET = {"system", "device"}
_CHANNEL_SET = {"rt/lowstate", "rt/lf/lowstate"}
_NIC_RE = re.compile(r"^[A-Za-z0-9_.-]{1,32}$")


def _num(val: Any, name: str, lo: float, hi: float, is_int: bool = False):
    if isinstance(val, bool):
        raise ValueError(f"{name} 必须是数值")
    try:
        n = float(val)
    except (TypeError, ValueError):
        raise ValueError(f"{name} 必须是数值")
    if not math.isfinite(n) or n < lo or n > hi:
        raise ValueError(f"{name} 超出允许范围 [{lo}, {hi}]")
    if is_int:
        if not n.is_integer():
            raise ValueError(f"{name} 必须是整数")
        return int(n)
    return float(n)


def _bool(val: Any, default: bool = False) -> bool:
    if isinstance(val, bool):
        return val
    if val is None:
        return default
    if isinstance(val, (int, float)) and val in (0, 1):
        return bool(val)
    if isinstance(val, str) and val.lower() in ("true", "false"):
        return val.lower() == "true"
    raise ValueError("布尔参数无效")


def _enum(val: Any, allowed: set, name: str) -> str:
    s = str(val)
    if s not in allowed:
        raise ValueError(f"{name} 不支持取值: {s}")
    return s


def _tf_row(raw: Any, name: str):
    if not isinstance(raw, list) or len(raw) != 7:
        raise ValueError(f"{name} 必须包含 7 个数值 [tx,ty,tz,roll,pitch,yaw,time_offset_ms]")
    out = []
    for i, item in enumerate(raw):
        limit = 10000.0 if i == 6 else 10.0
        out.append(_num(item, f"{name}[{i}]", -limit, limit, False))
    return out


def validate_sensor_config(raw: Any) -> Dict[str, Any]:
    """校验并返回规范化的传感器配置字典，异常抛出 ValueError。"""
    if not isinstance(raw, dict):
        raise ValueError("配置必须是 JSON 对象")
    l_in = raw.get("lidar") or {}
    c_in = raw.get("camera") or {}
    b_in = raw.get("body") or {}
    t_in = raw.get("tf") or {}
    if not all(isinstance(x, dict) for x in (l_in, c_in, b_in, t_in)):
        raise ValueError("配置分区格式无效")

    ip_str = str(l_in.get("ip", DEFAULT_CONFIG["lidar"]["ip"])).strip()
    try:
        ip_norm = str(ipaddress.IPv4Address(ip_str))
    except ipaddress.AddressValueError:
        raise ValueError(f"雷达 IPv4 地址无效: {ip_str}")

    l_min = _num(l_in.get("min", 0.5), "lidar.min", 0.0, 500.0)
    l_max = _num(l_in.get("max", 80.0), "lidar.max", 0.1, 1000.0)
    if l_max <= l_min:
        raise ValueError("最大测距必须大于最小测距")

    lidar_hz = _num(l_in.get("hz", 10), "lidar.hz", 10, 20, True)
    if lidar_hz not in (10, 20):
        raise ValueError("XT-16 频率仅支持 10 或 20 Hz")

    cam_hz = _num(c_in.get("hz", 200), "camera.hz", 100, 500, True)
    if cam_hz not in (100, 200, 500):
        raise ValueError("335L IMU 采样率仅支持 100 / 200 / 500 Hz")
    cam_g = _num(c_in.get("g", 8), "camera.g", 4, 16, True)
    if cam_g not in (4, 8, 16):
        raise ValueError("335L 加速度量程仅支持 4 / 8 / 16 g")
    cam_dps = _num(c_in.get("dps", 1000), "camera.dps", 500, 2000, True)
    if cam_dps not in (500, 1000, 2000):
        raise ValueError("335L 陀螺仪量程仅支持 500 / 1000 / 2000 dps")
    cam_fps = _num(c_in.get("fps", 30), "camera.fps", 15, 60, True)
    if cam_fps not in (15, 30, 60):
        raise ValueError("相机帧率仅支持 15 / 30 / 60 fps")

    nic = str(b_in.get("nic", "eth0")).strip()
    if not _NIC_RE.match(nic):
        raise ValueError("物理网卡名格式无效")

    return {
        "lidar": {
            "ip": ip_norm,
            "port": _num(l_in.get("port", 2368), "lidar.port", 1, 65535, True),
            "hz": lidar_hz,
            "echo": _enum(l_in.get("echo", "strongest"), _ECHO_SET, "lidar.echo"),
            "clock": _enum(l_in.get("clock", "Host"), _CLOCK_SET, "lidar.clock"),
            "time": _enum(l_in.get("time", "relative"), _TIME_SET, "lidar.time"),
            "min": l_min,
            "max": l_max,
        },
        "camera": {
            "hz": cam_hz,
            "g": cam_g,
            "dps": cam_dps,
            "sync": _bool(c_in.get("sync", True), True),
            "enable_imu": _bool(c_in.get("enable_imu", False), False),
            "domain": _enum(c_in.get("domain", "system"), _DOMAIN_SET, "camera.domain"),
            "rgb": _enum(c_in.get("rgb", "1280x720"), _RGB_SET, "camera.rgb"),
            "depth": _enum(c_in.get("depth", "848x480"), _DEPTH_SET, "camera.depth"),
            "fps": cam_fps,
            "exposure": _enum(c_in.get("exposure", "auto"), _EXP_SET, "camera.exposure"),
            "align": _bool(c_in.get("align", True), True),
        },
        "body": {
            "nic": nic,
            "domain": _num(b_in.get("domain", 0), "body.domain", 0, 232, True),
            "channel": _enum(b_in.get("channel", "rt/lf/lowstate"), _CHANNEL_SET, "body.channel"),
            "observe": _bool(b_in.get("observe", False), False),
            "vx": _num(b_in.get("vx", 0.4), "body.vx", 0.0, 0.4),
            "wz": _num(b_in.get("wz", 0.5), "body.wz", 0.0, 0.5),
            "timeout": _num(b_in.get("timeout", 0.5), "body.timeout", 0.001, 0.5),
        },
        "tf": {
            "base_lidar": _tf_row(t_in.get("base_lidar", DEFAULT_CONFIG["tf"]["base_lidar"]), "tf.base_lidar"),
            "base_camera": _tf_row(t_in.get("base_camera", DEFAULT_CONFIG["tf"]["base_camera"]), "tf.base_camera"),
            "lidar_imu": _tf_row(t_in.get("lidar_imu", DEFAULT_CONFIG["tf"]["lidar_imu"]), "tf.lidar_imu"),
            "verified": _bool(t_in.get("verified", False), False),
        },
    }


def _split_wh(spec: str) -> Tuple[int, int]:
    w, h = spec.split("x", 1)
    return int(w), int(h)


def render_sensor_yaml(cfg: Dict[str, Any]) -> str:
    """渲染可读的标准化 sensor_config.yaml。"""
    c = validate_sensor_config(cfg)
    l, a, b, tf = c["lidar"], c["camera"], c["body"], c["tf"]
    return f"""# Go2-W 自定义传感器配置文件（由 Go2-W Lichtblick 平台自动生成）
lidar:
  model: "Hesai XT-16"
  ip: "{l['ip']}"
  udp_port: {l['port']}
  spin_rate_hz: {l['hz']}
  echo_mode: "{l['echo']}"
  clock_source: "{l['clock']}"
  point_time_format: "{l['time']}"
  min_range_m: {l['min']}
  max_range_m: {l['max']}

camera:
  model: "Orbbec Gemini 335L"
  uvc_backend: "v4l2"
  ldp_power_level: 2
  rgb: "{a['rgb']}"
  depth: "{a['depth']}"
  fps: {a['fps']}
  auto_exposure: {str(a['exposure'] == 'auto').lower()}
  depth_registration: {str(a['align']).lower()}
  enable_imu: {str(a['enable_imu']).lower()}
  imu_rate_hz: {a['hz']}
  accel_range_g: {a['g']}
  gyro_range_dps: {a['dps']}
  imu_sync_output: {str(a['sync']).lower()}
  time_domain: "{a['domain']}"

dds:
  network_interface: "{b['nic']}"
  ros_domain_id: {b['domain']}
  lowstate_channel: "{b['channel']}"
  observe_factory_lidar: {str(b['observe']).lower()}
  safety_max_vx: {b['vx']}
  safety_max_wz: {b['wz']}
  watchdog_timeout_s: {b['timeout']}

extrinsics_rep105:
  base_link_to_lidar: {json.dumps(tf['base_lidar'])}
  base_link_to_camera: {json.dumps(tf['base_camera'])}
  lidar_to_imu: {json.dumps(tf['lidar_imu'])}
  verified: {str(tf['verified']).lower()}
"""


def _nonzero_tf(row) -> bool:
    return any(abs(v) > 1e-9 for v in row[:6])


def render_restart_script(cfg: Dict[str, Any]) -> str:
    """生成可直接上传至机载执行的参数化传感器重启脚本（restart_sensors.sh）。"""
    c = validate_sensor_config(cfg)
    l, a, b, tf = c["lidar"], c["camera"], c["body"], c["tf"]
    cw, ch = _split_wh(a["rgb"])
    dw, dh = _split_wh(a["depth"])
    auto_exp = "true" if a["exposure"] == "auto" else "false"
    align = "true" if a["align"] else "false"
    en_imu = "true" if a["enable_imu"] else "false"
    sync_imu = "true" if (a["enable_imu"] and a["sync"]) else "false"

    imu_args = ""
    if a["enable_imu"]:
        imu_args = (
            f" \\\n    accel_rate:={a['hz']}hz gyro_rate:={a['hz']}hz"
            f" \\\n    accel_range:={a['g']}g gyro_range:={a['dps']}dps"
        )

    tf_cmds = []
    if _nonzero_tf(tf["base_lidar"]):
        tx, ty, tz, r, p, y = tf["base_lidar"][:6]
        tf_cmds.append(
            f"setsid ros2 run tf2_ros static_transform_publisher {tx} {ty} {tz} {y} {p} {r} base_link rslidar "
            f"</dev/null >>\"$LOG_DIR/custom_tf.log\" 2>&1 &"
        )
    if _nonzero_tf(tf["base_camera"]):
        tx, ty, tz, r, p, y = tf["base_camera"][:6]
        tf_cmds.append(
            f"setsid ros2 run tf2_ros static_transform_publisher {tx} {ty} {tz} {y} {p} {r} base_link camera_link "
            f"</dev/null >>\"$LOG_DIR/custom_tf.log\" 2>&1 &"
        )

    if tf_cmds:
        tf_block = "\n".join([
            "# 5) 启动自定义 REP-105 静态外参",
            ": >\"$LOG_DIR/custom_tf.log\"",
            *tf_cmds,
            "echo $! >\"$TF_PID_FILE\"",
        ])
    else:
        tf_block = "# 5) 未设置非零自定义静态外参，保持机载默认 TF"

    return f"""#!/usr/bin/env bash
# Go2-W 自定义传感器参数应用与重启脚本（由平台自动生成）
# 安全保护：首次修改前自动备份 user_config.yaml.orig（永不覆写原始备份），不向 /tmp/slam_keys 写按键。
set -euo pipefail

CFG_DIR="$HOME/go2w_custom_sensors"
LOG_DIR="/tmp/go2w_lichtblick_logs"
TF_PID_FILE="/tmp/go2w_custom_tf.pgid"
XT_CFG="$HOME/slam_run/config/xt16/user_config.yaml"
mkdir -p "$CFG_DIR" "$LOG_DIR"

# 1) 作业保护：建图/避障运行中拒绝重启传感器
for pat in "[f]astlio_mapping" "[o]ctomap_server_node" "[o]bstacle_avoider" "[m]ppi_controller"; do
  if pgrep -f "$pat" >/dev/null 2>&1; then
    echo '{{"ok":false,"error":"检测到建图或避障模块正在运行，请先停止作业后再重启传感器"}}'
    exit 0
  fi
done

# 2) 加载 ROS 2 Foxy + CycloneDDS + 用户指定的域编号
set +u
source /opt/ros/foxy/setup.bash >/dev/null 2>&1
[[ -f "$HOME/cyclonedds_ws/install/setup.bash" ]] && source "$HOME/cyclonedds_ws/install/setup.bash" >/dev/null 2>&1
[[ -f "$HOME/unitree_ws/install/setup.bash" ]] && source "$HOME/unitree_ws/install/setup.bash" >/dev/null 2>&1
[[ -f "$HOME/orbbec_ws/install/local_setup.bash" ]] && source "$HOME/orbbec_ws/install/local_setup.bash" >/dev/null 2>&1
set -u
export ROS_DOMAIN_ID={b['domain']}
export RMW_IMPLEMENTATION=rmw_cyclonedds_cpp
export CYCLONEDDS_URI="file://$HOME/cyclonedds_ws/cyclonedds.xml"
export LD_LIBRARY_PATH="$HOME/cyclonedds_ws/install/cyclonedds/lib:${{LD_LIBRARY_PATH:-}}"

# 3) 安全备份并更新 XT-16 驱动配置（仅修改存在的匹配字段，保留 lidar_ysn 等厂商字段）
if [[ -f "$XT_CFG" ]]; then
  if [[ ! -f "${{XT_CFG}}.orig" ]]; then
    cp -p "$XT_CFG" "${{XT_CFG}}.orig"
  fi
  python3 - "$XT_CFG" "{l['ip']}" "{l['port']}" "{l['min']}" "{l['max']}" <<'PY'
import re, sys
path, ip, port, rmin, rmax = sys.argv[1:6]
with open(path, "r", encoding="utf-8") as f:
    lines = f.readlines()
out = []
for line in lines:
    if re.match(r"^(\\s*)ip_address\\s*:", line):
        indent = re.match(r"^(\\s*)", line).group(1)
        out.append(f'{{indent}}ip_address: "{{ip}}"\\n')
    elif re.match(r"^(\\s*)(lidar_recv_port|udp_port|msop_port)\\s*:", line):
        m = re.match(r"^(\\s*)(\\w+)\\s*:", line)
        out.append(f"{{m.group(1)}}{{m.group(2)}}: {{port}}\\n")
    elif re.match(r"^(\\s*)min_range\\s*:", line):
        indent = re.match(r"^(\\s*)", line).group(1)
        out.append(f"{{indent}}min_range: {{rmin}}\\n")
    elif re.match(r"^(\\s*)max_range\\s*:", line):
        indent = re.match(r"^(\\s*)", line).group(1)
        out.append(f"{{indent}}max_range: {{rmax}}\\n")
    else:
        out.append(line)
with open(path, "w", encoding="utf-8") as f:
    f.writelines(out)
PY
fi

# 4) 记录重启前是否存在 unitree_slam，然后优雅停止旧传感器进程
HAD_SLAM=0
if pgrep -x unitree_slam >/dev/null 2>&1; then
  HAD_SLAM=1
  bash "$HOME/slam_run/slam.sh" stop >/dev/null 2>&1 || true
fi
pkill -INT -x xt16_driver 2>/dev/null || true
pkill -INT -f "[o]rbbec_camera_node" 2>/dev/null || true
pkill -INT -f "[g]emini_330_series.launch.py" 2>/dev/null || true
if [[ -f "$TF_PID_FILE" ]]; then
  old_tf="$(cat "$TF_PID_FILE" 2>/dev/null || true)"
  [[ -n "$old_tf" ]] && kill -INT "-$old_tf" 2>/dev/null || true
  rm -f "$TF_PID_FILE"
fi
sleep 1.4
pkill -TERM -x xt16_driver 2>/dev/null || true
pkill -TERM -f "[o]rbbec_camera_node" 2>/dev/null || true
sleep 0.8
pkill -KILL -f "[o]rbbec_camera_node" 2>/dev/null || true

# 4.1 重启 XT-16 激光雷达
if [[ "$HAD_SLAM" -eq 1 ]]; then
  bash "$HOME/slam_run/slam.sh" start >"$LOG_DIR/xt16_restart.log" 2>&1 || true
else
  (
    cd "$HOME/slam_run/bin"
    setsid env LD_LIBRARY_PATH="$HOME/cyclonedds_ws/install/cyclonedds/lib" \
      ./xt16_driver </dev/null >"$LOG_DIR/xt16_restart.log" 2>&1 &
  )
fi

# 4.2 按自定义参数重启 Gemini 335L（严格保留已验证的 uvc_backend:=v4l2 与 ldp_power_level:=2）
setsid ros2 launch orbbec_camera gemini_330_series.launch.py \\
    uvc_backend:=v4l2 ldp_power_level:=2 enable_point_cloud:=false \\
    color_width:={cw} color_height:={ch} color_fps:={a['fps']} \\
    depth_width:={dw} depth_height:={dh} depth_fps:={a['fps']} \\
    enable_color_auto_exposure:={auto_exp} depth_registration:={align} \\
    enable_accel:={en_imu} enable_gyro:={en_imu} \\
    enable_sync_output_accel_gyro:={sync_imu} \\
    time_domain:={a['domain']}{imu_args} \\
    </dev/null >"$LOG_DIR/camera_restart.log" 2>&1 &

{tf_block}

# 6) 等待驱动初始化并回报结果 JSON
sleep 5
python3 - "$LOG_DIR/xt16_restart.log" "$LOG_DIR/camera_restart.log" <<'PY'
import json, subprocess, sys

def alive(pat, exact=False):
    cmd = ["pgrep", "-x", pat] if exact else ["pgrep", "-f", pat]
    return subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0

def tail(path, n=6):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            lines = [ln.strip() for ln in f.readlines() if ln.strip() and "serial" not in ln.lower()]
        return " | ".join(lines[-n:])[:320]
    except OSError:
        return ""

xt = alive("xt16_driver", True)
cam = alive("[o]rbbec_camera_node")
ok = xt and cam
msg = "传感器已按自定义参数重启完成" if ok else f"部分驱动未就绪（XT-16: {{'在线' if xt else '未启动'}}, 335L: {{'在线' if cam else '未启动'}}）"
print(json.dumps({{
    "ok": ok,
    "message": msg,
    "xt16": xt,
    "camera": cam,
    "xtLog": tail(sys.argv[1]),
    "camLog": tail(sys.argv[2]),
}}, ensure_ascii=False, separators=(",", ":")))
PY
"""
