"""Bounded-memory exports. Configuration and manifests are JSON, a YAML 1.2 subset."""

import csv
import json
import math
import os
from datetime import datetime, timezone


def now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds')


def dumps(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, allow_nan=False)


def load(path):
    return json.loads(path.read_text(encoding='utf8'))


def save(path, obj):
    tmp = path.with_suffix(path.suffix + '.tmp')
    with tmp.open('w', encoding='utf8') as f:
        f.write(dumps(obj) + '\n')
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)


def describe_bag(raw, expected):
    import yaml
    md = yaml.safe_load((raw / 'metadata.yaml').read_text())['rosbag2_bagfile_information']
    counts = {t['topic_metadata']['name']: t['message_count'] for t in md['topics_with_message_count']}
    if not any(p.stat().st_size > 8 for p in raw.glob('*.mcap')):
        raise ValueError('无有效 MCAP 文件')
    missing = [name for name in expected if counts.get(name, 0) < 1]
    if missing:
        raise ValueError('MCAP 缺少数据 ' + ', '.join(missing))
    return counts


def pcd_header(points):
    # Fixed-width ASCII counts permit updating the header in place at close.
    return (f'# .PCD v0.7\nVERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\n'
            f'COUNT 1 1 1\nWIDTH {points:16d}\nHEIGHT 1\nVIEWPOINT 0 0 0 1 0 0 0\n'
            f'POINTS {points:16d}\nDATA binary\n').encode('ascii')


def seconds(ns):
    return f'{ns // 10**9}.{ns % 10**9:09d}'


class Export:
    def __init__(self, path, config, profile, plan, sources):
        self.path = path
        self.run = path / 'runs' / 'fastlio_001'
        self.imu = self.traj = self.pcd = None
        self.stats, self.streams = {}, {}
        self.points = self.poses = self.frames = 0
        for folder in ('calibration', 'logs', 'segments', 'runs'):
            (path / folder).mkdir()
        save(path / 'calibration' / 'hardware.yaml', config)
        save(path / 'calibration' / 'profile.yaml', profile)
        try:
            if plan:
                self.run.mkdir()
                self.traj = (self.run / 'traj.csv').open('x', newline='')
                self.traj_csv = csv.writer(self.traj)
                self.traj_csv.writerow(['t', 'x', 'y', 'z', 'qx', 'qy', 'qz', 'qw'])
                self.pcd = (self.run / 'map.pcd.part').open('xb')
                self.pcd.write(pcd_header(self.points))
            elif {'gemini', 'body'} & set(sources):
                self.imu = (path / 'segments' / 'imu.csv').open('x', newline='')
                self.imu_csv = csv.writer(self.imu)
                self.imu_csv.writerow(['t', 'source', 'wx', 'wy', 'wz', 'ax', 'ay', 'az'])
        except Exception:
            self.close()
            raise

    def event(self, phase, info):
        with (self.path / 'logs' / 'events.jsonl').open('a', encoding='utf8') as f:
            f.write(dumps(dict(time=now(), phase=phase, info=info)) + '\n')

    def frame(self, key, ns, imu, age, payload):
        self.frames += 1
        stream = self.streams.setdefault(key, dict(count=0, first=ns, last=ns,
                                                    maxGapMs=0, maxAgeMs=0, payloadBytes=0))
        stream['maxGapMs'] = max(stream['maxGapMs'], (ns-stream['last'])/1e6)
        stream['last'] = ns
        stream['count'] += 1
        stream['maxAgeMs'] = max(stream['maxAgeMs'], round(age*1000, 3))
        stream['payloadBytes'] += payload
        if self.imu and imu is not None:
            self.imu_csv.writerow([seconds(ns), key, *imu])
            n, mean, m2 = self.stats.get(key, (0, 0., 0.))
            delta = imu[-1] - mean
            mean += delta / (n + 1)
            self.stats[key] = (n + 1, mean, m2 + delta * (imu[-1] - mean))

    def pose(self, ns, pose):
        self.traj_csv.writerow([seconds(ns), *pose])
        self.poses += 1

    def points_xyz(self, xyz):
        if self.pcd:
            self.pcd.write(xyz)
        self.points += len(xyz) // 12

    def close(self):
        for f in (self.imu, self.traj, self.pcd):
            if f and not f.closed:
                f.close()

    def finish(self, status):
        for stream in self.streams.values():
            span = (stream['last'] - stream['first']) / 1e9
            stream['first'], stream['last'] = seconds(stream['first']), seconds(stream['last'])
            stream['hz'] = round((stream['count'] - 1) / span, 3) if span else None
        status['streams'] = self.streams
        if self.pcd:
            self.pcd.seek(0)
            self.pcd.write(pcd_header(self.points))
        self.close()
        if not status['plan']:
            stats = {k: dict(samples=n, azMean=mean, sigma=math.sqrt(max(0, m2 / n)))
                     for k, (n, mean, m2) in self.stats.items()}
            status['stats'] = stats
            missing = (set(status['sources']) & {'gemini', 'body'}) - stats.keys()
            if missing:
                raise ValueError('IMU CSV 无数据 ' + ', '.join(sorted(missing)))
        elif not self.poses or (self.pcd and not self.points):
            raise ValueError('轨迹或地图为空')
        elif self.pcd:
            part = self.run / 'map.pcd.part'
            if part.stat().st_size != len(pcd_header(self.points)) + 12 * self.points:
                raise ValueError('点云长度与 PCD 不匹配')
            part.replace(self.run / 'map.pcd')
