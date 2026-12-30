"""Go2-W 机载持久化低延迟遥控守护进程（ROS 2 Foxy）。

通过 stdin 逐行接收 JSON 指令，支持：
- 常规/高速运动/地形 三种官方运行模式（SwitchGait 1011 + SpeedLevel 1015）
- 高级微调（SwitchGait 0/1/2、SpeedLevel -1/0/1、ContinuousGait 1019）
- 快捷姿态（BalanceStand 1002、StandUp 1004、StandDown 1005、RecoveryStand 1006）
- 运控服务查询与切换（MotionSwitcher CheckMode 1001 / SelectMode 1002）
- 经硬限幅、换向归零、斜坡滤波、非站立保护模式拦截与 0.45s 看门狗校验后发布 Move(1008) / StopMove(1003)

同步订阅 /api/sport/response 与 /api/motion_switcher/response 回传真实状态码（不盲发不造假）。
任何异常、超时、EOF（SSH 断连）、急停或退出均会连发 StopMove(1003) 保护底盘。
"""
import json
import math
import queue
import signal
import sys
import threading
import time

# Unitree Go2 / Go2-W 官方 Sport API ID（已与机载 /usr/local/include/unitree/robot/go2/sport/sport_api.hpp 核对）
API_DAMP = 1001
API_BALANCE_STAND = 1002
API_STOP_MOVE = 1003
API_STAND_UP = 1004
API_STAND_DOWN = 1005
API_RECOVERY_STAND = 1006
API_MOVE = 1008
API_SWITCH_GAIT = 1011
API_SPEED_LEVEL = 1015
API_CONTINUOUS_GAIT = 1019
API_GET_SPEED_LEVEL = 1026

# MotionSwitcher API ID
MS_CHECK_MODE = 1001
MS_SELECT_MODE = 1002

# 运行模式速度硬限幅与官方步态/速度档映射
RUN_MODE_PROFILES = {
    "normal": {
        "label": "常规模式",
        "gait": 0,
        "speed_level": 0,
        "min_vx": -0.50,
        "max_vx": 0.60,
        "max_vy": 0.30,
        "max_wz": 0.80,
    },
    "high_speed": {
        "label": "高速运动模式",
        "gait": 1,
        "speed_level": 1,
        "min_vx": -0.60,
        "max_vx": 0.85,
        "max_vy": 0.30,
        "max_wz": 0.90,
    },
    "terrain": {
        "label": "地形模式",
        "gait": 2,
        "speed_level": 0,
        "min_vx": -0.30,
        "max_vx": 0.40,
        "max_vy": 0.25,
        "max_wz": 0.65,
    },
}

# 向后兼容旧常量
MIN_VX = -0.50
MAX_VX = 0.60
MAX_VY = 0.30
MAX_WZ = 0.80
MAX_AX = 0.80
MAX_AY = 0.50
MAX_AWZ = 1.40
WATCHDOG_S = 0.45
DEADBAND = 0.015
WHEEL_GAIT = 1
ALLOWED_GAITS = frozenset({0, 1, 2})
ALLOWED_SPEED_LEVELS = frozenset({-1, 0, 1})
ALLOWED_POSTURES = {
    "balance_stand": API_BALANCE_STAND,
    "stand_up": API_STAND_UP,
    "stand_down": API_STAND_DOWN,
    "recovery_stand": API_RECOVERY_STAND,
}
POSTURE_LABELS = {
    "balance_stand": "平衡站立(1002)",
    "stand_up": "站立(1004)",
    "stand_down": "趴下(1005)",
    "recovery_stand": "恢复站立(1006)",
}
ALLOWED_MOTION_SWITCH = frozenset({"check", "ai-w", "normal"})
# 宇树 Go2/Go2-W 非站立保护模式：StandDown=5、Damp=7、倒地保护=8
NON_STANDING_MODES = frozenset({5, 7, 8})
# 部分 Go2-W 固件中返回 3203 表示当前模式未实现该子 API
UNSUPPORTED_API_CODES = frozenset({3203})
# Go2-W ai-w 固件在部分步态下会对 SpeedLevel(1015) 返回 -1 或 3203，允许由手控软件限速接管
SPEED_LEVEL_SOFT_CODES = frozenset({-1, 3203})


def evaluate_run_mode_result(
    rec_g: bool, code_g, rec_l: bool, code_l, gait_val: int, lv_val: int
):
    """评估运行模式切换（SwitchGait 1011 + SpeedLevel 1015）是否生效及回执文案。

    返回 (ok, g_ok, l_exact_ok, detail)。
    """
    g_ok = bool(rec_g and code_g == 0)
    l_exact_ok = bool(rec_l and code_l == 0)
    l_soft_ok = bool(rec_l and (code_l == 0 or code_l in SPEED_LEVEL_SOFT_CODES))
    ok = g_ok and l_soft_ok

    if not rec_g:
        g_txt = "无回执(超时)"
    elif code_g == 0:
        g_txt = "OK"
    elif code_g in UNSUPPORTED_API_CODES:
        g_txt = f"固件未实现({code_g})"
    elif code_g == -1:
        g_txt = "当前步态/固件不支持(-1)"
    else:
        g_txt = f"错误码({code_g})"

    if not rec_l:
        l_txt = "无回执(超时)"
    elif code_l == 0:
        l_txt = "OK"
    elif code_l in SPEED_LEVEL_SOFT_CODES:
        l_txt = f"当前步态/固件限制({code_l}，已由软件限速接管)"
    else:
        l_txt = f"错误码({code_l})"

    detail = f"SwitchGait(1011,{gait_val})={g_txt} · SpeedLevel(1015,{lv_val})={l_txt}"
    return ok, g_ok, l_exact_ok, detail


def clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


def _is_finite_num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def get_mode_profile(run_mode: str = "normal") -> dict:
    return RUN_MODE_PROFILES.get(run_mode, RUN_MODE_PROFILES["normal"])


def build_run_mode_calls(run_mode: str):
    """生成切换运行模式对应的官方 API 调用序列。"""
    if run_mode not in RUN_MODE_PROFILES:
        raise ValueError(f"不支持的运行模式: {run_mode}")
    prof = RUN_MODE_PROFILES[run_mode]
    return [
        ("sport", API_SWITCH_GAIT, {"data": int(prof["gait"])}),
        ("sport", API_SPEED_LEVEL, {"data": int(prof["speed_level"])}),
    ]


def build_advanced_calls(params: dict):
    """校验并构建高级控制指令列表；返回 [(bus, api_id, payload, label, is_readonly), ...]。"""
    if not isinstance(params, dict) or not params:
        raise ValueError("高级指令参数为空")
    calls = []
    if "gait" in params and params["gait"] is not None:
        g = params["gait"]
        if not isinstance(g, int) or isinstance(g, bool) or g not in ALLOWED_GAITS:
            raise ValueError(f"不支持的步态值: {g}")
        calls.append(("sport", API_SWITCH_GAIT, {"data": g}, f"SwitchGait(1011,{g})", False))
    if "speed_level" in params and params["speed_level"] is not None:
        lv = params["speed_level"]
        if not isinstance(lv, int) or isinstance(lv, bool) or lv not in ALLOWED_SPEED_LEVELS:
            raise ValueError(f"不支持的速度档: {lv}")
        calls.append(("sport", API_SPEED_LEVEL, {"data": lv}, f"SpeedLevel(1015,{lv})", False))
    if "continuous_gait" in params and params["continuous_gait"] is not None:
        cg = params["continuous_gait"]
        if not isinstance(cg, bool):
            raise ValueError("continuous_gait 必须是布尔值")
        calls.append(("sport", API_CONTINUOUS_GAIT, {"data": cg}, f"ContinuousGait(1019,{cg})", False))
    if "posture" in params and params["posture"] is not None:
        pos = str(params["posture"])
        if pos not in ALLOWED_POSTURES:
            raise ValueError(f"不支持的姿态动作: {pos}")
        calls.append(("sport", ALLOWED_POSTURES[pos], {}, POSTURE_LABELS[pos], False))
    if "motion_switcher" in params and params["motion_switcher"] is not None:
        ms = str(params["motion_switcher"])
        if ms not in ALLOWED_MOTION_SWITCH:
            raise ValueError(f"不支持的 MotionSwitcher 指令: {ms}")
        if ms == "check":
            calls.append(("motion_switcher", MS_CHECK_MODE, {}, "CheckMode(1001)", True))
        else:
            calls.append(("motion_switcher", MS_SELECT_MODE, {"name": ms}, f"SelectMode(1002,{ms})", False))
    if not calls:
        raise ValueError("未提供有效的高级控制字段")
    return calls


def clamp_teleop_cmd(vx, vy, wz, run_mode: str = "normal"):
    """校验并按当前运行模式硬上限截断手控速度指令；含非法数值返回 None。"""
    if not all(_is_finite_num(x) for x in (vx, vy, wz)):
        return None
    prof = get_mode_profile(run_mode)
    tx = clamp(float(vx), prof["min_vx"], prof["max_vx"])
    ty = clamp(float(vy), -prof["max_vy"], prof["max_vy"])
    tz = clamp(float(wz), -prof["max_wz"], prof["max_wz"])
    if abs(tx) < DEADBAND:
        tx = 0.0
    if abs(ty) < DEADBAND:
        ty = 0.0
    if abs(tz) < DEADBAND:
        tz = 0.0
    return (round(tx, 4), round(ty, 4), round(tz, 4))


def _ramp_axis(target: float, prev: float, max_acc: float, dt: float) -> float:
    if target == 0.0:
        return 0.0
    if target * prev < 0.0:
        return 0.0
    step = min(0.15, max(0.0, float(dt)))
    mag = min(abs(target), abs(prev) + max_acc * step)
    return math.copysign(mag, target)


def shape_teleop_cmd(vx: float, vy: float, wz: float, dt: float, prev_cmd=(0.0, 0.0, 0.0), run_mode: str = "normal"):
    """对目标速度施加换向归零与斜坡加速度限制。"""
    clamped = clamp_teleop_cmd(vx, vy, wz, run_mode=run_mode)
    if clamped is None:
        return None
    px, py, pz = prev_cmd
    sx = _ramp_axis(clamped[0], px, MAX_AX, dt)
    sy = _ramp_axis(clamped[1], py, MAX_AY, dt)
    sz = _ramp_axis(clamped[2], pz, MAX_AWZ, dt)
    return (round(sx, 4), round(sy, 4), round(sz, 4))


def evaluate_teleop_gate(
    cmd,
    now: float,
    estop_latched: bool = False,
    sport_mode=None,
    prev_cmd=(0.0, 0.0, 0.0),
    dt: float = 0.05,
    run_mode: str = "normal",
):
    """纯函数安全闸门。返回 (allow_move, vx, vy, wz, reason)。"""
    if estop_latched:
        return False, 0.0, 0.0, 0.0, "急停锁定（已禁止底盘输出）"
    if sport_mode in NON_STANDING_MODES:
        return False, 0.0, 0.0, 0.0, f"机身未站立（mode={sport_mode}，已禁止输出）"
    if not isinstance(cmd, dict) or cmd.get("stop") is True:
        return False, 0.0, 0.0, 0.0, "待机（零输出）"
    ts = cmd.get("ts")
    if not _is_finite_num(ts):
        return False, 0.0, 0.0, 0.0, "无有效指令时间戳"
    age = float(now) - float(ts)
    if age < -0.1 or age > WATCHDOG_S:
        return False, 0.0, 0.0, 0.0, f"手控心跳超时（{age:.2f}s > {WATCHDOG_S:.2f}s）"
    shaped = shape_teleop_cmd(
        cmd.get("vx", 0.0),
        cmd.get("vy", 0.0),
        cmd.get("wz", 0.0),
        dt,
        prev_cmd,
        run_mode=run_mode,
    )
    if shaped is None:
        return False, 0.0, 0.0, 0.0, "速度指令含无效数值"
    vx, vy, wz = shaped
    if vx == 0.0 and vy == 0.0 and wz == 0.0:
        return True, 0.0, 0.0, 0.0, "待机（零输出）"
    return True, vx, vy, wz, "受控手控中"


def _emit(payload: dict):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main():
    import rclpy
    from rclpy.qos import HistoryPolicy, QoSProfile, ReliabilityPolicy, qos_profile_sensor_data
    from std_msgs.msg import Bool
    from unitree_api.msg import Request, Response

    rclpy.init()
    node = rclpy.create_node("go2w_lb_teleop", enable_rosout=False, start_parameter_services=False)
    qos = QoSProfile(depth=10, history=HistoryPolicy.KEEP_LAST, reliability=ReliabilityPolicy.RELIABLE)
    req_pub = node.create_publisher(Request, "/api/sport/request", qos)
    ms_pub = node.create_publisher(Request, "/api/motion_switcher/request", qos)
    # 启动时同进程瞬发暂停自主导航（替代外部 ros2 topic pub --once，省去 ~8s 无线阻塞）
    nav_start_pub = node.create_publisher(Bool, "/start_navigation", qos)
    nav_stop_pub = node.create_publisher(Bool, "/stop_navigation", qos)
    try:
        m_start = Bool()
        m_start.data = False
        m_stop = Bool()
        m_stop.data = True
        nav_start_pub.publish(m_start)
        nav_stop_pub.publish(m_stop)
    except Exception:
        pass

    shared = {
        "cmd": {"stop": True, "ts": 0.0},
        "gait": WHEEL_GAIT,
        "run_mode": "normal",
        "speed_level": 0,
        "continuous_gait": False,
        "quit": False,
        "estop": False,
        "sport_mode": None,
        "gait_type": None,
        "sport_ts": -100.0,
        "motion_form": "",
        "motion_name": "",
        "last_result": None,
    }
    lock = threading.Lock()
    action_q = queue.Queue(maxsize=16)
    pending_sport = {}
    pending_ms = {}
    next_id_lock = threading.Lock()
    next_id = {"val": time.monotonic_ns()}

    def alloc_id() -> int:
        with next_id_lock:
            next_id["val"] += 1
            return next_id["val"]

    def on_estop(msg):
        with lock:
            shared["estop"] = bool(msg.data)

    def on_sport_resp(msg):
        rid = int(msg.header.identity.id)
        pending_sport[rid] = (int(msg.header.status.code), str(msg.data or ""))

    def on_ms_resp(msg):
        rid = int(msg.header.identity.id)
        code = int(msg.header.status.code)
        data = str(msg.data or "")
        pending_ms[rid] = (code, data)
        if code == 0 and data:
            try:
                parsed = json.loads(data)
                if isinstance(parsed, dict):
                    with lock:
                        if "form" in parsed and parsed["form"] is not None:
                            shared["motion_form"] = str(parsed["form"])
                        if "name" in parsed and parsed["name"] is not None:
                            shared["motion_name"] = str(parsed["name"])
            except ValueError:
                pass

    node.create_subscription(Bool, "/go2w_nav/estop", on_estop, qos)
    node.create_subscription(Response, "/api/sport/response", on_sport_resp, qos)
    node.create_subscription(Response, "/api/motion_switcher/response", on_ms_resp, qos)

    try:
        from unitree_go.msg import SportModeState

        def on_sport(msg):
            with lock:
                shared["sport_mode"] = int(msg.mode)
                gt = getattr(msg, "gait_type", None)
                shared["gait_type"] = int(gt) if gt is not None else None
                shared["sport_ts"] = time.monotonic()

        node.create_subscription(SportModeState, "/lf/sportmodestate", on_sport, qos_profile_sensor_data)
    except Exception:
        pass

    def send_stop_move():
        req = Request()
        req.header.identity.id = alloc_id()
        req.header.identity.api_id = API_STOP_MOVE
        req.header.policy.priority = 0
        req.header.policy.noreply = False
        req_pub.publish(req)

    def send_switch_gait(gait: int):
        req = Request()
        req.header.identity.id = alloc_id()
        req.header.identity.api_id = API_SWITCH_GAIT
        req.header.policy.priority = 0
        req.header.policy.noreply = False
        req.parameter = json.dumps({"data": int(gait)}, allow_nan=False)
        req_pub.publish(req)

    def send_move(vx: float, vy: float, wz: float):
        req = Request()
        req.header.identity.id = alloc_id()
        req.header.identity.api_id = API_MOVE
        req.header.policy.priority = 0
        req.header.policy.noreply = True
        req.parameter = json.dumps(
            {"x": round(vx, 4), "y": round(vy, 4), "z": round(wz, 4)}, allow_nan=False
        )
        req_pub.publish(req)

    def call_api_sync(bus: str, api_id: int, param_dict: dict, timeout_s: float = 0.9):
        rid = alloc_id()
        req = Request()
        req.header.identity.id = rid
        req.header.identity.api_id = int(api_id)
        req.header.policy.priority = 0
        req.header.policy.noreply = False
        req.parameter = json.dumps(param_dict, allow_nan=False) if param_dict else "{}"
        store = pending_ms if bus == "motion_switcher" else pending_sport
        pub = ms_pub if bus == "motion_switcher" else req_pub
        store.pop(rid, None)
        pub.publish(req)
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            rclpy.spin_once(node, timeout_sec=0.04)
            if rid in store:
                code, data = store.pop(rid)
                return True, code, data
        return False, None, ""

    def fmt_code(received: bool, code, extra: str = "") -> str:
        if not received:
            return "无回执(超时)"
        if code == 0:
            return f"OK{extra}"
        if code in UNSUPPORTED_API_CODES:
            return f"固件未实现({code})"
        if code == -1:
            return "当前步态/固件不支持(-1)"
        return f"错误码({code})"

    def stdin_loop():
        try:
            for line in sys.stdin:
                s = line.strip()
                if not s:
                    continue
                try:
                    data = json.loads(s)
                except ValueError:
                    continue
                if not isinstance(data, dict):
                    continue
                now = time.monotonic()
                with lock:
                    if data.get("quit") is True:
                        shared["quit"] = True
                        shared["cmd"] = {"stop": True, "ts": now}
                        return
                    if "run_mode" in data:
                        rm = str(data["run_mode"])
                        if rm in RUN_MODE_PROFILES:
                            shared["cmd"] = {"stop": True, "ts": now}
                            try:
                                action_q.put_nowait(("run_mode", rm))
                            except queue.Full:
                                pass
                        continue
                    if "advanced" in data and isinstance(data["advanced"], dict):
                        try:
                            action_q.put_nowait(("advanced", data["advanced"]))
                        except queue.Full:
                            pass
                        continue
                    g = data.get("gait")
                    if isinstance(g, int) and not isinstance(g, bool) and g in ALLOWED_GAITS:
                        shared["gait"] = g
                    if data.get("stop") is True:
                        shared["cmd"] = {"stop": True, "ts": now}
                    elif "vx" in data or "vy" in data or "wz" in data:
                        shared["cmd"] = {
                            "vx": data.get("vx", 0.0),
                            "vy": data.get("vy", 0.0),
                            "wz": data.get("wz", 0.0),
                            "stop": False,
                            "ts": now,
                        }
        finally:
            with lock:
                shared["quit"] = True
                shared["cmd"] = {"stop": True, "ts": time.monotonic()}

    def emit_snapshot(moving: bool, prev_cmd, reason: str, armed: bool = True):
        with lock:
            payload = {
                "ok": True,
                "armed": armed,
                "moving": moving,
                "vx": round(prev_cmd[0], 4),
                "vy": round(prev_cmd[1], 4),
                "wz": round(prev_cmd[2], 4),
                "gait": shared["gait"],
                "runMode": shared["run_mode"],
                "speedLevel": shared["speed_level"],
                "continuousGait": shared["continuous_gait"],
                "gaitType": shared["gait_type"],
                "sportMode": shared["sport_mode"],
                "motionForm": shared["motion_form"],
                "motionName": shared["motion_name"],
                "estop": shared["estop"],
                "lastResult": shared["last_result"],
                "reason": reason,
            }
        _emit(payload)

    def handle_action(kind: str, payload):
        with lock:
            estop = shared["estop"]
        if kind == "run_mode":
            rm = str(payload)
            if estop:
                with lock:
                    shared["last_result"] = {
                        "ok": False,
                        "label": RUN_MODE_PROFILES[rm]["label"],
                        "detail": "急停锁定中，已拒绝切换运行模式",
                        "ts": time.time(),
                    }
                return
            for _ in range(2):
                send_stop_move()
                time.sleep(0.02)
            calls = build_run_mode_calls(rm)
            gait_val = calls[0][2]["data"]
            lv_val = calls[1][2]["data"]
            rec_g, code_g, _ = call_api_sync("sport", API_SWITCH_GAIT, calls[0][2], 0.9)
            if rec_g and code_g == 0:
                # 留出机载状态机完成步态切换的短暂窗口，避免紧跟的 SpeedLevel(1015) 被拒
                settle_end = time.monotonic() + 0.16
                while time.monotonic() < settle_end:
                    rclpy.spin_once(node, timeout_sec=0.04)
            rec_l, code_l, _ = call_api_sync("sport", API_SPEED_LEVEL, calls[1][2], 0.9)
            ok, g_ok, l_exact_ok, detail = evaluate_run_mode_result(
                rec_g, code_g, rec_l, code_l, gait_val, lv_val
            )
            # 切换后略微 spin 一次刷新 /lf/sportmodestate 的 gait_type
            rclpy.spin_once(node, timeout_sec=0.06)
            with lock:
                if g_ok:
                    shared["gait"] = gait_val
                    shared["run_mode"] = rm
                if l_exact_ok:
                    shared["speed_level"] = lv_val
                shared["last_result"] = {
                    "ok": ok,
                    "label": RUN_MODE_PROFILES[rm]["label"],
                    "detail": detail,
                    "ts": time.time(),
                }
            return

        if kind == "advanced":
            try:
                calls = build_advanced_calls(payload)
            except ValueError as exc:
                with lock:
                    shared["last_result"] = {
                        "ok": False,
                        "label": "高级指令",
                        "detail": str(exc),
                        "ts": time.time(),
                    }
                return
            has_write = any(not c[4] for c in calls)
            if has_write and estop:
                with lock:
                    shared["last_result"] = {
                        "ok": False,
                        "label": "高级指令",
                        "detail": "急停锁定中，已拒绝下发动作指令",
                        "ts": time.time(),
                    }
                return
            if has_write:
                for _ in range(2):
                    send_stop_move()
                    time.sleep(0.02)
            parts = []
            all_ok = True
            for bus, api_id, param, label, _ro in calls:
                rec, code, data = call_api_sync(bus, api_id, param, 1.0)
                extra = ""
                if bus == "motion_switcher" and api_id == MS_CHECK_MODE and rec and code == 0 and data:
                    try:
                        parsed = json.loads(data)
                        extra = f"({parsed.get('name', '')}, form={parsed.get('form', '')})"
                    except ValueError:
                        pass
                if not (rec and (code == 0 or (api_id == API_SPEED_LEVEL and code in UNSUPPORTED_API_CODES))):
                    all_ok = False
                parts.append(f"{label}={fmt_code(rec, code, extra)}")
                with lock:
                    if rec and code == 0:
                        if api_id == API_SWITCH_GAIT:
                            shared["gait"] = int(param["data"])
                        elif api_id == API_SPEED_LEVEL:
                            shared["speed_level"] = int(param["data"])
                        elif api_id == API_CONTINUOUS_GAIT:
                            shared["continuous_gait"] = bool(param["data"])
            with lock:
                shared["last_result"] = {
                    "ok": all_ok,
                    "label": calls[0][3] if len(calls) == 1 else "高级指令",
                    "detail": " · ".join(parts),
                    "ts": time.time(),
                }

    def on_sig(_sig, _frame):
        with lock:
            shared["quit"] = True

    signal.signal(signal.SIGINT, on_sig)
    signal.signal(signal.SIGTERM, on_sig)

    th = threading.Thread(target=stdin_loop, daemon=True)
    th.start()

    # 启动时只读查询一次 MotionSwitcher 模式（form/name），不改变底盘状态
    rec_ms, code_ms, _ = call_api_sync("motion_switcher", MS_CHECK_MODE, {}, 0.9)
    with lock:
        if rec_ms and code_ms == 0:
            shared["last_result"] = {
                "ok": True,
                "label": "初始化查询",
                "detail": f"CheckMode={shared['motion_name'] or '未知'} (form={shared['motion_form'] or '?'})",
                "ts": time.time(),
            }

    moving = False
    gait_ready = False
    gait_ticks = 0
    last_gait = WHEEL_GAIT
    prev_cmd = (0.0, 0.0, 0.0)
    last_tick = time.monotonic()
    last_report = 0.0
    last_state_key = None

    emit_snapshot(False, (0.0, 0.0, 0.0), "手控守护进程已就绪", armed=True)

    try:
        while rclpy.ok():
            rclpy.spin_once(node, timeout_sec=0.05)
            now = time.monotonic()
            dt = now - last_tick
            last_tick = now

            # 优先处理运行模式 / 高级指令队列
            processed_action = False
            while not action_q.empty():
                kind, payload = action_q.get_nowait()
                if moving:
                    for _ in range(3):
                        send_stop_move()
                        time.sleep(0.02)
                    moving = False
                prev_cmd = (0.0, 0.0, 0.0)
                gait_ready = False
                gait_ticks = 0
                handle_action(kind, payload)
                processed_action = True

            with lock:
                if shared["quit"]:
                    break
                cmd = dict(shared["cmd"])
                gait = shared["gait"]
                run_mode = shared["run_mode"]
                estop = shared["estop"]
                sport_mode = shared["sport_mode"] if (now - shared["sport_ts"]) < 2.0 else None
                gait_type = shared["gait_type"] if (now - shared["sport_ts"]) < 2.0 else None
                res_ts = shared["last_result"]["ts"] if shared["last_result"] else None

            allow, vx, vy, wz, reason = evaluate_teleop_gate(
                cmd,
                now,
                estop_latched=estop,
                sport_mode=sport_mode,
                prev_cmd=prev_cmd,
                dt=dt,
                run_mode=run_mode,
            )

            if allow and (vx != 0.0 or vy != 0.0 or wz != 0.0):
                if not gait_ready or gait != last_gait or gait_ticks % 20 == 0:
                    send_switch_gait(gait)
                    gait_ready = True
                    last_gait = gait
                gait_ticks += 1
                send_move(vx, vy, wz)
                moving = True
                prev_cmd = (vx, vy, wz)
            else:
                if moving:
                    for _ in range(3):
                        send_stop_move()
                        time.sleep(0.02)
                    moving = False
                gait_ready = False
                gait_ticks = 0
                prev_cmd = (0.0, 0.0, 0.0)

            state_key = (moving, estop, sport_mode, gait_type, gait, run_mode, reason, res_ts)
            if processed_action or state_key != last_state_key or (now - last_report) >= 0.25:
                emit_snapshot(moving, prev_cmd, reason, armed=True)
                last_report = now
                last_state_key = state_key
    finally:
        if rclpy.ok():
            try:
                for _ in range(3):
                    send_stop_move()
                    time.sleep(0.02)
            except Exception:
                pass
        emit_snapshot(False, (0.0, 0.0, 0.0), "手控守护进程已退出（已发停车）", armed=False)
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
