import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import robot_bags as bags


class RecordingIndex(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        mock = patch.object(bags, 'HOME', self.home)
        mock.start()
        self.addCleanup(mock.stop)
        self.root = self.home / 'go2w_data/sessions'

    def session(self, name='T19700121_115136'):
        folder = self.root / name / 'raw/raw_bag'
        folder.mkdir(parents=True)
        return folder

    def completed(self, name='T19700121_115136'):
        folder = self.session(name)
        (folder / 'raw_bag_0.db3').write_bytes(b'123')
        (folder / 'raw_bag_1.db3').write_bytes(b'45')
        (folder / 'metadata.yaml').write_text(
            'rosbag2_bagfile_information:\n'
            '  version: 4\n'
            '  relative_file_paths: [raw_bag_1.db3, raw_bag_0.db3]\n'
            '  duration: {nanoseconds: 12345678900}\n'
            '  message_count: 320\n'
            '  topics_with_message_count:\n'
            '    - topic_metadata: {name: /dog_imu_raw, type: sensor_msgs/msg/Imu}\n'
            '      message_count: 300\n'
            '    - topic_metadata: {name: /unitree/slam_lidar/points, type: sensor_msgs/msg/PointCloud2}\n'
            '      message_count: 20\n', encoding='utf-8')
        logs = folder.parents[1] / 'logs'
        logs.mkdir()
        (logs / 'events.log').write_text(
            '[11:51:36] single_bag_record started: profile=full topics=2 excluded=0\n'
            'private: this text must not leave the robot\n', encoding='utf-8')
        return folder

    def test_complete_safe_index_and_locate(self):
        folder = self.completed()
        real_open = os.open

        def guarded_open(path, *args, **kwargs):
            self.assertNotEqual(Path(path).suffix, '.db3')
            return real_open(path, *args, **kwargs)

        with patch.object(os, 'open', side_effect=guarded_open):
            result = bags.handle('list', {'root': '/etc', 'activeDir': str(folder)})
        row, = result['items']
        self.assertEqual(result['root'], str(self.root))
        self.assertEqual(row['path'], str(folder))
        self.assertEqual(row['status'], 'ready')
        self.assertEqual(row['files'], ['raw_bag_0.db3', 'raw_bag_1.db3'])
        self.assertEqual(row['size'], 5 + (folder / 'metadata.yaml').stat().st_size)
        self.assertEqual(row['messages'], 320)
        self.assertAlmostEqual(row['duration'], 12.3456789)
        self.assertEqual(row['topicCount'], 2)
        self.assertEqual(row['topics'][0], dict(name='/dog_imu_raw', type='sensor_msgs/msg/Imu', messages=300))
        self.assertFalse(row['clockValid'])
        self.assertEqual(row['profile'], 'full')
        self.assertNotIn('private', json.dumps(result))
        self.assertEqual(bags.handle('locate', {'id': row['id']}),
                         dict(root=str(self.root), path=str(folder), name=folder.parents[1].name))
        self.assertEqual(bags.handle('locate', {})['path'], str(self.root))
        folder.rename(folder.with_name('old'))
        for bad in [row['id'], '../logs', str(self.home), None, False]:
            with self.assertRaises(ValueError):
                bags.handle('locate', {'id': bad})

    def test_recording_automatic_and_stopped(self):
        active = self.session('active')
        db = active / 'raw_bag_0.db3'
        db.touch()
        self.completed('latest')
        script = self.home / 'go2w_algorithms/record/single_bag_record/recorder.py'
        script.parent.mkdir(parents=True)
        script.touch()
        state = dict(running=True, raw_bag=str(active), profile='core', log='/private/log')
        with patch.object(subprocess, 'check_output', return_value=json.dumps(state).encode()) as run:
            result = bags.handle('list', {})
            self.assertEqual(run.call_args.args[0], ['python3', '-B', str(script), 'status'])
        self.assertTrue(result['recording'])
        rec, final = result['items']
        self.assertEqual((rec['status'], rec['profile']), ('recording', 'core'))
        self.assertEqual(final['status'], 'ready')
        self.assertIsNone(rec['messages'])
        self.assertIsNone(rec['duration'])
        self.assertIsNone(rec['topicCount'])
        self.assertNotIn('/private/', json.dumps(result))
        db.write_bytes(b'longer')
        self.assertEqual(bags.handle('locate', {'id': rec['id']})['path'], str(active))
        for output in [b'{"running": false, "task_id": "active"}', b'not-json']:
            with patch.object(subprocess, 'check_output', return_value=output):
                result = bags.handle('list', {})
            self.assertFalse(result['recording'])
            self.assertEqual([it['status'] for it in result['items'] if it['name'] == 'active'], ['incomplete'])

    def test_incomplete_and_invalid_metadata_do_not_break_other_bags(self):
        self.completed('ready')
        self.session('empty')
        (self.completed('missing') / 'raw_bag_1.db3').unlink()
        (self.completed('zero') / 'raw_bag_1.db3').write_bytes(b'')
        for name, data in [('bad', 'broken: [not YAML'), ('huge', 'X' * (bags.MAX_METADATA + 1)),
                           ('unsafe', '!!python/object:os.system {}')]:
            (self.completed(name) / 'metadata.yaml').write_text(data)
        p = self.completed('traversal') / 'metadata.yaml'
        p.write_text(p.read_text().replace('raw_bag_1.db3', '../../private.db3'))
        rows = bags.handle('list', {})['items']
        self.assertEqual(len(rows), 8)
        self.assertEqual([it['name'] for it in rows if it['status'] == 'ready'], ['ready'])
        self.assertTrue(all(it['clockValid'] for it in rows))
        self.assertNotIn('private', json.dumps(rows))

    def test_symlinks(self):
        folder = self.completed()
        try:
            (self.root / 'alias').symlink_to(folder.parents[1], target_is_directory=True)
        except OSError as exc:
            if getattr(exc, 'winerror', None) != 1314:
                raise
            # Windows without Developer Mode cannot create a test symlink.
            # Simulate the final-file check and a resolved path outside the root.
            path_type = type(folder)
            with patch.object(path_type, 'is_symlink', lambda p: p.name == 'metadata.yaml'):
                row, = bags.handle('list', {})['items']
                self.assertEqual(row['status'], 'incomplete')
                self.assertIsNone(row['messages'])
            real = path_type.resolve
            with patch.object(path_type, 'resolve', lambda p, **kw:
                              self.home / 'external_bag' if p == folder else real(p, **kw)):
                self.assertFalse(bags.handle('list', {})['items'])
                with self.assertRaises(ValueError):
                    bags.handle('locate', {'id': row['id']})
            return
        (folder / 'secret.db3').symlink_to(folder / 'raw_bag_1.db3')
        meta = folder / 'metadata.yaml'
        meta.rename(self.home / 'external')
        meta.symlink_to(self.home / 'external')
        row, = bags.handle('list', {})['items']
        self.assertEqual(row['status'], 'incomplete')
        self.assertNotIn('secret.db3', row['files'])
        self.assertIsNone(row['messages'])
        folder.rename(self.home / 'external_bag')
        folder.symlink_to(self.home / 'external_bag', target_is_directory=True)
        self.assertFalse(bags.handle('list', {})['items'])
        with self.assertRaises(ValueError):
            bags.handle('locate', {'id': row['id']})

    def test_absent_root_and_unsupported_actions(self):
        result = bags.handle('list', {})
        self.assertEqual(result['items'], [])
        self.assertFalse(result['exists'])
        for action in ['locate', 'read', 'delete']:
            with self.assertRaises(ValueError):
                bags.handle(action, {})
        self.assertFalse(self.root.exists())

    def test_viewer_bootstrap(self):
        folder = self.completed()
        script = Path(bags.__file__).read_bytes()
        bootstrap = "import sys;exec(compile(sys.stdin.buffer.read(%d),'robot_bags.py','exec'))" % len(script)
        p = subprocess.run([sys.executable, '-B', '-c', bootstrap, 'list'], input=script + b'{}',
                           capture_output=True, env=dict(os.environ, HOME=str(self.home), USERPROFILE=str(self.home)))
        self.assertEqual(p.returncode, 0, p.stderr)
        result = json.loads(p.stdout)
        self.assertTrue(result['ok'])
        self.assertEqual(result['items'][0]['path'], str(folder))


if __name__ == '__main__':
    unittest.main()
