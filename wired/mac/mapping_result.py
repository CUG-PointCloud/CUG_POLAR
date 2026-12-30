"""Mapping result extraction, loaded together with the robot_bags reader over SSH.

No ROS subscriptions or writes. XYZW poses and XT16 scans retain measurement
timestamps relative to the first bag receipt. Only known session artifacts
and the platform's configured XT16 mount are read.
"""
import base64
import csv
import io
import math
import os
from pathlib import Path
import re
import stat

import yaml


def run_folders(session, directory, small_text):
    runs = session / 'runs'
    if not directory(runs):
        return
    for run in sorted(runs.iterdir()):
        if not re.fullmatch(r'[\w-]{1,100}', run.name) or not directory(run):
            continue
        try:
            meta = yaml.safe_load(small_text(run / 'run.yaml', 131072))
        except (yaml.YAMLError, RecursionError):
            continue
        if (isinstance(meta, dict) and meta.get('task_id') == session.name
                and meta.get('run_id') == run.name and meta.get('exit_phase') == 'completed'):
            yield run


def regular_bytes(path, limit):
    try:
        s = path.lstat()
        if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_size > limit:
            return None
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as f:
            data = f.read(limit+1)
        return data if len(data) == s.st_size else None
    except OSError:
        return None


def safe_pose(t, values, duration):
    if not 0 <= t <= duration or len(values) != 7 or not all(math.isfinite(x) for x in values):
        return None
    if max(abs(x) for x in values[:3]) > 100000:
        return None
    norm = math.sqrt(sum(x*x for x in values[3:]))
    if not .8 < norm < 1.2:
        return None
    return [round(t, 7)] + [round(x, 7) for x in values[:3]] + [round(x/norm, 8) for x in values[3:]]


def session_results(session, origin, duration, directory, small_text):
    saved, tracks = [], []
    logdir = session / 'logs'
    log = small_text(logdir/'export_pointcloud_cmd.log', 65536) if directory(logdir) else ''
    for run in run_folders(session, directory, small_text):
        if len(tracks) >= 8:
            break
        rows = []
        frame = None
        raw = small_text(run/'trajectory.csv', 8*1024*1024)
        try:
            for row in csv.DictReader(io.StringIO(raw)):
                t = float(row['t_unix']) - origin/1e9
                pair = (row['frame_id'], row['child_frame_id'])
                if pair not in [('camera_init', 'base_link'), ('camera_init', 'body'), ('odom', 'base_link')]:
                    continue
                pose = safe_pose(t, [float(row[k]) for k in ('x','y','z','qx','qy','qz','qw')], duration)
                if pose and (not frame or frame == pair):
                    rows.append(pose)
                    frame = pair
        except (csv.Error, KeyError, TypeError, ValueError):
            rows = []
        if len(rows) >= 2:
            tracks.append(dict(source=run.name+'/trajectory.csv', frame=frame[0], child=frame[1],
                               rows=sorted(rows)[:30000]))
        path = run/'laser_map.pcd'
        # Match the actual export record, never infer the frame from a similar filename.
        if len(saved) < 1 and any(line.startswith('SAVED '+str(path)+' ') and '(frame=camera_init,' in line
                                  for line in log.splitlines()):
            data = regular_bytes(path, 12*1024*1024)
            if data and b'FIELDS ' in data[:4096]:
                saved.append(dict(name=run.name+'/laser_map.pcd', frame='camera_init',
                                  data=base64.b64encode(data).decode()))
    return saved, tracks


def lidar_mount(session, home, directory, small_text):
    # Use the session calibration first. New recorder-only sessions have no snapshot.
    cal = session / 'calibration'
    try:
        if directory(cal):
            entry = yaml.safe_load(small_text(cal/'calibration.yaml', 65536))['xt16']
            if entry['frame_id'] == 'rslidar':
                xyz = [float(v) for v in entry['lidar_to_imu_translation_m']]
                rpy = [math.radians(float(v)) for v in entry['lidar_to_imu_rotation_rpy_deg']]
                if len(xyz) == len(rpy) == 3 and all(math.isfinite(v) and abs(v)<7 for v in xyz+rpy):
                    return dict(source='session', xyz=xyz, rpy=rpy)
    except (KeyError, TypeError, ValueError, yaml.YAMLError):
        pass
    config = home/'go2w_fastlio_r1_ws/src/fast_lio/config/go2_xt16.yaml'
    try:
        if not directory(config.parent):
            return None
        root = yaml.safe_load(small_text(config, 65536))['/**']['ros__parameters']
        mapping = root['mapping']
        xyz = [float(v) for v in mapping['extrinsic_T']]
        rot = [float(v) for v in mapping['extrinsic_R']]
        if (root['common']['lid_topic'] == '/unitree/slam_lidar/points' and len(xyz) == 3 and
                all(math.isfinite(x) and abs(x)<5 for x in xyz) and rot == [0,-1,0,1,0,0,0,0,1]):
            return dict(source='current', xyz=xyz, rpy=[0,0,math.pi/2])
    except (KeyError, TypeError, ValueError, yaml.YAMLError):
        pass
    return None


def analyse(shards, session, home, directory, small_text, Cdr, cloud_frame):
    os.environ['OPENBLAS_NUM_THREADS'] = '1'
    os.environ['OMP_NUM_THREADS'] = '1'
    import numpy as np
    origin = min(s[1] for s in shards)
    duration = (max(s[2] for s in shards)-origin)/1e9
    if not 0 < duration <= 86400:
        raise ValueError('录包时长异常或超过一天')
    saved, tracks = session_results(session, origin, duration, directory, small_text)
    mount = lidar_mount(session, home, directory, small_text)
    # Keep only row IDs until decimation. Reading every raw blob would overload
    # the wireless connection and the robot's disk on multi-GB sessions.
    refs, rejected = {}, 0
    for db, first, last in shards:
        types = {}
        for tid, name, kind, fmt in db.execute('SELECT id,name,type,serialization_format FROM topics'):
            if fmt != 'cdr':
                continue
            if ((name in ('/Odometry','/odometry/filtered','/go2w/odom') and kind == 'nav_msgs/msg/Odometry')
                    or (name == '/unitree/slam_lidar/points' and kind == 'sensor_msgs/msg/PointCloud2')):
                types[tid] = name
        for mid, tid, stamp in db.execute('SELECT id,topic_id,timestamp FROM messages'):
            name = types.get(tid)
            if not name:
                continue
            is_lidar = name == '/unitree/slam_lidar/points'
            if is_lidar and not mount:
                continue
            step = max(.50, duration/320) if is_lidar else max(.02, duration/18000)
            slot, phase = divmod((stamp-origin)/1e9, step)
            samples = refs.setdefault(name, {})
            offset = abs(phase - step/2)
            if slot not in samples or offset < samples[slot][0]:
                samples[slot] = (offset, db, mid, stamp)
    scans, poses = [], {}
    for name, samples in refs.items():
        for _, db, mid, stamp in samples.values():
            try:
                raw = db.execute('SELECT data FROM messages WHERE id=? AND length(data)<=33554432',
                                 (mid,)).fetchone()
                if not raw:
                    raise ValueError()
                reader = Cdr(raw[0])
                ns = reader.header_ns
                if abs(ns-stamp) > 10**10 or ns < origin-10**9:
                    raise ValueError()
                t = (ns-origin)/1e9
                if name == '/unitree/slam_lidar/points':
                    if reader.frame.lstrip('/') != 'rslidar' or not 0 <= t <= duration:
                        raise ValueError()
                    data, scale = cloud_frame(reader, np, 1400)
                    scans.append([round(t,7), data, scale])
                    continue
                pair = (reader.frame.lstrip('/'), reader.string().lstrip('/'))
                if pair not in [('camera_init','body'), ('camera_init','base_link'), ('odom','base_link')]:
                    raise ValueError()
                pose = safe_pose(t, reader.doubles(7), duration)
                if not pose:
                    raise ValueError()
                poses.setdefault((name, pair), {})[pose[0]] = pose
            except (ValueError, OverflowError):
                rejected += 1
    for (name, pair), entries in poses.items():
        if len(entries) > 1:
            tracks.append(dict(source=name,frame=pair[0],child=pair[1],rows=sorted(entries.values())))
    if not tracks and not saved:
        raise ValueError('录包没有可以对齐的位姿或同次导出的地图，请使用同步回放查看原始数据')
    return dict(duration=duration, tracks=tracks, scans=sorted(scans), saved=saved, mount=mount,
                rejected=rejected, name=session.name)
