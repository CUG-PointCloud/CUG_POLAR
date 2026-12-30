"""Runs via the existing SSH session. Only catalog IDs are accepted from clients."""
import base64
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

HOME = Path.home()
STATE = Path('/tmp/go2w_lichtblick_state.json')
ROOTS = ('fastlio_ws/maps', '3d_nav_ws/maps', 'lidar_maps', 'lio_sam_ws/maps',
         'zzh_fastlio_ws/maps', 'go2w_fastlio_r1_ws/maps')
LIMIT = 128 * 1024 * 1024


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def metadata(path):
    try:
        if not path.is_symlink() and path.is_file() and path.stat().st_size <= 65536:
            d = json.loads(path.read_text())
            return d if isinstance(d, dict) else {}
    except (ValueError, OSError):
        pass
    return {}


def algorithm(path):
    if path.suffix.lower() == '.bt':
        return 'OctoMap'
    label = metadata(path.with_suffix('.map.json')).get('algorithm')
    if isinstance(label, str) and len(label) <= 48:
        return label
    key = str(path.relative_to(HOME)).lower()
    for token, name in [('lio_sam', 'LIO-SAM'), ('lio-sam', 'LIO-SAM'),
                        ('fastlio_go2w_r1', 'FAST-LIO2 R1'), ('fastlio_live', 'FAST-LIO2 实时版'),
                        ('fast_lio_', 'FAST-LIO2 旧版')]:
        if token in key:
            return name
    return '来源未标注'


def identity(path):
    s = path.stat()
    stamp = (str(path), s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns)
    return hashlib.sha256(repr(stamp).encode()).hexdigest(), s


def catalog():
    last = metadata(STATE).get('lastMap')
    items = []
    renamed = last if isinstance(last, str) and last and not Path(last).exists() else None
    for root in ROOTS:
        d = HOME / root
        if not d.is_dir() or d.resolve() != d:
            continue
        for pattern in ('*', '*/*', '*/*/*'):
            for p in d.glob(pattern):
                if (p.suffix.lower() not in ('.pcd', '.bt') or p.name.startswith('.') or
                        p.stem.lower() in ('trajectory', 'transformations', 'cornermap', 'surfmap')
                        or not p.is_file() or p.resolve() != p):
                    continue
                token, stat = identity(p)
                if stat.st_size:
                    items.append(dict(id=token, name=p.name, folder=str(p.parent.relative_to(HOME)),
                                      size=stat.st_size, modified=stat.st_mtime, algorithm=algorithm(p),
                                      latest=str(p) == last or bool(renamed and
                                          metadata(p.with_suffix('.map.json')).get('original') == renamed)))
    return sorted(items, key=lambda x: (x['latest'], x['modified'], x['name']), reverse=True)


def read_map(path, token):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as f:
        data = f.read(LIMIT + 1)
    current, stat = identity(path)
    require(current == token and stat.st_size == len(data) <= LIMIT, '地图已变化或超过 128 MB，请刷新')
    return data


def rename(path, stem, label):
    require(isinstance(stem, str) and re.fullmatch(r'[\w-][\w -]{0,63}', stem)
            and stem.lower() not in ('trajectory', 'transformations', 'cornermap', 'surfmap'),
            '请输入 1–64 位中文、字母、数字、空格、短横线或下划线')
    target = path.with_name(stem + path.suffix)
    require(target != path, '名称未变化')
    pairs = []
    for ext in (path.suffix, '.pose.json', '.save.log', '.map.json'):
        src, dst = path.with_suffix(ext), target.with_suffix(ext)
        require(not dst.exists() and not dst.is_symlink(), '同名地图或配套文件已存在')
        require(not src.is_symlink(), '配套文件是软链接，无法改名')
        if src.is_file():
            pairs.append((src, dst))
    # Construct the whole new set without overwriting an existing name.
    created, removed = [], []
    try:
        for src, dst in pairs:
            os.link(src, dst, follow_symlinks=False)
            created.append(dst)
        if not path.with_suffix('.map.json').exists():
            meta = target.with_suffix('.map.json')
            with meta.open('x') as f:
                created.append(meta)
                json.dump(dict(algorithm=label, original=str(path)), f)
        for src, dst in pairs:
            src.unlink()
            removed.append((src, dst))
    except Exception:
        for src, dst in removed:
            os.link(dst, src)
        for p in created:
            p.unlink()
        raise
    # Do not rewrite the control service state (it also contains the emergency stop).
    return identity(target)[0]


def install_prior(path, body):
    require(path.suffix.lower() == '.pcd', '重定位需要原始 PCD')
    w, h = body.get('width'), body.get('height')
    x, y, floor = (body.get(k) for k in ('ox', 'oy', 'floor'))
    require(all(type(n) is int and n > 0 for n in (w, h)) and w*h <= 4000000
            and all(type(n) in (float, int) and math.isfinite(n) and abs(n) < 1e5
                    for n in (x, y, floor)), '投影参数无效')
    cells = base64.b64decode(body.get('cells', ''), validate=True)
    require(len(cells) == w*h and set(cells) <= {0, 205, 254} and 254 in cells and 0 in cells,
            '导航地图缺少地面或障碍物，请核对地面高度')
    runtime = HOME / 'go2w_humble/runtime_v1'
    work = runtime / 'root/work'
    site = work / 'site'
    require(work.is_dir() and work.resolve() == work and not site.is_symlink()
            and (runtime / 'manager.py').is_file(), '请检查机载重定位环境')
    sys.path.insert(0, str(runtime))
    import manager
    with (runtime / 'job.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        require(not manager.job(), '机载任务运行中，请先停止任务')
        cloud = read_map(path, body['id'])
        require(re.search(br'(?im)^DATA[ \t]+(binary|ascii)[ \t]*\r?$', cloud[:16384]), 'PCD 格式无效')
        bundle = Path(tempfile.mkdtemp(dir=work, prefix='site-import-'))
        backup = bundle / 'previous'
        new = bundle / 'new'
        try:
            new.mkdir()
            (new / 'prior.pcd').write_bytes(cloud)
            (new / 'nav.pgm').write_bytes(('P5\n%d %d\n255\n' % (w,h)).encode() + cells)
            (new / 'nav.yaml').write_text(json.dumps(dict(image='nav.pgm', resolution=0.1,
                origin=[x, y, 0.0], negate=0, occupied_thresh=0.65, free_thresh=0.196, mode='trinary')))
            (new / 'floor.yaml').write_text(json.dumps(dict(floor=floor)))
            (new / 'source.json').write_text(json.dumps(dict(name=path.name, id=body['id'], floor=floor)))
            if site.exists():
                site.rename(backup)
            try:
                new.rename(site)
            except Exception:
                if backup.exists():
                    backup.rename(site)
                raise
        finally:
            if not backup.exists():
                shutil.rmtree(bundle, ignore_errors=True)
    return dict(backup=str(backup) if backup.exists() else '')


def handle(action, body):
    require(action in ('list', 'read', 'rename', 'prior'), '未知地图操作')
    # Lock the home directory inode without creating a file on read-only requests.
    fd = os.open(HOME, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_SH if action in ('list', 'read') else fcntl.LOCK_EX)
        items = catalog()
        if action == 'list':
            return dict(items=items)
        item = next((v for v in items if v['id'] == body.get('id')), None)
        require(item, '找不到该版本的地图，请刷新列表')
        path = HOME / item['folder'] / item['name']
        if action == 'read':
            return read_map(path, item['id'])
        if action == 'prior':
            return install_prior(path, body)
        require(identity(path)[0] == item['id'], '地图已更新，请刷新列表')
        token = rename(path, body.get('name'), item['algorithm'])
        return dict(id=token, items=catalog())
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        result = handle(sys.argv[1], json.load(sys.stdin))
        if isinstance(result, bytes):
            sys.stdout.buffer.write(result)
        else:
            print(json.dumps(dict(ok=True, **result)))
    except Exception as exc:
        print(json.dumps(dict(ok=False, error=str(exc))))
        sys.exit(1)
