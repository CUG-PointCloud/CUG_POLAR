"""Go2-W 本地应用服务（macOS / Windows / Linux 跨平台）。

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
from urllib.parse import parse_qs, urlparse
import webbrowser

HERE = Path(__file__).resolve().parent
CUG_DIR = HERE.parent / "cug"
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import sensor_gen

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
CUG_GROUP = ("239.255.73.19", 32769)
CUG_SUBNET = ipaddress.ip_network("172.27.0.0/16")
CUG_PORT = 22222


def read_lf(path: Path) -> str:
    return path.read_text(encoding="utf-8").replace("\r\n", "\n")


control_script = read_lf(HERE / "control.sh")
env_script = read_lf(HERE / "env.sh")
sensors_script = read_lf(HERE / "sensors.sh")
reader_script = read_lf(HERE / "reader.py")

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
CPP_BRIDGE_BIN = "$HOME/go2w_fast_bridge_ws/install/go2w_fast_bridge/lib/go2w_fast_bridge/go2w_fast_bridge"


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
    if use_profile == "cug_wireless" and cug_robot_pub().is_file():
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


def discover_cug_hosts(seconds: float = 2.0):
    found = []
    # 读取 campus.py 保存的最近地址
    cached = Path.home() / ".go2w-cug" / "address"
    if cached.is_file():
        try:
            ip = cached.read_text(encoding="ascii").strip()
            if ipaddress.IPv4Address(ip) in CUG_SUBNET:
                found.append(ip)
        except Exception:
            pass
    # 尝试监听组播 beacon
    if cug_robot_pub().is_file():
        try:
            pub_b64 = cug_robot_pub().read_bytes().split()[2]
            expected = b"G2\x02" + hashlib.sha256(base64.b64decode(pub_b64, validate=True)).digest()[:16]
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as tmp:
                tmp.connect((str(CUG_SUBNET.network_address + 1), CUG_PORT))
                bind_ip = tmp.getsockname()[0]
            if ipaddress.IPv4Address(bind_ip) in CUG_SUBNET:
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP) as sock:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    if sys.platform == "darwin":
                        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
                    sock.bind(("", CUG_GROUP[1]))
                    sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, socket.inet_aton(CUG_GROUP[0]) + socket.inet_aton(bind_ip))
                    end = time.monotonic() + seconds
                    while time.monotonic() < end:
                        sock.settimeout(max(0.05, end - time.monotonic()))
                        try:
                            data, peer = sock.recvfrom(128)
                        except socket.timeout:
                            break
                        if data == expected and peer[0] not in found and peer[0] != bind_ip:
                            found.insert(0, peer[0])
        except Exception:
            pass
    wired_ok, _ = check_tcp("192.168.123.18", 22, timeout=0.6)
    wireless_ok = []
    for ip in found:
        ok, ms = check_tcp(ip, CUG_PORT, timeout=0.7)
        if ok:
            wireless_ok.append({"host": ip, "port": CUG_PORT, "ms": ms})
    return {
        "ok": True,
        "wireless": wireless_ok,
        "cachedWireless": found,
        "wiredAvailable": wired_ok,
        "hasCugKey": cug_identity() is not None and cug_robot_pub().is_file(),
    }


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
    use_cpp = state["cppAvailable"] and not disabled
    if use_cpp:
        remote_cmd = (
            env_script.rstrip("\n")
            + "\n"
            + wireless_flag
            + 'source "$HOME/go2w_fast_bridge_ws/install/setup.bash"\n'
            + f'exec "{CPP_BRIDGE_BIN}"'
        )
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
                    + [target, f'test -x "{CPP_BRIDGE_BIN}"'],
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

        if "wheelOdom" not in state["disabled"]:
            threading.Thread(target=lambda: run_control(["start_wheel_odom"], timeout=15), daemon=True).start()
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
        "humbleOnly": os.environ.get("GO2W_SHOW_HUMBLE") == "1",
        **transport_info(),
    }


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
    allowed = ("status", "test", "start", "stop", "explore", "plan", "navigate", "cancel", "estop", "clear_estop")
    if action not in allowed:
        return {"ok": False, "error": "未知操作"}
    if not state["connected"] or not state["batchOk"]:
        return {"ok": False, "error": "请先连接机器狗"}
    args = action
    if action == "start":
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
              'exec python3 manager.py "$@"\n')
    code, output, _ = run_remote_bash(script, args, timeout=20)
    result = parse_last_json(output)
    if code or not isinstance(result, dict):
        return {"ok": False, "error": "机载 Humble 管理器未安装或连接超时"}
    return result


class Viewer(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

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

    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return {}
        if length <= 0 or length > 32768:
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
            return self._send_json(200, discover_cug_hosts(seconds=1.6))
        if self.path == "/api/humble":
            data = run_humble("status")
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
        data = self._read_json()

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
            return self._send_json(200 if result.get("ok") else 400, result)
        if self.path == "/api/camera/restart":
            res = run_control(["restart_camera"], timeout=30)
            return self._send_json(200 if res.get("ok") else 500, res)
        if self.path == "/api/algorithms/action":
            aid = str(data.get("id", ""))
            act = "start_algo" if data.get("action") == "start" else "stop_algo"
            res = run_control([act, aid], timeout=25)
            algo_cache["at"] = 0.0
            return self._send_json(200 if res.get("ok") else 400, res)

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

        print(f"Go2-W 离线巡检已启动 {ORIGIN}/#patrol，设备连接已禁用" if OFFLINE else f"Go2-W 工作台服务已就绪 {ORIGIN}/", flush=True)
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
