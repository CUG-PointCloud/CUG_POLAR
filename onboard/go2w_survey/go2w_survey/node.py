"""ROS 2 adapter. All manager calls and sensor updates run in the same executor."""

import fcntl
from functools import partial
import json
import math
from pathlib import Path
import time

import rclpy
from rclpy.executors import ExternalShutdownException
from rclpy.node import Node
from rclpy.qos import QoSProfile, ReliabilityPolicy
from sensor_msgs.msg import CameraInfo, Image, Imu, PointCloud2
from nav_msgs.msg import Odometry
from std_msgs.msg import String

from go2w_survey_interfaces.srv import Survey
from .archive import dumps, load
from .contract import SERVICES, require
from .manager import Manager
from .sensors import decode


class SurveyNode(Node):
    def __init__(self):
        super().__init__('survey_manager_node')
        home = Path.home()
        output = self.declare_parameter('output', str(home / 'Go2W_Data')).value
        profile = self.declare_parameter('profile', str(home / 'go2w_cfg' / 'profile.json')).value
        root = Path(output).expanduser()
        root.mkdir(parents=True, exist_ok=True)
        self.lock = (root / '.manager.lock').open('a')
        fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.manager = Manager(root, load(Path(profile).expanduser()))
        self.status_pub = self.create_publisher(String, '/survey/status', 5)
        self.telemetry_pub = self.create_publisher(String, '/go2w/telemetry', 5)
        self.alert_pub = self.create_publisher(String, '/go2w/alert', 5)
        self.prev_cpu = self.cpu = self.last_alert = None
        self.body_time = -math.inf
        self.battery, self.rpy, self.temps = None, [], []
        self.lowstate_sub = None
        self.channel = None
        self.lowstate = self.declare_parameter('enable_lowstate', False).value
        if self.lowstate:
            require(self.manager.topics['body'] == '/go2w/body/imu', '本体转换器仅支持 /go2w/body/imu')
            self.body_pub = self.create_publisher(Imu, '/go2w/body/imu', 10)
            self.configure_lowstate()
        types = dict(gemini=Imu, body=Imu, radar=Imu, cloud=PointCloud2, registered=PointCloud2,
                     image=Image, depth=Image, odom=Odometry)
        for key, topic in self.manager.topics.items():
            if key == 'body' and self.lowstate:
                continue
            qos = QoSProfile(depth=100 if types[key] == Imu else 3,
                             reliability=ReliabilityPolicy.BEST_EFFORT)
            self.create_subscription(types[key], topic, partial(self.receive, key), qos)
        for key in ('image', 'depth'):
            topic = self.manager.topics[key].rsplit('/', 1)[0] + '/camera_info'
            qos = QoSProfile(depth=1, reliability=ReliabilityPolicy.BEST_EFFORT)
            self.create_subscription(CameraInfo, topic, partial(self.camera_info, key), qos)
        for name in SERVICES:
            self.create_service(Survey, name, partial(self.service, name))
        self.create_timer(.05, self.tick)
        self.create_timer(.25, self.publish)

    def configure_lowstate(self):
        from unitree_go.msg import LowState
        cfg = self.manager.config
        channel = cfg['body']['channel'] if cfg else 'rt/lowstate'
        if channel != self.channel:
            if self.lowstate_sub:
                self.destroy_subscription(self.lowstate_sub)
            qos = QoSProfile(depth=10, reliability=ReliabilityPolicy.BEST_EFFORT)
            self.lowstate_sub = self.create_subscription(LowState, channel[2:], self.body, qos)
            self.channel = channel
            self.manager.last.pop('body', None)
            self.body_time = -math.inf

    def body(self, msg):
        # Unitree LowState has tick but no ROS Header. Preserve the arrival timestamp.
        out = Imu()
        out.header.stamp = self.get_clock().now().to_msg()
        out.header.frame_id = 'go2w_body_imu'
        out.orientation_covariance[0] = -1.0
        w, a = out.angular_velocity, out.linear_acceleration
        w.x, w.y, w.z = map(float, msg.imu_state.gyroscope)
        a.x, a.y, a.z = map(float, msg.imu_state.accelerometer)
        if not all(math.isfinite(x) for x in (w.x, w.y, w.z, a.x, a.y, a.z)):
            return
        self.body_pub.publish(out)
        self.receive('body', out)
        self.body_time = time.monotonic()
        self.battery = msg.bms_state.soc if msg.bms_state.soc <= 100 else None
        angles = list(map(float, msg.imu_state.rpy))
        self.rpy = angles if all(map(math.isfinite, angles)) else []
        self.temps = [m.temperature for m in msg.motor_state]

    def camera_info(self, key, msg):
        values = {name: list(map(float, getattr(msg, name))) for name in ('d', 'k', 'r', 'p')}
        if not msg.width or not msg.height or not values['k'][0]:
            return
        if all(math.isfinite(n) for arr in values.values() for n in arr):
            self.manager.intrinsics[key] = dict(frame=msg.header.frame_id, width=msg.width,
                                                 height=msg.height, model=msg.distortion_model,
                                                 **values)

    def receive(self, key, msg):
        try:
            ts = msg.header.stamp
            ns = ts.sec * 10**9 + ts.nanosec
            dt = self.get_clock().now().nanoseconds - ns
            if not (-100_000_000 <= dt <= 500_000_000):
                raise ValueError('时间戳与系统时钟不一致')
            values = decode(key, msg, self.manager.profile)
        except (ValueError, TypeError, OverflowError) as exc:
            self.get_logger().warning(f'{key} {exc}', throttle_duration_sec=2.)
            return
        try:
            self.manager.sample(key, ns, values, dt / 1e9, len(getattr(msg, 'data', ())))
        except OSError as exc:
            self.fail(exc)

    def service(self, name, request, response):
        try:
            require(len(request.request_json) <= 16384, '请求过长')
            obj = json.loads(request.request_json)
            result = self.manager.request(name, obj)
            if self.lowstate and name == '/hardware/config':
                self.configure_lowstate()
            response.response_json = dumps({**result, **self.metrics()})
            response.success = True
        except Exception as exc:
            response.response_json = dumps({'error': str(exc)})
            response.success = False
        return response

    def fail(self, exc):
        self.get_logger().error(str(exc), throttle_duration_sec=1.)
        try:
            self.manager.stop(str(exc))
        except OSError:
            # Even if the journal cannot be written, stop() has signalled both children.
            pass

    def tick(self):
        try:
            self.manager.tick()
        except Exception as exc:
            self.fail(exc)

    def metrics(self):
        fresh = time.monotonic() - self.body_time < .5
        return dict(cpu=self.cpu, rpy=self.rpy if fresh else [],
                    battery=self.battery if fresh else None, temperatures=self.temps if fresh else [])

    def publish(self):
        try:
            with open('/proc/stat') as f:
                ticks = list(map(int, f.readline().split()[1:9]))
            total, idle = sum(ticks), sum(ticks[3:5])
            if self.prev_cpu and total > self.prev_cpu[0]:
                self.cpu = round(100 * (1 - (idle - self.prev_cpu[1]) / (total - self.prev_cpu[0])), 1)
            self.prev_cpu = total, idle
        except (OSError, ValueError):
            self.cpu = None
        status = {**self.manager.status(), **self.metrics()}
        self.status_pub.publish(String(data=dumps(status)))
        telemetry = {k: status[k] for k in ('battery', 'cpu') if status[k] is not None}
        telemetry.update(zip(('roll', 'pitch', 'yaw'), map(math.degrees, status['rpy'])))
        self.telemetry_pub.publish(String(data=dumps(telemetry)))
        if self.last_alert != status['warning']:
            self.alert_pub.publish(String(data=status['warning']))
            self.last_alert = status['warning']

    def shutdown(self):
        self.manager.stop('机载管理节点关闭')
        while self.manager.state['active']:
            self.manager.tick()
            time.sleep(.05)
        self.lock.close()


def main(args=None):
    rclpy.init(args=args)
    node = SurveyNode()
    try:
        rclpy.spin(node)
    except (KeyboardInterrupt, ExternalShutdownException):
        pass
    finally:
        try:
            node.shutdown()
        finally:
            node.destroy_node()
            rclpy.try_shutdown()
