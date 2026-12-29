"""Executed via SSH stdin on the Foxy host. Only subscribe to sensor, mapping & nav status topics."""
import base64
import json
import math
import os
from pathlib import Path
import sys
import threading
import time
import zlib

wireless = os.environ.get("GO2W_WIRELESS") == "1"
if wireless:
    try:
        uri = os.environ.get("CYCLONEDDS_URI", "")
        if uri == "file:///home/unitree/cyclonedds_ws/cyclonedds.xml":
            xml_path = Path(uri[7:])
            if xml_path.is_file():
                xml = xml_path.read_text(encoding="utf-8")
                if "<SocketReceiveBufferSize" not in xml and "<Internal>" in xml:
                    os.environ["CYCLONEDDS_URI"] = xml.replace(
                        "<Internal>", '<Internal><SocketReceiveBufferSize min="32MB"/>', 1
                    )
    except Exception as error:
        print("cyclonedds_tune", error, file=sys.stderr)

init_ppid = os.getppid()

import numpy as np
import cv2
cv2.setNumThreads(1)
import rclpy
from rclpy.qos import (
    DurabilityPolicy,
    HistoryPolicy,
    QoSProfile,
    ReliabilityPolicy,
    qos_profile_sensor_data,
)
from sensor_msgs.msg import Imu, PointCloud2, Image
from std_msgs.msg import String
from nav_msgs.msg import Odometry, Path as NavPath, OccupancyGrid
from geometry_msgs.msg import Twist
from unitree_go.msg import LowState, SportModeState

try:
    from visualization_msgs.msg import Marker
except Exception:
    Marker = None


def vec(v):
    return [float(v.x), float(v.y), float(v.z)]


def quat_to_yaw(q):
    return math.atan2(2.0 * (q.w * q.z + q.x * q.y), 1.0 - 2.0 * (q.y * q.y + q.z * q.z))


def parse_odom(m):
    p = m.pose.pose.position
    t = m.twist.twist
    vals = [p.x, p.y, p.z, quat_to_yaw(m.pose.pose.orientation), t.linear.x, t.linear.y, t.angular.z]
    if not all(math.isfinite(v) for v in vals):
        return None
    return {
        "x": round(vals[0], 4),
        "y": round(vals[1], 4),
        "z": round(vals[2], 4),
        "yaw": round(vals[3], 4),
        "vx": round(vals[4], 4),
        "vy": round(vals[5], 4),
        "wz": round(vals[6], 4),
        "t": round(time.time(), 3),
    }


def make_empty_counts():
    return {
        "frames": 0,
        "xtCount": 0,
        "colorCount": 0,
        "depthCount": 0,
        "dogImuCount": 0,
        "wheelOdomCount": 0,
        "ekfOdomCount": 0,
        "regCount": 0,
        "octoCount": 0,
        "pathCount": 0,
        "cmdVelCount": 0,
    }


# 共享状态：ROS 回调只做 O(1) 引用保存与计数累加，绝不做编解码或阻塞 IO
data_lock = threading.Lock()
stop_event = threading.Event()
MAX_IMU_BUF = 120

buf_dog = []
buf_radar = []
buf_body = []
buf_gemini = []
buf_counts = make_empty_counts()
buf_telemetry = None
buf_temps = None
buf_sport = None
buf_wheel_odom = None
buf_ekf_odom = None
buf_cmd_vel = None
buf_bridge_status = None
buf_latest_cloud = None
buf_incoming = {}
buf_latest_reg = None
buf_last_reg_mono = -10.0
buf_latest_octo = None
buf_last_octo_mono = -10.0
buf_latest_proj = None
buf_last_proj_mono = -10.0
buf_latest_path = None
last_fastlio_mono = -10.0
last_robot_z = 0.0


def _append_capped(lst, item):
    lst.append(item)
    if len(lst) > MAX_IMU_BUF:
        del lst[:-MAX_IMU_BUF]


def low(m):
    global buf_telemetry, buf_temps
    imu = m.imu_state
    temps = [int(x.temperature) for x in m.motor_state[:16]]
    sample = [time.time(), *map(float, imu.gyroscope), *map(float, imu.accelerometer)]
    telemetry = dict(
        zip(("roll", "pitch", "yaw"), map(math.degrees, imu.rpy)),
        battery=int(m.bms_state.soc),
        joint=max(temps[:12]),
        wheel=max(temps[12:]),
    )
    with data_lock:
        _append_capped(buf_body, sample)
        buf_telemetry = telemetry
        buf_temps = temps


def radar(m):
    stamp = m.header.stamp
    sample = [stamp.sec + stamp.nanosec / 1e9, *vec(m.angular_velocity), *vec(m.linear_acceleration)]
    with data_lock:
        _append_capped(buf_radar, sample)


def dog_imu(m):
    stamp = m.header.stamp
    sample = [stamp.sec + stamp.nanosec / 1e9, *vec(m.angular_velocity), *vec(m.linear_acceleration)]
    with data_lock:
        _append_capped(buf_dog, sample)
        buf_counts["dogImuCount"] += 1


def gemini_imu(m):
    stamp = m.header.stamp
    sample = [stamp.sec + stamp.nanosec / 1e9, *vec(m.angular_velocity), *vec(m.linear_acceleration)]
    with data_lock:
        _append_capped(buf_gemini, sample)


def sport(m):
    val = {"mode": int(m.mode), "velocity": list(map(float, m.velocity)), "yawSpeed": float(m.yaw_speed)}
    with data_lock:
        global buf_sport
        buf_sport = val


def cloud(m):
    with data_lock:
        global buf_latest_cloud
        buf_latest_cloud = m
        buf_counts["frames"] += 1


def receive(key, msg):
    with data_lock:
        buf_incoming[key] = msg
        buf_counts[key + "Count"] += 1


def on_wheel_odom(m):
    o = parse_odom(m)
    if o is not None:
        with data_lock:
            global buf_wheel_odom
            buf_wheel_odom = o
            buf_counts["wheelOdomCount"] += 1


def on_ekf_odom(m):
    # EKF /odometry/filtered 静止时易积分漂移，仅在 FAST-LIO2 /Odometry 断流 > 2.0s 时回退使用
    o = parse_odom(m)
    now = time.monotonic()
    with data_lock:
        global last_robot_z, buf_ekf_odom
        buf_counts["ekfOdomCount"] += 1
        if o is not None and now - last_fastlio_mono > 2.0:
            last_robot_z = o["z"]
            buf_ekf_odom = o


def on_fastlio_odom(m):
    # 主定位源：FAST-LIO2 /Odometry（有激光几何约束，静止稳定不漂移）
    o = parse_odom(m)
    if o is not None:
        with data_lock:
            global last_fastlio_mono, last_robot_z, buf_ekf_odom
            last_fastlio_mono = time.monotonic()
            last_robot_z = o["z"]
            buf_ekf_odom = o
            buf_counts["ekfOdomCount"] += 1


def on_reg_cloud(m):
    now = time.monotonic()
    with data_lock:
        global buf_latest_reg, buf_last_reg_mono
        buf_latest_reg = m
        buf_last_reg_mono = now
        buf_counts["regCount"] += 1


def on_octomap_marker(m):
    now = time.monotonic()
    with data_lock:
        global buf_latest_octo, buf_last_octo_mono
        buf_latest_octo = m
        buf_last_octo_mono = now
        buf_counts["octoCount"] += 1


def on_projected_map(m):
    now = time.monotonic()
    with data_lock:
        global buf_latest_proj, buf_last_proj_mono
        buf_latest_proj = m
        buf_last_proj_mono = now


def on_planned_path(m):
    with data_lock:
        global buf_latest_path
        buf_latest_path = m
        buf_counts["pathCount"] += 1


def on_cmd_vel(m):
    vx, vy, wz = float(m.linear.x), float(m.linear.y), float(m.angular.z)
    if all(math.isfinite(v) for v in (vx, vy, wz)):
        val = {"vx": round(vx, 3), "vy": round(vy, 3), "wz": round(wz, 3), "t": round(time.time(), 3)}
        with data_lock:
            global buf_cmd_vel
            buf_cmd_vel = val
            buf_counts["cmdVelCount"] += 1


def on_bridge_status(m):
    val = str(m.data)[:240]
    with data_lock:
        global buf_bridge_status
        buf_bridge_status = val


def encode_octomap_marker(m):
    pts = m.points
    if not pts:
        return None
    arr = np.fromiter((c for p in pts for c in (p.x, p.y, p.z)), dtype="<f4", count=len(pts) * 3)
    arr = arr.reshape(-1, 3)
    if len(arr) > 45000:
        step = int(math.ceil(len(arr) / 45000.0))
        arr = arr[::step]
    return arr


def encode_projected_map(m):
    w = int(m.info.width)
    h = int(m.info.height)
    res = float(m.info.resolution)
    if w <= 0 or h <= 0 or w * h > 250000 or not math.isfinite(res) or res <= 0:
        return None
    raw = np.asarray(m.data, dtype=np.int8).tobytes()
    return {
        "w": w,
        "h": h,
        "res": round(res, 4),
        "ox": round(float(m.info.origin.position.x), 4),
        "oy": round(float(m.info.origin.position.y), 4),
        "data": base64.b64encode(zlib.compress(raw, level=4)).decode("ascii"),
        "source": "projected_map",
    }


def encode_planned_path(m):
    poses = m.poses
    if not poses:
        return []
    step = max(1, int(math.ceil(len(poses) / 400.0)))
    pts = []
    for ps in poses[::step]:
        p = ps.pose.position
        if math.isfinite(p.x) and math.isfinite(p.y):
            pts.append([round(float(p.x), 3), round(float(p.y), 3)])
    last = poses[-1].pose.position
    if pts and math.isfinite(last.x) and math.isfinite(last.y):
        end = [round(float(last.x), 3), round(float(last.y), 3)]
        if pts[-1] != end:
            pts.append(end)
    return pts


def preview(m):
    if m.encoding in ("rgb8", "bgr8"):
        rgb = np.ndarray((m.height, m.width, 3), np.uint8, m.data, strides=(m.step, 3, 1))
        size = (480, 270) if wireless else (640, 360)
        out = cv2.resize(rgb, size, interpolation=cv2.INTER_AREA)
        if m.encoding == "rgb8":
            out = cv2.cvtColor(out, cv2.COLOR_RGB2BGR)
    elif m.encoding in ("16UC1", "mono16"):
        depth = np.ndarray(
            (m.height, m.width),
            ">u2" if m.is_bigendian else "<u2",
            m.data,
            strides=(m.step, 2),
        )[::2, ::2]
        colors = cv2.convertScaleAbs(depth.astype(np.uint16, copy=False), alpha=255 / 6000)
        out = cv2.applyColorMap(255 - colors, cv2.COLORMAP_JET)
        out[depth == 0] = 0
    else:
        raise ValueError("unexpected image format")
    quality = 72 if wireless else 78
    ok, jpg = cv2.imencode(".jpg", out, [cv2.IMWRITE_JPEG_QUALITY, quality])
    if not ok:
        raise ValueError("jpeg error")
    return base64.b64encode(jpg).decode("ascii")


def decode_xyz(m):
    fields = {f.name: f for f in m.fields}
    if any(fields[k].datatype != 7 for k in "xyz"):
        raise ValueError("expected XYZ float32")
    points = np.stack(
        [
            np.ndarray(
                (m.height, m.width),
                dtype=">f4" if m.is_bigendian else "<f4",
                buffer=m.data,
                offset=fields[k].offset,
                strides=(m.row_step, m.point_step),
            )
            for k in "xyz"
        ],
        axis=-1,
    )
    points = points.reshape(-1, 3)
    points = points[np.isfinite(points).all(axis=1) & (points != 0).any(axis=1)]
    return points


def encode(m, max_points=0):
    points = decode_xyz(m)
    if max_points > 0 and len(points) > max_points:
        step = int(math.ceil(len(points) / float(max_points)))
        points = points[::step]
    return base64.b64encode(points.astype("<f4", copy=False).tobytes()).decode("ascii")


def project_points_to_grid(pts, robot_z=0.0, res=0.20, source="octomap_proj"):
    """从 3D 点云/OctoMap 体素实时投影生成 2D 占据栅格地图。"""
    if pts is None or len(pts) == 0:
        return None
    valid = pts[np.isfinite(pts).all(axis=1)]
    if len(valid) == 0:
        return None
    mask = (
        (np.abs(valid[:, 0]) < 60.0)
        & (np.abs(valid[:, 1]) < 60.0)
        & (valid[:, 2] > robot_z - 0.8)
        & (valid[:, 2] < robot_z + 2.2)
    )
    valid = valid[mask]
    if len(valid) == 0:
        return None
    min_x = float(np.floor((valid[:, 0].min() - 1.0) / res) * res)
    min_y = float(np.floor((valid[:, 1].min() - 1.0) / res) * res)
    max_x = float(np.ceil((valid[:, 0].max() + 1.0) / res) * res)
    max_y = float(np.ceil((valid[:, 1].max() + 1.0) / res) * res)
    w = int(round((max_x - min_x) / res))
    h = int(round((max_y - min_y) / res))
    if w <= 0 or h <= 0:
        return None
    while w * h > 160000:
        res *= 1.5
        w = int(math.ceil((max_x - min_x) / res))
        h = int(math.ceil((max_y - min_y) / res))
    grid = np.full((h, w), -1, dtype=np.int8)
    ix = np.clip(((valid[:, 0] - min_x) / res).astype(np.int32), 0, w - 1)
    iy = np.clip(((valid[:, 1] - min_y) / res).astype(np.int32), 0, h - 1)
    dz = valid[:, 2] - robot_z
    free_mask = dz <= -0.10
    occ_mask = (dz > -0.10) & (dz < 1.80)
    grid[iy[free_mask], ix[free_mask]] = 0
    grid[iy[occ_mask], ix[occ_mask]] = 100
    return {
        "w": w,
        "h": h,
        "res": round(res, 4),
        "ox": round(min_x, 4),
        "oy": round(min_y, 4),
        "data": base64.b64encode(zlib.compress(grid.tobytes(), level=4)).decode("ascii"),
        "source": source,
    }


def update_voxel_map(voxel_arr, pts):
    """Numpy 矢量化体素去重（上限 45000 点），避免逐点 Python 循环。"""
    if pts is None or len(pts) == 0:
        return voxel_arr, False
    mask = (np.abs(pts[:, 0]) <= 80.0) & (np.abs(pts[:, 1]) <= 80.0) & (pts[:, 2] >= -1.5) & (pts[:, 2] <= 3.5)
    pts = pts[mask]
    if len(pts) == 0:
        return voxel_arr, False
    if len(pts) > 6000:
        pts = pts[::int(math.ceil(len(pts) / 6000.0))]
    prev_len = len(voxel_arr)
    joined = pts.astype(np.float32, copy=False) if prev_len == 0 else np.concatenate((voxel_arr, pts.astype(np.float32, copy=False)))
    keys = np.floor(joined * 5.0).astype(np.int32)
    _, idx = np.unique(keys.view("V12").ravel(), return_index=True)
    idx = np.sort(idx)[:45000]
    new_arr = joined[idx]
    return new_arr, len(new_arr) != prev_len


rclpy.init()
node = rclpy.create_node("go2w_mac_reader", enable_rosout=False, start_parameter_services=False)

latest_qos = QoSProfile(
    depth=1,
    history=HistoryPolicy.KEEP_LAST,
    reliability=ReliabilityPolicy.BEST_EFFORT,
)
latched_qos = QoSProfile(
    depth=1,
    history=HistoryPolicy.KEEP_LAST,
    reliability=ReliabilityPolicy.RELIABLE,
    durability=DurabilityPolicy.TRANSIENT_LOCAL,
)
reliable_qos = QoSProfile(
    depth=10,
    history=HistoryPolicy.KEEP_LAST,
    reliability=ReliabilityPolicy.RELIABLE,
)

# 轻量状态/里程计话题优先注册，大体积点云与图像放后并使用 BEST_EFFORT depth=1
OUTPUT_FIELDS = {
    "xt": ("xt", "xtCount"), "cloud": ("xyz", "frames"), "radar": ("radar",),
    "body": ("body","telemetry","temps"), "gemini": ("gemini",), "dogImu": ("dogImu","dogImuCount"),
    "sport": ("sport",), "color": ("color","colorCount"), "depth": ("depth","depthCount"),
    "wheelOdom": ("wheelOdom","wheelOdomCount"), "ekfOdom": ("ekfOdom","ekfOdomCount"),
    "plannedPath": ("plannedPath","pathCount"), "bridgeStatus": ("bridgeStatus",),
    "cmdVel": ("cmdVel","cmdVelCount"), "reg": ("reg","regCount"), "octomap": ("octoCount",),
    "map2d": ("map2d",)
}
disabled = set(json.loads(os.environ.get("GO2W_DISABLED", "[]")))

def subscribe(key, *args):
    if key not in disabled:
        return node.create_subscription(*args)

subscriptions = [
    subscribe("body", LowState, "/lf/lowstate", low, qos_profile_sensor_data),
    subscribe("sport", SportModeState, "/lf/sportmodestate", sport, qos_profile_sensor_data),
    subscribe("radar", Imu, "/utlidar/imu", radar, qos_profile_sensor_data),
    subscribe("wheelOdom", Odometry, "/go2w/odom", on_wheel_odom, qos_profile_sensor_data),
    subscribe("ekfOdom", Odometry, "/odometry/filtered", on_ekf_odom, latest_qos),
    subscribe("ekfOdom", Odometry, "/Odometry", on_fastlio_odom, qos_profile_sensor_data),
    subscribe("dogImu", Imu, "/dog_imu_raw", dog_imu, qos_profile_sensor_data),
    subscribe("gemini", Imu, "/camera/gyro_accel/sample", gemini_imu, qos_profile_sensor_data),
    subscribe("cmdVel", Twist, "/cmd_vel", on_cmd_vel, reliable_qos),
    subscribe("plannedPath", NavPath, "/planned_path", on_planned_path, reliable_qos),
    subscribe("bridgeStatus", String, "/go2w_nav/cmd_vel_bridge/status", on_bridge_status, reliable_qos),
    subscribe("map2d", OccupancyGrid, "/projected_map", on_projected_map, latched_qos),
    subscribe("xt", PointCloud2, "/unitree/slam_lidar/points", lambda m: receive("xt", m), latest_qos),
    subscribe("color", Image, "/camera/color/image_raw", lambda m: receive("color", m), latest_qos),
    subscribe("depth", Image, "/camera/depth/image_raw", lambda m: receive("depth", m), latest_qos),
    subscribe("cloud", PointCloud2, "/utlidar/cloud", cloud, latest_qos),
    subscribe("reg", PointCloud2, "/cloud_registered", on_reg_cloud, latest_qos),
]
if Marker is not None:
    subscriptions.append(
        subscribe("octomap", Marker, "/octomap_occupied_markers", on_octomap_marker, latched_qos)
    )


def spin_loop():
    while not stop_event.is_set() and rclpy.ok():
        try:
            rclpy.spin_once(node, timeout_sec=0.05)
        except Exception as error:
            if not stop_event.is_set():
                print("spin", error, file=sys.stderr)
            break


spin_thread = threading.Thread(target=spin_loop, daemon=True)
spin_thread.start()

loop_period = 0.15 if wireless else 0.10
preview_interval = 0.25 if wireless else 0.18
xt_max_pts = 12000 if wireless else 32000
cloud_max_pts = 4800 if wireless else 12000

octo_points = None
octo_dirty = False
last_proj_map = None
proj_dirty = False
voxel_map = np.empty((0, 3), dtype=np.float32)
voxel_dirty = False
next_preview = 0.0
next_reg = 0.0
next_map = 0.0

try:
    while rclpy.ok():
        if os.getppid() != init_ppid:
            break
        t_loop = time.monotonic()
        time.sleep(loop_period)
        now = time.monotonic()

        # 锁内快速取出本周期引用与计数，锁外完成全部重计算与 IO
        with data_lock:
            snap_dog = list(buf_dog)
            buf_dog.clear()
            snap_radar = list(buf_radar)
            buf_radar.clear()
            snap_body = list(buf_body)
            buf_body.clear()
            snap_gemini = list(buf_gemini)
            buf_gemini.clear()
            snap_counts = dict(buf_counts)
            buf_counts = make_empty_counts()
            snap_telemetry = buf_telemetry
            buf_telemetry = None
            snap_temps = buf_temps
            buf_temps = None
            snap_sport = buf_sport
            buf_sport = None
            snap_wheel_odom = buf_wheel_odom
            buf_wheel_odom = None
            snap_ekf_odom = buf_ekf_odom
            buf_ekf_odom = None
            snap_cmd_vel = buf_cmd_vel
            buf_cmd_vel = None
            snap_bridge = buf_bridge_status
            buf_bridge_status = None
            snap_cloud = buf_latest_cloud
            buf_latest_cloud = None
            snap_incoming = dict(buf_incoming)
            buf_incoming.clear()
            snap_reg = buf_latest_reg
            buf_latest_reg = None
            snap_reg_mono = buf_last_reg_mono
            snap_octo = buf_latest_octo
            buf_latest_octo = None
            snap_octo_mono = buf_last_octo_mono
            snap_proj = buf_latest_proj
            buf_latest_proj = None
            snap_proj_mono = buf_last_proj_mono
            snap_path = buf_latest_path
            buf_latest_path = None
            snap_robot_z = last_robot_z

        # The viewer identifies selective frames by the first key.
        packet = {
            "channels": sorted(disabled),
            "dogImu": snap_dog,
            "radar": snap_radar,
            "body": snap_body,
            "gemini": snap_gemini,
            **snap_counts,
        }
        if snap_telemetry is not None:
            packet["telemetry"] = snap_telemetry
        if snap_temps is not None:
            packet["temps"] = snap_temps
        if snap_sport is not None:
            packet["sport"] = snap_sport
        if snap_wheel_odom is not None:
            packet["wheelOdom"] = snap_wheel_odom
        if snap_ekf_odom is not None:
            packet["ekfOdom"] = snap_ekf_odom
        if snap_cmd_vel is not None:
            packet["cmdVel"] = snap_cmd_vel
        if snap_bridge is not None:
            packet["bridgeStatus"] = snap_bridge

        if snap_cloud is not None:
            try:
                packet["xyz"] = encode(snap_cloud, cloud_max_pts)
            except (ValueError, KeyError) as error:
                print("xyz", error, file=sys.stderr)

        if now >= next_preview and snap_incoming:
            next_preview = now + preview_interval
            for key, msg in snap_incoming.items():
                try:
                    packet[key] = encode(msg, xt_max_pts) if key == "xt" else preview(msg)
                except (ValueError, cv2.error, KeyError) as error:
                    print(key, error, file=sys.stderr)

        if snap_reg is not None and now >= next_reg:
            next_reg = now + 0.32
            try:
                pts = decode_xyz(snap_reg)
                voxel_map, changed = update_voxel_map(voxel_map, pts)
                if changed:
                    voxel_dirty = True
                if len(pts) > 10000:
                    pts = pts[::int(math.ceil(len(pts) / 10000.0))]
                packet["reg"] = base64.b64encode(pts.astype("<f4", copy=False).tobytes()).decode("ascii")
            except (ValueError, KeyError) as error:
                print("reg", error, file=sys.stderr)

        if snap_octo is not None:
            try:
                arr = encode_octomap_marker(snap_octo)
                if arr is not None:
                    octo_points = arr
                    octo_dirty = True
            except Exception as error:
                print("octo", error, file=sys.stderr)

        if snap_proj is not None:
            try:
                pm = encode_projected_map(snap_proj)
                if pm is not None:
                    last_proj_map = pm
                    proj_dirty = True
            except Exception as error:
                print("proj_map", error, file=sys.stderr)

        if snap_path is not None:
            try:
                packet["plannedPath"] = encode_planned_path(snap_path)
            except Exception as error:
                print("path", error, file=sys.stderr)

        if len(voxel_map) and (now - snap_reg_mono > 6.0):
            voxel_map = np.empty((0, 3), dtype=np.float32)
            voxel_dirty = False

        if now >= next_map:
            next_map = now + 1.0
            if octo_points is not None and (now - snap_octo_mono < 15.0) and octo_dirty:
                packet["map3d"] = base64.b64encode(octo_points.astype("<f4", copy=False).tobytes()).decode("ascii")
                packet["map3dSource"] = "octomap"
                octo_dirty = False
            elif len(voxel_map) and voxel_dirty:
                packet["map3d"] = base64.b64encode(voxel_map.astype("<f4", copy=False).tobytes()).decode("ascii")
                packet["map3dSource"] = "fastlio_voxel"
                voxel_dirty = False
            if last_proj_map is not None and (now - snap_proj_mono < 15.0) and proj_dirty:
                packet["map2d"] = last_proj_map
                proj_dirty = False
            elif octo_points is not None and (now - snap_octo_mono < 15.0):
                g = project_points_to_grid(octo_points, snap_robot_z, res=0.20, source="octomap_proj")
                if g is not None:
                    packet["map2d"] = g
            elif len(voxel_map):
                g = project_points_to_grid(voxel_map, snap_robot_z, res=0.20, source="fastlio_proj")
                if g is not None:
                    packet["map2d"] = g

        try:
            # A disabled channel has no fields on the wire, including zero counters.
            for key in disabled:
                for field in OUTPUT_FIELDS[key]:
                    packet.pop(field, None)
            print(json.dumps(packet, allow_nan=False, separators=(",", ":")), flush=True)
        except ValueError:
            print("invalid sensor sample", file=sys.stderr)
except (BrokenPipeError, KeyboardInterrupt):
    pass
finally:
    stop_event.set()
    spin_thread.join(timeout=1.0)
    node.destroy_node()
    rclpy.shutdown()
