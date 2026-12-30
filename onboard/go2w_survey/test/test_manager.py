"""No ROS installation, device or subprocess required. Fake workers never write an MCAP."""

import csv
import math
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch

from go2w_survey.archive import describe_bag, load
from go2w_survey.bridge import arguments
from go2w_survey.manager import Manager
from go2w_survey.sensors import decode


PKG = Path(__file__).resolve().parents[1]
PLAN = dict(imu='gemini', camera=True, localizer='fastlio', record=True, pcd=True,
            cost=False, color=False, planner='off', yolo=False, diff=False)
SIX = (0.01, 0.02, 0.03, .1, .2, 9.)
POSE = (1., 2., 3., 0., 0., 0., 1.)
XYZ = struct.pack('<fff', 1., 2., 3.)


class Worker:
    def __init__(self):
        self.running = True

    def stop(self, instant):
        self.running = False

    def alive(self):
        return self.running

    def reap(self, instant):
        return not self.running


class Workers:
    def __init__(self):
        self.calls = []

    def recorder(self, path, topics):
        self.calls.append(('recorder', topics))
        (path / 'raw').mkdir()
        # A zero-length sentinel tests only the process handoff.
        (path / 'raw' / 'mock.mcap').touch()
        return Worker()

    def mapper(self, path):
        self.calls.append(('mapper', path))
        return Worker()


def counts(path, expected):
    return dict.fromkeys(expected, 1)


class ManagerTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.profile = load(PKG / 'profile.json')
        self.cfg = load(PKG.parents[1] / 'src' / 'defaults.json')
        self.cfg['tf']['verified'] = True
        self.workers = Workers()
        self.time = 100
        self.serial = 0
        self.node = self.instance()
        self.addCleanup(self.cleanup)
        self.version = self.node.request('/hardware/config', dict(config=self.cfg))['version']
        self.profile.update(approvedVersion=self.version, fastlioParams=str(PKG / 'profile.json'))
        self.req = dict(requestId='request_1', plan=PLAN, version=self.version)
        self.refresh()

    def cleanup(self):
        if self.node.out:
            self.node.out.close()

    def instance(self):
        return Manager(self.root, self.profile, clock=lambda: self.time, runtime=self.workers,
                       inspect=counts)

    def sample(self, key, data=None):
        self.serial += 1
        self.node.sample(key, self.serial, data)

    def refresh(self):
        for key in ('cloud', 'gemini', 'body', 'image', 'depth'):
            self.sample(key, SIX if key in ('gemini', 'body') else None)

    def segment(self, duration=0):
        return self.node.request('/recorder/segment', dict(action='start',
                                  sources=['gemini', 'body'], duration=duration))

    def mapping(self):
        info = self.node.request('/survey/start', self.req)
        self.assertEqual(info['phase'], 'recording')
        self.assertEqual(len(self.workers.calls), 1)
        self.node.tick()
        self.assertEqual(self.node.status()['phase'], 'initializing')
        self.sample('odom', POSE)
        self.sample('registered', XYZ)
        self.node.tick()
        self.assertEqual(self.node.status()['phase'], 'mapping')
        return info

    def test_two_maps_complete_and_reopen(self):
        ids = []
        for i in range(2):
            self.req = {**self.req, 'requestId': str(i)}
            start = self.mapping()
            ids.append(start['id'])
            self.node.request('/survey/stop', dict(id=start['id']))
            self.node.tick()
            self.assertEqual(self.node.status()['phase'], 'saved')
            folder = Path(start['path'])
            run = folder / 'runs' / 'fastlio_001'
            pcd = (run / 'map.pcd').read_bytes()
            header, body = pcd.split(b'DATA binary\n')
            self.assertIn('POINTS 1', ' '.join(header.decode().split()))
            self.assertEqual(struct.unpack('<fff', body), (1., 2., 3.))
            self.assertEqual(len((run / 'traj.csv').read_text().splitlines()), 2)
            self.assertEqual(load(folder / 'calibration' / 'hardware.yaml'), self.cfg)
            self.assertEqual(load(folder / 'session.yaml')['plan'], PLAN)
            self.time += 1
            self.refresh()
            self.workers.calls.clear()
        self.assertEqual(set(ids), set(self.node.request('/survey/query', dict(history=True))['history']))
        self.assertEqual(self.instance().request('/survey/query', dict(id=ids[0]))['phase'], 'saved')

    def test_retry_reconnect_and_wrong_stop(self):
        start = self.mapping()
        for i in range(20):
            self.time += .1
            self.refresh()
            self.sample('odom', POSE)
            self.sample('registered', XYZ)
            self.node.tick()
        self.assertEqual(self.node.request('/survey/query', {})['points'], 21)
        self.assertEqual(self.node.request('/survey/start', self.req)['id'], start['id'])
        self.assertEqual(len(self.workers.calls), 2)
        for service, data in [
                ('/survey/stop', dict(id='different')),
                ('/recorder/segment', dict(action='stop', id=start['id'])),
                ('/survey/start', {**self.req, 'version': 'v2'}),
                ('/survey/start', {**self.req, 'requestId': 'new'}),
                ('/hardware/config', dict(config=self.cfg))]:
            with self.assertRaises(ValueError):
                self.node.request(service, data)
        self.node.request('/survey/stop', dict(id=start['id']))
        self.node.tick()
        self.assertEqual(self.instance().request('/survey/start', self.req)['phase'], 'saved')
        self.assertEqual(len(self.workers.calls), 2)

    def test_late_imu_is_latched_and_raw_keeps_recording(self):
        start = self.mapping()
        self.time += .4
        self.sample('cloud')
        self.time += .11
        self.sample('gemini', SIX)
        self.sample('registered', XYZ * 5)
        self.node.tick()
        self.assertEqual(self.node.status()['phase'], 'degraded')
        self.assertTrue(self.node.rec.alive())
        self.assertFalse(self.node.lio.alive())
        self.assertEqual(self.node.status()['points'], 1)
        self.node.request('/survey/stop', dict(id=start['id']))
        self.node.tick()
        self.assertEqual(self.node.status()['phase'], 'failed')
        self.assertEqual(self.node.status()['points'], 1)

    def test_imu_csv_stats_and_timed_stop(self):
        info = self.segment(10)
        self.node.tick()
        self.sample('gemini', SIX)
        self.node.sample('gemini', self.serial, SIX)
        self.sample('gemini', (*SIX[:-1], 11.))
        self.sample('body', SIX)
        self.time += 10.01
        self.node.tick()
        self.assertEqual(self.node.status()['phase'], 'stopping')
        self.node.tick()
        folder = Path(info['path']) / 'segments'
        summary = load(folder / 'summary.json')
        self.assertEqual(summary['stats']['gemini'], dict(samples=2, azMean=10., sigma=1.))
        self.assertEqual(summary['phase'], 'saved')
        self.assertEqual(summary['frames'], 3)
        with (folder / 'imu.csv').open() as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[-1]['source'], 'body')
        self.assertEqual(rows[0]['t'], '0.000000006')

    def test_manual_stop_empty_and_failed_bag(self):
        info = self.segment()
        self.node.inspect = describe_bag
        self.node.tick()
        self.node.request('/recorder/segment', dict(action='stop', id=info['id']))
        self.node.tick()
        self.assertEqual(self.node.status()['phase'], 'failed')
        self.assertIn('录包检查失败', self.node.status()['warning'])
        self.assertIn('CSV', self.node.status()['warning'])

    def test_bridge_policies(self):
        for mode in ('wired', 'campus'):
            args = arguments(self.profile, mode, '/path')
            opts = dict(zip(args[::2], args[1::2]))
            self.assertEqual(opts['--address'], '127.0.0.1')
            self.assertEqual(opts['--topics_pub_glob'], '[]')
            self.assertEqual(opts['--actions_glob'], '[]')
            self.assertNotIn('--topics_glob', opts)
            if mode == 'campus':
                self.assertEqual(opts['--services_glob'], "['/survey/query']")
                self.assertNotIn('/lidar_points', opts['--topics_sub_glob'])
                self.assertNotIn('/camera/gyro_accel/sample', opts['--topics_sub_glob'])
                self.assertIn('/camera/color/image_raw/compressed', opts['--topics_sub_glob'])
            else:
                self.assertIn('/survey/start', opts['--services_glob'])
                self.assertIn('/lidar_points', opts['--topics_sub_glob'])

    def test_five_minutes_imu_simulated_time(self):
        info = self.node.request('/recorder/segment', dict(action='start',
                                 sources=['gemini'], duration=0))
        self.node.tick()
        for i in range(60000):
            self.time = 100 + i / 200
            self.node.sample('gemini', 10**9 + i * 5_000_000, SIX)
            if i % 10 == 0:
                self.node.tick()
        self.time = 400
        self.node.request('/recorder/segment', dict(action='stop', id=info['id']))
        self.node.tick()
        summary = load(Path(info['path']) / 'segments' / 'summary.json')
        self.assertEqual(summary['elapsed'], 300)
        self.assertEqual(summary['stats']['gemini']['samples'], 60000)
        self.assertEqual(summary['stats']['gemini']['sigma'], 0)

    def test_preflight(self):
        self.assertTrue(self.node.request('/hardware/config', dict(test=True))['healthy']['cloud'])
        for changes in [dict(camera=False), dict(imu='body'), dict(localizer='pgo'),
                        dict(planner='astar'), dict(planner='astar', cost=True),
                        dict(record=False), dict(yolo=True), dict(diff=True), dict(pcd=False)]:
            with self.assertRaises(ValueError):
                self.node.request('/survey/start', {**self.req, 'plan': {**PLAN, **changes}})
        for changes in [dict(requestId='../../id'), dict(version='other'), dict(extra=1)]:
            with self.assertRaises(ValueError):
                self.node.request('/survey/start', {**self.req, **changes})
        with self.assertRaises(ValueError):
            self.node.request('/survey/query', dict(id='../'))
        self.profile['approvedVersion'] = ''
        with self.assertRaises(ValueError):
            self.node.request('/survey/start', self.req)
        self.time += 1
        with self.assertRaises(ValueError):
            self.segment()
        self.refresh()
        with patch.object(self.node, 'free', return_value=0):
            with self.assertRaises(ValueError):
                self.segment()
        self.assertFalse(self.workers.calls)

    def test_config_validation(self):
        for key, invalid in [('body', {'vx': .41}), ('body', {'timeout': 0}),
                             ('body', {'wz': float('nan')}), ('camera', {'hz': 999}),
                             ('lidar', {'port': True}), ('lidar', {'max': .4}),
                             ('tf', {'base_camera': ['x'] * 7})]:
            cfg = {**self.cfg, key: {**self.cfg[key], **invalid}}
            with self.assertRaises(ValueError):
                self.node.request('/hardware/config', dict(config=cfg))
        self.assertEqual(self.instance().config, self.cfg)

    def test_crash_marker_does_not_restart_or_permit_mutations(self):
        self.mapping()
        other = self.instance()
        self.assertEqual(other.status()['phase'], 'failed')
        self.assertFalse(other.request('/survey/start', self.req)['active'])
        with self.assertRaises(ValueError):
            other.request('/hardware/config', dict(config=self.cfg))
        self.assertEqual(len(self.workers.calls), 2)

    def test_no_mapper_if_recorder_dies(self):
        self.node.request('/survey/start', self.req)
        self.node.rec.running = False
        self.node.tick()
        self.node.tick()
        self.assertEqual(self.node.status()['phase'], 'failed')
        self.assertEqual(len(self.workers.calls), 1)

    def test_registered_cloud_padded_big_endian(self):
        try:
            import numpy
        except ImportError:
            self.skipTest('仅云数据转换需要 numpy')
        fields = [NS(name=n, datatype=7, offset=i*4, count=1) for i, n in enumerate('xyz')]
        sample = struct.pack('>ffff', 1., 2., 3., 0.) + struct.pack('>ffff', 1., math.nan, 3., 0.)
        msg = NS(fields=fields, data=sample, height=2, width=1, point_step=12, row_step=16,
                 is_bigendian=True, header=NS(frame_id='camera_init'))
        self.assertEqual(decode('registered', msg, self.profile), XYZ)
        with self.assertRaisesRegex(ValueError, 'ring'):
            decode('cloud', msg, self.profile)
        msg.header.frame_id = 'base_link'
        with self.assertRaises(ValueError):
            decode('registered', msg, self.profile)


if __name__ == '__main__':
    unittest.main()
