"""One desktop, one key. No passwords or private keys in the distribution."""
import base64
import hashlib
import http.client
import ipaddress
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import time
import webbrowser

HERE = Path(__file__).resolve().parent
SSH = Path.home() / ".ssh"
STATE = Path.home() / ".go2w-cug"
KEY = SSH / "go2w_cug_ed25519"
GROUP = ("239.255.73.19", 32769)
SUBNET = ipaddress.ip_network("172.27.0.0/16")
URL = "http://127.0.0.1:8777/"
OWNER = "SHA256:8Hd+kmRcgqu7QLiTS2FtchuQUyVv90TsG0dvtOmiDoQ"
PORT = 22222


def parse_pub(line):
    fields = line.strip().split()
    if len(fields) < 2 or fields[0] != "ssh-ed25519" or not re.fullmatch(r"[A-Za-z0-9+/]{68}", fields[1]):
        raise ValueError("需要整行 ssh-ed25519 公钥。")
    raw = base64.b64decode(fields[1], validate=True)
    if len(raw) != 51 or not raw.startswith(b"\0\0\0\x0bssh-ed25519\0\0\0\x20"):
        raise ValueError("公钥格式错误。")
    digest = base64.b64encode(hashlib.sha256(raw).digest()).decode().rstrip("=")
    return "ssh-ed25519 " + fields[1], "SHA256:" + digest


def identity():
    # The initial owner already has a key. Other computers use a separate pair.
    owner = SSH / "id_ed25519"
    if owner.is_file() and owner.with_suffix(".pub").is_file():
        try:
            if parse_pub(owner.with_suffix(".pub").read_text(encoding="utf-8-sig"))[1] == OWNER:
                return owner
        except ValueError:
            pass
    return KEY


def ssh_command(bind=None):
    args = ["ssh", "-F", "none", "-T", "-p", str(PORT), "-i", str(identity()),
            "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
            "-o", "HostKeyAlias=go2w-cug-device", "-o", "GlobalKnownHostsFile=none",
            "-o", 'UserKnownHostsFile="' + (HERE / "robot.pub").as_posix() + '"',
            "-o", "UpdateHostKeys=no", "-o", "ConnectTimeout=5",
            "-o", "ServerAliveInterval=3", "-o", "ServerAliveCountMax=3"]
    if bind:
        args.extend(["-b", bind])
    return args


def local_addr(remote):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.connect((remote, PORT))
        ip = s.getsockname()[0]
        if ipaddress.ip_address(ip) not in SUBNET:
            raise OSError("请连接 CUG 校园网，检查是否允许本地网段直连。")
        return ip


def device_tag():
    public_key = (HERE / "robot.pub").read_bytes().split()[2]
    return b"G2\x02" + hashlib.sha256(base64.b64decode(public_key, validate=True)).digest()[:16]


def usable_host(host):
    try:
        addr = ipaddress.IPv4Address(host)
    except ValueError:
        return False
    return addr in SUBNET and addr not in (SUBNET.network_address, SUBNET.broadcast_address)


def announcements(seconds):
    # The address is a hint only. Authentication takes place in pinned OpenSSH.
    bind = local_addr(str(SUBNET.network_address + 1))  # UDP route lookup, no packet sent
    expected = device_tag()
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if sys.platform == "darwin":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        sock.bind(("", GROUP[1]))
        membership = socket.inet_aton(GROUP[0]) + socket.inet_aton(bind)
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, membership)
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            sock.settimeout(max(0.01, end - time.monotonic()))
            try:
                data, peer = sock.recvfrom(128)
            except socket.timeout:
                return
            if data == expected and peer[0] != bind and usable_host(peer[0]):
                yield peer[0]


def candidates(seconds=4.5, fresh=False):
    try:
        for host in announcements(seconds):
            print("收到 CUG 设备报到，正在验证主机密钥…", flush=True)
            yield host
    except OSError:
        pass  # A computer can connect to Wi-Fi after the user opens the launcher.
    if fresh:
        return
    try:
        host = (STATE / "address").read_text(encoding="ascii").strip()
        if usable_host(host):
            print("暂未收到报到，正在核验上次连接地址…", flush=True)
            yield host
    except (OSError, UnicodeError):
        pass


def remember(host):
    # The launcher and the live viewer may finish discovery concurrently.
    path = STATE / ("address-" + str(os.getpid()) + ".tmp")
    try:
        STATE.mkdir(mode=0o700, exist_ok=True)
        path.write_text(host + "\n", encoding="ascii")
        path.replace(STATE / "address")
    except OSError:
        print("无法更新地址缓存，本次连接仍可使用。", flush=True)


def run_remote(host, bind, cmd, payload=None, timeout=12):
    return subprocess.run(ssh_command(bind) + ["unitree@" + host, cmd],
                          input=payload or b"", capture_output=True, timeout=timeout)


def connect(wait=120, fresh=False):
    """Discover first. Bound retries while the robot boots and WLAN obtains a lease."""
    deadline = time.monotonic() + wait
    report_at = 0
    while True:
        tried = set()
        for host in candidates(min(5.0, max(0.1, deadline - time.monotonic())), fresh):
            if host in tried or not usable_host(host):
                continue
            tried.add(host)
            try:
                bind = local_addr(host)
                if bind == host:
                    continue
                p = run_remote(host, bind, "true", timeout=8)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                continue
            if p.returncode == 0:
                remember(host)
                return host, bind
            if b"Permission denied" in p.stderr:
                return host, None
            # Do not trust other hosts, enroll their keys or issue any robot commands.
        now = time.monotonic()
        if now >= deadline:
            raise OSError("未找到已验证的机器狗。请核对两端 CUG 连接、供电、无线网卡及校园网是否隔离设备。")
        if now >= report_at:
            print("正在等待机器狗接入 CUG 并核对设备身份…", flush=True)
            report_at = now + 12
        time.sleep(min(1, deadline - now))


def pair(key):
    pub, fp = parse_pub(key.with_suffix(".pub").read_text(encoding="utf-8-sig"))
    print("\n首次使用，请把下面这一行公钥交给管理员运行「CUG-批准新电脑」。")
    print(pub, "\n核对指纹", fp)
    print("批准后会自动连接。本窗口可保留 5 分钟，关闭后再次双击也可以。", flush=True)
    for _ in range(30):
        time.sleep(10)
        try:
            host, bind = connect(wait=5)
        except OSError:
            continue
        if bind:
            return host, bind
    raise RuntimeError("等待授权超时，管理员批准后重新双击即可。")


def approve(host, bind):
    if identity() == KEY:
        raise RuntimeError("请在原管理员电脑上运行。")
    pub, fp = parse_pub(input("请粘贴新电脑显示的整行公钥并回车\n"))
    print("确认与新电脑显示的指纹一致。获准电脑将拥有 unitree 账户的 SSH 登录和作业控制权限。\n" + fp)
    if input("确认授权请输入 YES，其他输入取消\n").strip() != "YES":
        return
    cmd = """set -eu
umask 077
file="$HOME/.ssh/go2w_cug_authorized_keys"
test -f "$file" && test ! -L "$file" || exit 1
IFS= read -r pub
grep -Fxq "$pub" "$file" || printf '%s\\n' "$pub" >> "$file"
grep -Fxq "$pub" "$file"
"""
    p = run_remote(host, bind, cmd, (pub + "\n").encode())
    if p.returncode:
        raise RuntimeError("授权写入失败，请检查机载专用公钥文件。")
    print("已授权", fp)


def ensure_sensors(host, bind):
    # Only an explicit launch checks sensors. Reconnection never replays operations.
    path = HERE.parent / "mac"
    script = (b"if pgrep -x xt16_driver >/dev/null && pgrep -x orbbec_camera_n >/dev/null; then exit 0; fi\n"
              + (path / "env.sh").read_bytes() + b"\n" + (path / "sensors.sh").read_bytes())
    p = run_remote(host, bind, "bash -s", script.replace(b"\r\n", b"\n"), timeout=30)
    if p.returncode:
        print("未确认两路外接传感器都已启动。请检查机载驱动，仍可查看现有数据。")


def reuse_viewer(host):
    # A running viewer also rediscovers the robot after a network change.
    # Never kill an unrelated service, and never open someone else's local page.
    deadline = time.monotonic() + 35
    while True:
        c = http.client.HTTPConnection("127.0.0.1", 8777, timeout=3)
        try:
            c.request("GET", "/")
            reply = c.getresponse()
            page = reply.read(4096)
        except ConnectionRefusedError:
            return False
        finally:
            c.close()
        if reply.status != 200 or b'data-go2w-live="1"' not in page or b'data-link-type="cug"' not in page:
            raise RuntimeError("本机 8777 端口已被其他程序占用。")
        if ('data-robot-host="' + host + '"').encode() in page:
            return True
        if time.monotonic() >= deadline:
            raise RuntimeError("旧工作台未完成重连，请关闭旧版启动窗口并重新双击新版 CUG 脚本。")
        time.sleep(1)


def main():
    if not shutil.which("ssh"):
        raise OSError("缺少 OpenSSH 客户端。")
    key = identity()
    if sys.argv[1:] == ["approve"] and key == KEY:
        raise RuntimeError("请在原管理员电脑上运行。")
    if not key.exists() and not key.with_suffix(".pub").exists():
        SSH.mkdir(mode=0o700, exist_ok=True)
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
    if not key.is_file() or not key.with_suffix(".pub").is_file():
        raise OSError("本机密钥不完整，请恢复原密钥对。")
    fresh = sys.argv[1:] == ["discover"]
    print("正在自动查找 CUG 上的机器狗…", flush=True)
    host, bind = connect(wait=20 if fresh else 120, fresh=fresh)
    if not bind:
        host, bind = pair(key)
    print("CUG 已验证", bind, "→", host, flush=True)
    if sys.argv[1:] == ["approve"]:
        return approve(host, bind)
    if fresh or sys.argv[1:] == ["check"]:
        return
    ensure_sensors(host, bind)
    if reuse_viewer(host):
        if "--no-browser" not in sys.argv:
            webbrowser.open(URL)
        print(URL)
        return
    os.environ.update(GO2W_HOST=host, GO2W_BIND_IP=bind, GO2W_USER="unitree", GO2W_CUG="1", GO2W_PORT="8777")
    viewer = HERE.parent / "mac" / "viewer.py"
    args = [sys.executable, "-X", "utf8", "-u", str(viewer)]
    if "--no-browser" in sys.argv:
        args.append("--no-browser")
    sys.exit(subprocess.call(args))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc))
