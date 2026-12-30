"""Request validation shared by the ROS adapter and offline tests."""

import ipaddress
import math
import re

TOPICS = ('gemini', 'body', 'radar', 'cloud', 'image', 'depth', 'odom', 'registered')
SERVICES = ('/hardware/config', '/recorder/segment', '/survey/start', '/survey/stop',
            '/survey/query')


def require(ok, message):
    if not ok:
        raise ValueError(message)


def number(value, lo, hi, integer=False):
    return (type(value) in ((int,) if integer else (int, float))
            and lo <= value <= hi and math.isfinite(value))


def fields(obj, names):
    require(isinstance(obj, dict) and set(obj) == set(names.split()),
            '字段需严格匹配 ' + names)


def check_profile(profile):
    fields(profile, 'topics world bodyFrame reserveGB approvedVersion fastlioParams')
    topics = profile['topics']
    fields(topics, ' '.join(TOPICS))
    require(all(isinstance(t, str) and re.fullmatch(r'(/[a-zA-Z_]\w*)+', t, re.ASCII)
                for t in topics.values()) and len(set(topics.values())) == len(TOPICS),
            '机载话题须为不同的 ROS 绝对名称')
    require(number(profile['reserveGB'], 0.5, 10000), '磁盘保留空间非法')
    require(all(isinstance(profile[k], str) and profile[k] for k in ('world', 'bodyFrame')),
            '请设置 FAST-LIO 坐标系')


def check_config(config):
    fields(config, 'lidar camera body tf')
    l, c, b, tf = (config[k] for k in ('lidar', 'camera', 'body', 'tf'))
    fields(l, 'ip port hz echo clock time min max')
    fields(c, 'hz g dps sync domain rgb depth fps exposure align')
    fields(b, 'nic domain channel observe vx wz timeout')
    fields(tf, 'base_lidar base_camera lidar_imu verified')
    require(isinstance(l['ip'], str) and ipaddress.IPv4Address(l['ip'])
            and number(l['port'], 1, 65535, True) and l['hz'] in (10, 20)
            and l['clock'] in ('Host', 'PTP') and l['time'] in ('relative', 'absolute')
            and l['echo'] in ('strongest', 'dual', 'last', 'farthest')
            and number(l['min'], 0, 1000) and number(l['max'], 0, 1000)
            and l['min'] < l['max'], '请核对 XT-16 地址、回波、时间和距离范围')
    require(c['hz'] in (100, 200, 500) and c['g'] in (4, 8, 16)
            and c['dps'] in (500, 1000, 2000) and c['domain'] in ('system', 'device')
            and number(c['fps'], 1, 120, True) and c['exposure'] in ('auto', 'manual')
            and all(isinstance(c[k], str) and re.fullmatch('[1-9][0-9]{1,3}x[1-9][0-9]{1,3}', c[k])
                    for k in ('rgb', 'depth')), '请核对 Gemini 335L 参数')
    require(isinstance(b['nic'], str) and re.fullmatch(r'[\w.:-]{1,15}', b['nic'], re.ASCII)
            and number(b['domain'], 0, 232, True)
            and b['channel'] in ('rt/lowstate', 'rt/lf/lowstate'), '请核对 DDS 配置')
    require(number(b['vx'], 0, 0.4) and number(b['wz'], 0, 0.5)
            and number(b['timeout'], 0.001, 0.5), '超出室内限幅或心跳上限')
    require(all(type(x) is bool for x in (tf['verified'], c['sync'], c['align'], b['observe'])),
            '开关字段须为布尔值')
    for name in ('base_lidar', 'base_camera', 'lidar_imu'):
        vals = tf[name]
        require(isinstance(vals, list) and len(vals) == 7
                and all(number(n, -10, 10) for n in vals[:6])
                and number(vals[6], -10000, 10000), '外参格式错误 ' + name)


def check_plan(plan, config):
    fields(plan, 'imu camera localizer record pcd cost color planner yolo diff')
    require(all(type(v) is bool for k, v in plan.items()
                if k not in ('imu', 'localizer', 'planner')), '方案开关须为布尔值')
    require(plan['planner'] == 'off' or plan['cost'], '规划必须输出二维代价图')
    require(plan['camera'] or (plan['imu'] != 'gemini' and plan['localizer'] != 'livo'
                              and not plan['yolo'] and not plan['color']), '请启用相机')
    require(plan['localizer'] == 'fastlio' and plan['imu'] == 'gemini'
            and plan['planner'] == 'off' and plan['record'] and plan['pcd']
            and not any(plan[k] for k in ('cost', 'color', 'yolo', 'diff')),
            '本机仅注册 335L + FAST-LIO2 遥控建图，未接入其余算法')
    require(config['tf']['verified'] and config['camera']['sync']
            and config['camera']['domain'] == 'system', '需核验外参、开启同步合并、使用系统时间')
