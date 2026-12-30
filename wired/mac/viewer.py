"""POLAR 本地应用服务（macOS / Windows / Linux 跨平台）。

升级特性：
- 启动即监听 http://127.0.0.1:8776/ 并打开浏览器，不阻塞等待 SSH；
- 平台内直接点击「连接机器狗」，支持「校园网无线 (22222 + 组播自动发现)」「有线直连 (192.168.123.18:22)」「自定义」三种模式；
- 支持自定义传感器参数 -> 服务端校验 -> 实时预览 YAML 与 restart_sensors.sh -> 一键上传并重启机载传感器；
- 支持实时读取机载算法模块库（/home/unitree/go2w_algorithms）并安全启停只读感知模块；
- 全部密码仅在内存中短暂用于单次 ssh 进程（临时 0o700 askpass 并在 finally 立即删除），绝不落盘或打印。
"""
import atexit
import base64
from collections import deque
import hashlib
import http.server
import ipaddress
import json
import math
import os
from pathlib import Path
import queue
import re
import shlex
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import parse_qs, quote, urlparse
import webbrowser

HERE = Path(__file__).resolve().parent
CUG_DIR = HERE.parent / "cug"
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sensor_gen
if str(HERE.parent) not in sys.path:
    sys.path.insert(0, str(HERE.parent))
from cug import campus

IS_WINDOWS = os.name == "nt"
ADDRESS = "127.0.0.1"
OFFLINE = os.environ.get("GO2W_OFFLINE")=="1"
PORT = int(os.environ.get("GO2W_PORT", "8776"))
HOST = f"{ADDRESS}:{PORT}"
ORIGIN = "http://" + HOST
SSH_BIN = shutil.which("ssh") or "ssh"
KEYGEN_BIN = shutil.which("ssh-keygen") or "ssh-keygen"
USER_RE = re.compile(r"^[A-Za-z0-9_.-]{1,32}$")
HOST_RE = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
CUG_PORT = campus.PORT


def read_lf(path: Path) -> str:
    return path.read_text(encoding="utf-8").replace("\r\n", "\n")


control_script = read_lf(HERE / "control.sh")
env_script = read_lf(HERE / "env.sh")
sensors_script = read_lf(HERE / "sensors.sh")
reader_script = read_lf(HERE / "reader.py")
teleop_remote_script = read_lf(HERE / "teleop_remote.py")

VALID_SENSORS = frozenset({"xt16", "camera", "unitree_slam", "wheel_odom", "utlidar"})
VALID_SENSOR_ACTIONS = frozenset({"start", "stop", "restart"})
VALID_RUN_MODES = frozenset({"normal", "high_speed", "terrain"})
VALID_POSTURES = frozenset({"balance_stand", "stand_up", "stand_down", "recovery_stand"})
VALID_MOTION_SWITCH = frozenset({"check", "ai-w", "normal"})
RUN_MODE_BOUNDS = {
    "normal": (-0.50, 0.60, 0.30, 0.80),
    "high_speed": (-0.60, 0.85, 0.30, 0.90),
    "terrain": (-0.30, 0.40, 0.25, 0.65),
}
TELEOP_MIN_VX = -0.50
TELEOP_MAX_VX = 0.60
TELEOP_MAX_VY = 0.30
TELEOP_MAX_WZ = 0.80
TELEOP_REMOTE_PATH = "/tmp/go2w_teleop_remote.py"

CHANNELS = frozenset("xt cloud radar body gemini dogImu sport color depth wheelOdom ekfOdom plannedPath bridgeStatus cmdVel reg octomap map2d".split())
PREFERENCES = HERE.parents[1] / ".subscriptions.json"

def validate_disabled(keys):
    if not isinstance(keys, list) or not all(isinstance(k, str) and k in CHANNELS for k in keys):
        raise ValueError("无效的订阅项")
    return sorted(set(keys))

def read_disabled():
    try:
        return validate_disabled(json.loads(PREFERENCES.read_text()))
    except (OSError, ValueError):
        return ["cloud", "radar"]

condition = threading.Condition()
latest = None
latest_telemetry_frame = None
latest_map2d_frame = None
ssh_lock = threading.Lock()
conn_lock = threading.Lock()
bridge_stdin_lock = threading.Lock()
ws_lock = threading.Lock()
ws_clients = []
bw_lock = threading.Lock()
bw_samples = deque()
status_cache = {"at": 0.0, "body": None}
algo_cache = {"at": 0.0, "body": None}

G2WB_MAGIC = b"G2WB"
MSG_TELEMETRY_JSON = 0x01
MSG_MAP_SNAPSHOT = 0x05
MSG_MAP_RESET = 0x07
MSG_MAP_2D = 0x0A
MAX_G2WB_PAYLOAD = 8 * 1024 * 1024
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
VSCODE_SSH_ALIAS = "go2w-robot"
SSH_MANAGED_START = "# >>> Go2W-Lichtblick managed >>>"
SSH_MANAGED_END = "# <<< Go2W-Lichtblick managed <<<"
ALGO_ROOT_PATH = "/home/unitree/go2w_algorithms"
ALGO_HOME_PREFIX = "/home/unitree/"
ALGO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
ALGO_BRIDGE_RUN = "$HOME/go2w_algorithms/tools/go2w_fast_bridge/run.sh"
ALGO_BRIDGE_BIN = "$HOME/go2w_algorithms/tools/go2w_fast_bridge/workspace/install/go2w_fast_bridge/lib/go2w_fast_bridge/go2w_fast_bridge"
CPP_BRIDGE_BIN = "$HOME/go2w_fast_bridge_ws/install/go2w_fast_bridge/lib/go2w_fast_bridge/go2w_fast_bridge"


def should_use_cpp_bridge(cpp_available: bool, force_python: bool = False) -> bool:
    """只要机载 C++17 桥梁可用且未显式强制 Python，一律优先启用 C++ 桥梁。"""
    return bool(cpp_available) and not bool(force_python)


def build_cpp_bridge_remote_cmd(wireless_flag: str) -> str:
    """构建远端启动命令：优先调用 go2w_algorithms/tools/go2w_fast_bridge/run.sh。"""
    return (
        env_script.rstrip("\n")
        + "\n"
        + wireless_flag
        + f'if [ -x "{ALGO_BRIDGE_RUN}" ]; then\n'
        + f'  exec "{ALGO_BRIDGE_RUN}"\n'
        + "fi\n"
        + 'if [ -f "$HOME/go2w_algorithms/tools/go2w_fast_bridge/workspace/install/setup.bash" ]; then\n'
        + '  source "$HOME/go2w_algorithms/tools/go2w_fast_bridge/workspace/install/setup.bash" >/dev/null 2>&1\n'
        + f'  exec "{ALGO_BRIDGE_BIN}"\n'
        + "fi\n"
        + 'source "$HOME/go2w_fast_bridge_ws/install/setup.bash" >/dev/null 2>&1\n'
        + f'exec "{CPP_BRIDGE_BIN}"'
    )


def find_vscode_bin() -> str:
    """定位本机 VS Code CLI 可执行文件。"""
    found = shutil.which("code")
    if found:
        return found
    home = Path.home()
    candidates = [
        Path("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
        home / "Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
        Path("/usr/bin/code"),
        Path("/usr/local/bin/code"),
        Path("/snap/bin/code"),
    ]
    if IS_WINDOWS:
        local_app = os.environ.get("LOCALAPPDATA", "")
        prog_files = os.environ.get("PROGRAMFILES", "")
        if local_app:
            candidates.append(Path(local_app) / "Programs/Microsoft VS Code/bin/code.cmd")
        if prog_files:
            candidates.append(Path(prog_files) / "Microsoft VS Code/bin/code.cmd")
    for p in candidates:
        if p.is_file() and (IS_WINDOWS or os.access(p, os.X_OK)):
            return str(p)
    return ""


def has_remote_ssh_extension() -> bool:
    """检查本机 VS Code 是否已安装 Remote - SSH 扩展（纯文件扫描）。"""
    ext_dir = Path.home() / ".vscode" / "extensions"
    if not ext_dir.is_dir():
        return False
    try:
        return any(p.name.startswith("ms-vscode-remote.remote-ssh-") for p in ext_dir.iterdir())
    except OSError:
        return False


def _fmt_ssh_path(path_str: str) -> str:
    s = str(path_str).replace("\\", "/")
    return f'"{s}"' if any(c.isspace() for c in s) else s


def render_managed_ssh_block(
    alias: str,
    host: str,
    port: int,
    user: str,
    profile: str,
    identity_path: str = "",
    known_hosts_path: str = "",
) -> str:
    """生成受管 ~/.ssh/config Host 配置块，不触碰用户既有条目。"""
    lines = [
        SSH_MANAGED_START,
        f"Host {alias}",
        f"    HostName {host}",
        f"    Port {int(port)}",
        f"    User {user}",
    ]
    if identity_path:
        lines.append(f"    IdentityFile {_fmt_ssh_path(identity_path)}")
        lines.append("    IdentitiesOnly yes")
    if profile == "cug_wireless":
        lines.append("    HostKeyAlias go2w-cug-device")
        if known_hosts_path:
            lines.append(f"    UserKnownHostsFile {_fmt_ssh_path(known_hosts_path)}")
        lines.append("    StrictHostKeyChecking yes")
    else:
        if known_hosts_path:
            lines.append(f"    UserKnownHostsFile {_fmt_ssh_path(known_hosts_path)}")
        lines.append("    StrictHostKeyChecking accept-new")
    lines.extend([
        "    ServerAliveInterval 30",
        "    ServerAliveCountMax 3",
        SSH_MANAGED_END,
    ])
    return "\n".join(lines) + "\n"


def upsert_ssh_config_text(existing: str, managed_block: str) -> str:
    """幂等替换或追加受管 SSH 配置块，严格保留其余既有 Host 条目。"""
    block = managed_block.rstrip("\n") + "\n"
    start_idx = existing.find(SSH_MANAGED_START)
    end_idx = existing.find(SSH_MANAGED_END, start_idx) if start_idx != -1 else -1
    if start_idx != -1 and end_idx != -1:
        after = end_idx + len(SSH_MANAGED_END)
        if after < len(existing) and existing[after] == "\r":
            after += 1
        if after < len(existing) and existing[after] == "\n":
            after += 1
        prefix = existing[:start_idx]
        suffix = existing[after:]
        return prefix + block + suffix
    if not existing:
        return block
    sep = "\n" if existing.endswith("\n") else "\n\n"
    return existing + sep + block


def sync_vscode_ssh_config(config_path: Path = None):
    """同步当前机器狗连接参数到 ~/.ssh/config 的受管 Host go2w-robot。"""
    host, user, port = validate_host_user_port(state["host"], state["user"], state["port"])
    profile = str(state.get("profile") or "wired")
    ssh_dir = (config_path.parent if config_path is not None else Path.home() / ".ssh")
    ssh_dir.mkdir(parents=True, exist_ok=True)
    if not IS_WINDOWS:
        try:
            os.chmod(ssh_dir, 0o700)
        except OSError:
            pass
    cfg = config_path if config_path is not None else ssh_dir / "config"

    identity_path = ""
    known_hosts_path = ""
    if profile == "cug_wireless":
        ident = cug_identity()
        if ident is None:
            raise RuntimeError("未找到校园网无线 SSH 私钥 ~/.ssh/go2w_cug_ed25519")
        identity_path = str(ident)
        pub_src = cug_robot_pub()
        if not pub_src.is_file():
            raise RuntimeError("未找到校园网无线主机公钥文件 wired/cug/robot.pub")
        # 同步到无空格纯 ASCII 路径，防止 VS Code Remote-SSH 解析中文/空格路径异常
        kh_dst = ssh_dir / "go2w_cug_known_hosts"
        kh_tmp = ssh_dir / ".go2w_cug_known_hosts.tmp"
        kh_tmp.write_bytes(pub_src.read_bytes())
        if not IS_WINDOWS:
            os.chmod(kh_tmp, 0o600)
        kh_tmp.replace(kh_dst)
        known_hosts_path = str(kh_dst)
    else:
        default_id = ssh_dir / "id_ed25519"
        if default_id.is_file():
            identity_path = str(default_id)

    block = render_managed_ssh_block(
        VSCODE_SSH_ALIAS, host, port, user, profile, identity_path, known_hosts_path
    )
    existing = cfg.read_text(encoding="utf-8") if cfg.is_file() else ""
    updated = upsert_ssh_config_text(existing, block)
    if updated != existing or not cfg.is_file():
        tmp = cfg.with_name(".config.go2w.tmp")
        tmp.write_text(updated, encoding="utf-8")
        if not IS_WINDOWS:
            os.chmod(tmp, 0o600)
        tmp.replace(cfg)
    return VSCODE_SSH_ALIAS, f"{user}@{host}:{port}"


def build_vscode_folder_uri(alias: str, remote_path: str) -> str:
    """构造 VS Code Remote-SSH 文件夹 URI。"""
    p = "/" + remote_path.lstrip("/")
    return f"vscode-remote://ssh-remote+{alias}{quote(p, safe='/')}"


def _norm_posix_dir(path_str: str) -> str:
    import posixpath
    norm = posixpath.normpath(str(path_str or "").strip())
    if not norm.startswith("/"):
        return ""
    return norm


def resolve_vscode_remote_path(algorithms, scope: str, algo_id: str, target: str):
    """基于白名单算法清单解析远程目标目录，拒绝前端传入任意路径。"""
    if scope == "root":
        return ALGO_ROOT_PATH, "机载算法库根目录"
    aid = str(algo_id or "").strip()
    if not ALGO_ID_RE.match(aid):
        raise ValueError("算法 ID 无效")
    found = None
    for item in algorithms or []:
        if isinstance(item, dict) and str(item.get("id", "")) == aid:
            found = item
            break
    if found is None:
        raise ValueError(f"未在机载算法库中找到算法：{aid}")
    label = str(found.get("displayName") or aid)
    if target == "workspace":
        ws_norm = _norm_posix_dir(found.get("workspacePath", ""))
        if not ws_norm or not ws_norm.startswith(ALGO_HOME_PREFIX):
            raise ValueError(f"算法 {aid} 暂无独立的源码工作空间软链接")
        return ws_norm, f"{label} 源码工作空间"
    algo_norm = _norm_posix_dir(found.get("path", ""))
    root_prefix = ALGO_ROOT_PATH.rstrip("/") + "/"
    if not algo_norm or not (algo_norm == ALGO_ROOT_PATH or algo_norm.startswith(root_prefix)):
        raise ValueError(f"算法 {aid} 路径超出受管算法目录")
    return algo_norm, label


def encode_g2wb_frame(msg_type: int, payload: bytes) -> bytes:
    return G2WB_MAGIC + struct.pack("<BI", msg_type & 0xFF, len(payload)) + payload


def decode_g2wb_header(hdr: bytes):
    if len(hdr) != 9 or hdr[:4] != G2WB_MAGIC:
        return None
    msg_type, length = struct.unpack("<BI", hdr[4:9])
    if length > MAX_G2WB_PAYLOAD:
        return None
    return msg_type, length


def ws_accept_key(client_key: str) -> str:
    digest = hashlib.sha1((client_key.strip() + WS_GUID).encode("ascii")).digest()
    return base64.b64encode(digest).decode("ascii")


def ws_encode_binary(data: bytes) -> bytes:
    n = len(data)
    if n < 126:
        return struct.pack("!BB", 0x82, n) + data
    if n < 65536:
        return struct.pack("!BBH", 0x82, 126, n) + data
    return struct.pack("!BBQ", 0x82, 127, n) + data


def record_bandwidth(num_bytes: int):
    now = time.monotonic()
    with bw_lock:
        bw_samples.append((now, num_bytes))
        cutoff = now - 2.0
        while bw_samples and bw_samples[0][0] < cutoff:
            bw_samples.popleft()


def current_kbps() -> float:
    now = time.monotonic()
    cutoff = now - 2.0
    with bw_lock:
        while bw_samples and bw_samples[0][0] < cutoff:
            bw_samples.popleft()
        total = sum(n for _, n in bw_samples)
    return round(total / 2.0 / 1024.0, 1)


def ws_broadcast(frame_bytes: bytes, msg_type: int):
    is_critical = msg_type in (MSG_TELEMETRY_JSON, MSG_MAP_SNAPSHOT, MSG_MAP_RESET)
    with ws_lock:
        clients = list(ws_clients)
    for cq in clients:
        try:
            cq.put_nowait(frame_bytes)
        except queue.Full:
            if is_critical:
                try:
                    cq.get_nowait()
                except queue.Empty:
                    pass
                try:
                    cq.put_nowait(frame_bytes)
                except queue.Full:
                    pass


def send_bridge_cmd(line: str) -> bool:
    if state.get("engine") != "cpp_bin":
        return False
    proc = state.get("reader_proc")
    if proc is None or proc.stdin is None or proc.stdin.closed:
        return False
    data = (line.strip() + "\n").encode("ascii", errors="ignore")
    with bridge_stdin_lock:
        try:
            proc.stdin.write(data)
            proc.stdin.flush()
            return True
        except (BrokenPipeError, OSError, ValueError):
            return False


def apply_transport_mode(mode: str = "", video: str = "", snapshot: bool = False):
    if mode in ("health", "mapping"):
        state["transportMode"] = mode
        send_bridge_cmd(f"MODE {mode}")
    if video in ("auto", "on", "low", "off"):
        state["videoMode"] = video
        send_bridge_cmd(f"VIDEO {video}")
    if snapshot:
        send_bridge_cmd("SNAPSHOT")


def transport_info():
    with ws_lock:
        n_ws = len(ws_clients)
    return {
        "engine": state.get("engine", ""),
        "transportMode": state.get("transportMode", "health"),
        "videoMode": state.get("videoMode", "auto"),
        "kbps": current_kbps() if state.get("connected") else 0.0,
        "cppAvailable": bool(state.get("cppAvailable", False)),
        "wsClients": n_ws,
    }

state = {
    "disabled": read_disabled(),
    "connected": False,
    "connecting": False,
    "profile": os.environ.get("GO2W_PROFILE", "wired"),
    "host": os.environ.get("GO2W_HOST", "192.168.123.18"),
    "port": int(os.environ.get("GO2W_SSH_PORT", "22")),
    "user": os.environ.get("GO2W_USER", "unitree"),
    "batchOk": False,
    "hasPasswordless": False,
    "error": "",
    "lastConnectedAt": 0,
    "ctl": None,
    "hosts": None,
    "owned_tmp": None,
    "identity": None,
    "host_key_alias": None,
    "reader_proc": None,
    "reader_stop": threading.Event(),
    "reader_thread": None,
    "engine": "",
    "transportMode": "health",
    "videoMode": "auto",
    "cppAvailable": False,
}


def cug_robot_pub() -> Path:
    return CUG_DIR / "robot.pub"


def cug_identity():
    for candidate in (Path.home() / ".ssh" / "go2w_cug_ed25519", Path.home() / ".ssh" / "id_ed25519"):
        if candidate.is_file():
            return str(candidate)
    return None


def validate_host_user_port(host: str, user: str, port=22):
    host = str(host or "").strip()
    user = str(user or "").strip()
    if not HOST_RE.match(host):
        raise ValueError("主机地址格式无效")
    if re.match(r"^\d+(\.\d+){3}$", host):
        ipaddress.IPv4Address(host)
    if not USER_RE.match(user):
        raise ValueError("SSH 用户名格式无效")
    try:
        p = int(port)
    except (TypeError, ValueError):
        raise ValueError("SSH 端口必须是整数")
    if p < 1 or p > 65535:
        raise ValueError("SSH 端口需在 1–65535")
    return host, user, p


def target_str(user=None, host=None):
    return f"{user or state['user']}@{host or state['host']}"


def base_ssh_cmd(ctl=None, hosts=None, batch=False, port=None, profile=None, identity=None):
    use_profile = profile or state["profile"]
    use_port = int(port if port is not None else state["port"])
    cmd = [
        SSH_BIN, "-T", "-p", str(use_port),
        "-o", "ConnectTimeout=5",
        "-o", "ServerAliveInterval=4",
        "-o", "ServerAliveCountMax=3",
    ]
    if use_profile == "cug_wireless":
        if not cug_robot_pub().is_file():
            raise RuntimeError("缺少机器狗主机公钥 wired/cug/robot.pub，请恢复工作台文件")
        use_id = identity or state.get("identity") or cug_identity()
        cmd.extend(["-F", "none"])
        if use_id:
            cmd.extend(["-i", use_id, "-o", "IdentitiesOnly=yes"])
        cmd.extend([
            "-o", "StrictHostKeyChecking=yes",
            "-o", "HostKeyAlias=go2w-cug-device",
            "-o", "GlobalKnownHostsFile=none",
            "-o", f'UserKnownHostsFile="{cug_robot_pub().as_posix()}"' ,
            "-o", "UpdateHostKeys=no",
        ])
    else:
        cmd.extend(["-o", "StrictHostKeyChecking=accept-new"])
        if not IS_WINDOWS:
            use_hosts = hosts if hosts is not None else state["hosts"]
            if use_hosts and Path(use_hosts).exists():
                cmd.extend(["-o", "UserKnownHostsFile=" + use_hosts])
    if batch:
        cmd.extend(["-o", "BatchMode=yes"])
    if not IS_WINDOWS:
        cmd.extend(["-o", "NumberOfPasswordPrompts=1"])
        use_ctl = ctl if ctl is not None else state["ctl"]
        if use_ctl:
            cmd.extend(["-S", use_ctl])
    return cmd


def make_temp_askpass(password: str):
    tmp_dir = Path(tempfile.mkdtemp(prefix="go2w-auth-"))
    os.chmod(tmp_dir, 0o700)
    if IS_WINDOWS:
        script = tmp_dir / "askpass.cmd"
        script.write_text("@echo off\r\necho %GO2W_ONCE_PASS%\r\n", encoding="utf-8")
        return tmp_dir, {
            "GO2W_ONCE_PASS": password,
            "SSH_ASKPASS": str(script),
            "SSH_ASKPASS_REQUIRE": "force",
            "DISPLAY": "1",
        }
    script = tmp_dir / "askpass.sh"
    script.write_text("#!/bin/sh\nprintf '%s\\n' \"$GO2W_ONCE_PASS\"\n", encoding="utf-8")
    os.chmod(script, 0o700)
    return tmp_dir, {
        "GO2W_ONCE_PASS": password,
        "SSH_ASKPASS": str(script),
        "SSH_ASKPASS_REQUIRE": "force",
        "DISPLAY": ":0",
    }


def check_tcp(host: str, port: int = 22, timeout: float = 1.6):
    t0 = time.monotonic()
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True, round((time.monotonic() - t0) * 1000, 1)
    except OSError:
        return False, None


def run_ping(host: str):
    try:
        cmd = ["ping", "-n", "1", "-w", "1000", host] if IS_WINDOWS else ["ping", "-c", "1", "-W", "1000", host]
        t0 = time.monotonic()
        r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3)
        ms = round((time.monotonic() - t0) * 1000, 1)
        out = r.stdout.decode("utf-8", errors="ignore")
        m = re.search(r"time[=<]\s*([\d.]+)\s*ms", out, re.IGNORECASE)
        return r.returncode == 0, (float(m.group(1)) if m else ms)
    except Exception:
        return False, None


def matches_cug_key(host, expected):
    # Only check the single announced or remembered device. No SSH login or remote command.
    try:
        res = subprocess.run(
            ["ssh-keyscan", "-4", "-T", "2", "-p", str(CUG_PORT), "-t", "ed25519", host],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=3,
        )
    except subprocess.TimeoutExpired:
        return False
    return res.returncode == 0 and any(
        line.split()[1:3] == expected for line in res.stdout.splitlines()
    )


def discover_cug_hosts(seconds=5.0):
    result = {"ok": True, "wireless": [], "hasCugKey": cug_identity() is not None,
              "message": "暂未找到机器狗，请确认已开机且两端都连上 CUG。"}
    if OFFLINE or state["connected"] or state["connecting"]:
        result["message"] = "当前无需查找无线设备。"
        return result
    try:
        fields = cug_robot_pub().read_bytes().split()
        if fields[:2] != [b"go2w-cug-device", b"ssh-ed25519"] or len(fields) < 3:
            raise ValueError()
        campus.parse_pub(b" ".join(fields[1:3]).decode("ascii"))
    except (OSError, ValueError):
        result["message"] = "请检查工作台的机器狗主机公钥 wired/cug/robot.pub。"
        return result

    def candidates():
        # Prefer live announcements. A previous DHCP lease can now belong to another machine.
        yield from campus.announcements(seconds)
        try:
            cached = (campus.STATE / "address").read_text(encoding="ascii").strip()
        except (OSError, UnicodeError):
            return
        if campus.usable_host(cached):
            yield cached

    seen = set()
    try:
        for host in candidates():
            if host in seen or not campus.usable_host(host) or campus.local_addr(host) == host:
                continue
            if state["connected"] or state["connecting"] or len(seen) >= 3:
                break
            seen.add(host)
            if matches_cug_key(host, fields[1:3]):
                result["wireless"] = [{"host": host, "port": CUG_PORT, "verified": True}]
                result["message"] = "机器狗主机公钥已匹配。"
                break
            result["message"] = "暂未匹配到机器狗的主机公钥，请检查 CUG 连接。"
    except FileNotFoundError:
        result["message"] = "未找到 ssh-keyscan，请检查本机 OpenSSH。"
    except (OSError, ValueError):
        result["message"] = "请连接 CUG 校园网，并允许工作台访问本地网络。"
    return result


def ensure_local_ssh_key() -> Path:
    ssh_dir = Path.home() / ".ssh"
    ssh_dir.mkdir(parents=True, exist_ok=True)
    if not IS_WINDOWS:
        try:
            os.chmod(ssh_dir, 0o700)
        except OSError:
            pass
    key = ssh_dir / "id_ed25519"
    pub = ssh_dir / "id_ed25519.pub"
    if not pub.exists():
        subprocess.run([KEYGEN_BIN, "-t", "ed25519", "-N", "", "-f", str(key)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return pub


def probe_connection(host: str, user: str, port=22, profile="wired", auto_network: bool = False):
    host, user, port = validate_host_user_port(host, user, port)
    net_msg = ""
    if auto_network and profile == "wired" and sys.platform == "darwin":
        net_sh = HERE / "network.sh"
        if net_sh.exists():
            r = subprocess.run(["bash", str(net_sh)], env=dict(os.environ, GO2W_HOST=host), capture_output=True, text=True, timeout=20)
            if r.returncode != 0:
                net_msg = (r.stderr or r.stdout or "网卡自动配置未完成").strip()
    ping_ok, ping_ms = run_ping(host)
    ssh_ok, ssh_ms = check_tcp(host, port)
    batch_ok = False
    if ssh_ok:
        chk = subprocess.run(
            base_ssh_cmd(ctl="", hosts="", batch=True, port=port, profile=profile) + [target_str(user, host), "true"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=6,
        )
        batch_ok = (chk.returncode == 0)
    return {
        "ok": True,
        "profile": profile,
        "host": host,
        "port": port,
        "user": user,
        "pingOk": ping_ok,
        "pingMs": ping_ms,
        "sshPortOk": ssh_ok,
        "sshMs": ssh_ms,
        "hasPasswordless": batch_ok,
        "networkNote": net_msg,
    }


def stop_reader_locked():
    ev = state.get("reader_stop")
    if ev is not None:
        ev.set()
    proc = state.get("reader_proc")
    if proc is not None:
        if proc.poll() is None:
            proc.terminate()
        for stream in (proc.stdin, proc.stdout):
            if stream is not None:
                try:
                    stream.close()
                except Exception:
                    pass
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        state["reader_proc"] = None
    th = state.get("reader_thread")
    # Do not join under conn_lock. Reader finalizers also acquire it.
    state["reader_thread"] = None


def close_master_locked():
    ctl = state.get("ctl")
    if ctl and not IS_WINDOWS and state.get("owned_tmp"):
        try:
            subprocess.run(
                [SSH_BIN, "-S", ctl, "-O", "exit", target_str()],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3,
            )
        except Exception:
            pass
    owned = state.get("owned_tmp")
    if owned:
        shutil.rmtree(owned, ignore_errors=True)
        state["owned_tmp"] = None
    state["ctl"] = None
    state["hosts"] = None


def disconnect_internal():
    global latest, latest_telemetry_frame, latest_map2d_frame
    try:
        teleop.disarm()
    except Exception:
        pass
    with conn_lock:
        if state.get("engine") == "cpp_bin":
            send_bridge_cmd("QUIT")
        stop_reader_locked()
        close_master_locked()
        state["connected"] = False
        state["connecting"] = False
        state["batchOk"] = False
        state["error"] = ""
        state["engine"] = ""
        with bw_lock:
            bw_samples.clear()
        with condition:
            latest = None
            latest_telemetry_frame = None
            latest_map2d_frame = None
            condition.notify_all()
        status_cache["at"] = 0.0
        status_cache["body"] = None
        algo_cache["at"] = 0.0
        algo_cache["body"] = None


def _read_exact(stream, n: int):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def binary_reader_loop(cmd, stop_ev: threading.Event):
    global latest, latest_telemetry_frame, latest_map2d_frame
    try:
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
            with conn_lock:
                if stop_ev.is_set():
                    proc.terminate()
                    return
                state["reader_proc"] = proc
            if state.get("transportMode") == "mapping":
                send_bridge_cmd("MODE mapping")
            if state.get("videoMode") in ("on", "low", "off"):
                send_bridge_cmd("VIDEO " + state["videoMode"])
            out = proc.stdout
            while not stop_ev.is_set() and out is not None:
                hdr = _read_exact(out, 9)
                if hdr is None:
                    break
                parsed = decode_g2wb_header(hdr)
                if parsed is None:
                    sync = bytearray(hdr)
                    found = False
                    for _ in range(65536):
                        b = out.read(1)
                        if not b:
                            return
                        sync = sync[1:] + b
                        if sync[:4] == G2WB_MAGIC:
                            p2 = decode_g2wb_header(bytes(sync))
                            if p2 is not None:
                                hdr = bytes(sync)
                                parsed = p2
                                found = True
                                break
                    if not found or parsed is None:
                        continue
                msg_type, length = parsed
                payload = _read_exact(out, length) if length > 0 else b""
                if stop_ev.is_set() or payload is None:
                    break
                frame = hdr + payload
                record_bandwidth(len(frame))
                if msg_type == MSG_TELEMETRY_JSON:
                    latest_telemetry_frame = frame
                    with condition:
                        latest = payload
                        condition.notify_all()
                elif msg_type == MSG_MAP_2D:
                    latest_map2d_frame = frame
                elif msg_type == MSG_MAP_RESET:
                    latest_map2d_frame = None
                ws_broadcast(frame, msg_type)
    except Exception as exc:
        if not stop_ev.is_set():
            with conn_lock:
                state["error"] = f"二进制数据流中断：{exc}"
    finally:
        with conn_lock:
            if state["reader_stop"] is not stop_ev:
                return
            state["reader_proc"] = None
            if not stop_ev.is_set():
                state["connected"] = False


def reader_loop(cmd, payload: bytes, stop_ev: threading.Event):
    global latest
    try:
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
            with conn_lock:
                if stop_ev.is_set():
                    proc.terminate()
                    return
                state["reader_proc"] = proc
            try:
                proc.stdin.write(payload)
                proc.stdin.close()
            except OSError:
                pass
            for line in proc.stdout:
                if stop_ev.is_set():
                    break
                if not line.startswith(b'{"channels":'):
                    continue
                clean = line.strip()
                record_bandwidth(len(clean))
                with condition:
                    if stop_ev.is_set(): break
                    latest = clean
                    condition.notify_all()
    except Exception as exc:
        if not stop_ev.is_set():
            with conn_lock:
                state["error"] = f"数据流中断：{exc}"
    finally:
        with conn_lock:
            if state["reader_stop"] is not stop_ev:
                return
            state["reader_proc"] = None
            if not stop_ev.is_set():
                state["connected"] = False


def _install_pubkey(host: str, user: str, port: int, extra_env: dict):
    pub = ensure_local_ssh_key()
    pub_text = pub.read_text(encoding="utf-8").strip()
    remote_cmd = (
        "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && "
        "chmod 600 ~/.ssh/authorized_keys && "
        f"(grep -qF '{pub_text}' ~/.ssh/authorized_keys || printf '%s\\n' '{pub_text}' >> ~/.ssh/authorized_keys) && "
        "echo KEY_OK"
    )
    env = dict(os.environ, **extra_env)
    cmd = [
        SSH_BIN, "-T", "-p", str(port),
        "-o", "ConnectTimeout=6",
        "-o", "StrictHostKeyChecking=accept-new",
        target_str(user, host),
        remote_cmd,
    ]
    if not IS_WINDOWS:
        cmd.insert(4, "-o")
        cmd.insert(5, "NumberOfPasswordPrompts=1")
    r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=15)
    if r.returncode == 0 and "KEY_OK" in r.stdout:
        return True, ""
    err = (r.stderr or r.stdout or "免密公钥写入失败").strip()[-240:]
    return False, err


def start_reader_locked():
    global latest, latest_telemetry_frame, latest_map2d_frame
    with condition:
        latest = latest_telemetry_frame = latest_map2d_frame = None
        condition.notify_all()
    with ws_lock:
        for q in ws_clients:
            try:
                while True: q.get_nowait()
            except queue.Empty:
                pass
    target = target_str()
    profile, port, ctl, hosts = (state[k] for k in ("profile","port","ctl","hosts"))
    stop_ev = threading.Event()
    wireless_flag = "export GO2W_WIRELESS=%d\n" % (profile=="cug_wireless")
    disabled = state["disabled"]
    wireless_flag += "export GO2W_DISABLED=" + shlex.quote(json.dumps(disabled)) + "\n"
    use_cpp = should_use_cpp_bridge(state["cppAvailable"], os.environ.get("GO2W_FORCE_PYTHON") == "1")
    if use_cpp:
        remote_cmd = build_cpp_bridge_remote_cmd(wireless_flag)
        rcmd = base_ssh_cmd(ctl=ctl, hosts=hosts, batch=True, port=port, profile=profile) + [target, remote_cmd]
        th = threading.Thread(target=binary_reader_loop, args=(rcmd, stop_ev), daemon=True)
        engine_name = "cpp_bin"
    else:
        remote_cmd = env_script.rstrip("\n") + "\n" + wireless_flag + "exec python3 -Bu -"
        rcmd = base_ssh_cmd(ctl=ctl, hosts=hosts, batch=True, port=port, profile=profile) + [target, remote_cmd]
        th = threading.Thread(target=reader_loop, args=(rcmd, reader_script.encode("utf-8"), stop_ev), daemon=True)
        engine_name = "python_sse"

    state.update(engine=engine_name, reader_stop=stop_ev, reader_thread=th)
    th.start()

def change_subscriptions(keys):
    disabled=validate_disabled(keys)
    with conn_lock:
        if state["connecting"]: raise ValueError("正在连接，请稍后再试")
        if disabled != state["disabled"] or not PREFERENCES.exists():
            tmp=PREFERENCES.with_suffix(".next")
            tmp.write_text(json.dumps(disabled), encoding="utf-8")
            tmp.replace(PREFERENCES)
            state["disabled"]=disabled
            if state["connected"]:
                if state["engine"]=="cpp_bin": send_bridge_cmd("QUIT")
                stop_reader_locked()
                state.update(transportMode="health",videoMode="auto")
                start_reader_locked()
        return {"ok": True, **connection_info()}


def connect_internal(host: str, user: str, port=22, profile="wired", password: str = "", install_key: bool = True, auto_network: bool = False, reuse_ctl: str = ""):
    profile = str(profile or "wired")
    if profile not in ("wired", "cug_wireless", "custom"):
        profile = "wired"
    host, user, port = validate_host_user_port(host, user, port)

    with conn_lock:
        if state["connecting"]:
            return {"ok": False, "error": "正在连接中，请稍候"}
        state["connecting"] = True
        state["error"] = ""
        state["profile"] = profile
        state["host"] = host
        state["port"] = port
        state["user"] = user
        state["identity"] = cug_identity() if profile == "cug_wireless" else None
        stop_reader_locked()
        close_master_locked()

    tmp_auth = None
    try:
        if auto_network and profile == "wired" and sys.platform == "darwin":
            net_sh = HERE / "network.sh"
            if net_sh.exists():
                subprocess.run(["bash", str(net_sh)], env=dict(os.environ, GO2W_HOST=host), capture_output=True, timeout=20)

        target = target_str(user, host)
        ctl = None
        hosts = None
        owned_tmp = None
        batch_ok = False
        has_pwless = False

        if reuse_ctl and not IS_WINDOWS:
            p = Path(reuse_ctl)
            ctl = str(p / "ctl") if p.is_dir() else str(p)
            sib = (p / "hosts") if p.is_dir() else (p.parent / "hosts")
            hosts = str(sib) if sib.exists() else None
            chk = subprocess.run(base_ssh_cmd(ctl=ctl, hosts=hosts, batch=True, port=port, profile=profile) + ["-O", "check", target], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
            if chk.returncode == 0:
                batch_ok = True
                has_pwless = True

        if not batch_ok:
            chk = subprocess.run(base_ssh_cmd(ctl="", hosts="", batch=True, port=port, profile=profile) + [target, "true"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=6)
            if chk.returncode == 0:
                has_pwless = True
                batch_ok = True
            elif password:
                if profile == "cug_wireless":
                    raise RuntimeError("校园网无线端口 22222 仅支持免密密钥登录，请确认 ~/.ssh/go2w_cug_ed25519 已授权")
                tmp_auth, auth_env = make_temp_askpass(password)
                if install_key:
                    ok_key, err_key = _install_pubkey(host, user, port, auth_env)
                    if not ok_key:
                        raise RuntimeError("SSH 登录或免密配置失败：" + err_key)
                    has_pwless = True
                    batch_ok = True
                if not IS_WINDOWS:
                    owned_tmp = tempfile.mkdtemp(prefix="go2w-ctl-")
                    os.chmod(owned_tmp, 0o700)
                    ctl = os.path.join(owned_tmp, "ctl")
                    hosts = os.path.join(owned_tmp, "hosts")
                    mcmd = [
                        SSH_BIN, "-T", "-p", str(port), "-M", "-f", "-N",
                        "-o", "ControlPersist=5m",
                        "-o", "ConnectTimeout=6",
                        "-o", "StrictHostKeyChecking=accept-new",
                        "-S", ctl,
                        "-o", "UserKnownHostsFile=" + hosts,
                        target,
                    ]
                    if has_pwless:
                        mcmd.insert(4, "-o")
                        mcmd.insert(5, "BatchMode=yes")
                        mr = subprocess.run(mcmd, capture_output=True, text=True, timeout=12)
                    else:
                        mr = subprocess.run(mcmd, env=dict(os.environ, **auth_env), capture_output=True, text=True, timeout=15)
                    if mr.returncode != 0:
                        shutil.rmtree(owned_tmp, ignore_errors=True)
                        owned_tmp = None
                        raise RuntimeError("SSH 连接失败：" + (mr.stderr or mr.stdout or "认证被拒绝").strip()[-220:])
                    batch_ok = True
            else:
                tcp_ok, _ = check_tcp(host, port)
                if not tcp_ok:
                    raise RuntimeError(f"无法连接 {host}:{port}，请检查网络、IP 或机器狗是否开机")
                if profile == "cug_wireless":
                    raise RuntimeError("校园网无线免密密钥校验未通过，请确认本机拥有授权密钥 ~/.ssh/go2w_cug_ed25519")
                raise RuntimeError("机器狗尚未绑定本机免密公钥，请输入一次 SSH 密码（下次点击即连）")

        if not IS_WINDOWS and batch_ok and not ctl:
            owned_tmp = tempfile.mkdtemp(prefix="go2w-ctl-")
            os.chmod(owned_tmp, 0o700)
            ctl = os.path.join(owned_tmp, "ctl")
            hosts = os.path.join(owned_tmp, "hosts")
            mcmd = base_ssh_cmd(ctl="", hosts=hosts, batch=True, port=port, profile=profile) + [
                "-M", "-f", "-N", "-o", "ControlPersist=5m", "-S", ctl, target
            ]
            mr = subprocess.run(mcmd, capture_output=True, text=True, timeout=10)
            if mr.returncode != 0:
                shutil.rmtree(owned_tmp, ignore_errors=True)
                owned_tmp = None
                ctl = None
                hosts = None

        stop_ev = threading.Event()
        wireless_flag = "export GO2W_WIRELESS=1\n" if profile == "cug_wireless" else "export GO2W_WIRELESS=0\n"
        use_cpp = False
        if os.environ.get("GO2W_FORCE_PYTHON") != "1":
            try:
                probe_bin = subprocess.run(
                    base_ssh_cmd(ctl=ctl, hosts=hosts, batch=True, port=port, profile=profile)
                    + [target, f'test -x "{ALGO_BRIDGE_RUN}" -o -x "{ALGO_BRIDGE_BIN}" -o -x "{CPP_BRIDGE_BIN}"'],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=5,
                )
                use_cpp = (probe_bin.returncode == 0)
            except Exception:
                use_cpp = False

        with conn_lock:
            state["ctl"] = ctl
            state["hosts"] = hosts
            state["owned_tmp"] = owned_tmp
            state["batchOk"] = batch_ok
            state["hasPasswordless"] = has_pwless
            state["connected"] = True
            state["connecting"] = False
            state["error"] = ""
            state["cppAvailable"] = use_cpp
            state["lastConnectedAt"] = int(time.time() * 1000)
            start_reader_locked()
            use_cpp = state["engine"]=="cpp_bin"

        if profile == "cug_wireless" and port == CUG_PORT and campus.usable_host(host):
            campus.remember(host)
        if "wheelOdom" not in state["disabled"]:
            threading.Thread(target=lambda: run_control(["start_wheel_odom"], timeout=15), daemon=True).start()
        try:
            sync_vscode_ssh_config()
        except Exception:
            pass
        return {"ok": True, "message": f"已连接机器狗 {target}:{port}（{'C++17 二进制' if use_cpp else 'Python 兼容'}）", **connection_info()}
    except Exception as exc:
        with conn_lock:
            state["connected"] = False
            state["connecting"] = False
            state["batchOk"] = False
            state["error"] = str(exc)
        return {"ok": False, "error": str(exc), **connection_info()}
    finally:
        if tmp_auth is not None:
            shutil.rmtree(tmp_auth, ignore_errors=True)


def connection_info():
    return {
        "connected": bool(state["connected"]),
        "connecting": bool(state["connecting"]),
        "profile": state["profile"],
        "host": state["host"],
        "port": state["port"],
        "user": state["user"],
        "batchOk": bool(state["batchOk"]),
        "hasPasswordless": bool(state["hasPasswordless"]),
        "error": state["error"],
        "lastConnectedAt": state["lastConnectedAt"],
        "disabled": state["disabled"],
        "offline": OFFLINE,
        "missionPlans": True,
        "mapLibrary": True,
        "bagLibrary": True,
        "bagReplay": True,
        "mappingAnalysis": True,
        "humbleOnly": os.environ.get("GO2W_SHOW_HUMBLE") == "1",
        **transport_info(),
    }


# Scrubbing may cancel a browser request while the SSH child is still reading.
# Keep replay traffic bounded and independent of the command/teleop locks.
bag_readers = threading.BoundedSemaphore(2)


def run_bags(action, bag_id="", block=None):
    """Index and read on the robot. The browser cannot supply a remote path."""
    if action not in ("list", "locate", "window", "analysis"):
        raise ValueError("未知录包操作")
    if not state["connected"] or not state["batchOk"]:
        raise ValueError("请先连接机器狗")
    if action == "window" and (type(block) is not int or not 0 <= block <= 1000000 or not bag_id):
        raise ValueError("请指定有效的录包和时间段")
    if not isinstance(bag_id, str) or (bag_id and not re.fullmatch(r"[0-9a-f]{64}", bag_id)):
        raise ValueError("录包编号无效，请刷新列表")
    script = (HERE / "robot_bags.py").read_bytes()
    if action == "analysis":
        if not bag_id:
            raise ValueError("请指定机载录包")
        script = (HERE / "mapping_result.py").read_bytes() + b"\n" + script
    bootstrap = "import sys;exec(compile(sys.stdin.buffer.read(%d),'robot_bags.py','exec'))" % len(script)
    cmd = base_ssh_cmd(batch=True) + [target_str(), "python3 -B -c " + shlex.quote(bootstrap) + " " + action]
    proc = subprocess.run(cmd, input=script + json.dumps({"id": bag_id, "block": block}).encode(),
                          capture_output=True, timeout={"analysis": 140, "window": 60}.get(action, 22))
    try:
        result = json.loads(proc.stdout)
    except (ValueError, UnicodeError):
        raise RuntimeError("无法读取机载录包，请检查连接和机载 Python 环境")
    if not isinstance(result, dict) or proc.returncode or result.get("ok") is not True:
        raise ValueError(result.get("error", "读取录包失败") if isinstance(result, dict) else "录包信息无效")
    return result


def run_maps(action, data):
    if action not in ("list", "read", "rename", "prior"):
        raise ValueError("未知地图操作")
    if not state["connected"] or not state["batchOk"]:
        raise ValueError("请先连接机器狗")
    script = (HERE / "robot_maps.py").read_bytes()
    # Keep both the source and untrusted names out of the remote shell command.
    bootstrap = "import sys;exec(compile(sys.stdin.buffer.read(%d),'robot_maps.py','exec'))" % len(script)
    cmd = base_ssh_cmd(batch=True) + [target_str(), "python3 -B -c " + shlex.quote(bootstrap) + " " + action]
    proc = subprocess.run(cmd, input=script + json.dumps(data).encode(), capture_output=True,
                          timeout=20 if action == "list" else 150)
    if proc.returncode == 0 and action == "read":
        return proc.stdout
    try:
        result = json.loads(proc.stdout)
    except (ValueError, UnicodeError):
        raise RuntimeError("无法读取机载地图，请检查无线连接和机载 Python 环境")
    if proc.returncode or not result.get("ok"):
        raise ValueError(result.get("error", "地图操作失败"))
    return result


def run_remote_bash(script_text: str, remote_args: str = "", timeout: int = 45):
    if not state["connected"] or not state["batchOk"]:
        return -1, "", "尚未连接机器狗，请先点击顶部「连接机器狗」"
    cmd = base_ssh_cmd(batch=True) + [target_str(), f"bash -s -- {remote_args}" if remote_args else "bash -s"]
    with ssh_lock:
        try:
            proc = subprocess.run(
                cmd,
                input=script_text.replace("\r\n", "\n").encode("utf-8"),
                capture_output=True,
                timeout=timeout,
            )
            return proc.returncode, proc.stdout.decode("utf-8", errors="replace"), proc.stderr.decode("utf-8", errors="replace")
        except subprocess.TimeoutExpired:
            return -2, "", "机载指令超时"
        except OSError as exc:
            return -3, "", str(exc)


def parse_last_json(stdout: str):
    for line in reversed(stdout.splitlines()):
        s = line.strip()
        if s.startswith("{") and s.endswith("}"):
            try:
                return json.loads(s)
            except json.JSONDecodeError:
                pass
    return None


def run_control(args, timeout=45):
    if not state["connected"] or not state["batchOk"]:
        return {"ok": False, "error": "尚未连接机器狗，请先点击顶部「连接机器狗」"}
    remote_args = " ".join(re.sub(r"[^A-Za-z0-9_.:-]", "", str(a)) for a in args)
    code, stdout, stderr = run_remote_bash(control_script, remote_args, timeout=timeout)
    data = parse_last_json(stdout)
    if data is not None:
        if args and args[0] not in ("status", "algorithms"):
            status_cache["at"] = time.monotonic()
            status_cache["body"] = data
            algo_cache["at"] = 0.0
        return data
    err = (stderr or stdout or f"机载脚本未返回有效结果 (exit {code})").strip()[-300:]
    return {"ok": False, "error": err}


def run_humble(action, pose=None, payload=None):
    allowed = ("mission", "status", "test", "start", "stop", "explore", "plan", "navigate", "cancel", "estop", "clear_estop")
    if action not in allowed:
        return {"ok": False, "error": "未知操作"}
    if not state["connected"] or not state["batchOk"]:
        return {"ok": False, "error": "请先连接机器狗"}
    args = action
    if action == "mission":
        spec = payload if isinstance(payload, dict) else {}
        mapper, planner = spec.get("mapper"), spec.get("planner")
        if mapper not in ("fastlio_live", "fastlio_go2w_r1", "fast_lio", "lio_sam") or planner not in (
                "off", "explore", "prior", "octo_mppi", "octo_d1"):
            return {"ok": False, "error": "未支持的机载作业方案"}
        if mapper == "lio_sam" and planner != "off":
            return {"ok": False, "error": "LIO-SAM 仅支持独立建图"}
        if os.environ.get("GO2W_SHOW_HUMBLE") == "1" and planner.startswith("octo_"):
            return {"ok": False, "error": "请在标准工作台使用三维规划预览"}
        if spec.get("enableMotion") or spec.get("confirmMotion"):
            return {"ok": False, "error": "启动建图时禁止使能运动"}
        if planner == "prior" and (not isinstance(pose, list) or len(pose) != 3 or
                any(type(x) not in (float, int) or not math.isfinite(x) or abs(x) > 100000 for x in pose)
                or abs(pose[2]) > 180):
            return {"ok": False, "error": "初始位姿无效"}
        args += " " + shlex.quote(json.dumps(dict(mapper=mapper, planner=planner,
                                                 pose=pose if planner == "prior" else []), separators=(",", ":")))
    elif action == "start":
        if (not isinstance(pose, list) or len(pose) != 3 or
                any(type(x) not in (float, int) or abs(x) > 100000 or not math.isfinite(x) for x in pose)
                or abs(pose[2]) > 180):
            return {"ok": False, "error": "初始位姿无效"}
        args += " " + shlex.quote(json.dumps(pose, separators=(",", ":")))
    elif action in ("plan", "navigate"):
        body = payload if isinstance(payload, dict) else {}
        goal = body.get("goal")
        if (not isinstance(goal, list) or len(goal) != 3 or
                any(type(v) not in (float, int) or not math.isfinite(v) or abs(v) > 11.0 for v in goal[:2])):
            return {"ok": False, "error": "目标坐标无效（须在 ±11.0 m 内）"}
        yaw_val = goal[2]
        if yaw_val is not None and (type(yaw_val) not in (float, int) or not math.isfinite(yaw_val) or abs(yaw_val) > 180):
            return {"ok": False, "error": "目标航向无效（须在 -180° 至 180°）"}
        enable_motion = False
        if action == "navigate" and body.get("enableMotion") is True:
            if body.get("confirmMotion") is not True:
                return {"ok": False, "error": "缺少显式安全确认 (confirmMotion)，已拦截实机导航"}
            enable_motion = True
        goal_json = json.dumps({
            "x": round(float(goal[0]), 3),
            "y": round(float(goal[1]), 3),
            "yaw": None if yaw_val is None else round(float(yaw_val), 1),
            "mode": action,
            "enable_motion": enable_motion,
        }, separators=(",", ":"))
        args = "goal " + shlex.quote(goal_json)
    script = ('cd "$HOME/go2w_humble/runtime_v1" || exit 1\n'
              'if [ "$1" = status ] && [ -f root/work/site/source.json ]; then '
              'printf "MAP_SOURCE "; head -c 2048 root/work/site/source.json; echo; fi\n'
              'exec python3 manager.py "$@"\n')
    code, output, _ = run_remote_bash(script, args, timeout=20)
    result = parse_last_json(output)
    if code or not isinstance(result, dict):
        return {"ok": False, "error": "机载 Humble 管理器未安装或连接超时"}
    if action == "status" and output.startswith("MAP_SOURCE "):
        try:
            meta = json.loads(output.splitlines()[0][11:])
            if isinstance(meta.get("name"), str) and type(meta.get("floor")) in (int, float):
                result["priorSource"] = {"name": meta["name"], "floor": meta["floor"]}
        except (ValueError, AttributeError):
            pass
    return result


def _upload_remote_bytes(remote_path: str, payload: bytes, timeout: int = 35):
    cmd = base_ssh_cmd(batch=True) + [target_str(), f"mkdir -p $(dirname {shlex.quote(remote_path)}) && cat > {shlex.quote(remote_path)}"]
    with ssh_lock:
        try:
            proc = subprocess.run(cmd, input=payload, capture_output=True, timeout=timeout)
            return proc.returncode == 0, proc.stderr.decode("utf-8", errors="replace").strip()
        except Exception as exc:
            return False, str(exc)


def sync_patrol_map(map_id: str, custom_map=None):
    remote_dir = "/home/unitree/go2w_humble/runtime_v1/root/work/patrol_map"
    safe_id = re.sub(r"[^A-Za-z0-9_.:-]", "", str(map_id or ""))[:96]
    if not safe_id:
        return False, "地图 ID 无效"
    is_custom = isinstance(custom_map, dict) and bool(custom_map.get("pgmBase64") and custom_map.get("yamlText"))
    has_custom_pcd = is_custom and bool(custom_map.get("priorPcdBase64"))
    check_cmd = (
        f'id=$(cat "{remote_dir}/map.id" 2>/dev/null || true); '
        f'has_pcd=0; [ -s "{remote_dir}/prior.pcd" ] && has_pcd=1; '
        f'printf "%s|%s" "$id" "$has_pcd"'
    )
    code, out, _ = run_remote_bash(check_cmd, timeout=8)
    if code == 0:
        parts = out.strip().split("|", 1)
        cur_id = parts[0].strip() if parts else ""
        cur_has_pcd = (parts[1].strip() == "1") if len(parts) > 1 else False
        if cur_id == safe_id and (is_custom and not has_custom_pcd or cur_has_pcd):
            return True, ""

    pcd_bytes = None
    if is_custom:
        try:
            pgm_bytes = base64.b64decode(str(custom_map["pgmBase64"]), validate=True)
            yaml_bytes = str(custom_map["yamlText"]).encode("utf-8")
            if has_custom_pcd:
                pcd_bytes = base64.b64decode(str(custom_map["priorPcdBase64"]), validate=True)
        except Exception:
            return False, "自定义底图编码无效"
    else:
        r2_dir = Path(__file__).resolve().parents[2] / "maps" / "r2"
        if not (r2_dir / "map.pgm").is_file() or not (r2_dir / "map.yaml").is_file():
            return False, "本地缺少 R2 底图文件 maps/r2/map.pgm 或 map.yaml"
        pgm_bytes = (r2_dir / "map.pgm").read_bytes()
        yaml_bytes = (r2_dir / "map.yaml").read_bytes()
        if (r2_dir / "prior.pcd").is_file():
            pcd_bytes = (r2_dir / "prior.pcd").read_bytes()
    if len(pgm_bytes) < 16 or len(pgm_bytes) > 8 * 1024 * 1024:
        return False, "底图文件大小超出允许范围"
    ok, err = _upload_remote_bytes(f"{remote_dir}/map.pgm", pgm_bytes, timeout=45)
    if not ok:
        return False, f"上传底图 PGM 失败：{err}"
    ok, err = _upload_remote_bytes(f"{remote_dir}/map.yaml", yaml_bytes, timeout=15)
    if not ok:
        return False, f"上传底图 YAML 失败：{err}"
    if pcd_bytes is not None and 64 <= len(pcd_bytes) <= 8 * 1024 * 1024:
        ok, err = _upload_remote_bytes(f"{remote_dir}/prior.pcd", pcd_bytes, timeout=45)
        if not ok:
            return False, f"上传先验点云 PCD 失败：{err}"
    else:
        run_remote_bash(f'rm -f "{remote_dir}/prior.pcd"', timeout=8)
    # 清理旧距离场缓存，确保切换地图后重新计算 EDT
    run_remote_bash(f'rm -f "{remote_dir}/map_edt.npz"', timeout=8)
    ok, err = _upload_remote_bytes(f"{remote_dir}/map.id", (safe_id + "\n").encode("utf-8"), timeout=10)
    if not ok:
        return False, f"写入底图标识失败：{err}"
    return True, ""


def run_patrol(action: str, payload=None):
    if not state["connected"] or not state["batchOk"]:
        return {"ok": False, "error": "请先连接机器狗"}
    body = payload if isinstance(payload, dict) else {}
    script = ('cd "$HOME/go2w_humble/runtime_v1" || exit 1\n'
              'exec python3 manager.py "$@"\n')
    if action == "status":
        code, output, _ = run_remote_bash(script, "status", timeout=12)
        res = parse_last_json(output)
        return res if (code == 0 and isinstance(res, dict)) else {"ok": False, "error": "读取机载巡检状态失败"}
    if action == "localize":
        map_id = str(body.get("mapId") or "")
        ok, err = sync_patrol_map(map_id, body.get("customMap"))
        if not ok:
            return {"ok": False, "error": err}
        mode = str(body.get("mode") or "local")
        if mode not in ("local", "global"):
            mode = "local"
        req = {"mode": mode}
        seed = body.get("seed")
        if isinstance(seed, list) and len(seed) >= 2:
            try:
                sx = float(seed[0])
                sy = float(seed[1])
                syaw = float(seed[2]) if len(seed) >= 3 and seed[2] is not None else 0.0
                if all(math.isfinite(v) for v in (sx, sy, syaw)):
                    req["seed"] = [round(sx, 3), round(sy, 3), round(syaw, 2)]
            except (TypeError, ValueError):
                pass
        code, output, err_txt = run_remote_bash(script, "patrol_localize " + shlex.quote(json.dumps(req, separators=(",", ":"))), timeout=35)
        res = parse_last_json(output)
        if code or not isinstance(res, dict):
            return {"ok": False, "error": (err_txt or output or "机载 FAST-LIO 自动定位失败").strip()[-240:]}
        return res
    if action == "start":
        map_id = str(body.get("mapId") or "")
        start_pose = body.get("startPose")
        waypoints = body.get("waypoints")
        if not isinstance(start_pose, list) or len(start_pose) != 3:
            return {"ok": False, "error": "初始位姿无效"}
        if not isinstance(waypoints, list) or not waypoints or len(waypoints) > 32:
            return {"ok": False, "error": "巡检航点须在 1~32 个之间"}
        ok, err = sync_patrol_map(map_id, body.get("customMap"))
        if not ok:
            return {"ok": False, "error": err}
        mission_json = json.dumps({
            "map_id": map_id,
            "map_name": str(body.get("mapName") or "")[:64],
            "start_pose": [round(float(v), 3) for v in start_pose],
            "waypoints": [
                {
                    "x": round(float(w["x"]), 3),
                    "y": round(float(w["y"]), 3),
                    "yaw": round(float(w.get("yaw", 0.0)), 1),
                    "name": str(w.get("name", f"巡检点 {i+1}"))[:32],
                }
                for i, w in enumerate(waypoints)
            ],
            "closed": bool(body.get("closed", False)),
            "loop": bool(body.get("loop", False)),
            "dwell_s": max(0.0, min(60.0, float(body.get("dwellS", 0.0)))),
            "enable_motion": bool(body.get("enableMotion", False)),
            "auto_localize": bool(body.get("autoLocalize", True)),
        }, ensure_ascii=False, separators=(",", ":"))
        code, output, err_txt = run_remote_bash(script, "patrol_start " + shlex.quote(mission_json), timeout=25)
        res = parse_last_json(output)
        if code or not isinstance(res, dict):
            return {"ok": False, "error": (err_txt or output or "启动底图巡检失败").strip()[-240:]}
        return res
    if action in ("pause", "resume", "skip", "stop", "estop", "clear_estop", "reseed"):
        cmd_obj = {"action": action}
        if action == "reseed":
            cmd_obj["pose"] = body.get("pose")
        code, output, err_txt = run_remote_bash(script, "patrol_cmd " + shlex.quote(json.dumps(cmd_obj, separators=(",", ":"))), timeout=20)
        res = parse_last_json(output)
        if code or not isinstance(res, dict):
            return {"ok": False, "error": (err_txt or output or "巡检指令执行失败").strip()[-240:]}
        return res
    return {"ok": False, "error": "未知巡检操作"}


class TeleopManager:
    """管理持久化 SSH 通道运行的机载 teleop_remote.py 守护进程。"""

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.reader = None
        self.ready_ev = threading.Event()
        self.armed = False
        self.moving = False
        self.vx = 0.0
        self.vy = 0.0
        self.wz = 0.0
        self.gait = 1
        self.run_mode = "normal"
        self.speed_level = 0
        self.continuous_gait = False
        self.gait_type = None
        self.motion_form = ""
        self.motion_name = ""
        self.last_result = None
        self.result_seq = 0
        self.result_ev = threading.Event()
        self.sport_mode = None
        self.estop = False
        self.reason = "未解锁"
        self.last_cmd_at = 0.0

    def _alive_locked(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def _write_locked(self, payload: dict) -> bool:
        if not self._alive_locked() or self.proc.stdin is None or self.proc.stdin.closed:
            return False
        try:
            self.proc.stdin.write((json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8"))
            self.proc.stdin.flush()
            return True
        except (BrokenPipeError, OSError, ValueError):
            return False

    def _reader_loop(self, proc):
        try:
            for raw in proc.stdout:
                line = raw.decode("utf-8", errors="ignore").strip()
                if not (line.startswith("{") and line.endswith("}")):
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(msg, dict):
                    continue
                with self.lock:
                    if self.proc is not proc:
                        return
                    self.armed = bool(msg.get("armed", self.armed))
                    self.moving = bool(msg.get("moving", False))
                    if "vx" in msg:
                        self.vx = float(msg.get("vx") or 0.0)
                    if "vy" in msg:
                        self.vy = float(msg.get("vy") or 0.0)
                    if "wz" in msg:
                        self.wz = float(msg.get("wz") or 0.0)
                    if msg.get("gait") in (0, 1, 2):
                        self.gait = int(msg["gait"])
                    if msg.get("runMode") in VALID_RUN_MODES:
                        self.run_mode = str(msg["runMode"])
                    if msg.get("speedLevel") in (-1, 0, 1):
                        self.speed_level = int(msg["speedLevel"])
                    if isinstance(msg.get("continuousGait"), bool):
                        self.continuous_gait = msg["continuousGait"]
                    if "gaitType" in msg:
                        self.gait_type = msg.get("gaitType")
                    if isinstance(msg.get("motionForm"), str):
                        self.motion_form = msg["motionForm"]
                    if isinstance(msg.get("motionName"), str):
                        self.motion_name = msg["motionName"]
                    if "lastResult" in msg and msg["lastResult"] != self.last_result:
                        self.last_result = msg["lastResult"]
                        self.result_seq += 1
                        self.result_ev.set()
                    if "sportMode" in msg:
                        self.sport_mode = msg.get("sportMode")
                    if "estop" in msg:
                        self.estop = bool(msg.get("estop"))
                    if msg.get("reason"):
                        self.reason = str(msg["reason"])
                    self.ready_ev.set()
        finally:
            with self.lock:
                if self.proc is proc:
                    self.proc = None
                    self.armed = False
                    self.moving = False
                    self.vx = self.vy = self.wz = 0.0
                    self.reason = "手控连接已断开"
                    self.ready_ev.set()

    def arm(self, gait: int = 1):
        if OFFLINE:
            return {"ok": False, "error": "离线工作台无法解锁实机手控"}
        if os.environ.get("GO2W_SHOW_HUMBLE") == "1":
            return {"ok": False, "error": "静止预览窗口已禁用实机手控"}
        if not state["connected"] or not state["batchOk"]:
            return {"ok": False, "error": "请先连接机器狗"}
        use_gait = 0 if gait == 0 else 1
        with self.lock:
            if self._alive_locked() and self.armed:
                self.gait = use_gait
                self._write_locked({"gait": use_gait, "stop": True})
                return {"ok": True, **self.status_locked()}

        # 上传最新守护脚本，确保 stdin 100% 专用于低延迟 JSON 控制指令流
        ok, err = _upload_remote_bytes(TELEOP_REMOTE_PATH, teleop_remote_script.encode("utf-8"), timeout=15)
        if not ok:
            return {"ok": False, "error": f"上传机载手控守护脚本失败：{err}"}

        # 自主导航暂停已由 teleop_remote.py 启动时同进程瞬发发布，避免此处抢占 ssh_lock 阻塞 8s
        cmd = base_ssh_cmd(batch=True) + [
            target_str(),
            env_script.rstrip("\n") + f"\nexec python3 -u {shlex.quote(TELEOP_REMOTE_PATH)}",
        ]
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
        except OSError as exc:
            return {"ok": False, "error": f"启动手控 SSH 会话失败：{exc}"}

        with self.lock:
            self.proc = proc
            self.armed = False
            self.moving = False
            self.vx = self.vy = self.wz = 0.0
            self.gait = use_gait
            self.reason = "正在初始化机载手控…"
            self.ready_ev = threading.Event()
            ev = self.ready_ev
            th = threading.Thread(target=self._reader_loop, args=(proc,), daemon=True)
            self.reader = th
            th.start()

        ev.wait(timeout=10.0)
        with self.lock:
            if not self._alive_locked() or not self.armed:
                err_txt = ""
                try:
                    if proc.stderr is not None:
                        err_txt = proc.stderr.read().decode("utf-8", errors="ignore").strip()[-240:]
                except Exception:
                    pass
                self._cleanup_proc_locked(proc)
                return {"ok": False, "error": err_txt or "机载手控守护进程未就绪"}
            self._write_locked({"gait": use_gait, "stop": True})
            return {"ok": True, **self.status_locked()}

    def send_cmd(self, vx: float, vy: float, wz: float, gait=None):
        if not all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in (vx, vy, wz)):
            return {"ok": False, "error": "速度指令含无效数值"}
        with self.lock:
            min_vx, max_vx, max_vy, max_wz = RUN_MODE_BOUNDS.get(self.run_mode, RUN_MODE_BOUNDS["normal"])
            cx = max(min_vx, min(max_vx, float(vx)))
            cy = max(-max_vy, min(max_vy, float(vy)))
            cz = max(-max_wz, min(max_wz, float(wz)))
            if not self._alive_locked() or not self.armed:
                return {"ok": False, "error": "手控未解锁或连接已断开"}
            payload = {"vx": round(cx, 4), "vy": round(cy, 4), "wz": round(cz, 4)}
            if gait in (0, 1, 2):
                self.gait = int(gait)
                payload["gait"] = int(gait)
            if not self._write_locked(payload):
                return {"ok": False, "error": "手控指令写入失败"}
            self.last_cmd_at = time.monotonic()
            return {"ok": True, **self.status_locked()}

    def stop(self):
        with self.lock:
            if self._alive_locked():
                self._write_locked({"stop": True})
            self.vx = self.vy = self.wz = 0.0
            self.moving = False
            self.last_cmd_at = time.monotonic()
            return {"ok": True, **self.status_locked()}

    def set_gait(self, gait: int):
        use_gait = int(gait) if gait in (0, 1, 2) else 1
        with self.lock:
            self.gait = use_gait
            if self._alive_locked():
                self._write_locked({"gait": use_gait})
            return {"ok": True, **self.status_locked()}

    def set_run_mode(self, mode: str):
        if mode not in VALID_RUN_MODES:
            return {"ok": False, "error": f"不支持的运行模式: {mode}"}
        with self.lock:
            if not self._alive_locked() or not self.armed:
                return {"ok": False, "error": "请先点击「解锁实机手控」后再切换运行模式"}
            seq_before = self.result_seq
            self.result_ev = threading.Event()
            ev = self.result_ev
            if not self._write_locked({"run_mode": mode}):
                return {"ok": False, "error": "写入运行模式指令失败"}
        ev.wait(timeout=2.8)
        with self.lock:
            got_new = self.result_seq > seq_before
            res_obj = self.last_result
            if not got_new:
                return {"ok": False, "error": "等待机载模式切换回执超时", **self.status_locked()}
            ok = bool(res_obj.get("ok")) if isinstance(res_obj, dict) else False
            err_msg = "" if ok else (str(res_obj.get("detail") or "模式切换失败") if isinstance(res_obj, dict) else "模式切换失败")
            out = {"ok": ok, **self.status_locked()}
            if err_msg:
                out["error"] = err_msg
            return out

    def send_advanced(self, data: dict):
        adv = {}
        if "gait" in data and data["gait"] is not None:
            g = data["gait"]
            if not isinstance(g, int) or isinstance(g, bool) or g not in (0, 1, 2):
                return {"ok": False, "error": "步态参数须为 0 / 1 / 2"}
            adv["gait"] = g
        if "speedLevel" in data and data["speedLevel"] is not None:
            lv = data["speedLevel"]
            if not isinstance(lv, int) or isinstance(lv, bool) or lv not in (-1, 0, 1):
                return {"ok": False, "error": "速度档位须为 -1 / 0 / 1"}
            adv["speed_level"] = lv
        if "continuousGait" in data and data["continuousGait"] is not None:
            if not isinstance(data["continuousGait"], bool):
                return {"ok": False, "error": "持续踏步参数须为布尔值"}
            adv["continuous_gait"] = data["continuousGait"]
        if "posture" in data and data["posture"] is not None:
            pos = str(data["posture"])
            if pos not in VALID_POSTURES:
                return {"ok": False, "error": "不支持的姿态指令"}
            adv["posture"] = pos
        if "motionSwitcher" in data and data["motionSwitcher"] is not None:
            ms = str(data["motionSwitcher"])
            if ms not in VALID_MOTION_SWITCH:
                return {"ok": False, "error": "不支持的运控模式指令"}
            adv["motion_switcher"] = ms
        if not adv:
            return {"ok": False, "error": "未提供有效的高级控制参数"}
        with self.lock:
            if not self._alive_locked() or not self.armed:
                return {"ok": False, "error": "请先点击「解锁实机手控」后再下发高级指令"}
            seq_before = self.result_seq
            self.result_ev = threading.Event()
            ev = self.result_ev
            if not self._write_locked({"advanced": adv}):
                return {"ok": False, "error": "写入高级控制指令失败"}
        ev.wait(timeout=2.8)
        with self.lock:
            got_new = self.result_seq > seq_before
            res_obj = self.last_result
            if not got_new:
                return {"ok": False, "error": "等待机载高级指令回执超时", **self.status_locked()}
            ok = bool(res_obj.get("ok")) if isinstance(res_obj, dict) else False
            err_msg = "" if ok else (str(res_obj.get("detail") or "指令执行失败") if isinstance(res_obj, dict) else "指令执行失败")
            out = {"ok": ok, **self.status_locked()}
            if err_msg:
                out["error"] = err_msg
            return out

    def _cleanup_proc_locked(self, proc):
        if proc is None:
            return
        try:
            if proc.poll() is None and proc.stdin is not None and not proc.stdin.closed:
                proc.stdin.write(b'{"stop":true}\n{"quit":true}\n')
                proc.stdin.flush()
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.wait(timeout=1.5)
        except Exception:
            try:
                proc.terminate()
                proc.wait(timeout=1.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        if self.proc is proc:
            self.proc = None
        self.armed = False
        self.moving = False
        self.vx = self.vy = self.wz = 0.0

    def disarm(self):
        with self.lock:
            proc = self.proc
            self.armed = False
            self.moving = False
            self.vx = self.vy = self.wz = 0.0
            self.reason = "已锁定"
            self._cleanup_proc_locked(proc)
            return {"ok": True, **self.status_locked()}

    def status_locked(self):
        age_ms = round((time.monotonic() - self.last_cmd_at) * 1000.0) if self.last_cmd_at > 0 else None
        return {
            "connected": bool(state["connected"]),
            "armed": bool(self.armed and self._alive_locked()),
            "daemonAlive": self._alive_locked(),
            "moving": bool(self.moving),
            "vx": round(self.vx, 4),
            "vy": round(self.vy, 4),
            "wz": round(self.wz, 4),
            "gait": self.gait,
            "runMode": self.run_mode,
            "speedLevel": self.speed_level,
            "continuousGait": bool(self.continuous_gait),
            "gaitType": self.gait_type,
            "sportMode": self.sport_mode,
            "motionForm": self.motion_form,
            "motionName": self.motion_name,
            "lastResult": self.last_result,
            "estop": bool(self.estop),
            "reason": self.reason,
            "lastCmdAgeMs": age_ms,
        }

    def status(self):
        with self.lock:
            return {"ok": True, **self.status_locked()}


teleop = TeleopManager()


class Viewer(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def send_error(self, code, message=None, explain=None):
        if getattr(self, "path", "").startswith("/api/"):
            return self._send_json(code, {"ok": False, "error": message or f"HTTP {code}"})
        return super().send_error(code, message, explain)

    def _check_origin(self, require_same_origin=True):
        if self.headers.get("Host") != HOST or self.headers.get("Origin", ORIGIN) != ORIGIN:
            self.send_error(403)
            return False
        if require_same_origin and self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
            self.send_error(403)
            return False
        return True

    def _send_json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self, max_bytes=32768):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return {}
        if length <= 0 or length > max_bytes:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            return {}

    def _explore_stream(self):
        # Keep one read-only connection per open exploration view. No robot command channel.
        if not state["connected"] or not state["batchOk"]:
            return self.send_error(503)
        target = target_str()
        remote = """cd "$HOME/go2w_humble/runtime_v1" && exec python3 -u - <<'PYREAD'
from manager import job, read_preview
import json,time
while True:
    j=job()
    if not j or j['kind']!='explore':break
    try:print(json.dumps(read_preview(),separators=(',',':')))
    except (OSError,ValueError):print('{}')
    time.sleep(.6)
PYREAD"""
        cmd = base_ssh_cmd(batch=True) + [target, remote]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.connection.settimeout(5)
        with subprocess.Popen(cmd,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as proc:
            try:
                for line in proc.stdout:
                    if target_str()!=target or not state["connected"]:break
                    if line.startswith(b"{"):
                        self.wfile.write(b"data: "+line+b"\n")
            except OSError:
                pass
            finally:
                proc.terminate()
                try:proc.wait(timeout=2)
                except subprocess.TimeoutExpired:proc.kill()

    def do_GET(self):
        if not self._check_origin(require_same_origin=False):
            return
        if OFFLINE and self.path.startswith("/api/") and self.path!="/api/connection":
            return self._send_json(403, {"ok":False,"error":"离线工作台已禁用设备连接"})
        if self.path == "/api/humble/stream":
            if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
                return self.send_error(403)
            return self._explore_stream()
        if self.path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        if self.path == "/":
            page = (HERE.parents[1] / "dist" / "Go2W.html").read_bytes()
            page = page.replace(b'<div id="app"', b'<div data-go2w-live="1" id="app"', 1)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(page)))
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write(page)
            return
        if self.path == "/api/connection":
            if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
                return self.send_error(403)
            return self._send_json(200, {"ok": True, **connection_info()})
        if self.path == "/api/connect/discover":
            if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
                return self.send_error(403)
            return self._send_json(200, discover_cug_hosts())
        if self.path == "/api/humble":
            data = run_humble("status")
            return self._send_json(200 if data.get("ok") else 400, data)
        if self.path == "/api/patrol/status":
            if not state["connected"]:
                return self._send_json(200, {"ok": True, "connected": False, "running": False, "kind": "", "patrol": {}})
            data = run_patrol("status")
            data["connected"] = True
            return self._send_json(200 if data.get("ok") else 400, data)
        if self.path.startswith("/api/algorithms/detail"):
            if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
                return self.send_error(403)
            if not state["connected"]:
                return self._send_json(400, {"ok": False, "error": "尚未连接机器狗"})
            qs = parse_qs(urlparse(self.path).query)
            aid = (qs.get("id") or [""])[0].strip()
            if not re.match(r"^[A-Za-z0-9_-]{1,64}$", aid):
                return self._send_json(400, {"ok": False, "error": "算法 ID 无效"})
            res = run_control(["algo_detail", aid], timeout=15)
            return self._send_json(200 if res.get("ok") else 400, res)
        if self.path == "/api/algorithms":
            if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
                return self.send_error(403)
            if not state["connected"]:
                return self._send_json(200, {"ok": True, "connected": False, "algorithms": []})
            now = time.monotonic()
            if algo_cache["body"] is not None and now - algo_cache["at"] < 3.0:
                return self._send_json(200, algo_cache["body"])
            res = run_control(["algorithms"], timeout=18)
            if res.get("ok"):
                algo_cache["at"] = time.monotonic()
                algo_cache["body"] = res
            return self._send_json(200 if res.get("ok") else 502, res)
        if self.path == "/api/sensors/config":
            if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
                return self.send_error(403)
            if not state["connected"]:
                return self._send_json(200, {"ok": True, "source": "default", "config": sensor_gen.DEFAULT_CONFIG})
            _code, stdout, _err = run_remote_bash("cat \"$HOME/go2w_custom_sensors/sensor_config.json\" 2>/dev/null || echo '{}'", timeout=8)
            parsed = parse_last_json(stdout)
            if parsed and isinstance(parsed, dict) and parsed.get("lidar"):
                try:
                    return self._send_json(200, {"ok": True, "source": "robot", "config": sensor_gen.validate_sensor_config(parsed)})
                except ValueError:
                    pass
            return self._send_json(200, {"ok": True, "source": "default", "config": sensor_gen.DEFAULT_CONFIG})
        if self.path == "/api/status":
            if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
                return self.send_error(403)
            if not state["connected"]:
                return self._send_json(200, {"ok": True, "connected": False, "mode": "idle", "enableMotion": False, "estop": False, "lastMap": "", "procs": {}})
            now = time.monotonic()
            if status_cache["body"] is not None and now - status_cache["at"] < 1.5:
                return self._send_json(200, status_cache["body"])
            res = run_control(["status"], timeout=10)
            if res.get("ok"):
                status_cache["at"] = time.monotonic()
                status_cache["body"] = res
            return self._send_json(200 if res.get("ok") else 502, res)
        if self.path == "/api/transport":
            if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
                return self.send_error(403)
            return self._send_json(200, {"ok": True, **transport_info()})
        if self.path == "/api/teleop/status":
            if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
                return self.send_error(403)
            return self._send_json(200, teleop.status())
        if self.path == "/ws":
            if self.headers.get("Upgrade", "").lower() != "websocket":
                return self.send_error(400)
            key = self.headers.get("Sec-WebSocket-Key", "")
            if not key:
                return self.send_error(400)
            accept = ws_accept_key(key)
            resp = (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n"
                "\r\n"
            ).encode("ascii")
            try:
                self.connection.sendall(resp)
                self.connection.settimeout(5.0)
            except OSError:
                return
            cq = queue.Queue(maxsize=32)
            with ws_lock:
                ws_clients.append(cq)
            try:
                if latest_telemetry_frame is not None:
                    cq.put_nowait(latest_telemetry_frame)
                if latest_map2d_frame is not None:
                    cq.put_nowait(latest_map2d_frame)
                if state.get("engine") == "cpp_bin":
                    send_bridge_cmd("SNAPSHOT")
                while True:
                    try:
                        frame = cq.get(timeout=2.0)
                        self.connection.sendall(ws_encode_binary(frame))
                    except queue.Empty:
                        self.connection.sendall(b"\x89\x00")
            except OSError:
                pass
            finally:
                with ws_lock:
                    if cq in ws_clients:
                        ws_clients.remove(cq)
            return
        if self.path != "/stream":
            return self.send_error(404)
        if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin" or self.headers.get("Accept") != "text/event-stream":
            return self.send_error(403)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.end_headers()
        self.connection.settimeout(3)
        prev = None
        try:
            while True:
                with condition:
                    condition.wait_for(lambda: latest is not prev, 1.5)
                    data = latest
                if data is None or data is prev:
                    self.wfile.write(b": wait\n\n")
                else:
                    self.wfile.write(b"data: " + data + b"\n\n")
                prev = data
        except OSError:
            pass

    def do_POST(self):
        if not self._check_origin(require_same_origin=True):
            return
        data = self._read_json(max_bytes=12 * 1024 * 1024 if self.path in ("/api/patrol", "/api/patrol/localize", "/api/maps/prior") else 32768)

        if os.environ.get("GO2W_SHOW_HUMBLE") == "1" and (
            self.path in ("/api/goal", "/api/start", "/api/wheel_odom")
            or (self.path == "/api/nav" and data.get("action") == "start")
        ):
            return self._send_json(403, {"ok": False, "error": "静止预览窗口已禁用旧版算法与旧版导航启动"})
        if self.path == "/api/subscriptions":
            try:
                return self._send_json(200, change_subscriptions(data.get("disabled")))
            except (ValueError,OSError) as exc:
                return self._send_json(400, {"ok":False, "error":str(exc)})
        if OFFLINE:
            return self._send_json(403, {"ok":False,"error":"离线工作台未连接机器狗"})
        if self.path in ("/api/bags/window", "/api/bags/analysis"):
            try:
                with bag_readers:
                    window = run_bags(self.path.rsplit("/", 1)[1], data.get("id"), data.get("block"))
                return self._send_json(200, window)
            except (BrokenPipeError, ConnectionResetError):
                return
            except subprocess.TimeoutExpired:
                return self._send_json(504, {"ok": False, "error": "读取录包超时，请检查无线连接并重试"})
            except (OSError, RuntimeError, ValueError) as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})
        if self.path == "/api/bags/list":
            try:
                return self._send_json(200, run_bags("list"))
            except subprocess.TimeoutExpired:
                return self._send_json(504, {"ok": False, "error": "读取机载录包超时，请重试"})
            except (OSError, RuntimeError, ValueError) as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})
        if self.path.startswith("/api/maps/"):
            try:
                result = run_maps(self.path[len("/api/maps/"):], data)
            except subprocess.TimeoutExpired:
                return self._send_json(504, {"ok": False, "error": "传输超时，请刷新检查地图状态"})
            except (OSError, RuntimeError, ValueError) as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})
            if isinstance(result, bytes):
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(result)))
                self.end_headers()
                return self.wfile.write(result)
            return self._send_json(200, result)
        if self.path == "/api/connect/probe":
            try:
                res = probe_connection(
                    data.get("host", state["host"]),
                    data.get("user", state["user"]),
                    data.get("port", state["port"]),
                    str(data.get("profile", state["profile"])),
                    bool(data.get("autoNetwork", False)),
                )
                return self._send_json(200, res)
            except Exception as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})

        if self.path == "/api/connect":
            try:
                profile = str(data.get("profile", "wired"))
                default_port = CUG_PORT if profile == "cug_wireless" else 22
                res = connect_internal(
                    data.get("host", state["host"]),
                    data.get("user", state["user"]),
                    data.get("port", default_port),
                    profile,
                    str(data.get("password", "") or ""),
                    bool(data.get("installKey", True)),
                    bool(data.get("autoNetwork", False)),
                )
                return self._send_json(200 if res.get("ok") else 400, res)
            except Exception as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})

        if self.path == "/api/transport/mode":
            mode = str(data.get("mode", ""))
            video = str(data.get("video", ""))
            snap = bool(data.get("snapshot", False))
            if mode and mode not in ("health", "mapping"):
                return self._send_json(400, {"ok": False, "error": "不支持的传输模式"})
            if video and video not in ("auto", "on", "low", "off"):
                return self._send_json(400, {"ok": False, "error": "不支持的视频档位"})
            apply_transport_mode(mode=mode, video=video, snapshot=snap)
            return self._send_json(200, {"ok": True, **transport_info()})
        if self.path == "/api/disconnect":
            disconnect_internal()
            return self._send_json(200, {"ok": True, "message": "已断开机器狗连接", **connection_info()})

        if self.path == "/api/humble":
            if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
                return self.send_error(415)
            result = run_humble(data.get("action"), data.get("pose"), data)
            if result.get("ok") and data.get("action") in ("mission", "stop", "explore", "start"):
                algo_cache["at"] = 0.0
                status_cache["at"] = 0.0
            return self._send_json(200 if result.get("ok") else 400, result)
        if self.path == "/api/patrol":
            if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
                return self.send_error(415)
            result = run_patrol(str(data.get("action") or ""), data)
            return self._send_json(200 if result.get("ok") else 400, result)
        if self.path == "/api/patrol/localize":
            if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
                return self.send_error(415)
            result = run_patrol("localize", data)
            return self._send_json(200 if result.get("ok") else 400, result)
        if self.path == "/api/camera/restart":
            res = run_control(["restart_camera"], timeout=30)
            return self._send_json(200 if res.get("ok") else 500, res)
        if self.path == "/api/sensor/power":
            if not state["connected"] or not state["batchOk"]:
                return self._send_json(400, {"ok": False, "error": "尚未连接机器狗"})
            sensor = str(data.get("sensor", "")).strip()
            action = str(data.get("action", "")).strip()
            if sensor not in VALID_SENSORS:
                return self._send_json(400, {"ok": False, "error": "不支持的传感器标识"})
            if action not in VALID_SENSOR_ACTIONS:
                return self._send_json(400, {"ok": False, "error": "不支持的传感器控制动作"})
            res = run_control(["sensor", sensor, action], timeout=35)
            return self._send_json(200 if res.get("ok") else 400, res)
        if self.path == "/api/teleop":
            action = str(data.get("action", "")).strip()
            if action == "arm":
                if data.get("confirm") is not True:
                    return self._send_json(400, {"ok": False, "error": "缺少显式安全确认 (confirm)"})
                res = teleop.arm(gait=0 if data.get("gait") == 0 else 1)
                return self._send_json(200 if res.get("ok") else 400, res)
            if action == "disarm":
                return self._send_json(200, teleop.disarm())
            if action == "stop":
                return self._send_json(200, teleop.stop())
            if action == "gait":
                g = data.get("gait")
                return self._send_json(200, teleop.set_gait(g if g in (0, 1, 2) else 1))
            if action == "run_mode":
                if os.environ.get("GO2W_SHOW_HUMBLE") == "1":
                    return self._send_json(403, {"ok": False, "error": "静止预览窗口已禁用运行模式切换"})
                res = teleop.set_run_mode(str(data.get("mode", "")).strip())
                return self._send_json(200 if res.get("ok") else 400, res)
            if action == "advanced":
                if os.environ.get("GO2W_SHOW_HUMBLE") == "1":
                    return self._send_json(403, {"ok": False, "error": "静止预览窗口已禁用高级运控指令"})
                res = teleop.send_advanced(data)
                return self._send_json(200 if res.get("ok") else 400, res)
            if action == "cmd":
                if os.environ.get("GO2W_SHOW_HUMBLE") == "1":
                    return self._send_json(403, {"ok": False, "error": "静止预览窗口已禁用实机手控"})
                res = teleop.send_cmd(
                    data.get("vx", 0.0),
                    data.get("vy", 0.0),
                    data.get("wz", 0.0),
                    data.get("gait") if data.get("gait") in (0, 1, 2) else None,
                )
                return self._send_json(200 if res.get("ok") else 400, res)
            return self._send_json(400, {"ok": False, "error": "未知手控操作"})
        if self.path == "/api/algorithms/action":
            aid = str(data.get("id", ""))
            if data.get("action") not in ("start", "stop") or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", aid):
                return self._send_json(400, {"ok": False, "error": "算法操作或 ID 无效"})
            act = "start_algo" if data.get("action") == "start" else "stop_algo"
            res = run_control([act, aid], timeout=25)
            algo_cache["at"] = 0.0
            return self._send_json(200 if res.get("ok") else 400, res)
        if self.path == "/api/vscode/open":
            if not state["connected"] or not state["batchOk"]:
                return self._send_json(400, {"ok": False, "error": "请先连接机器狗后再调用 VS Code"})
            scope = str(data.get("scope", "algo")).strip()
            if scope not in ("root", "algo", "bag"):
                return self._send_json(400, {"ok": False, "error": "未知的远程目录类型"})
            aid = str(data.get("id", "")).strip()
            target_kind = "workspace" if str(data.get("target", "algo")).strip() == "workspace" else "algo"
            algos = []
            if scope == "algo":
                cached_body = algo_cache.get("body")
                if isinstance(cached_body, dict) and isinstance(cached_body.get("algorithms"), list):
                    algos = cached_body["algorithms"]
                else:
                    listed = run_control(["algorithms"], timeout=18)
                    if not listed.get("ok"):
                        return self._send_json(502, {"ok": False, "error": listed.get("error") or "读取机载算法清单失败"})
                    algo_cache["at"] = time.monotonic()
                    algo_cache["body"] = listed
                    algos = listed.get("algorithms") or []
            try:
                if scope == "bag":
                    bag = run_bags("locate", aid)
                    remote_path, label = bag["path"], "录包 " + bag["name"]
                else:
                    remote_path, label = resolve_vscode_remote_path(algos, scope, aid, target_kind)
            except subprocess.TimeoutExpired:
                return self._send_json(504, {"ok": False, "error": "读取机载目录超时，请重试"})
            except (OSError, RuntimeError, ValueError) as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})
            try:
                alias, host_summary = sync_vscode_ssh_config()
            except Exception as exc:
                return self._send_json(500, {"ok": False, "error": f"同步 SSH 配置失败：{exc}"})
            code_bin = find_vscode_bin()
            if not code_bin:
                return self._send_json(400, {"ok": False, "error": "未检测到本机 VS Code，请先安装 Visual Studio Code"})
            has_ext = has_remote_ssh_extension()
            folder_uri = build_vscode_folder_uri(alias, remote_path)
            if data.get("dryRun") is not True:
                try:
                    subprocess.Popen(
                        [code_bin, "--folder-uri", folder_uri],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        start_new_session=True,
                    )
                except OSError as exc:
                    return self._send_json(500, {"ok": False, "error": f"拉起 VS Code 失败：{exc}"})
            msg_text = f"已在 VS Code 打开远程目录：{label}（{remote_path} · {host_summary}）"
            if not has_ext:
                msg_text += " · 提示：未检测到 Remote - SSH 扩展，请在 VS Code 扩展商店安装 ms-vscode-remote.remote-ssh"
            return self._send_json(200, {
                "ok": True,
                "alias": alias,
                "host": host_summary,
                "remotePath": remote_path,
                "label": label,
                "folderUri": folder_uri,
                "hasRemoteSsh": has_ext,
                "message": msg_text,
            })

        if self.path == "/api/sensors/preview":
            try:
                cfg = sensor_gen.validate_sensor_config(data.get("config"))
                return self._send_json(200, {
                    "ok": True,
                    "config": cfg,
                    "yaml": sensor_gen.render_sensor_yaml(cfg),
                    "script": sensor_gen.render_restart_script(cfg),
                })
            except ValueError as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})

        if self.path == "/api/sensors/start":
            if not state["connected"]:
                return self._send_json(400, {"ok": False, "error": "尚未连接机器狗"})
            script = (
                "if [ -f \"$HOME/go2w_custom_sensors/restart_sensors.sh\" ]; then\n"
                "  bash \"$HOME/go2w_custom_sensors/restart_sensors.sh\"\n"
                "else\n"
                + env_script + "\n" + sensors_script + "\n"
                "  echo '{\"ok\":true,\"message\":\"外接传感器已按默认配置启动\"}'\n"
                "fi\n"
            )
            code, stdout, stderr = run_remote_bash(script, timeout=40)
            parsed = parse_last_json(stdout)
            if parsed is not None:
                return self._send_json(200 if parsed.get("ok") else 500, parsed)
            return self._send_json(200 if code == 0 else 500, {"ok": code == 0, "message": "外接传感器启动完成" if code == 0 else (stderr or stdout)[-240:]})

        if self.path == "/api/sensors/apply":
            if not state["connected"]:
                return self._send_json(400, {"ok": False, "error": "尚未连接机器狗，请先点击顶部「连接机器狗」"})
            try:
                cfg = sensor_gen.validate_sensor_config(data.get("config"))
                yaml_txt = sensor_gen.render_sensor_yaml(cfg)
                script_txt = sensor_gen.render_restart_script(cfg)
            except ValueError as exc:
                return self._send_json(400, {"ok": False, "error": str(exc)})
            do_restart = bool(data.get("restart", True))
            b_json = base64.b64encode(json.dumps(cfg, ensure_ascii=False, indent=2).encode("utf-8")).decode("ascii")
            b_yaml = base64.b64encode(yaml_txt.encode("utf-8")).decode("ascii")
            b_sh = base64.b64encode(script_txt.encode("utf-8")).decode("ascii")
            upload = f"""set -euo pipefail
CFG_DIR="$HOME/go2w_custom_sensors"
mkdir -p "$CFG_DIR/history"
TS="$(date +%Y%m%d_%H%M%S)"
printf '%s' '{b_json}' | base64 -d > "$CFG_DIR/sensor_config.json"
printf '%s' '{b_yaml}' | base64 -d > "$CFG_DIR/sensor_config.yaml"
printf '%s' '{b_sh}' | base64 -d > "$CFG_DIR/restart_sensors.sh"
chmod +x "$CFG_DIR/restart_sensors.sh"
cp -f "$CFG_DIR/sensor_config.yaml" "$CFG_DIR/history/sensor_${{TS}}.yaml"
cp -f "$CFG_DIR/restart_sensors.sh" "$CFG_DIR/history/restart_${{TS}}.sh"
"""
            if do_restart:
                upload += "bash \"$CFG_DIR/restart_sensors.sh\"\n"
            else:
                upload += "echo '{\"ok\":true,\"message\":\"已保存自定义配置与重启脚本至 /home/unitree/go2w_custom_sensors/\"}'\n"
            code, stdout, stderr = run_remote_bash(upload, timeout=50)
            parsed = parse_last_json(stdout)
            if parsed is not None:
                parsed["yaml"] = yaml_txt
                parsed["script"] = script_txt
                return self._send_json(200 if parsed.get("ok") else 400, parsed)
            err = (stderr or stdout or f"机载脚本执行失败 (exit {code})").strip()[-300:]
            return self._send_json(500, {"ok": False, "error": err})

        if self.path == "/api/wheel_odom":
            res = run_control(["start_wheel_odom"], timeout=15)
            return self._send_json(200 if res.get("ok") else 502, res)
        if self.path == "/api/start":
            mode = str(data.get("mode", "explore_3d_mppi"))
            enable_motion = "true" if data.get("enableMotion") is True else "false"
            if data.get("avoider") is True:
                res = run_control(["start_avoider", enable_motion], timeout=20)
                return self._send_json(200 if res.get("ok") else 400, res)
            if mode not in ("fastlio", "explore_3d_mppi", "explore_3d_d1"):
                return self._send_json(400, {"ok": False, "error": "不支持的模式"})
            res = run_control(["start_stack", mode, enable_motion], timeout=60)
            if res.get("ok"):
                apply_transport_mode(mode="mapping")
            return self._send_json(200 if res.get("ok") else 500, res)
        if self.path == "/api/stop":
            target = str(data.get("target", "all"))
            if target == "avoider":
                res = run_control(["stop_avoider"], timeout=20)
            elif target == "everything":
                res = run_control(["stop_all"], timeout=40)
            else:
                res = run_control(["stop_stack"], timeout=35)
            if res.get("ok") and target != "avoider":
                apply_transport_mode(mode="health")
            return self._send_json(200 if res.get("ok") else 500, res)
        if self.path == "/api/goal":
            try:
                gx = float(data["x"])
                gy = float(data["y"])
                gz = float(data.get("z", 0.0))
                gyaw = float(data.get("yaw", 0.0))
                if not all(math.isfinite(v) for v in (gx, gy, gz, gyaw)):
                    raise ValueError("non-finite")
            except (KeyError, TypeError, ValueError):
                return self._send_json(400, {"ok": False, "error": "目标坐标无效"})
            res = run_control(["goal", f"{gx:.3f}", f"{gy:.3f}", f"{gz:.3f}", f"{gyaw:.3f}"], timeout=12)
            return self._send_json(200 if res.get("ok") else 500, res)
        if self.path == "/api/nav":
            action = "start" if data.get("action") == "start" else "stop"
            res = run_control(["nav", action], timeout=12)
            return self._send_json(200 if res.get("ok") else 500, res)
        if self.path == "/api/save_map":
            raw_name = re.sub(r"[^A-Za-z0-9_-]", "", str(data.get("name", "")))[:48]
            res = run_control(["save_map", raw_name], timeout=45)
            return self._send_json(200 if res.get("ok") else 500, res)
        if self.path == "/api/estop":
            engaged = bool(data.get("engaged", True))
            if engaged:
                teleop.disarm()
            res = run_control(["estop" if engaged else "clear_estop"], timeout=20)
            if state["connected"] and state["batchOk"]:
                try:
                    run_humble("estop" if engaged else "clear_estop")
                except Exception:
                    pass
            return self._send_json(200 if res.get("ok") else 500, res)
        self.send_error(404)


def main():
    no_browser = "--no-browser" in sys.argv
    pos_args = [a for a in sys.argv[1:] if not a.startswith("--")]
    reuse_ctl = pos_args[0] if pos_args else ""

    atexit.register(disconnect_internal)

    if not OFFLINE and (reuse_ctl or os.environ.get("GO2W_AUTOCONNECT") == "1"):
        threading.Thread(
            target=lambda: connect_internal(state["host"], state["user"], state["port"], state["profile"], reuse_ctl=reuse_ctl),
            daemon=True,
        ).start()

    with http.server.ThreadingHTTPServer((ADDRESS, PORT), Viewer) as server:
        def _handle_signal(_signum, _frame):
            disconnect_internal()
            os._exit(0)

        for sig_name in ("SIGINT", "SIGTERM"):
            sig = getattr(signal, sig_name, None)
            if sig is not None:
                try:
                    signal.signal(sig, _handle_signal)
                except (ValueError, OSError):
                    pass

        print(f"POLAR 离线巡检已启动 {ORIGIN}/#patrol，设备连接已禁用" if OFFLINE else f"POLAR 工作台服务已就绪 {ORIGIN}/", flush=True)
        if not no_browser:
            page = "/#patrol" if OFFLINE else "/#mission" if os.environ.get("GO2W_SHOW_HUMBLE") == "1" else "/"
            webbrowser.open(ORIGIN + page)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("正在关闭本地服务并断开连接…", flush=True)
        finally:
            disconnect_internal()
            server.shutdown()


if __name__ == "__main__":
    main()
