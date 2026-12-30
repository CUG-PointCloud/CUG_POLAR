"""Validate sensor messages before updating health or the local map."""

import math


def fields_xyz(msg):
    fields = {f.name: f for f in msg.fields}
    if (msg.width < 1 or msg.height < 1 or msg.point_step < 12
            or msg.row_step < msg.width * msg.point_step or len(msg.data) < msg.row_step * msg.height):
        raise ValueError('点云布局错误')
    for name in 'xyz':
        f = fields.get(name)
        if (not f or f.datatype not in (7, 8) or f.count != 1 or f.offset < 0
                or f.offset + (4 if f.datatype == 7 else 8) > msg.point_step):
            raise ValueError('点云坐标字段异常')
    return fields


def registered(msg, fields):
    import numpy as np
    shape = (msg.height, msg.width)
    xyz = np.empty((*shape, 3), dtype='<f4')
    for i, name in enumerate('xyz'):
        f = fields[name]
        dtype = ('>' if msg.is_bigendian else '<') + ('f4' if f.datatype == 7 else 'f8')
        xyz[:, :, i] = np.ndarray(shape, dtype=dtype, buffer=msg.data, offset=f.offset,
                                  strides=(msg.row_step, msg.point_step))
    data = xyz[np.isfinite(xyz).all(axis=2)].tobytes()
    if not data:
        raise ValueError('点云无有效坐标')
    return data


def decode(key, msg, profile):
    if key in ('gemini', 'body', 'radar'):
        w, a = msg.angular_velocity, msg.linear_acceleration
        values = (w.x, w.y, w.z, a.x, a.y, a.z)
        if not all(math.isfinite(v) for v in values):
            raise ValueError('IMU 非有限数')
        return values
    if key in ('image', 'depth'):
        if not msg.width or not msg.height or not msg.step or len(msg.data) < msg.step * msg.height:
            raise ValueError('图像数据不完整')
        return
    if key == 'cloud':
        fields = fields_xyz(msg)
        if 'ring' not in fields or not fields.keys() & {'t', 'time', 'timestamp', 'offset_time'}:
            raise ValueError('XT-16 缺少 ring 或点时间')
        return
    if msg.header.frame_id != profile['world']:
        raise ValueError('FAST-LIO 父坐标系不匹配')
    if key == 'registered':
        return registered(msg, fields_xyz(msg))
    if key != 'odom' or msg.child_frame_id != profile['bodyFrame']:
        raise ValueError('FAST-LIO 子坐标系不匹配')
    p, q = msg.pose.pose.position, msg.pose.pose.orientation
    values = (p.x, p.y, p.z, q.x, q.y, q.z, q.w)
    if not all(math.isfinite(v) for v in values) or abs(math.hypot(*values[3:]) - 1) > .01:
        raise ValueError('位姿数据无效')
    return values
