"""Single-executor state machine. No connection, timer or retry starts a new session."""

from datetime import datetime, timezone
import math
from pathlib import Path
import re
import shutil
import time
from uuid import uuid4

from .archive import Export, describe_bag, dumps, load, now, save
from .contract import TOPICS, check_config, check_plan, check_profile, fields, require
from .process import Runtime

FRESH = 0.5
ID_PATTERN = r'[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}'


class Manager:
    def __init__(self, root, profile, *, clock=time.monotonic, runtime=Runtime, inspect=describe_bag):
        check_profile(profile)
        self.profile, self.root = profile, Path(root).resolve()
        self.clock, self.runtime, self.inspect = clock, runtime, inspect
        self.topics = profile['topics']
        self.versions = self.root / 'configs'
        self.requests = self.root / 'requests'
        for p in (self.versions, self.requests):
            p.mkdir(parents=True, exist_ok=True)
        self.marker = self.root / 'active.json'
        self.current = self.versions / 'current.json'
        self.version, self.config = '', None
        if self.current.is_file():
            self.version = load(self.current)['version']
            self.config = load(self.versions / (self.version + '.yaml'))
            check_config(self.config)
        self.last, self.stamps, self.intrinsics = {}, {}, {}
        self.rec = self.lio = self.out = None
        self.problem = ''
        self.state = dict(id='', path='', phase='idle', active=False, recording=False,
                          elapsed=0, frames=0, points=0, bytes=0, warning='', plan=None,
                          duration=0, sources=[])
        if self.marker.exists():
            self.state.update(phase='failed', warning='上次进程异常退出，请先检查 active.json')

    def healthy(self, key):
        return self.clock() - self.last.get(key, -math.inf) < FRESH

    def free(self):
        return shutil.disk_usage(self.root).free / 1e9

    def status(self):
        return {**self.state, 'config': self.config, 'version': self.version,
                'topics': self.topics, 'healthy': {k: self.healthy(k) for k in TOPICS},
                'freeGB': round(self.free(), 3)}

    def history(self, task_id):
        require(isinstance(task_id, str) and re.fullmatch(ID_PATTERN, task_id), '任务编号格式错误')
        if task_id == self.state['id'] and self.state['active']:
            return self.status()
        result = load(self.root / task_id / 'session.yaml')
        if result['active']:
            result.update(active=False, recording=False, phase='failed', warning='上次进程异常退出')
        return result

    def request(self, service, data):
        require(isinstance(data, dict), '需要 JSON 对象')
        if service == '/survey/query':
            if 'id' in data:
                return self.history(data['id'])
            if data.get('history') is True:
                ids = sorted((p.parent.name for p in self.root.glob('*/session.yaml')
                              if re.fullmatch(ID_PATTERN, p.parent.name)), reverse=True)
                return {**self.status(), 'history': ids[:100]}
            return self.status()
        if service == '/hardware/config' and data.get('test') is True:
            return self.status()
        if service == '/survey/stop' or (service == '/recorder/segment' and data.get('action') == 'stop'):
            require(data.get('id') and data['id'] == self.state['id'], '任务编号不匹配')
            require(bool(self.state['plan']) == (service == '/survey/stop'), '任务类型不匹配')
            self.stop()
            return self.status()
        if service == '/survey/start':
            fields(data, 'plan version requestId')
            token = data['requestId']
            require(isinstance(token, str) and re.fullmatch(r'[a-zA-Z0-9_-]{1,96}', token),
                    'requestId 格式错误')
            prior = self.requests / (token + '.json')
            if prior.exists():
                existing = load(prior)
                require(dumps(existing['request']) == dumps(data), '请求编号已用于其他方案')
                require(not self.state['active'] or existing['id'] == self.state['id'], '其他任务运行中')
                return self.history(existing['id'])
        require(not self.state['active'] and not self.marker.exists(), '任务未结束，参数和方案已锁定')
        if service == '/hardware/config':
            fields(data, 'config')
            check_config(data['config'])
            version = uuid4().hex
            save(self.versions / (version + '.yaml'), data['config'])
            save(self.current, dict(version=version))
            self.config, self.version = data['config'], version
            self.intrinsics.clear()
            return self.status()
        require(self.config is not None, '请先保存机载硬件配置')
        if service == '/recorder/segment':
            fields(data, 'action duration sources')
            seconds, sources = data['duration'], data['sources']
            require(data['action'] == 'start' and type(seconds) is int
                    and seconds in (0, 10, 30, 60, 120), '无效录制操作或时长')
            require(isinstance(sources, list) and sources and all(
                k in ('gemini', 'body', 'cloud', 'image') for k in sources)
                and len(sources) == len(set(sources)), '请勾选有效数据源')
            self.begin(sources, seconds)
        elif service == '/survey/start':
            require(data['version'] == self.version, '硬件配置版本已变化')
            check_plan(data['plan'], self.config)
            require(self.profile['approvedVersion'] == self.version,
                    '未在机载 profile 核验该版本的驱动、标定与算法参数')
            require(Path(self.profile['fastlioParams']).is_file(), '未指定实测 FAST-LIO 参数文件')
            require(not self.healthy('odom') and not self.healthy('registered'),
                    '已有定位数据，不能重复启动 FAST-LIO')
            self.begin(['gemini', 'cloud', 'image'], 0, data)
        else:
            raise ValueError('未知服务')
        return self.status()

    def begin(self, sources, duration, request=None):
        self.required = list(sources) + (['depth'] if 'image' in sources else [])
        missing = [k for k in self.required if not self.healthy(k)]
        require(not missing, '数据源缺失、格式错误或超时 ' + ', '.join(missing))
        require(self.free() > self.profile['reserveGB'], '机载磁盘空间不足')
        task_id = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ-') + uuid4().hex[:12]
        path = self.root / task_id
        path.mkdir()
        plan = request['plan'] if request else None
        self.out = Export(path, self.config, self.profile, plan, sources)
        self.rec = self.lio = None
        self.problem = ''
        self.started = self.clock()
        self.state = dict(id=task_id, path=str(path), phase='recording', active=True, recording=False,
                          startedAt=now(), elapsed=0, frames=0, bytes=0, points=0, warning='',
                          plan=plan, sources=sources, duration=duration)
        try:
            save(self.marker, dict(id=task_id))
            if 'image' in sources:
                save(path / 'calibration' / 'camera_info.yaml', self.intrinsics)
                self.state['missingIntrinsics'] = [k for k in ('image', 'depth')
                                                   if k not in self.intrinsics]
            self.transition('recording')
            if request:
                save(self.requests / (request['requestId'] + '.json'), dict(id=task_id, request=request))
                shutil.copyfile(self.profile['fastlioParams'], path / 'calibration' / 'fastlio.yaml')
            self.expected = [self.topics[k] for k in self.required]
            if plan:
                self.expected.extend([self.topics['odom'], self.topics['registered']])
            topics = self.expected + ['/survey/status', '/go2w/telemetry', '/go2w/alert']
            if 'image' in sources:
                topics.append(self.topics['image'] + '/compressed')
                topics += [self.topics[k].rsplit('/', 1)[0] + '/camera_info'
                           for k in ('image', 'depth')]
            if plan:
                topics.extend(['/tf', '/tf_static'])
            self.rec = self.runtime.recorder(path, list(dict.fromkeys(topics)))
        except Exception as error:
            self.stop(str(error))
            raise

    def transition(self, phase, warning=''):
        self.state.update(phase=phase, warning=warning)
        self.out.event(phase, warning)
        save(self.out.path / 'session.yaml', self.status())

    def start_lio(self):
        self.lio = self.runtime.mapper(self.out.path)
        self.initialized = self.clock()
        self.transition('initializing')

    def degrade(self, reason):
        if self.lio:
            self.lio.stop(self.clock())
        self.problem = reason
        self.transition('degraded', reason)

    def stop(self, reason=''):
        if not self.state['active'] or self.state['phase'] == 'stopping':
            return
        self.problem = reason or self.problem
        for child in (self.lio, self.rec):
            if child:
                child.stop(self.clock())
        self.state.update(recording=False, frames=self.out.frames, points=self.out.points,
                          elapsed=round(self.clock() - self.started, 3))
        self.transition('stopping', self.problem)

    def finish(self):
        counts = {}
        errors = [self.problem] if self.problem else []
        if self.rec:
            try:
                counts = self.inspect(self.out.path / 'raw', self.expected)
            except Exception as error:
                errors.append('录包检查失败 ' + str(error))
        size = sum(p.stat().st_size for p in (self.out.path / 'raw').glob('*.mcap'))
        self.state.update(active=False, endedAt=now(), messages=counts, bytes=size)
        try:
            self.out.finish(self.state)
        except Exception as error:
            errors.append(str(error))
        finally:
            self.out.close()
        self.transition('failed' if errors else 'saved', ' · '.join(errors))
        if not self.state['plan']:
            save(self.out.path / 'segments' / 'summary.json', self.status())
        self.marker.unlink()
        self.out = self.lio = self.rec = None

    def tick(self):
        s = self.state
        if not s['active']:
            return
        instant = self.clock()
        if s['phase'] == 'stopping':
            if all(p.reap(instant) for p in (self.lio, self.rec) if p):
                self.finish()
            return
        s['elapsed'] = round(instant - self.started, 3)
        s['frames'], s['points'] = self.out.frames, self.out.points
        if self.free() < self.profile['reserveGB']:
            return self.stop('达到磁盘保留空间')
        if self.rec:
            if not self.rec.alive():
                return self.stop('录包进程提前退出')
            files = list((self.out.path / 'raw').glob('*.mcap'))
            s['bytes'] = sum(p.stat().st_size for p in files)
            if s['phase'] == 'recording':
                if not files:
                    if s['elapsed'] > 10:
                        self.stop('录包进程初始化超时')
                    return
                self.started = instant
                s.update(recording=True, elapsed=0)
                if s['plan']:
                    if not all(self.healthy(k) for k in self.required):
                        return self.stop('录包启动期间数据源断流')
                    try:
                        self.start_lio()
                    except Exception as error:
                        self.degrade('定位启动失败 ' + str(error))
                else:
                    self.transition('segment')
        if s['phase'] == 'segment':
            if s['duration'] and s['elapsed'] >= s['duration']:
                self.stop()
            return
        if s['phase'] == 'degraded':
            if self.lio:
                self.lio.reap(instant)
            return
        if not self.healthy('gemini') or not self.healthy('cloud'):
            self.degrade('主 IMU 或 XT-16 断流，冻结地图')
        elif not self.lio.alive():
            self.degrade('定位进程提前退出，冻结地图')
        elif s['phase'] == 'initializing':
            if self.out.poses and self.out.points:
                self.transition('mapping')
            elif instant - self.initialized > 20:
                self.degrade('未收到有效定位或世界点云，检查话题、时间及坐标系')
        elif not self.healthy('registered') or not self.healthy('odom'):
            self.degrade('里程计或配准点云断流，冻结地图')

    def sample(self, key, stamp_ns, values=None, age=0., payload=0):
        """Only fresh ROS messages reach here. Reject non-monotonic device stamps."""
        if stamp_ns <= self.stamps.get(key, 0):
            return
        instant = self.clock()
        s = self.state
        mapping = s['phase'] in ('mapping', 'initializing')
        # A late sample must not erase an outage that occurred between timer ticks.
        if mapping and (not self.healthy('gemini') or not self.healthy('cloud')):
            self.degrade('主 IMU 或 XT-16 断流，冻结地图')
            mapping = False
        self.last[key], self.stamps[key] = instant - max(0., age), stamp_ns
        if not s['active'] or s['phase'] not in ('segment', 'mapping', 'initializing', 'degraded'):
            return
        if key in self.required:
            self.out.frame(key, stamp_ns, values, age, payload)
        if mapping and key == 'odom':
            self.out.pose(stamp_ns, values)
        if mapping and key == 'registered' and self.healthy('odom'):
            self.out.points_xyz(values)
