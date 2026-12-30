#!/usr/bin/env bash
# Go2-W 机载模块白名单管理脚本（由 Mac viewer.py 通过 SSH 调用）
# 严格限制为只读查询、传感器/建图/避障受控启停、目标点下发、地图保存与急停。
# 所有子命令均输出单行 JSON。绝不向 /tmp/slam_keys 写入任何运动按键。
set -euo pipefail

STATE_FILE="/tmp/go2w_lichtblick_state.json"
WHEEL_PID_FILE="/tmp/go2w_lichtblick_wheel.pid"
STACK_PGID_FILE="/tmp/go2w_lichtblick_stack.pgid"
AVOIDER_PGID_FILE="/tmp/go2w_lichtblick_avoider.pgid"
LOG_DIR="/tmp/go2w_lichtblick_logs"
mkdir -p "$LOG_DIR"

load_base_env() {
  set +u
  source /opt/ros/foxy/setup.bash >/dev/null 2>&1
  if [[ -f /home/unitree/cyclonedds_ws/install/setup.bash ]]; then
    source /home/unitree/cyclonedds_ws/install/setup.bash >/dev/null 2>&1
  fi
  if [[ -f /home/unitree/unitree_ws/install/setup.bash ]]; then
    source /home/unitree/unitree_ws/install/setup.bash >/dev/null 2>&1
  fi
  set -u
  export ROS_DOMAIN_ID="${ROS_DOMAIN_ID:-0}"
  export RMW_IMPLEMENTATION="${RMW_IMPLEMENTATION:-rmw_cyclonedds_cpp}"
  export CYCLONEDDS_URI="${CYCLONEDDS_URI:-file:///home/unitree/cyclonedds_ws/cyclonedds.xml}"
  export LD_LIBRARY_PATH="/home/unitree/cyclonedds_ws/install/cyclonedds/lib:${LD_LIBRARY_PATH:-}"
}

proc_alive() {
  pgrep -f "$1" >/dev/null 2>&1
}

read_state_json() {
  python3 - "$STATE_FILE" <<'PY'
import json, os, sys
p = sys.argv[1]
default = {"mode": "idle", "enableMotion": False, "estop": False, "lastMap": "", "lastError": ""}
if os.path.exists(p):
    try:
        with open(p) as f:
            data = json.load(f)
        if isinstance(data, dict):
            default.update(data)
    except Exception:
        pass
print(json.dumps(default, ensure_ascii=False))
PY
}

write_state_json() {
  python3 - "$STATE_FILE" "$@" <<'PY'
import json, os, sys
p = sys.argv[1]
cur = {"mode": "idle", "enableMotion": False, "estop": False, "lastMap": "", "lastError": ""}
if os.path.exists(p):
    try:
        with open(p) as f:
            cur.update(json.load(f))
    except Exception:
        pass
for arg in sys.argv[2:]:
    k, v = arg.split("=", 1)
    if v == "true":
        cur[k] = True
    elif v == "false":
        cur[k] = False
    else:
        cur[k] = v
tmp = p + ".tmp"
with open(tmp, "w") as f:
    json.dump(cur, f, ensure_ascii=False)
os.replace(tmp, p)
PY
}

kill_pgid_file() {
  local f="$1"
  if [[ -f "$f" ]]; then
    local pgid
    pgid="$(cat "$f" 2>/dev/null || true)"
    if [[ -n "$pgid" ]] && kill -0 "-$pgid" 2>/dev/null; then
      kill -INT "-$pgid" 2>/dev/null || true
      for _ in 1 2 3 4 5 6; do
        kill -0 "-$pgid" 2>/dev/null || break
        sleep 0.4
      done
      if kill -0 "-$pgid" 2>/dev/null; then
        kill -TERM "-$pgid" 2>/dev/null || true
        sleep 0.6
      fi
      if kill -0 "-$pgid" 2>/dev/null; then
        kill -KILL "-$pgid" 2>/dev/null || true
      fi
    fi
    rm -f "$f"
  fi
}

kill_pid_file() {
  local f="$1"
  if [[ -f "$f" ]]; then
    local pid
    pid="$(cat "$f" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill -INT "$pid" 2>/dev/null || true
      for _ in 1 2 3 4; do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.25
      done
      if kill -0 "$pid" 2>/dev/null; then
        kill -TERM "$pid" 2>/dev/null || true
      fi
    fi
    rm -f "$f"
  fi
}

stop_wheel_odom() {
  kill_pid_file "$WHEEL_PID_FILE"
  pkill -f "wheel_odom_cov.py" 2>/dev/null || true
  pkill -f "go2w_wheel_odom.py" 2>/dev/null || true
  sleep 0.2
}

start_wheel_odom() {
  if proc_alive "wheel_odom_cov.py" || proc_alive "go2w_wheel_odom.py"; then
    return 0
  fi
  (
    load_base_env
    set +u
    source /home/unitree/fastlio_ws/install/setup.bash >/dev/null 2>&1
    set -u
    setsid ros2 run fastlio_go2w_bringup wheel_odom_cov.py \
      --ros-args -p output_topic:=/go2w/odom -p input_topic:=/lf/lowstate \
      </dev/null >"$LOG_DIR/wheel_odom.log" 2>&1 &
    echo $! >"$WHEEL_PID_FILE"
  )
  sleep 1.2
}

ensure_slam_imu() {
  if pgrep -x unitree_slam >/dev/null 2>&1 && pgrep -x xt16_driver >/dev/null 2>&1; then
    return 0
  fi
  # 若只单独启动了 xt16_driver，必须先优雅停止它以免 UDP 2368 端口冲突；绝不触碰 orbbec_camera_node
  if pgrep -x xt16_driver >/dev/null 2>&1 && ! pgrep -x unitree_slam >/dev/null 2>&1; then
    pkill -INT -x xt16_driver 2>/dev/null || true
    for _ in 1 2 3 4 5; do
      pgrep -x xt16_driver >/dev/null 2>&1 || break
      sleep 0.3
    done
    if pgrep -x xt16_driver >/dev/null 2>&1; then
      pkill -TERM -x xt16_driver 2>/dev/null || true
      sleep 0.5
    fi
  fi
  if ! pgrep -x unitree_slam >/dev/null 2>&1; then
    if pgrep -x keyDemo >/dev/null 2>&1; then
      bash /home/unitree/slam_run/slam.sh stop >/dev/null 2>&1 || true
      sleep 1
    fi
    bash /home/unitree/slam_run/slam.sh start >"$LOG_DIR/slam_start.log" 2>&1 || true
  fi
  for _ in $(seq 1 24); do
    if pgrep -x unitree_slam >/dev/null 2>&1 && pgrep -x xt16_driver >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

ros_pub_bool() {
  local topic="$1"
  local val="$2"
  (
    load_base_env
    python3 - "$topic" "$val" <<'PY'
import sys, time, rclpy
from rclpy.qos import QoSProfile, ReliabilityPolicy, HistoryPolicy
from std_msgs.msg import Bool
topic = sys.argv[1]
val = sys.argv[2].lower() == "true"
rclpy.init()
node = rclpy.create_node("go2w_lb_pub_bool", enable_rosout=False, start_parameter_services=False)
qos = QoSProfile(depth=10, history=HistoryPolicy.KEEP_LAST, reliability=ReliabilityPolicy.RELIABLE)
pub = node.create_publisher(Bool, topic, qos)
msg = Bool(data=val)
t0 = time.monotonic()
while time.monotonic() - t0 < 0.8:
    pub.publish(msg)
    rclpy.spin_once(node, timeout_sec=0.05)
    if pub.get_subscription_count() > 0 and time.monotonic() - t0 > 0.2:
        break
    time.sleep(0.05)
node.destroy_node()
rclpy.shutdown()
PY
  ) >/dev/null 2>&1 || true
}

ros_send_stop_move() {
  (
    load_base_env
    python3 - <<'PY'
import json, time, rclpy
from rclpy.qos import QoSProfile, ReliabilityPolicy, HistoryPolicy
from unitree_api.msg import Request
rclpy.init()
node = rclpy.create_node("go2w_lb_stopmove", enable_rosout=False, start_parameter_services=False)
qos = QoSProfile(depth=10, history=HistoryPolicy.KEEP_LAST, reliability=ReliabilityPolicy.RELIABLE)
pub = node.create_publisher(Request, "/api/sport/request", qos)
req = Request()
req.header.identity.api_id = 1003
req.parameter = json.dumps({})
t0 = time.monotonic()
while time.monotonic() - t0 < 0.5:
    pub.publish(req)
    rclpy.spin_once(node, timeout_sec=0.05)
    time.sleep(0.08)
node.destroy_node()
rclpy.shutdown()
PY
  ) >/dev/null 2>&1 || true
}

emit_status() {
  local ok="${1:-true}"
  local msg="${2:-}"
  python3 - "$STATE_FILE" "$ok" "$msg" <<'PY'
import glob, json, os, shutil, subprocess, sys

state_file, ok_str, msg = sys.argv[1], sys.argv[2], sys.argv[3]
state = {"mode": "idle", "enableMotion": False, "estop": False, "lastMap": "", "lastError": ""}
if os.path.exists(state_file):
    try:
        with open(state_file) as f:
            state.update(json.load(f))
    except Exception:
        pass

def alive(pattern, exact=False):
    cmd = ["pgrep", "-x", pattern] if exact else ["pgrep", "-f", pattern]
    return subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0

procs = {
    "xt16_driver": alive("xt16_driver", True),
    "unitree_slam": alive("unitree_slam", True),
    "orbbec_camera_node": alive("orbbec_camera_n"),
    "wheel_odom": alive("wheel_odom_cov.py") or alive("go2w_wheel_odom.py"),
    "fastlio": alive("fastlio_mapping"),
    "lio_sam": alive("lio_sam_mapOptimization"),
    "ekf": alive("ekf_node"),
    "octomap": alive("octomap_server_node"),
    "planner": alive("jie_path_node"),
    "mppi": alive("mppi_controller"),
    "d1": alive("d1_controller"),
    "cmd_vel_bridge": alive("cmd_vel_bridge.py"),
    "obstacle_avoider": alive("obstacle_avoider"),
}

# 读取自带避障雷达最近一次开关/探测状态
utlidar_file = "/tmp/go2w_lichtblick_utlidar.json"
if os.path.exists(utlidar_file):
    try:
        u_data = json.load(open(utlidar_file, "r", encoding="utf-8"))
        if isinstance(u_data, dict) and isinstance(u_data.get("active"), bool):
            procs["utlidar_active"] = u_data["active"]
    except Exception:
        pass

# 若进程已经不在，回正显示模式
if not (procs["fastlio"] or procs["octomap"] or procs["planner"]):
    if state.get("mode") != "idle":
        state["mode"] = "idle"
        state["enableMotion"] = False

free_gb = round(shutil.disk_usage("/").free / (1024 ** 3), 1)
maps = []
for p in sorted(glob.glob("/home/unitree/3d_nav_ws/maps/*.bt") + glob.glob("/home/unitree/fastlio_ws/maps/*.pcd"), key=lambda x: os.path.getmtime(x) if os.path.exists(x) else 0, reverse=True)[:15]:
    try:
        st = os.stat(p)
        maps.append({"name": os.path.basename(p), "path": p, "sizeMB": round(st.st_size / 1048576, 2)})
    except OSError:
        pass

out = {
    "ok": ok_str == "true",
    "message": msg,
    "error": "" if ok_str == "true" else msg,
    "procs": procs,
    "mode": state.get("mode", "idle"),
    "enableMotion": bool(state.get("enableMotion", False)),
    "estop": bool(state.get("estop", False)),
    "lastMap": state.get("lastMap", ""),
    "freeGB": free_gb,
    "maps": maps,
}
print(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
PY
}

stop_avoider_internal() {
  kill_pgid_file "$AVOIDER_PGID_FILE"
  pkill -INT -f "[g]o2_obstacle_avoider.*obstacle_avoider" 2>/dev/null || true
  pkill -INT -x obstacle_avoider 2>/dev/null || true
  sleep 0.3
  pkill -TERM -x obstacle_avoider 2>/dev/null || true
}

stop_stack_internal() {
  ros_pub_bool /stop_navigation true
  ros_pub_bool /go2w_nav/estop true
  kill_pgid_file "$STACK_PGID_FILE"
  # 兜底清理可能残留的本工作台建图/规划子节点（绝不触碰 orbbec_camera_node / unitree_slam / xt16_driver）
  for pat in "[e]xplore_3d.launch.py" "[f]astlio_go2w.launch.py" "[o]ctomap_server_node" "[o]ctomap_to_occupied_markers_node" "[c]loud_throttle_node" "[j]ie_path_node" "[m]ppi_controller" "[d]1_controller" "[c]md_vel_bridge.py" "[f]astlio_mapping" "[e]kf_node"; do
    pkill -INT -f "$pat" 2>/dev/null || true
  done
  sleep 0.8
  for pat in "[o]ctomap_server_node" "[o]ctomap_to_occupied_markers_node" "[c]loud_throttle_node" "[j]ie_path_node" "[m]ppi_controller" "[d]1_controller" "[c]md_vel_bridge.py" "[f]astlio_mapping" "[e]kf_node"; do
    pkill -TERM -f "$pat" 2>/dev/null || true
  done
  stop_wheel_odom
  write_state_json mode=idle enableMotion=false
}

stop_all_internal() {
  stop_avoider_internal
  stop_stack_internal
  if [[ -x /home/unitree/slam_run/slam.sh ]] || [[ -f /home/unitree/slam_run/slam.sh ]]; then
    bash /home/unitree/slam_run/slam.sh stop >/dev/null 2>&1 || true
  fi
  pkill -INT -x xt16_driver 2>/dev/null || true
  sleep 0.5
  pkill -TERM -x xt16_driver 2>/dev/null || true
  pkill -INT -f "[o]rbbec_camera_node" 2>/dev/null || true
  pkill -INT -f "[g]emini_330_series.launch.py" 2>/dev/null || true
  sleep 1.2
  pkill -TERM -f "[o]rbbec_camera_node" 2>/dev/null || true
  pkill -TERM -f "[g]emini_330_series.launch.py" 2>/dev/null || true
  sleep 0.5
  pkill -KILL -f "[o]rbbec_camera_node" 2>/dev/null || true
  rm -f "$WHEEL_PID_FILE" "$STACK_PGID_FILE" "$AVOIDER_PGID_FILE"
  write_state_json mode=idle enableMotion=false estop=false
}

cmd="${1:-status}"
shift || true

# Keep the task manager's mapper and planner under a single owner.
case "$cmd:${1:-}" in
  start_algo:fast_lio|start_algo:fastlio_*|start_algo:lio_sam|start_algo:go2w_unknown_explore|stop_algo:fast_lio|stop_algo:fastlio_*|stop_algo:lio_sam|stop_algo:go2w_unknown_explore|start_stack:*|stop_stack:*)
    if [[ -f "$HOME/go2w_humble/runtime_v1/manager.py" ]] && ! (
      cd "$HOME/go2w_humble/runtime_v1"
      python3 -B -c 'import manager,sys; sys.exit(int(bool(manager.job())))'
    ); then
      emit_status false "已有机载任务或无法确认状态，请从作业主台管理当前任务"
      exit 0
    fi
    ;;
esac
case "$cmd:${1:-}" in
  start_algo:fast_lio|start_algo:fastlio_*|start_algo:go2w_unknown_explore)
    if proc_alive '[f]astlio_mapping|[f]astlio_(live|go2w|r1)[.]launch|[l]io_sam_mapOptimization|[o]ctomap_server_node'; then
      emit_status false "定位或建图模块仍在运行，请先从原入口停止"
      exit 0
    fi
    ;;
esac

case "$cmd" in
  status)
    emit_status true ""
    ;;

  start_wheel_odom)
    start_wheel_odom
    emit_status true "轮腿式里程计已就绪"
    ;;

  sensor)
    target="${1:-}"
    action="${2:-}"
    case "$target" in
      xt16|camera|unitree_slam|wheel_odom|utlidar) ;;
      *) emit_status false "不支持的传感器标识: $target"; exit 0 ;;
    esac
    case "$action" in
      start|stop|restart) ;;
      *) emit_status false "不支持的传感器动作: $action"; exit 0 ;;
    esac

    # 自带避障雷达开关：直接向官方 /utlidar/switch (std_msgs/String) 下发 ON / OFF，并采样 /utlidar/cloud 核验帧数
    switch_utlidar() {
      local desired="$1"
      (
        load_base_env
        python3 - "$desired" <<'PY'
import json, sys, time, rclpy
from rclpy.qos import QoSProfile, ReliabilityPolicy, HistoryPolicy, qos_profile_sensor_data
from std_msgs.msg import String
from sensor_msgs.msg import PointCloud2

desired = sys.argv[1].upper()
rclpy.init()
node = rclpy.create_node("go2w_lb_utlidar_switch", enable_rosout=False, start_parameter_services=False)
qos = QoSProfile(depth=10, history=HistoryPolicy.KEEP_LAST, reliability=ReliabilityPolicy.RELIABLE)
pub = node.create_publisher(String, "/utlidar/switch", qos)

frames = {"n": 0}
def on_cloud(_m):
    frames["n"] += 1

node.create_subscription(PointCloud2, "/utlidar/cloud", on_cloud, qos_profile_sensor_data)

msg = String(data=desired)
t0 = time.monotonic()
sent = 0
while time.monotonic() - t0 < 0.7:
    pub.publish(msg)
    sent += 1
    rclpy.spin_once(node, timeout_sec=0.05)
    time.sleep(0.08)

subs = pub.get_subscription_count()
if desired == "OFF":
    t_wait = time.monotonic()
    while time.monotonic() - t_wait < 0.8:
        rclpy.spin_once(node, timeout_sec=0.05)
    frames["n"] = 0
    t_chk = time.monotonic()
    while time.monotonic() - t_chk < 1.2:
        rclpy.spin_once(node, timeout_sec=0.05)
    active = frames["n"] > 0
else:
    frames["n"] = 0
    t_chk = time.monotonic()
    while time.monotonic() - t_chk < 2.0:
        rclpy.spin_once(node, timeout_sec=0.05)
    active = (frames["n"] > 0) or (subs > 0)

out = {"active": bool(active), "cmd": desired, "frames": int(frames["n"]), "subs": int(subs), "ts": time.time()}
with open("/tmp/go2w_lichtblick_utlidar.json", "w", encoding="utf-8") as f:
    json.dump(out, f, ensure_ascii=False)
print(json.dumps(out, ensure_ascii=False))
node.destroy_node()
rclpy.shutdown()
PY
      ) 2>/dev/null | tail -n 1
    }

    # 作业保护：建图/规划/避障运行中禁止关闭或重启核心传感器
    if [[ "$action" == "stop" || "$action" == "restart" ]]; then
      if [[ "$target" == "xt16" || "$target" == "unitree_slam" || "$target" == "wheel_odom" ]]; then
        for pat in "[f]astlio_mapping" "[o]ctomap_server_node" "[m]ppi_controller" "[d]1_controller" "[o]bstacle_avoider"; do
          if pgrep -f "$pat" >/dev/null 2>&1; then
            emit_status false "建图或避障作业运行中，请先停止作业后再关闭该传感器"
            exit 0
          fi
        done
      fi
    fi

    stop_xt16_only() {
      if pgrep -x unitree_slam >/dev/null 2>&1; then
        return 2
      fi
      pkill -INT -x xt16_driver 2>/dev/null || true
      for _ in $(seq 1 8); do
        pgrep -x xt16_driver >/dev/null 2>&1 || break
        sleep 0.3
      done
      if pgrep -x xt16_driver >/dev/null 2>&1; then
        pkill -TERM -x xt16_driver 2>/dev/null || true
        sleep 0.5
      fi
      if pgrep -x xt16_driver >/dev/null 2>&1; then
        return 1
      fi
      return 0
    }

    start_xt16_only() {
      if pgrep -x xt16_driver >/dev/null 2>&1; then
        return 0
      fi
      if command -v ss >/dev/null 2>&1 && ss -lun 2>/dev/null | grep -q ':2368 '; then
        return 3
      fi
      (
        cd "$HOME/slam_run/bin"
        setsid env LD_LIBRARY_PATH="$HOME/cyclonedds_ws/install/cyclonedds/lib:${LD_LIBRARY_PATH:-}" \
          ./xt16_driver </dev/null >"$LOG_DIR/sensor_xt16.log" 2>&1 &
      )
      for _ in $(seq 1 10); do
        if pgrep -x xt16_driver >/dev/null 2>&1; then
          return 0
        fi
        sleep 0.25
      done
      return 1
    }

    stop_camera_only() {
      pkill -INT -f "[o]rbbec_camera_node" 2>/dev/null || true
      pkill -INT -f "[g]emini_330_series.launch.py" 2>/dev/null || true
      for _ in $(seq 1 10); do
        pgrep -f "[o]rbbec_camera_node" >/dev/null 2>&1 || break
        sleep 0.3
      done
      if pgrep -f "[o]rbbec_camera_node" >/dev/null 2>&1; then
        pkill -TERM -f "[o]rbbec_camera_node" 2>/dev/null || true
        pkill -TERM -f "[g]emini_330_series.launch.py" 2>/dev/null || true
        sleep 0.8
      fi
      if pgrep -f "[o]rbbec_camera_node" >/dev/null 2>&1; then
        pkill -KILL -f "[o]rbbec_camera_node" 2>/dev/null || true
        sleep 0.4
      fi
      if pgrep -f "[o]rbbec_camera_node" >/dev/null 2>&1; then
        return 1
      fi
      return 0
    }

    start_camera_only() {
      if pgrep -f "[o]rbbec_camera_node" >/dev/null 2>&1; then
        return 0
      fi
      local cam_args
      cam_args="$(python3 - <<'PY'
import json, os
p = os.path.expanduser("~/go2w_custom_sensors/sensor_config.json")
cw, ch, dw, dh, fps = 640, 480, 640, 480, 15
auto_exp, align, en_imu, sync_imu, domain = "true", "false", "false", "false", "system"
imu_extra = ""
if os.path.isfile(p):
    try:
        c = (json.load(open(p, "r", encoding="utf-8")) or {}).get("camera") or {}
        if isinstance(c.get("rgb"), str) and "x" in c["rgb"]:
            cw, ch = [int(v) for v in c["rgb"].split("x", 1)]
        if isinstance(c.get("depth"), str) and "x" in c["depth"]:
            dw, dh = [int(v) for v in c["depth"].split("x", 1)]
        fps = int(c.get("fps", 15))
        auto_exp = "true" if c.get("exposure", "auto") == "auto" else "false"
        align = "true" if c.get("align", False) else "false"
        en_imu = "true" if c.get("enable_imu", False) else "false"
        sync_imu = "true" if (c.get("enable_imu", False) and c.get("sync", False)) else "false"
        domain = "device" if c.get("domain") == "device" else "system"
        if c.get("enable_imu"):
            hz = int(c.get("hz", 200))
            g = int(c.get("g", 8))
            dps = int(c.get("dps", 1000))
            imu_extra = f"accel_rate:={hz}hz gyro_rate:={hz}hz accel_range:={g}g gyro_range:={dps}dps"
    except Exception:
        pass
print(
    f"color_width:={cw} color_height:={ch} color_fps:={fps} "
    f"depth_width:={dw} depth_height:={dh} depth_fps:={fps} "
    f"enable_color_auto_exposure:={auto_exp} depth_registration:={align} "
    f"enable_accel:={en_imu} enable_gyro:={en_imu} "
    f"enable_sync_output_accel_gyro:={sync_imu} time_domain:={domain} {imu_extra}".strip()
)
PY
)"
      (
        load_base_env
        set +u
        [[ -f "$HOME/orbbec_ws/install/local_setup.bash" ]] && source "$HOME/orbbec_ws/install/local_setup.bash" >/dev/null 2>&1
        set -u
        # shellcheck disable=SC2086
        setsid ros2 launch orbbec_camera gemini_330_series.launch.py \
          uvc_backend:=v4l2 ldp_power_level:=2 enable_point_cloud:=false \
          $cam_args \
          </dev/null >"$LOG_DIR/sensor_camera.log" 2>&1 &
        echo $! > /tmp/orbbec_cam.pid
      )
      for _ in $(seq 1 18); do
        if pgrep -f "[o]rbbec_camera_node" >/dev/null 2>&1; then
          return 0
        fi
        sleep 0.25
      done
      return 1
    }

    stop_slam_only() {
      if [[ -f /home/unitree/slam_run/slam.sh ]]; then
        bash /home/unitree/slam_run/slam.sh stop >/dev/null 2>&1 || true
      fi
      pkill -INT -x unitree_slam 2>/dev/null || true
      pkill -INT -x xt16_driver 2>/dev/null || true
      for _ in $(seq 1 10); do
        if ! pgrep -x unitree_slam >/dev/null 2>&1 && ! pgrep -x xt16_driver >/dev/null 2>&1; then
          break
        fi
        sleep 0.3
      done
      pkill -TERM -x unitree_slam 2>/dev/null || true
      pkill -TERM -x xt16_driver 2>/dev/null || true
      sleep 0.4
      if pgrep -x unitree_slam >/dev/null 2>&1; then
        return 1
      fi
      return 0
    }

    sensor_rc=0
    case "${target}:${action}" in
      xt16:start)
        start_xt16_only || sensor_rc=$?
        if [[ $sensor_rc -eq 0 ]]; then emit_status true "XT-16 激光雷达已启动"
        elif [[ $sensor_rc -eq 3 ]]; then emit_status false "UDP 2368 端口已被其他进程占用，无法启动 XT-16"
        else emit_status false "XT-16 激光雷达启动失败，请检查 /tmp/go2w_lichtblick_logs/sensor_xt16.log"; fi
        ;;
      xt16:stop)
        stop_xt16_only || sensor_rc=$?
        if [[ $sensor_rc -eq 0 ]]; then emit_status true "XT-16 激光雷达已关闭"
        elif [[ $sensor_rc -eq 2 ]]; then emit_status false "XT-16 正由 unitree_slam 托管，请先关闭 SLAM / 主 IMU 服务"
        else emit_status false "XT-16 激光雷达未能完全退出"; fi
        ;;
      xt16:restart)
        if pgrep -x unitree_slam >/dev/null 2>&1; then
          stop_slam_only || true
          if ensure_slam_imu; then emit_status true "XT-16 与 unitree_slam 已协同重启"
          else emit_status false "协同重启失败，请检查 /tmp/go2w_lichtblick_logs/slam_start.log"; fi
        else
          stop_xt16_only || true
          sleep 0.4
          if start_xt16_only; then emit_status true "XT-16 激光雷达已重启"
          else emit_status false "XT-16 重启失败，请检查 /tmp/go2w_lichtblick_logs/sensor_xt16.log"; fi
        fi
        ;;
      camera:start)
        if start_camera_only; then emit_status true "Gemini 335L 相机已启动"
        else emit_status false "Gemini 335L 启动失败，请检查 /tmp/go2w_lichtblick_logs/sensor_camera.log"; fi
        ;;
      camera:stop)
        if stop_camera_only; then emit_status true "Gemini 335L 相机已关闭"
        else emit_status false "Gemini 335L 未能完全退出"; fi
        ;;
      camera:restart)
        stop_camera_only || true
        sleep 0.5
        if start_camera_only; then emit_status true "Gemini 335L 相机已重启"
        else emit_status false "Gemini 335L 重启失败，请检查 /tmp/go2w_lichtblick_logs/sensor_camera.log"; fi
        ;;
      unitree_slam:start)
        if ensure_slam_imu; then emit_status true "unitree_slam / 主 IMU 服务已启动"
        else emit_status false "unitree_slam 启动失败，请检查 /tmp/go2w_lichtblick_logs/slam_start.log"; fi
        ;;
      unitree_slam:stop)
        if stop_slam_only; then emit_status true "unitree_slam / 主 IMU 服务已关闭（XT-16 已联动停止，相机未受影响）"
        else emit_status false "unitree_slam 未能完全退出"; fi
        ;;
      unitree_slam:restart)
        stop_slam_only || true
        sleep 0.5
        if ensure_slam_imu; then emit_status true "unitree_slam / 主 IMU 服务已重启"
        else emit_status false "unitree_slam 重启失败，请检查 /tmp/go2w_lichtblick_logs/slam_start.log"; fi
        ;;
      wheel_odom:start)
        start_wheel_odom
        if proc_alive "wheel_odom_cov.py" || proc_alive "go2w_wheel_odom.py"; then
          emit_status true "轮腿里程计 /go2w/odom 已启动"
        else
          emit_status false "轮腿里程计启动失败，请检查 /tmp/go2w_lichtblick_logs/wheel_odom.log"
        fi
        ;;
      wheel_odom:stop)
        stop_wheel_odom
        emit_status true "轮腿里程计 /go2w/odom 已关闭"
        ;;
      wheel_odom:restart)
        stop_wheel_odom
        sleep 0.3
        start_wheel_odom
        if proc_alive "wheel_odom_cov.py" || proc_alive "go2w_wheel_odom.py"; then
          emit_status true "轮腿里程计 /go2w/odom 已重启"
        else
          emit_status false "轮腿里程计重启失败，请检查 /tmp/go2w_lichtblick_logs/wheel_odom.log"
        fi
        ;;
      utlidar:start)
        u_res="$(switch_utlidar ON || true)"
        u_frames="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1] or "{}"); print(d.get("frames",0))' "$u_res" 2>/dev/null || echo 0)"
        u_subs="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1] or "{}"); print(d.get("subs",0))' "$u_res" 2>/dev/null || echo 0)"
        if [[ "$u_subs" -eq 0 && "$u_frames" -eq 0 ]]; then
          emit_status false "未检测到 /utlidar/switch 订阅节点，请确认底盘服务在线"
        else
          emit_status true "已向 /utlidar/switch 下发 ON 开启自带避障雷达（实测点云 ${u_frames} 帧）"
        fi
        ;;
      utlidar:stop)
        u_res="$(switch_utlidar OFF || true)"
        u_frames="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1] or "{}"); print(d.get("frames",0))' "$u_res" 2>/dev/null || echo 0)"
        u_subs="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1] or "{}"); print(d.get("subs",0))' "$u_res" 2>/dev/null || echo 0)"
        if [[ "$u_subs" -eq 0 && "$u_frames" -eq 0 ]]; then
          emit_status false "未检测到 /utlidar/switch 订阅节点，无法确认避障雷达状态"
        else
          emit_status true "已向 /utlidar/switch 下发 OFF 关闭自带避障雷达（实测点云 ${u_frames} 帧）"
        fi
        ;;
      utlidar:restart)
        switch_utlidar OFF >/dev/null || true
        sleep 0.5
        u_res="$(switch_utlidar ON || true)"
        u_frames="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1] or "{}"); print(d.get("frames",0))' "$u_res" 2>/dev/null || echo 0)"
        emit_status true "已重启自带避障雷达（/utlidar/switch OFF→ON，实测点云 ${u_frames} 帧）"
        ;;
    esac
    ;;

  start_stack)
    mode="${1:-explore_3d_mppi}"
    enable_motion="${2:-false}"
    case "$mode" in
      fastlio|explore_3d_mppi|explore_3d_d1) ;;
      *) emit_status false "不支持的建图/避障模式: $mode"; exit 0 ;;
    esac
    case "$enable_motion" in
      true|false) ;;
      *) emit_status false "enable_motion 参数无效"; exit 0 ;;
    esac

    stop_avoider_internal
    stop_stack_internal

    if ! ensure_slam_imu; then
      start_wheel_odom
      write_state_json mode=idle enableMotion=false lastError="unitree_slam 未能启动，缺少 /dog_imu_raw"
      emit_status false "自动启动 unitree_slam 以获取 /dog_imu_raw 失败，请查看 /tmp/go2w_lichtblick_logs/slam_start.log"
      exit 0
    fi

    if [[ "$mode" == "fastlio" ]]; then
      if [[ -f "$HOME/go2w_algorithms/localization/fastlio_live/run.sh" ]]; then
        (
          setsid bash -c 'cd "$HOME/go2w_algorithms/localization/fastlio_live" && exec bash ./run.sh' \
            </dev/null >"$LOG_DIR/stack.log" 2>&1 &
          echo $! >"$STACK_PGID_FILE"
        )
      else
        (
          load_base_env
          set +u
          source /home/unitree/fastlio_ws/install/setup.bash >/dev/null 2>&1
          set -u
          setsid ros2 launch fastlio_go2w_bringup fastlio_go2w.launch.py \
            use_ekf:=true start_wheel_odom:=true rviz:=false \
            </dev/null >"$LOG_DIR/stack.log" 2>&1 &
          echo $! >"$STACK_PGID_FILE"
        )
      fi
      write_state_json mode="$mode" enableMotion=false estop=false lastError=""
    else
      ctrl="mppi_controller"
      [[ "$mode" == "explore_3d_d1" ]] && ctrl="d1_controller"
      (
        set +u
        source /home/unitree/3d_nav_ws/env.sh >/dev/null 2>&1
        set -u
        setsid ros2 launch go2w_3d_bringup explore_3d.launch.py \
          start_fastlio:=true \
          start_controller:=true \
          controller_type:="$ctrl" \
          enable_motion:="$enable_motion" \
          start_web:=false \
          start_rosbridge:=false \
          </dev/null >"$LOG_DIR/stack.log" 2>&1 &
        echo $! >"$STACK_PGID_FILE"
      )
      write_state_json mode="$mode" enableMotion="$enable_motion" estop=false lastError=""
    fi

    # 等待核心节点起来（最多 10 秒）
    for _ in $(seq 1 20); do
      if proc_alive "fastlio_mapping"; then
        if [[ "$mode" == "fastlio" ]] || proc_alive "octomap_server_node"; then
          break
        fi
      fi
      sleep 0.5
    done
    sleep 1.2
    emit_status true "已启动 $mode（运动使能: $enable_motion）"
    ;;

  start_avoider)
    enable_motion="${1:-false}"
    if [[ "$enable_motion" != "true" ]]; then
      emit_status false "近场反应式避障无仅预览模式，请先解锁真实运动控制"
      exit 0
    fi
    if ! proc_alive "obstacle_avoider"; then
      stop_avoider_internal
      (
        load_base_env
        set +u
        source /home/unitree/go2_obstacle_avoider/install/setup.bash >/dev/null 2>&1
        set -u
        setsid ros2 run go2_obstacle_avoider obstacle_avoider \
          --ros-args -p forward_speed:=0.20 -p turn_speed:=0.45 \
          -p safe_distance:=1.0 -p warning_distance:=0.55 \
          </dev/null >"$LOG_DIR/avoider.log" 2>&1 &
        echo $! >"$AVOIDER_PGID_FILE"
      )
      sleep 0.8
    fi
    write_state_json enableMotion=true estop=false
    emit_status true "已启动近场反应式避障（低速限幅 0.20 m/s）"
    ;;

  stop_avoider)
    stop_avoider_internal
    ros_send_stop_move
    emit_status true "已停止近场避障"
    ;;

  stop_stack)
    stop_avoider_internal
    stop_stack_internal
    start_wheel_odom
    emit_status true "已停止建图与规划模块，轮腿式里程计保持在线"
    ;;

  stop_all)
    stop_all_internal
    emit_status true "已安全停止全部外接作业进程（建图/避障/轮腿里程计/XT-16/Gemini 335L）"
    ;;

  algorithms)
    python3 - <<'PY'
import glob, json, os, subprocess, yaml

root = os.path.expanduser("~/go2w_algorithms")
ros_distro = "foxy"
items = []
MOTION_TOPICS = {"/cmd_vel", "/go2w_mppi/cmd_vel", "/api/sport/request"}

def pkg_exists(pkg):
    roots = [
        "/opt/ros/foxy/share",
        os.path.expanduser("~/go2w_fastlio_r1_ws/install/" + pkg + "/share"),
        os.path.expanduser("~/zzh_fastlio_ws/install/" + pkg + "/share"),
        os.path.expanduser("~/rosbag2_foxy_future_ws/install/" + pkg + "/share"),
        os.path.expanduser("~/go2w_mppi_ws/install/" + pkg + "/share"),
        os.path.expanduser("~/fastlio_ws/install/" + pkg + "/share"),
        os.path.expanduser("~/go2w_nav/install/" + pkg + "/share"),
        os.path.expanduser("~/3d_nav_ws/install/" + pkg + "/share"),
        os.path.expanduser("~/lio_sam_ws/install/" + pkg + "/share"),
        os.path.expanduser("~/zzh_foxglove_ws/install/" + pkg + "/share"),
        os.path.expanduser("~/go2w_fast_bridge_ws/install/" + pkg + "/share"),
    ]
    for r in roots:
        if os.path.isdir(os.path.join(r, pkg)) or os.path.isfile(os.path.join(r, "ament_index", "resource_index", "packages", pkg)):
            return True
    return False

def py_exists(mod):
    try:
        import importlib.util
        return importlib.util.find_spec(mod) is not None
    except Exception:
        return False

def is_host_pid(pid_str):
    try:
        with open(f"/proc/{pid_str}/status", "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if line.startswith("NSpid:"):
                    # 宿主机主 PID 命名空间仅 1 个 PID（如 "NSpid:\t12345"）；unshare --pid 子命名空间为 2+ 列
                    return len(line.split()) == 2
        return True
    except OSError:
        return False

def alive(pat, exclude="", host_only=True):
    try:
        out = subprocess.check_output(["pgrep", "-af", pat], stderr=subprocess.DEVNULL, text=True)
        for line in out.splitlines():
            parts = line.split(None, 1)
            if not parts:
                continue
            pid_str = parts[0]
            if exclude and exclude in line:
                continue
            if host_only and not is_host_pid(pid_str):
                continue
            return True
        return False
    except subprocess.CalledProcessError:
        return False

def pgid_alive(aid):
    f = f"/tmp/go2w_algo_{aid}.pgid"
    if not os.path.isfile(f):
        return False
    try:
        pgid = int(open(f).read().strip())
        os.kill(-pgid, 0)
        return True
    except (OSError, ValueError):
        return False

def humble_explore_state():
    rt = os.path.expanduser("~/go2w_humble/runtime_v1")
    job_file = os.path.join(rt, "job.json")
    phase_file = os.path.join(rt, "root/work/phase")
    phase = ""
    if os.path.isfile(phase_file):
        try:
            phase = open(phase_file, encoding="utf-8", errors="replace").read().strip()
        except OSError:
            pass
    if not os.path.isfile(job_file):
        return False, phase
    try:
        d = json.load(open(job_file))
        pid = int(d.get("pid") or 0)
        stat_data = open(f"/proc/{pid}/stat").read().split()
        birth = stat_data[21] if stat_data[2] != "Z" else None
        is_running = bool(d.get("birth") and d.get("birth") == birth and os.getpgid(pid) == pid and d.get("kind") == "explore")
        return is_running, phase
    except (OSError, ValueError, IndexError, json.JSONDecodeError):
        return False, phase

def recorder_state(algo_dir):
    script = os.path.join(algo_dir, "recorder.py")
    if not os.path.isfile(script):
        return False, ""
    try:
        out = subprocess.check_output(["python3", script, "status"], stderr=subprocess.DEVNULL, text=True, timeout=4)
        st = json.loads(out)
        if st.get("running"):
            detail = f"录制中 · {st.get('task_id') or '会话'} · {st.get('topics', 0)} 话题"
            return True, detail
        return False, ""
    except Exception:
        return False, ""

def is_motion_module(meta):
    if meta.get("motion_control") is True:
        return True
    for v in (meta.get("outputs") or {}).values():
        topic = v.get("topic", "") if isinstance(v, dict) else str(v)
        if any(topic == mt or topic.startswith(mt + " ") for mt in MOTION_TOPICS):
            return True
    return False

pkg_cache = {}
py_cache = {}

for path in sorted(glob.glob(os.path.join(root, "*", "*", "algorithm.yaml"))):
    d = os.path.dirname(path)
    try:
        with open(path, "r", encoding="utf-8") as f:
            meta = yaml.safe_load(f) or {}
    except Exception:
        continue
    aid = str(meta.get("id") or os.path.basename(d))
    cat = str(meta.get("category") or os.path.basename(os.path.dirname(d)))
    req_py = list(meta.get("required_python") or [])
    req_pkg = list(meta.get("required_packages") or [])
    missing_py = []
    for m in req_py:
        if m not in py_cache:
            py_cache[m] = py_exists(m)
        if not py_cache[m]:
            missing_py.append(m)
    missing_pkg = []
    for p in req_pkg:
        if p not in pkg_cache:
            pkg_cache[p] = pkg_exists(p)
        if not pkg_cache[p]:
            missing_pkg.append(p)
    readme_text = ""
    rm_path = os.path.join(d, "README.md")
    if os.path.exists(rm_path):
        try:
            with open(rm_path, "r", encoding="utf-8", errors="replace") as rf:
                readme_text = rf.read(1200).strip()
        except OSError:
            pass
    params_file = str(meta.get("params_file") or "")
    has_run = os.path.isfile(os.path.join(d, "run.sh"))
    has_stop = os.path.isfile(os.path.join(d, "stop.sh"))
    motion_control = is_motion_module(meta)
    recommended = bool(meta.get("recommended") is True or aid in ("fastlio_live", "go2w_unknown_explore", "single_bag_record"))
    deprecated = bool(meta.get("deprecated") is True or aid == "fast_lio")
    smoke_ok = os.path.isfile(os.path.expanduser("~/go2w_humble/runtime_v1/root/work/smoke.ok"))

    if aid == "go2w_unknown_explore":
        if smoke_ok:
            status, st_text = "ready", "隔离环境已验证（静止只读）"
        else:
            status, st_text = "partial", "请先在顶部执行隔离自检"
    elif missing_pkg or missing_py:
        if aid == "go2w_mppi_nav" and "nav2_mppi_controller" in missing_pkg:
            status, st_text = "partial", "隔离 Humble 已安装（运动锁定）"
        else:
            parts = []
            if missing_pkg:
                parts.append("缺少包 " + ",".join(missing_pkg))
            if missing_py:
                parts.append("缺少 " + ",".join(missing_py))
            status, st_text = "missing_deps", " · ".join(parts)
    else:
        status, st_text = "ready", "Foxy 已就绪"

    if aid == "fastlio_split" and smoke_ok:
        status, st_text = "partial", "Humble 已安装 · 见顶部先验图预览"
        meta["ros_target"] = "隔离 Humble / Foxy 数据源"

    running = False
    runtime_detail = ""
    if aid == "single_bag_record":
        running, runtime_detail = recorder_state(d)
    elif aid == "go2w_unknown_explore":
        running, runtime_detail = humble_explore_state()
    elif aid == "fastlio_go2w_r1":
        running = alive("fastlio_r1[.]launch[.]py") or alive("go2w_fastlio_r1_ws.*fastlio_mapping")
        if running:
            runtime_detail = "R1 主 IMU · 独立工作区"
    elif aid == "fastlio_live":
        running = alive("fastlio_live\\.launch\\.py") or alive("zzh_fastlio_ws.*fastlio_mapping", exclude="explore_lio")
        if running:
            runtime_detail = "EKF + NaN 过滤定位运行中"
    elif aid == "fast_lio":
        running = alive("fastlio_go2w\\.launch\\.py") or alive("/home/unitree/fastlio_ws/.*fastlio_mapping")
        if not running:
            runtime_detail = "旧版方案，建议使用 fastlio_live"
    elif aid == "go2w_dual_lidar_filter":
        running = alive("go2w_mppi.*clouds") or alive("bin/clouds")
    elif aid == "go2w_fast_bridge":
        running = alive("go2w_fast_bridge")
    elif aid == "nav2":
        running = alive("bt_navigator") or alive("planner_server")
    elif aid == "fastlio_split":
        running = alive("locate\\.py")
    elif aid == "go2w_mppi_nav":
        running = alive("sport_guard")
    elif aid == "go2w_motion_bridge":
        running = alive("motion_bridge\\.py")
        if running:
            runtime_detail = "Go2-W Sport API 轮式平滑桥在线 (gait=1)"
    elif aid == "go2w_wheel_odom":
        running = alive("wheel_odom_cov\\.py") or alive("go2w_wheel_odom\\.py")
        if running:
            runtime_detail = "/go2w/odom 轮腿里程计在线"
    elif aid == "foxglove_bridge":
        running = alive("foxglove_bridge")
    elif aid == "lio_sam":
        running = alive("lio_sam_mapOptimization") or alive("go2w_slam_bringup")
    elif aid == "go2w_3d_nav":
        running = alive("octo_planner") or alive("explore_3d")
    elif aid == "calib_tools":
        running = False
        runtime_detail = "静态标定工具与外参归档（仅查阅）"
    else:
        running = pgid_alive(aid)

    if not running and aid != "calib_tools" and pgid_alive(aid):
        running = True

    if aid == "calib_tools":
        can_start = False
        safety_level = "readonly"
        status, st_text = "ready", "工具与外参归档"
    elif motion_control:
        can_start = False
        safety_level = "motion"
        if status == "ready":
            st_text = "涉及底盘控制（静止模式锁定）"
    else:
        safety_level = "readonly"
        can_start = has_run and status == "ready" and aid not in ("fastlio_split",)

    if aid == "lio_sam":
        can_start = False  # The stock run.sh references a missing launch file.
        runtime_detail = "通过作业主台的 XT-16 适配入口启动，使用独立坐标系。"
    inputs = [v.get("topic", k) if isinstance(v, dict) else str(v) for k, v in (meta.get("inputs") or {}).items()]
    outputs = [v.get("topic", k) if isinstance(v, dict) else str(v) for k, v in (meta.get("outputs") or {}).items()]
    desc = str(meta.get("description") or "")
    if aid == "fast_lio" and "fastlio_live" not in desc:
        desc = (desc + "（旧版，建议改用 fastlio_live）").strip()
    home_prefix = os.path.expanduser("~").rstrip("/") + "/"
    ws_link = os.path.join(d, "workspace")
    ws_real = os.path.realpath(ws_link) if os.path.islink(ws_link) and os.path.isdir(ws_link) else ""
    if not ws_real.startswith(home_prefix):
        ws_real = ""
    items.append({
        "id": aid,
        "category": cat,
        "displayName": str(meta.get("display_name") or aid),
        "description": desc,
        "source": str(meta.get("source") or "onboard_native"),
        "rosTarget": str(meta.get("ros_target") or "ROS 2 Foxy"),
        "inputs": inputs,
        "outputs": outputs,
        "path": d,
        "workspacePath": ws_real,
        "status": status,
        "statusText": st_text,
        "running": bool(running),
        "canStart": bool(can_start),
        "hasStopScript": bool(has_stop),
        "motionControl": bool(motion_control),
        "safetyLevel": safety_level,
        "recommended": recommended,
        "deprecated": deprecated,
        "paramsFile": params_file,
        "runtimeDetail": runtime_detail,
        "readme": readme_text,
    })

cat_order = {"localization": 0, "planning": 1, "perception": 2, "record": 3}
items.sort(key=lambda x: (cat_order.get(x["category"], 9), 0 if x["recommended"] else 1, 1 if x["deprecated"] else 0, x["displayName"]))
print(json.dumps({"ok": True, "rosDistro": ros_distro, "root": root, "algorithms": items}, ensure_ascii=False, separators=(",", ":")))
PY
    ;;

  algo_detail)
    aid="${1:-}"
    python3 - "$aid" <<'PY'
import glob, json, os, re, subprocess, sys, yaml

aid = sys.argv[1]
if not re.match(r"^[A-Za-z0-9_-]{1,64}$", aid):
    print(json.dumps({"ok": False, "error": "算法 ID 无效"}, ensure_ascii=False))
    sys.exit(0)

root = os.path.expanduser("~/go2w_algorithms")
target_dir = None
meta = {}
for path in sorted(glob.glob(os.path.join(root, "*", "*", "algorithm.yaml"))):
    try:
        m = yaml.safe_load(open(path, "r", encoding="utf-8")) or {}
    except Exception:
        continue
    cur_id = str(m.get("id") or os.path.basename(os.path.dirname(path)))
    if cur_id == aid:
        target_dir = os.path.dirname(path)
        meta = m
        break

if not target_dir:
    print(json.dumps({"ok": False, "error": f"未在 go2w_algorithms 找到算法: {aid}"}, ensure_ascii=False))
    sys.exit(0)

def read_clip(p, limit=8000):
    if not p or not os.path.isfile(p):
        return ""
    try:
        return open(p, "r", encoding="utf-8", errors="replace").read(limit)
    except OSError:
        return ""

readme = read_clip(os.path.join(target_dir, "README.md"), 8000)
params_rel = str(meta.get("params_file") or "params.yaml")
params_path = os.path.realpath(os.path.join(target_dir, params_rel))
if not params_path.startswith(os.path.realpath(target_dir) + os.sep):
    params_path = ""
params = read_clip(params_path, 8000)

log_path = f"/tmp/go2w_lichtblick_logs/algo_{aid}.log"
if aid == "go2w_unknown_explore":
    log_path = os.path.expanduser("~/go2w_humble/runtime_v1/last.log")
elif aid == "single_bag_record":
    rec_py = os.path.join(target_dir, "recorder.py")
    if os.path.isfile(rec_py):
        try:
            st = json.loads(subprocess.check_output(["python3", rec_py, "status"], stderr=subprocess.DEVNULL, text=True, timeout=4))
            if st.get("log") and os.path.isfile(st["log"]):
                log_path = st["log"]
        except Exception:
            pass

log_text = ""
if os.path.isfile(log_path):
    try:
        lines = open(log_path, "r", encoding="utf-8", errors="replace").readlines()
        log_text = "".join(lines[-60:])
    except OSError:
        pass

print(json.dumps({
    "ok": True,
    "id": aid,
    "path": target_dir,
    "readme": readme,
    "paramsFile": os.path.basename(params_path) if params_path else "",
    "params": params,
    "logPath": log_path,
    "log": log_text,
}, ensure_ascii=False, separators=(",", ":")))
PY
    ;;

  restart_camera)
    pkill -INT -f "[o]rbbec_camera_node" 2>/dev/null || true
    pkill -INT -f "[g]emini_330_series.launch.py" 2>/dev/null || true
    for _ in $(seq 1 10); do
      pgrep -f "[o]rbbec_camera_node" >/dev/null 2>&1 || break
      sleep 0.3
    done
    if pgrep -f "[o]rbbec_camera_node" >/dev/null 2>&1; then
      pkill -TERM -f "[o]rbbec_camera_node" 2>/dev/null || true
      sleep 0.8
    fi
    if pgrep -f "[o]rbbec_camera_node" >/dev/null 2>&1; then
      pkill -KILL -f "[o]rbbec_camera_node" 2>/dev/null || true
      sleep 0.4
    fi
    (
      load_base_env
      set +u
      [[ -f "$HOME/orbbec_ws/install/local_setup.bash" ]] && source "$HOME/orbbec_ws/install/local_setup.bash" >/dev/null 2>&1
      set -u
      setsid ros2 launch orbbec_camera gemini_330_series.launch.py \
        uvc_backend:=v4l2 ldp_power_level:=2 enable_point_cloud:=false \
        color_width:=640 color_height:=480 color_fps:=15 \
        depth_width:=640 depth_height:=480 depth_fps:=15 \
        enable_color_auto_exposure:=true depth_registration:=false \
        enable_accel:=false enable_gyro:=false enable_sync_output_accel_gyro:=false \
        time_domain:=system \
        </dev/null >"$LOG_DIR/camera_restart.log" 2>&1 &
      echo $! > /tmp/orbbec_cam.pid
    )
    sleep 5
    if pgrep -f "[o]rbbec_camera_node" >/dev/null 2>&1; then
      emit_status true "Gemini 335L 相机已按稳态低内存参数（640×480@15fps）重启"
    else
      tail_msg="$(tail -n 6 "$LOG_DIR/camera_restart.log" 2>/dev/null | tr '\n' ' ' | cut -c1-180 || true)"
      emit_status false "Gemini 335L 重启失败：${tail_msg}"
    fi
    ;;

  start_algo)
    if [[ "${1:-}" == "lio_sam" ]]; then
      emit_status false "请从作业主台启动 LIO-SAM 的 XT-16 适配入口"
      exit 0
    fi
    aid="${1:-}"
    if [[ ! "$aid" =~ ^[A-Za-z0-9_-]{1,64}$ ]]; then
      emit_status false "算法 ID 无效"
      exit 0
    fi
    meta_info="$(python3 - "$aid" <<'PY'
import glob, json, os, sys, yaml
aid = sys.argv[1]
root = os.path.expanduser("~/go2w_algorithms")
MOTION_TOPICS = {"/cmd_vel", "/go2w_mppi/cmd_vel", "/api/sport/request"}
for path in sorted(glob.glob(os.path.join(root, "*", "*", "algorithm.yaml"))):
    try:
        m = yaml.safe_load(open(path, "r", encoding="utf-8")) or {}
    except Exception:
        continue
    cur_id = str(m.get("id") or os.path.basename(os.path.dirname(path)))
    if cur_id == aid:
        d = os.path.dirname(path)
        motion = m.get("motion_control") is True
        if not motion:
            for v in (m.get("outputs") or {}).values():
                t = v.get("topic", "") if isinstance(v, dict) else str(v)
                if any(t == mt or t.startswith(mt + " ") for mt in MOTION_TOPICS):
                    motion = True
                    break
        print(json.dumps({"found": True, "dir": d, "name": str(m.get("display_name") or aid), "motion": motion, "hasRun": os.path.isfile(os.path.join(d, "run.sh"))}, ensure_ascii=False))
        sys.exit(0)
print(json.dumps({"found": False}))
PY
)"
    found="$(python3 -c 'import json,sys; print("1" if json.loads(sys.argv[1]).get("found") else "0")' "$meta_info")"
    if [[ "$found" != "1" ]]; then
      emit_status false "未在 ~/go2w_algorithms 找到算法: $aid"
      exit 0
    fi
    motion="$(python3 -c 'import json,sys; print("1" if json.loads(sys.argv[1]).get("motion") else "0")' "$meta_info")"
    if [[ "$motion" == "1" ]]; then
      emit_status false "该算法涉及底盘运动控制，静止模式下已禁止从算法库启动"
      exit 0
    fi
    has_run="$(python3 -c 'import json,sys; print("1" if json.loads(sys.argv[1]).get("hasRun") else "0")' "$meta_info")"
    if [[ "$has_run" != "1" ]]; then
      emit_status false "该算法目录缺少可执行 run.sh 启动脚本"
      exit 0
    fi
    algo_dir="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["dir"])' "$meta_info")"
    algo_name="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["name"])' "$meta_info")"
    log_file="$LOG_DIR/algo_${aid}.log"
    pgid_file="/tmp/go2w_algo_${aid}.pgid"

    if [[ "$aid" == "fastlio_live" ]] && (proc_alive "fastlio_go2w\\.launch\\.py" || proc_alive "/home/unitree/fastlio_ws/.*fastlio_mapping"); then
      emit_status false "检测到旧版 fast_lio 正在运行，请先停止旧版后再启动 fastlio_live"
      exit 0
    fi
    if [[ "$aid" == "fast_lio" ]] && (proc_alive "fastlio_live\\.launch\\.py" || proc_alive "zzh_fastlio_ws.*fastlio_mapping"); then
      emit_status false "检测到新版 fastlio_live 正在运行，请先停止后再切换旧版"
      exit 0
    fi

    if [[ "$aid" == "go2w_unknown_explore" || "$aid" == "single_bag_record" ]]; then
      if bash "$algo_dir/run.sh" >"$log_file" 2>&1; then
        emit_status true "已启动算法：${algo_name}"
      else
        tail_msg="$(tail -n 6 "$log_file" 2>/dev/null | tr '\n' ' ' | cut -c1-200 || true)"
        emit_status false "启动 ${algo_name} 失败：${tail_msg}"
      fi
      exit 0
    fi

    if [[ -f "$pgid_file" ]]; then
      old_pgid="$(cat "$pgid_file" 2>/dev/null || true)"
      if [[ -n "$old_pgid" ]] && kill -0 "-$old_pgid" 2>/dev/null; then
        emit_status true "算法 ${algo_name} 已在运行中"
        exit 0
      fi
      rm -f "$pgid_file"
    fi
    setsid bash -c "cd '$algo_dir' && exec bash ./run.sh" </dev/null >"$log_file" 2>&1 &
    new_pid=$!
    echo "$new_pid" >"$pgid_file"
    sleep 1.5
    if ! kill -0 "$new_pid" 2>/dev/null; then
      tail_msg="$(tail -n 6 "$log_file" 2>/dev/null | tr '\n' ' ' | cut -c1-200 || true)"
      rm -f "$pgid_file"
      emit_status false "启动 ${algo_name} 异常退出：${tail_msg}"
      exit 0
    fi
    emit_status true "已启动算法：${algo_name}"
    ;;

  stop_algo)
    aid="${1:-}"
    if [[ ! "$aid" =~ ^[A-Za-z0-9_-]{1,64}$ ]]; then
      emit_status false "算法 ID 无效"
      exit 0
    fi
    meta_info="$(python3 - "$aid" <<'PY'
import glob, json, os, sys, yaml
aid = sys.argv[1]
root = os.path.expanduser("~/go2w_algorithms")
for path in sorted(glob.glob(os.path.join(root, "*", "*", "algorithm.yaml"))):
    try:
        m = yaml.safe_load(open(path, "r", encoding="utf-8")) or {}
    except Exception:
        continue
    cur_id = str(m.get("id") or os.path.basename(os.path.dirname(path)))
    if cur_id == aid:
        d = os.path.dirname(path)
        print(json.dumps({"found": True, "dir": d, "name": str(m.get("display_name") or aid), "hasStop": os.path.isfile(os.path.join(d, "stop.sh"))}, ensure_ascii=False))
        sys.exit(0)
print(json.dumps({"found": False}))
PY
)"
    found="$(python3 -c 'import json,sys; print("1" if json.loads(sys.argv[1]).get("found") else "0")' "$meta_info")"
    if [[ "$found" != "1" ]]; then
      emit_status false "未在 ~/go2w_algorithms 找到算法: $aid"
      exit 0
    fi
    algo_dir="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["dir"])' "$meta_info")"
    algo_name="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["name"])' "$meta_info")"
    has_stop="$(python3 -c 'import json,sys; print("1" if json.loads(sys.argv[1]).get("hasStop") else "0")' "$meta_info")"
    log_file="$LOG_DIR/algo_${aid}.log"

    if [[ "$has_stop" == "1" ]]; then
      if bash "$algo_dir/stop.sh" >>"$log_file" 2>&1; then
        emit_status true "已停止算法：${algo_name}"
      else
        tail_msg="$(tail -n 6 "$log_file" 2>/dev/null | tr '\n' ' ' | cut -c1-200 || true)"
        emit_status false "停止 ${algo_name} 失败：${tail_msg}"
      fi
      exit 0
    fi

    kill_pgid_file "/tmp/go2w_algo_${aid}.pgid"
    if [[ "$aid" == "go2w_dual_lidar_filter" ]]; then
      pkill -INT -f "[g]o2w_mppi.*clouds" 2>/dev/null || true
      sleep 0.4
      pkill -TERM -f "[g]o2w_mppi.*clouds" 2>/dev/null || true
    elif [[ "$aid" == "fastlio_live" ]]; then
      pkill -INT -f "[f]astlio_live\\.launch\\.py" 2>/dev/null || true
      pkill -INT -f "[z]zh_fastlio_ws.*fastlio_mapping" 2>/dev/null || true
      sleep 0.6
      pkill -TERM -f "[z]zh_fastlio_ws.*fastlio_mapping" 2>/dev/null || true
    elif [[ "$aid" == "fast_lio" ]]; then
      pkill -INT -f "[f]astlio_go2w\\.launch\\.py" 2>/dev/null || true
      pkill -INT -f "/home/unitree/fastlio_ws/.*fastlio_mapping" 2>/dev/null || true
      sleep 0.6
      pkill -TERM -f "/home/unitree/fastlio_ws/.*fastlio_mapping" 2>/dev/null || true
    fi
    emit_status true "已停止算法：${algo_name}"
    ;;

  estop)
    stop_avoider_internal
    (
      load_base_env
      python3 - <<'PY'
import json, time, rclpy
from rclpy.qos import QoSProfile, ReliabilityPolicy, HistoryPolicy
from std_msgs.msg import Bool
try:
    from unitree_api.msg import Request
except Exception:
    Request = None

rclpy.init()
node = rclpy.create_node("go2w_lb_estop", enable_rosout=False, start_parameter_services=False)
qos = QoSProfile(depth=10, history=HistoryPolicy.KEEP_LAST, reliability=ReliabilityPolicy.RELIABLE)
pub_estop = node.create_publisher(Bool, "/go2w_nav/estop", qos)
pub_stop = node.create_publisher(Bool, "/stop_navigation", qos)
pub_req = node.create_publisher(Request, "/api/sport/request", qos) if Request is not None else None
b_msg = Bool(data=True)
req = Request() if Request is not None else None
if req is not None:
    req.header.identity.api_id = 1003
    req.parameter = json.dumps({})
t0 = time.monotonic()
while time.monotonic() - t0 < 0.7:
    pub_estop.publish(b_msg)
    pub_stop.publish(b_msg)
    if pub_req is not None and req is not None:
        pub_req.publish(req)
    rclpy.spin_once(node, timeout_sec=0.05)
    time.sleep(0.08)
node.destroy_node()
rclpy.shutdown()
PY
    ) >/dev/null 2>&1 || true
    write_state_json estop=true enableMotion=false
    emit_status true "已触发机载急停并停止避障节点"
    ;;

  clear_estop)
    ros_pub_bool /go2w_nav/estop false
    write_state_json estop=false
    emit_status true "已解除急停锁"
    ;;

  goal)
    gx="${1:-}"
    gy="${2:-}"
    gz="${3:-0.0}"
    gyaw="${4:-0.0}"
    if ! python3 - "$gx" "$gy" "$gz" "$gyaw" <<'PY'
import math, sys
vals = [float(x) for x in sys.argv[1:5]]
assert all(math.isfinite(v) for v in vals)
assert abs(vals[0]) < 200 and abs(vals[1]) < 200
PY
    then
      emit_status false "目标点坐标无效"
      exit 0
    fi
    (
      load_base_env
      python3 - "$gx" "$gy" "$gz" "$gyaw" <<'PY'
import math, sys, time, rclpy
from rclpy.qos import QoSProfile, ReliabilityPolicy, HistoryPolicy
from geometry_msgs.msg import PointStamped, PoseStamped
gx, gy, gz, gyaw = map(float, sys.argv[1:5])
rclpy.init()
node = rclpy.create_node("go2w_lb_goal", enable_rosout=False, start_parameter_services=False)
qos = QoSProfile(depth=10, history=HistoryPolicy.KEEP_LAST, reliability=ReliabilityPolicy.RELIABLE)
p_pub = node.create_publisher(PointStamped, "/goal_point", qos)
pose_pub = node.create_publisher(PoseStamped, "/goal_pose", qos)
stamp = node.get_clock().now().to_msg()
pt = PointStamped()
pt.header.stamp = stamp
pt.header.frame_id = "map"
pt.point.x, pt.point.y, pt.point.z = gx, gy, gz
ps = PoseStamped()
ps.header = pt.header
ps.pose.position.x, ps.pose.position.y, ps.pose.position.z = gx, gy, gz
ps.pose.orientation.z = math.sin(0.5 * gyaw)
ps.pose.orientation.w = math.cos(0.5 * gyaw)
t0 = time.monotonic()
while time.monotonic() - t0 < 0.7:
    p_pub.publish(pt)
    pose_pub.publish(ps)
    rclpy.spin_once(node, timeout_sec=0.05)
    if p_pub.get_subscription_count() > 0 and time.monotonic() - t0 > 0.25:
        break
    time.sleep(0.05)
node.destroy_node()
rclpy.shutdown()
PY
    ) >/dev/null 2>&1
    emit_status true "已下发目标点 (${gx}, ${gy})"
    ;;

  nav)
    action="${1:-stop}"
    if [[ "$action" == "start" ]]; then
      ros_pub_bool /stop_navigation false
      ros_pub_bool /start_navigation true
      emit_status true "已发送开始沿路径导航指令"
    elif [[ "$action" == "stop" ]]; then
      ros_pub_bool /start_navigation false
      ros_pub_bool /stop_navigation true
      emit_status true "已暂停路径导航"
    else
      emit_status false "未知导航动作: $action"
    fi
    ;;

  save_map)
    raw_name="${1:-}"
    clean_name="$(printf '%s' "$raw_name" | tr -cd 'A-Za-z0-9_-' | cut -c1-48)"
    if [[ -z "$clean_name" ]]; then
      clean_name="go2w_$(date +%Y%m%d_%H%M%S)"
    fi
    if proc_alive "octomap_server_node"; then
      out_bt="/home/unitree/3d_nav_ws/maps/${clean_name}.bt"
      if [[ -e "$out_bt" ]]; then
        clean_name="${clean_name}_$(date +%H%M%S)"
        out_bt="/home/unitree/3d_nav_ws/maps/${clean_name}.bt"
      fi
      if (
        set +u
        source /home/unitree/3d_nav_ws/env.sh >/dev/null 2>&1
        set -u
        python3 /home/unitree/3d_nav_ws/tools/save_map.py "$clean_name" >"$LOG_DIR/save_map.log" 2>&1
      ); then
        write_state_json lastMap="$out_bt"
        emit_status true "已保存 OctoMap 地图: $out_bt"
      else
        emit_status false "保存 OctoMap 地图失败，请查看 /tmp/go2w_lichtblick_logs/save_map.log"
      fi
    elif proc_alive "fastlio_mapping" || proc_alive "lio_sam_mapOptimization"; then
      mkdir -p /home/unitree/fastlio_ws/maps
      out_pcd="/home/unitree/fastlio_ws/maps/${clean_name}.pcd"
      if [[ -e "$out_pcd" ]]; then
        emit_status false "同名点云已存在，请更换文件名"
        exit 0
      fi
      if (
        load_base_env
        python3 /home/unitree/survey_ws/tools/export_pointcloud_pcd.py "$out_pcd" --topic /Laser_map --timeout 10 >"$LOG_DIR/save_map.log" 2>&1
      ); then
        write_state_json lastMap="$out_pcd"
        emit_status true "已导出点云地图: $out_pcd"
      else
        emit_status false "未收到 /Laser_map 完整地图，请查看 /tmp/go2w_lichtblick_logs/save_map.log"
      fi
    else
      emit_status false "当前未运行 OctoMap 或 FAST-LIO2，无可保存的地图"
    fi
    ;;

  *)
    emit_status false "未知命令: $cmd"
    exit 0
    ;;
esac
