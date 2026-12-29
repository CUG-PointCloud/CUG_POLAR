#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
source ./wired/mac/network.sh
ROBOT="${GO2W_USER:-unitree}@${GO2W_HOST:-192.168.123.18}"
echo "正在安全停止机器狗全部外接作业进程（建图 / 避障 / 轮腿里程计 / XT-16 / Gemini 335L）..."
export SSH_ASKPASS="$PWD/wired/mac/askpass.command" SSH_ASKPASS_REQUIRE=force DISPLAY=:0
ssh -T -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new "$ROBOT" 'bash -s -- stop_all' < ./wired/mac/control.sh
echo "完成。"
