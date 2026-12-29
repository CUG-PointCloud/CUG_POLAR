# 自动识别本机处于连接状态的物理有线网卡，并按需临时添加 192.168.123.99/24
ROBOT_IP="${GO2W_HOST:-192.168.123.18}"
PC_IP="${GO2W_PC_IP:-192.168.123.99}"

find_wired_iface() {
  if [ -n "${GO2W_IFACE:-}" ]; then
    echo "$GO2W_IFACE"
    return 0
  fi
  local cur_port=""
  while IFS= read -r line; do
    case "$line" in
      "Hardware Port:"*)
        cur_port="${line#Hardware Port: }"
        ;;
      "Device:"*)
        local dev="${line#Device: }"
        case "$cur_port" in
          *Wi-Fi*|*Airport*|*Bluetooth*|*iPhone*|*iPad*|*Bridge*) ;;
          *Ethernet*|*LAN*|*AX88*|*USB*|*Thunderbolt*|*RTL*|*Realtek*|*Gigabit*|*10/100*)
            if /sbin/ifconfig "$dev" 2>/dev/null | grep -q 'status: active'; then
              echo "$dev"
              return 0
            fi
            ;;
        esac
        ;;
    esac
  done < <(/usr/sbin/networksetup -listallhardwareports)
  return 1
}

# 若当前路由已能直接到达机器狗（例如同网段静态 IP 或已配置），直接跳过
if /sbin/ping -c 1 -W 800 "$ROBOT_IP" >/dev/null 2>&1; then
  return 0 2>/dev/null || exit 0
fi

IFACE="$(find_wired_iface || true)"
if [ -z "$IFACE" ]; then
  echo '未检测到已连接的物理有线网卡，请插好网线（或 USB 转网口）后重试。也可通过 GO2W_IFACE=enX 指定网卡名。'
  return 1 2>/dev/null || exit 1
fi

if ! /sbin/ifconfig "$IFACE" | grep -q "inet ${PC_IP} "; then
  echo "正在为有线网卡 ${IFACE} 临时添加 ${PC_IP}/24（不影响 Wi-Fi）..."
  /usr/bin/osascript -e "do shell script \"/sbin/ifconfig ${IFACE} inet ${PC_IP} netmask 255.255.255.0 alias\" with administrator privileges with prompt \"给有线网卡 ${IFACE} 临时添加 ${PC_IP}，直连 Go2W 读取传感器。\""
fi

if ! /sbin/route -n get "$ROBOT_IP" 2>/dev/null | grep -q "interface: ${IFACE}$"; then
  echo "机器狗路由未走有线网卡 ${IFACE}，请检查网线或本机静态 IP 设置。"
  return 1 2>/dev/null || exit 1
fi
