#!/usr/bin/env bash
# Shared by macOS (including Bash 3.2) and Ubuntu numbered launchers.
set -euo pipefail
cd -P "$(dirname "$0")/.."
action=${1:-}
shift || true
os=$(uname -s)
fail() { printf '%s\n' "$*" >&2; exit 1; }
open_page() {
  printf '打开 %s\n' "$1"
  if [ "$os" = Darwin ]; then
    open "$1"
  elif command -v xdg-open >/dev/null; then
    xdg-open "$1"
  elif command -v gio >/dev/null; then
    gio open "$1"
  else
    fail '请在浏览器中手动打开上面的位置。'
  fi
}
case "$action" in
  offline)
    [ -s dist/Go2W.html ] || fail '缺少 dist/Go2W.html，请完整解压。'
    open_page "$PWD/dist/Go2W.html"
    exit 0 ;;
  setup|sensors|live|stop|status) ;;
  *) fail '用法  bash wired/desktop.sh setup|sensors|live|offline|stop|status' ;;
esac

host=${GO2W_HOST:-192.168.123.18}
user=${GO2W_USER:-unitree}
pc_ip=${GO2W_PC_IP:-192.168.123.99}
port=${GO2W_PORT:-8776}
[[ "$user" =~ ^[a-zA-Z_][a-zA-Z0-9_.-]*$ && "$host" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || fail 'GO2W_HOST 或 GO2W_USER 格式无效。'
target="$user@$host"
ssh_opts=(-T -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new)
batch_ssh() { ssh "${ssh_opts[@]}" -o BatchMode=yes "$target" "$@"; }

if [ "$action" = setup ]; then
  if [ "$os" = Linux ]; then
    missing=()
    command -v python3 >/dev/null || missing+=(python3)
    if ! command -v ssh >/dev/null || ! command -v ssh-keygen >/dev/null; then missing+=(openssh-client); fi
    command -v ip >/dev/null || missing+=(iproute2)
    command -v xdg-open >/dev/null || missing+=(xdg-utils)
    if [ "${#missing[@]}" -gt 0 ]; then
      printf '需要安装 %s，是否使用 sudo apt-get 安装？[y/N] ' "${missing[*]}"
      read -r reply
      [[ "$reply" =~ ^[Yy]$ ]] || fail '已取消安装。'
      sudo apt-get install "${missing[@]}"
    fi
  fi
  command -v ssh-keygen >/dev/null || fail '请安装 OpenSSH 客户端。'
fi
command -v ssh >/dev/null || fail '缺少 OpenSSH 客户端，请先运行 0 号。'
# Only setup is allowed to change the network or deploy a key.
case "$action" in
  status) batch_ssh 'bash -s -- status' < wired/mac/control.sh; exit 0 ;;
  stop) batch_ssh 'bash -s -- stop_all' < wired/mac/control.sh; exit 0 ;;
  sensors)
    { cat wired/mac/env.sh; printf '\n'; cat wired/mac/sensors.sh; } | batch_ssh 'bash -s'
    exit 0 ;;
esac
python3 -c 'import sys; sys.exit(sys.version_info < (3,8))' 2>/dev/null || fail '请安装 Python 3.8 或更新版本并确保 python3 可用。'
export GO2W_HOST="$host" GO2W_USER="$user" GO2W_PORT="$port" GO2W_PC_IP="$pc_ip"
if [ "$action" = live ]; then
  [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$port" -le 65535 ] || fail 'GO2W_PORT 无效。'
  # Avoid duplicate subscriptions. A different process on this port is an error.
  result=$(python3 - "$port" <<'PY'
from http.client import HTTPConnection, HTTPException
import sys
conn = HTTPConnection('127.0.0.1', int(sys.argv[1]), timeout=3)
try:
    conn.connect()
except ConnectionRefusedError:
    print('free')
else:
    try:
        conn.request('GET', '/')
        response = conn.getresponse()
        print('reuse' if response.status == 200 and b'data-go2w-live="1"' in response.read(65536) else 'busy')
    except (OSError, HTTPException):
        print('busy')
    finally:
        conn.close()
PY
)
  case "$result" in
    reuse)
      url="http://127.0.0.1:$port/"
      if [[ " $* " = *" --no-browser "* ]]; then echo "$url"; else open_page "$url"; fi
      exit 0 ;;
    free) ;;
    *) fail "端口 $port 已被其他服务占用，请设置 GO2W_PORT。" ;;
  esac
  exec python3 -X utf8 -u wired/mac/viewer.py "$@"
fi

ssh_reachable() {
  python3 - "$host" <<'PY'
import socket, sys
try:
    socket.create_connection((sys.argv[1], 22), timeout=2.5).close()
except OSError:
    sys.exit(1)
PY
}

ubuntu_network() {
  local path dev iface answer
  local candidates=()
  for path in /sys/class/net/*; do
    dev=${path##*/}
    [ -d "$path/device" ] && [ ! -d "$path/wireless" ] && [ ! -e "$path/phy80211" ] || continue
    [[ "$dev" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || continue
    case "$dev" in wl*|ww*|ib*|bnep*) continue ;; esac
    [ "$(cat "$path/type")" = 1 ] && [ "$(cat "$path/carrier" 2>/dev/null)" = 1 ] || continue
    [ -z "${GO2W_IFACE:-}" ] || [ "$dev" = "$GO2W_IFACE" ] || continue
    candidates+=("$dev")
  done
  [ "${#candidates[@]}" -gt 0 ] || fail '未找到已连接的物理有线网卡，请检查网线和 GO2W_IFACE。'
  [ "${#candidates[@]}" -eq 1 ] || fail "检测到多个网口 ${candidates[*]}，请用 GO2W_IFACE 指定机器狗网口。"
  iface=${candidates[0]}
  if ! ip -o -4 addr show dev "$iface" | awk '{print $4}' | grep -Fxq "$pc_ip/24"; then
    printf '是否给有线网卡 %s 临时添加 %s/24？[y/N] ' "$iface" "$pc_ip"
    read -r answer
    [[ "$answer" =~ ^[Yy]$ ]] || fail '已取消网络配置。'
    sudo ip address add "$pc_ip/24" dev "$iface"
    sleep 1
  fi
}
if ! ssh_reachable; then
  python3 -c 'import ipaddress,sys; ipaddress.IPv4Address(sys.argv[1])' "$pc_ip" || fail 'GO2W_PC_IP 无效。'
  case "$os" in
    Darwin) source wired/mac/network.sh ;;
    Linux) ubuntu_network ;;
    *) fail '仅支持 macOS 和 Ubuntu。' ;;
  esac
  ssh_reachable || fail "无法连接 $host 的 SSH 端口 22，请检查网线、电源及有线 IPv4。"
fi
if batch_ssh true </dev/null; then
  echo "$target 免密登录已就绪。"
  exit 0
fi
umask 077
mkdir -p "$HOME/.ssh"
key="$HOME/.ssh/id_ed25519"
if [ ! -e "$key" ] && [ ! -e "$key.pub" ]; then
  ssh-keygen -q -t ed25519 -N '' -f "$key"
fi
[ -s "$key" ] && [ -s "$key.pub" ] || fail '已有 SSH 密钥文件不完整，已保留原文件。请先恢复密钥对。'
read -r alg data rest < "$key.pub"
[[ "$alg" = ssh-ed25519 && "$data" =~ ^[a-zA-Z0-9+/=]+$ ]] || fail '本机公钥格式无效。'
echo "正在将本机公钥绑定至 $target。请按 SSH 提示输入密码，输入时不显示字符。"
printf '%s %s\n' "$alg" "$data" | ssh "${ssh_opts[@]}" -o NumberOfPasswordPrompts=1 "$target" '
  set -e
  umask 077
  IFS= read -r pub
  mkdir -p "$HOME/.ssh"
  chmod 700 "$HOME/.ssh"
  file="$HOME/.ssh/authorized_keys"
  touch "$file"
  chmod 600 "$file"
  grep -Fq "$pub" "$file" || printf "\n%s\n" "$pub" >> "$file"
'
batch_ssh true </dev/null || fail '公钥已写入，但免密登录验证失败。'
echo '免密登录验证通过。请依次运行 1、2 号。'
