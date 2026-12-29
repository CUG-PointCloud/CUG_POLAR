#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
ROBOT_USER="${GO2W_USER:-unitree}"
ROBOT_HOST="${GO2W_HOST:-192.168.123.18}"
ROBOT="${ROBOT_USER}@${ROBOT_HOST}"

echo "=== Go2-W Mac 一键配置环境与免密 SSH ==="
source ./wired/mac/network.sh

if ! /sbin/ping -c 1 -W 1000 "$ROBOT_HOST" >/dev/null 2>&1; then
  echo "无法 ping 通 ${ROBOT_HOST}，请确认网线连接在机器狗且机器狗已开机。"
  exit 1
fi
echo "网络已连通：${ROBOT_HOST}"

mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
KEY="$HOME/.ssh/id_ed25519"
if [ ! -f "${KEY}.pub" ]; then
  echo "正在生成本地 SSH 密钥 ${KEY} ..."
  ssh-keygen -t ed25519 -N "" -f "$KEY"
fi

if ssh -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new "$ROBOT" true 2>/dev/null; then
  echo "已配置免密登录，无需重复部署。"
else
  echo "下面将把本机公钥写入 ${ROBOT} 的 authorized_keys（只需输入一次机器狗密码）："
  PUB="$(cat "${KEY}.pub")"
  ssh -o StrictHostKeyChecking=accept-new "$ROBOT" "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && (grep -qF '$PUB' ~/.ssh/authorized_keys || printf '%s\n' '$PUB' >> ~/.ssh/authorized_keys) && echo KEY_INSTALLED"
fi

echo "配置完成！以后双击「2-打开实时测绘与避障工作台.command」即可免密一键打开。"
