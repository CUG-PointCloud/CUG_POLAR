"""Read-only ROS 2 recording index, sent over SSH by viewer.py.

The client supplies no paths. A ready item has usable metadata and matching
nonempty data files. Only explicit time-window requests open .db3 files.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

import yaml


HOME = Path.home()
MAX_METADATA = 256 * 1024
PROFILES = ('full', 'core')


def directory(path):
    """Refuse symlinks anywhere in a session path, including its ancestors."""
    try:
        return path.is_dir() and path.resolve(strict=True) == path
    except (OSError, RuntimeError):
        return False


def small_text(path, limit):
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    try:
        if path.is_symlink() or not path.is_file():
            return ''
        with os.fdopen(os.open(path, flags), 'rb') as stream:
            s = os.fstat(stream.fileno())
            if not stat.S_ISREG(s.st_mode) or s.st_size > limit or s.st_nlink != 1:
                return ''
            data = stream.read(limit + 1)
            return data.decode('utf-8-sig') if len(data) <= limit else ''
    except (OSError, UnicodeError):
        return ''


def recorder_state():
    script = HOME / 'go2w_algorithms/record/single_bag_record/recorder.py'
    try:
        if not script.is_file() or script.resolve(strict=True) != script:
            return {}
        raw = subprocess.check_output(
            ['python3', '-B', str(script), 'status'], timeout=4,
            stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        state = json.loads(raw)
        if isinstance(state, dict) and state.get('running') is True:
            return state
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
        pass
    return {}


def profile(session):
    logs = session / 'logs'
    if not directory(logs):
        return ''
    # Only disclose the recorder's known profile names. Never copy log text.
    event = re.search(r'\bsingle_bag_record started:\s+profile=(full|core)(?=\s|$)',
                      small_text(logs / 'events.log', 16384))
    return event.group(1) if event else ''


def folders(root):
    if not directory(root):
        return
    for session in root.iterdir():
        if not re.fullmatch(r'[\w-][\w.-]{0,127}', session.name):
            continue
        bag = session / 'raw' / 'raw_bag'
        if not directory(bag):
            continue
        try:
            s = bag.stat()
        except OSError:
            continue
        # Stable while the recording grows. Resolve every lookup afresh.
        stamp = (str(bag), s.st_dev, s.st_ino)
        yield hashlib.sha256(repr(stamp).encode()).hexdigest(), session, bag, s.st_mtime


def count(value):
    if type(value) is not int or not 0 <= value < 2**63:
        raise ValueError('invalid count')
    return value


def metadata(path, files):
    try:
        doc = yaml.safe_load(small_text(path, MAX_METADATA))
        info = doc['rosbag2_bagfile_information']
        duration = count(info['duration']['nanoseconds']) / 1e9
        rows = info['topics_with_message_count']
        if not isinstance(rows, list) or len(rows) > 1024:
            return {}
        topics = []
        for row in rows:
            topic = row['topic_metadata']
            name, kind = topic['name'], topic['type']
            if not all(isinstance(v, str) and re.fullmatch(r'[\w/]{1,256}', v) for v in (name, kind)):
                return {}
            topics.append(dict(name=name, type=kind, messages=count(row['message_count'])))
        total = count(info.get('message_count', sum(t['messages'] for t in topics)))
        # Metadata names are compared as strings only, never opened as paths.
        declared = info.get('relative_file_paths')
        if declared is not None and (not isinstance(declared, list) or sorted(declared) != files):
            return {}
        return dict(duration=duration, messages=total, topicCount=len(topics), topics=topics)
    except (KeyError, TypeError, ValueError, OverflowError, RecursionError, yaml.YAMLError):
        return {}


def item(token, session, bag, modified, state):
    active = (state.get('raw_bag') == str(bag) or state.get('session') == str(session)
              or state.get('task_id') == session.name)
    files = []
    size = 0
    complete = True
    for path in bag.iterdir():
        if path.name != 'metadata.yaml' and not path.name.endswith('.db3'):
            continue
        s = path.lstat()
        if not stat.S_ISREG(s.st_mode):
            complete = False
            continue
        modified = max(modified, s.st_mtime)
        size += s.st_size
        if path.name.endswith('.db3'):
            files.append(path.name)
            complete = complete and s.st_size > 0
    files.sort()
    info = metadata(bag / 'metadata.yaml', files)
    status = 'ready' if files and complete and info else 'incomplete'
    label = profile(session)
    if active:
        status = 'recording'
        if state.get('profile') in PROFILES:
            label = state['profile']
    # The robot may boot with its clock set to 1970. Do not invent a PC date.
    valid = 946684800 <= modified < 4102444800 and not session.name.startswith('T1970')
    result = dict(id=token, name=session.name, path=str(bag), status=status,
                  files=files, size=size, modified=modified, clockValid=valid,
                  profile=label, messages=None, duration=None, topicCount=None, topics=[])
    result.update(info)
    return result


# ROS 2 Foxy rosbag2/SQLite. Read only windows of completed bags. No ROS graph.
WINDOW = 6
RATE = {'cloud': 5, 'rgb': 5, 'depth': 5, 'imu': 50, 'odom': 15}


def stream_kind(name, kind):
    if kind == 'sensor_msgs/msg/Image':
        return 'depth' if 'depth' in name.lower() else 'rgb'
    return {'sensor_msgs/msg/PointCloud2': 'cloud', 'sensor_msgs/msg/Imu': 'imu',
            'nav_msgs/msg/Odometry': 'odom'}.get(kind)


class Cdr:
    """Offsets are aligned relative to the end of the four-byte encapsulation."""
    def __init__(self, raw):
        if raw[:2] not in (b'\0\1', b'\0\0'):
            raise ValueError('非 CDR 编码')
        self.order = '<' if raw[1] else '>'
        self.buf = memoryview(raw)[4:]
        self.pos = 0
        self.header_ns = self.u32()*1000000000 + self.u32()
        self.frame = self.string()

    def take(self, length, align=1):
        start = (self.pos + align - 1) & -align
        self.pos = start + length
        if self.pos > len(self.buf):
            raise ValueError('CDR 数据截断')
        return self.buf[start:self.pos]

    def u32(self):
        import struct
        return struct.unpack(self.order + 'I', self.take(4, 4))[0]

    def string(self):
        n = self.u32()
        if not 0 < n <= 4096:
            raise ValueError('字符串长度异常')
        return bytes(self.take(n)[:-1]).decode('utf8', 'replace')

    def doubles(self, count):
        import struct
        return struct.unpack(self.order + str(count) + 'd', self.take(count * 8, 8))


def numeric_frame(reader, kind):
    import math
    if kind == 'imu':
        reader.doubles(13)  # orientation and covariance
        angular = reader.doubles(3)
        reader.doubles(9)
        values = angular + reader.doubles(3)
    else:
        reader.string()  # child_frame_id
        x, y, z, a, b, c, d = reader.doubles(7)
        values = (x, y, z, math.atan2(2*(d*c+a*b), 1-2*(b*b+c*c)))
    if not all(math.isfinite(v) for v in values):
        raise ValueError('非有限读数')
    return [round(v, 6) for v in values]


def cloud_frame(reader, np, limit=5000):
    import base64
    h, w, n = reader.u32(), reader.u32(), reader.u32()
    if not (0 < w*h <= 4000000 and 0 < n <= 128):
        raise ValueError('点云尺寸异常')
    fields = {}
    for _ in range(n):
        key, offset = reader.string(), reader.u32()
        dtype, count_ = reader.take(1)[0], reader.u32()
        if key in ('x', 'y', 'z') and dtype in (7, 8) and count_ == 1:
            fields[key] = (offset, 4 if dtype == 7 else 8)
    order = '>' if reader.take(1)[0] else '<'
    step, row = reader.u32(), reader.u32()
    data = reader.take(reader.u32())
    if len(fields) != 3 or row < step*w or len(data) < row*h:
        raise ValueError('XYZ 布局不支持')
    axes = []
    for key in 'xyz':
        offset, size = fields[key]
        if offset + size > step:
            raise ValueError('点云字段越界')
        axes.append(np.ndarray((h, w), dtype=order+'f'+str(size), buffer=data,
                               offset=offset, strides=(row, step)).reshape(-1))
    pts = np.column_stack(axes)
    pts = pts[np.isfinite(pts).all(axis=1) & (pts != 0).any(axis=1)]
    if not len(pts):
        raise ValueError('无有效点')
    if len(pts) > limit:
        pts = pts[np.linspace(0, len(pts)-1, limit, dtype=np.int32)]
    scale = max(.002, float(np.max(np.abs(pts))) / 32767)
    return [base64.b64encode(np.rint(pts / scale).astype('<i2').tobytes()).decode(), scale]


def image_frame(reader, np, cv):
    import base64
    h, w, enc = reader.u32(), reader.u32(), reader.string().lower()
    order = '>' if reader.take(1)[0] else '<'
    stride = reader.u32()
    data = reader.take(reader.u32())
    if not (0 < w <= 8192 and 0 < h <= 8192 and w*h <= 12000000 and len(data) >= h*stride):
        raise ValueError('图像布局异常')
    if enc in ('16uc1', 'mono16', '32fc1'):
        size = 4 if enc == '32fc1' else 2
        if stride < w*size:
            raise ValueError('深度图行宽异常')
        raw = np.ndarray((h, w), dtype=order+('f4' if size == 4 else 'u2'),
                         buffer=data, strides=(stride, size))
        metres = raw if size == 4 else raw.astype('float32') * .001
        valid = np.isfinite(metres) & (metres > 0)
        pixels = np.clip(np.where(valid, 255 - metres * 255 / 6, 0), 0, 255).astype('uint8')
        image = cv.applyColorMap(pixels, cv.COLORMAP_JET)
        image[~valid] = 0
    elif enc in ('bgr8', 'rgb8', 'mono8', '8uc1'):
        channels = 3 if enc in ('rgb8', 'bgr8') else 1
        if stride < w*channels:
            raise ValueError('图像行宽异常')
        image = np.ndarray((h, w, channels), dtype='uint8', buffer=data, strides=(stride, channels, 1))
        if enc == 'rgb8':
            image = cv.cvtColor(image, cv.COLOR_RGB2BGR)
    else:
        raise ValueError('不支持的图像编码 '+enc[:32])
    ratio = min(1, 384/w, 288/h)
    if ratio < 1:
        image = cv.resize(image, (max(1, round(w*ratio)), max(1, round(h*ratio))),
                          interpolation=cv.INTER_AREA)
    success, jpeg = cv.imencode('.jpg', image, [cv.IMWRITE_JPEG_QUALITY, 76])
    if not success:
        raise ValueError('图像压缩失败')
    return [base64.b64encode(jpeg).decode()]


def stream_window(shards, block):
    os.environ['OPENBLAS_NUM_THREADS'] = '1'
    os.environ['OMP_NUM_THREADS'] = '1'
    np = cv = None
    decode_errors = (ValueError, OverflowError)
    origin = min(s[1] for s in shards)
    duration = (max(s[2] for s in shards) - origin) / 1e9
    start = block * WINDOW
    if start > duration:
        raise ValueError('超出录包时间范围，请刷新目录')
    # Include a short lookback so a random seek also has a preceding frame.
    lower = origin + max(0, start*10**9 - 600000000)
    upper = origin + (start + WINDOW)*10**9
    tracks, warnings, selected = {}, {}, {}
    for db, first, last in sorted(shards, key=lambda s: s[1]):
        if last < lower or first >= upper:
            continue
        topics = {}
        for tid, name, typ, fmt in db.execute('SELECT id,name,type,serialization_format FROM topics'):
            kind = stream_kind(name, typ)
            if kind and fmt == 'cdr' and re.fullmatch(r'[\w/]{1,256}', name):
                topics[tid] = name, kind
        # First select small row references using timestamp_idx. Only fetch sampled payloads.
        rows = db.execute('SELECT id,topic_id,timestamp FROM messages WHERE timestamp>=? AND timestamp<? '
                          'ORDER BY timestamp,id', (lower, upper))
        for mid, tid, stamp in rows:
            if tid not in topics:
                continue
            name, kind = topics[tid]
            # The same 200 ms bin centers are used for RGB, depth and all LiDARs.
            index, phase = divmod((stamp-origin)*RATE[kind], 10**9)
            key, distance = (name, index), abs(phase-500000000)
            if key not in selected and len(selected) >= 5000:
                raise ValueError('此时间段话题过多')
            if key not in selected or distance < selected[key][0]:
                selected[key] = (distance, db, mid, stamp, kind)
    releases = {}
    visual = []
    for (name, index), (_, db, mid, stamp, kind) in selected.items():
        try:
            record = db.execute('SELECT data FROM messages WHERE id=? AND length(data)<=33554432',
                                (mid,)).fetchone()
            if not record:
                raise ValueError('单条消息超过 32 MiB')
            reader = Cdr(record[0])
            if kind == 'cloud':
                if np is None:
                    import numpy as np
                payload = cloud_frame(reader, np)
            elif kind in ('rgb', 'depth'):
                if cv is None:
                    import numpy as np
                    import cv2 as cv
                    cv.setNumThreads(1)
                    decode_errors = (ValueError, OverflowError, cv.error)
                payload = image_frame(reader, np, cv)
            else:
                payload = numeric_frame(reader, kind)
            track = tracks.setdefault(name, dict(kind=kind, name=name, frame=reader.frame, rows=[]))
            row = [(stamp-origin)/1e9] + payload
            track['rows'].append(row)
            if kind in ('cloud', 'rgb', 'depth'):
                releases[index] = max(releases.get(index, 0), row[0])
                visual.append((index, row))
        except decode_errors as exc:
            warnings[name] = str(exc)[:100]
    # Deliver a group only after every member's recorded timestamp. Each
    # message keeps its original relative timestamp for inspection and export.
    for index, row in visual:
        if len(row) == 2:
            row.append(1)
        row.append(releases[index])
    for track in tracks.values():
        track['rows'].sort(key=lambda row: row[0])
    return dict(block=block, duration=duration, tracks=list(tracks.values()), warnings=warnings)


def read_window(root, body, analysis=False):
    import sqlite3
    from contextlib import ExitStack, closing
    block = body.get('block')
    if not analysis and (type(block) is not int or not 0 <= block <= 1000000):
        raise ValueError('时间段编号无效')
    entry = next((e for e in folders(root) if e[0] == body.get('id')), None)
    if not entry:
        raise ValueError('找不到该录包，请刷新列表')
    info = item(*entry, recorder_state())
    if info['status'] != 'ready':
        raise ValueError('请等待录包停止并完成保存')
    with ExitStack() as stack:
        shards = []
        for name in info['files']:
            path = entry[2] / name
            if path.resolve(strict=True) != path or path.stat().st_nlink != 1:
                raise ValueError('分片路径不可用')
            if any(Path(str(path)+s).exists() for s in ('-wal', '-journal')):
                raise ValueError('录包尚未写入完成')
            db = stack.enter_context(closing(sqlite3.connect(path.as_uri()+'?mode=ro&immutable=1',uri=True)))
            db.execute('PRAGMA query_only=ON')
            db.execute('PRAGMA trusted_schema=OFF')
            first = db.execute('SELECT timestamp FROM messages ORDER BY timestamp LIMIT 1').fetchone()
            if first:
                last = db.execute('SELECT timestamp FROM messages ORDER BY timestamp DESC LIMIT 1').fetchone()
                shards.append((db, first[0], last[0]))
        if not shards:
            raise ValueError('录包中没有消息')
        try:
            if analysis:
                # mapping_result.py is prepended to the remote script by viewer.py.
                extractor = globals().get('analyse')
                if not extractor:
                    from mapping_result import analyse as extractor
                return extractor(shards, entry[1], HOME, directory, small_text, Cdr, cloud_frame)
            return stream_window(shards, block)
        except ImportError:
            raise ValueError('机载回放需要 Python NumPy 和 OpenCV')


def handle(action, body):
    root = HOME / 'go2w_data/sessions'
    if action in ('analysis','window'):
        import sqlite3
        try:
            return read_window(root, body, action == 'analysis')
        except sqlite3.DatabaseError as exc:
            if 'malformed' in str(exc):
                raise ValueError('机载 DB3 报告损坏，无法完整读取。原文件未改动，请选择其他录包')
            raise ValueError('SQLite 读取失败，请核对录包分片')
    if action == 'locate':
        token = body.get('id', '')
        if token == '':
            if not directory(root):
                raise ValueError('机载录包根目录不存在或不可用')
            return dict(root=str(root), path=str(root), name=root.name)
        for key, session, bag, _ in folders(root):
            if key == token:
                return dict(root=str(root), path=str(bag), name=session.name)
        raise ValueError('找不到该录包，请刷新列表')
    if action != 'list':
        raise ValueError('未知录包操作')
    state = recorder_state()
    items = []
    for entry in folders(root):
        try:
            items.append(item(*entry, state))
        except OSError:
            continue  # A recording may be finalized while enumerating its files.
    items.sort(key=lambda x: (x['status'] == 'recording', x['modified'], x['name']), reverse=True)
    return dict(root=str(root), exists=directory(root), recording=bool(state), items=items)


if __name__ == '__main__':
    try:
        result = handle(sys.argv[1], json.load(sys.stdin))
        print(json.dumps(dict(ok=True, **result)))
    except ValueError as exc:
        print(json.dumps(dict(ok=False, error=str(exc))))
        sys.exit(1)
    except Exception:
        print(json.dumps(dict(ok=False, error='录包分片读取失败，请核对 SQLite 文件和机载环境')))
        sys.exit(1)
