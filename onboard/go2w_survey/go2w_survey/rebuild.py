"""Offline voxel fusion of registered scans. No ROS graph, topic playback or subprocesses."""

import argparse
from contextlib import closing
import csv
from datetime import datetime, timezone
import math
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from uuid import uuid4

from .archive import load, now, pcd_header, save, seconds
from .contract import check_profile, fields, number, require
from .sensors import decode


def regular(root, entry, directory=False):
    file = root / entry
    require(file.resolve(strict=True) == file and (file.is_dir() if directory else file.is_file()),
            '任务内路径非法或为符号链接 ' + entry)
    return file


def options(path):
    require(path.is_file() and path.stat().st_size <= 2048, '选项文件异常')
    obj = load(path)
    fields(obj, 'voxel')
    return obj['voxel']


def records(raw, profile):
    # Only local MCAP files listed in metadata.yaml may be opened.
    import yaml
    import rosbag2_py
    from rclpy.serialization import deserialize_message
    from sensor_msgs.msg import PointCloud2
    from nav_msgs.msg import Odometry

    metadata = regular(raw, 'metadata.yaml')
    info = yaml.safe_load(metadata.read_text())['rosbag2_bagfile_information']
    require(info['storage_identifier'] == 'mcap', '仅支持 ROS 2 MCAP')
    files = info['relative_file_paths']
    require(files and len(files) == len(set(files)), 'MCAP 清单为空或重复')
    for name in files:
        require(Path(name).name == name and name.endswith('.mcap'), 'MCAP 清单路径异常')
        regular(raw, name)
    for entry in info.get('files', []):
        require(entry['path'] in files, 'MCAP 分段路径未列入清单')
    reader = rosbag2_py.SequentialReader()
    reader.open(rosbag2_py.StorageOptions(uri=str(raw), storage_id='mcap'),
                rosbag2_py.ConverterOptions(input_serialization_format='cdr',
                                           output_serialization_format='cdr'))
    names = profile['topics']
    expected = {names['registered']: ('registered', 'sensor_msgs/msg/PointCloud2', PointCloud2),
                names['odom']: ('odom', 'nav_msgs/msg/Odometry', Odometry)}
    types = {t.name: t.type for t in reader.get_all_topics_and_types()}
    for topic, (_, message_type, _) in expected.items():
        require(types.get(topic) == message_type, '缺少所需话题或类型不符 ' + topic)
    reader.set_filter(rosbag2_py.StorageFilter(topics=list(expected)))
    while reader.has_next():
        topic, data, _ = reader.read_next()
        key, _, cls = expected[topic]
        msg = deserialize_message(data, cls)
        stamp = msg.header.stamp
        yield key, stamp.sec * 10**9 + stamp.nanosec, decode(key, msg, profile)


def add_scan(db, data, voxel):
    """Aggregate within each scan in NumPy, then merge sums in a disk-backed voxel grid."""
    import numpy as np
    xyz = np.frombuffer(data, dtype='<f4').reshape((-1, 3)).astype('float64')
    require(len(xyz) and np.isfinite(xyz).all() and np.max(np.abs(xyz)) < 1e6, '点云范围异常')
    cell = np.floor(xyz / voxel).astype('int64')
    cells, inverse, n = np.unique(cell, return_inverse=True, return_counts=True, axis=0)
    sums = [np.bincount(inverse.ravel(), weights=col) for col in xyz.T]
    db.executemany('''
        INSERT INTO cells VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(i,j,k) DO UPDATE SET
            x=x+excluded.x, y=y+excluded.y, z=z+excluded.z, n=n+excluded.n
    ''', ((*ijk, x, y, z, size)
          for ijk, x, y, z, size in zip(cells.tolist(), *[col.tolist() for col in sums], n.tolist())))


def fuse(db, folder, data, voxel, frame):
    import numpy as np
    db.execute('CREATE TABLE cells(i INTEGER,j INTEGER,k INTEGER,x REAL,y REAL,z REAL,n INTEGER,'
               'PRIMARY KEY(i,j,k)) WITHOUT ROWID')
    first, last = {}, {}
    start = previous = None
    distance = 0.
    poses = scans = points = 0
    with (folder / 'traj.csv').open('x', newline='') as stream:
        writer = csv.writer(stream)
        writer.writerow(['t', 'x', 'y', 'z', 'qx', 'qy', 'qz', 'qw'])
        for key, stamp, values in data:
            require(key in ('registered', 'odom') and stamp > last.get(key, 0),
                    '话题或时间序列异常 ' + str(key))
            first.setdefault(key, stamp)
            last[key] = stamp
            if key == 'odom':
                writer.writerow([seconds(stamp), *values])
                point = values[:3]
                if previous is not None:
                    distance += math.dist(previous, point)
                else:
                    start = point
                previous = point
                poses += 1
            else:
                # The points are already in the world frame. Never apply odometry a second time.
                add_scan(db, values, voxel)
                scans += 1
                points += len(values) // 12
    require(poses and points, '轨迹或配准点云为空')
    require(max(first.values()) <= min(last.values()) + 500_000_000, '点云和轨迹时间范围不相交')
    voxels = db.execute('SELECT count(*) FROM cells').fetchone()[0]
    with (folder / 'map.pcd').open('xb') as stream:
        stream.write(pcd_header(voxels))
        cursor = db.execute('SELECT x/n,y/n,z/n FROM cells ORDER BY i,j,k')
        while rows := cursor.fetchmany(65536):
            stream.write(np.asarray(rows, dtype='<f4').tobytes())
        require(stream.tell() == len(pcd_header(voxels)) + 12 * voxels, 'PCD 写入长度异常')
    save(folder / 'quality.json',
         dict(createdAt=now(), frame=frame, voxel=voxel, scans=scans, inputPoints=points,
              outputPoints=voxels, poses=poses, pathLengthM=distance,
              endToStartM=math.dist(start, previous), durationS=(last['odom']-first['odom'])/1e9))


def rebuild(session, voxel, reader=records):
    require(number(voxel, .02, .5), '体素边长需在 0.02～0.5 米之间')
    root = Path(session).expanduser().resolve(strict=True)
    meta = load(regular(root, 'session.yaml'))
    require(meta['phase'] == 'saved' and not meta['active'] and meta['plan'],
            '请选择正常收尾的建图任务')
    profile = load(regular(root, 'calibration/profile.yaml'))
    check_profile(profile)
    raw = regular(root, 'raw', directory=True)
    runs = regular(root, 'runs', directory=True)
    suffix = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ_') + uuid4().hex[:12]
    target = runs / ('rebuild_' + suffix)
    with TemporaryDirectory(dir=runs, prefix='.work-') as work:
        product = Path(work) / 'result'
        product.mkdir()
        with closing(sqlite3.connect(Path(work) / 'grid.db')) as db:
            fuse(db, product, reader(raw, profile), voxel, profile['world'])
        require(not target.exists() and not target.is_symlink(), '输出目录冲突')
        product.rename(target)
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('session', type=Path)
    choice = parser.add_mutually_exclusive_group()
    choice.add_argument('--options', type=Path, help='JSON 文件，仅含 voxel 参数')
    choice.add_argument('--voxel', type=float, default=.05, help='体素边长，单位为米')
    args = parser.parse_args()
    try:
        voxel = options(args.options) if args.options else args.voxel
        print(rebuild(args.session, voxel))
    except (KeyError, ValueError, OSError, RuntimeError, sqlite3.Error) as exc:
        parser.error(str(exc))
