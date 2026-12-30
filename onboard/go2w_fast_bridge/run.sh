#!/usr/bin/env bash
set -euo pipefail

# Go2-W C++17 高速二进制数据传输桥梁标准启动脚本（stdout 仅输出 G2WB 二进制帧）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -d "${SCRIPT_DIR}/workspace/install" ]]; then
  WS="${SCRIPT_DIR}/workspace"
else
  WS="${HOME}/go2w_fast_bridge_ws"
fi

# 全部环境加载输出静默，严防污染 stdout 二进制帧
set +u
source /opt/ros/foxy/setup.bash >/dev/null 2>&1
[[ -f "${HOME}/cyclonedds_ws/install/setup.bash" ]] && source "${HOME}/cyclonedds_ws/install/setup.bash" >/dev/null 2>&1
[[ -f "${HOME}/unitree_ws/install/setup.bash" ]] && source "${HOME}/unitree_ws/install/setup.bash" >/dev/null 2>&1
source "${WS}/install/setup.bash" >/dev/null 2>&1
set -u

export ROS_DOMAIN_ID="${ROS_DOMAIN_ID:-0}"
export RMW_IMPLEMENTATION="${RMW_IMPLEMENTATION:-rmw_cyclonedds_cpp}"
if [[ -z "${CYCLONEDDS_URI:-}" && -f "${HOME}/cyclonedds_ws/cyclonedds.xml" ]]; then
  export CYCLONEDDS_URI="file://${HOME}/cyclonedds_ws/cyclonedds.xml"
fi
export LD_LIBRARY_PATH="${HOME}/cyclonedds_ws/install/cyclonedds/lib:${LD_LIBRARY_PATH:-}"

exec "${WS}/install/go2w_fast_bridge/lib/go2w_fast_bridge/go2w_fast_bridge" "$@"
