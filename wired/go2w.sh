#!/usr/bin/env bash
# Run on the Ubuntu computer with the existing ROS 2 sensor environment.
set -eo pipefail
here="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ws="$HOME/go2w_survey_ws"
cfg="$HOME/go2w_cfg/profile.json"
action="${1:-check}"

fail() { printf '%s\n' "$1" >&2; exit 1; }
case "$action" in
  check|build|start|body|manager|manager-body|bridge|status) ;;
  *) fail '用法 bash go2w.sh [check|build|start|body|manager|manager-body|bridge|status]' ;;
esac
if [[ "$action" == check ]]; then
  printf '系统与网卡\n'
  uname -sm
  if [[ -r /etc/os-release ]]; then grep '^PRETTY_NAME=' /etc/os-release || true; fi
  if command -v ip >/dev/null; then ip -br -4 address; fi
  printf '已安装 ROS 目录\n'
  if [[ -d /opt/ros ]]; then ls /opt/ros; fi
fi
if [[ -z "${ROS_DISTRO:-}" && -f /opt/ros/humble/setup.bash ]]; then
  source /opt/ros/humble/setup.bash
fi
[[ "${ROS_DISTRO:-}" == humble ]] || fail "当前 ROS_DISTRO=${ROS_DISTRO:-未加载}。此包针对 Humble，请在运行传感器的 Ubuntu 开发电脑上加载原有 Humble 环境。"
command -v ros2 >/dev/null || fail '未找到 ros2，请检查现有 ROS 环境。'
if [[ "$action" == check ]]; then
  printf 'ROS %s，域 %s，RMW %s\n' "$ROS_DISTRO" "${ROS_DOMAIN_ID:-0}" "${RMW_IMPLEMENTATION:-默认}"
  for bin in colcon tmux; do command -v "$bin" || printf '未找到 %s\n' "$bin"; done
  for pkg in rosbridge_server rosbag2_storage_mcap unitree_go; do
    ros2 pkg prefix "$pkg" 2>/dev/null || printf '未找到 %s（unitree_go 仅机身数据需要）\n' "$pkg"
  done
  printf '可见话题和消息类型（看得到名称不代表正在出数据）\n'
  timeout 15 ros2 topic list -t || fail '话题检查失败。请核对 DDS 网卡和 ROS_DOMAIN_ID。'
  exit 0
fi
if [[ "$action" == build ]]; then
  command -v colcon >/dev/null || fail '未找到 colcon，请看接入说明中的依赖安装命令。'
  src="$here/onboard"
  if [[ ! -d "$src" ]]; then src="$here/../onboard"; fi
  [[ -f "$src/go2w_survey/profile.json" ]] || fail '请使用完整解压目录，缺少 onboard。'
  mkdir -p "$ws" "$HOME/go2w_cfg"
  cd "$ws"
  colcon build --base-paths "$src" --packages-up-to go2w_survey
  if [[ ! -e "$cfg" ]]; then cp -n "$src/go2w_survey/profile.json" "$cfg"; fi
  printf '请按 ros2 topic list -t 核对 %s。现有配置不会覆盖。\n' "$cfg"
  exit 0
fi
[[ -f "$ws/install/setup.bash" && -f "$cfg" ]] || fail '首次部署请先执行 bash go2w.sh build'
source "$ws/install/local_setup.bash"
if [[ "$action" == status ]]; then
  exec timeout 12 ros2 service call /survey/query go2w_survey_interfaces/srv/Survey "{request_json: '{}'}"
fi
args=()
if [[ "$action" == body || "$action" == manager-body ]]; then
  ros2 interface show unitree_go/msg/LowState >/dev/null || fail '请先加载已编译的 Unitree ROS 2 消息工作空间。'
  args=(--ros-args -p enable_lowstate:=true)
fi
if [[ "$action" == manager || "$action" == manager-body ]]; then
  exec ros2 run go2w_survey survey_manager_node "${args[@]}"
fi
if [[ "$action" != bridge ]]; then
  command -v tmux >/dev/null || fail '缺少 tmux。可在开发电脑本地独立终端执行 bash go2w.sh manager，另开终端执行 bash go2w.sh bridge。'
  if tmux -L go2w-wired has-session -t survey 2>/dev/null; then
    echo '沿用已运行的管理节点，未切换其 LowState 设置。'
  else
    if timeout 6 ros2 service list | grep -Fx '/survey/query' >/dev/null; then
      fail '检测到已有管理服务。确认属于此机器人后，请改用 bash go2w.sh bridge，避免重复启动。'
    fi
    tmux -L go2w-wired new-session -d -s survey ros2 run go2w_survey survey_manager_node "${args[@]}"
    echo '管理节点通过 tmux 独立运行。查看终端用 tmux -L go2w-wired attach -t survey'
  fi
fi
timeout 18 ros2 service call /survey/query go2w_survey_interfaces/srv/Survey "{request_json: '{}'}" >/dev/null || fail '未收到管理服务响应。请检查 tmux 会话、ROS 环境及管理节点日志。'
printf '请在 Go2W.html 的有线直连窗口粘贴下一条完整 ws 地址，保持 SSH 窗口打开。\n'
exec ros2 run go2w_survey survey_bridge wired
