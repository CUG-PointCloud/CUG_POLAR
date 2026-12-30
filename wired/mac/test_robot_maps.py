import base64
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import robot_maps as maps
import viewer


class Library(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.state = self.home / 'control.json'
        mock = patch.multiple(maps, HOME=self.home, STATE=self.state)
        mock.start()
        self.addCleanup(mock.stop)
        self.source = self.home / 'fastlio_ws/maps/fastlio_go2w_r1_019.pcd'
        self.source.parent.mkdir(parents=True)
        self.source.write_bytes(b'FIELDS x y z\nDATA ascii\n0 0 0\n')
        self.state.write_text(json.dumps(dict(lastMap=str(self.source), estop=True)))
        self.token = maps.catalog()[0]['id']

    def test_list_read_stale_and_symlinks(self):
        (self.source.parent / 'link.pcd').symlink_to(self.source)
        (self.source.parent / 'trajectory.pcd').write_text('not a map')
        self.assertEqual(1, len(maps.handle('list', {})['items']))
        self.assertEqual(self.source.read_bytes(), maps.handle('read', dict(id=self.token)))
        self.source.write_bytes(b'changed')
        for token in [self.token, '../control.json']:
            with self.assertRaises(ValueError):
                maps.handle('read', dict(id=token))

    def test_rename_companions_without_overwrite(self):
        self.source.with_suffix('.pose.json').write_text('{}')
        conflict = self.source.with_name('east.pcd')
        conflict.write_bytes(b'do not change')
        for bad in ['../test', 'east', '/absolute', 'trajectory', '']:
            with self.assertRaises(ValueError):
                maps.handle('rename', dict(id=self.token, name=bad))
        self.assertEqual(conflict.read_bytes(), b'do not change')
        result = maps.handle('rename', dict(id=self.token, name='教学楼 2'))
        item = next(v for v in result['items'] if v['id'] == result['id'])
        self.assertEqual(item['algorithm'], 'FAST-LIO2 R1')
        self.assertTrue(item['latest'])
        self.assertTrue(self.source.with_name('教学楼 2.pose.json').exists())
        self.assertFalse(self.source.exists())
        self.assertTrue(json.loads(self.state.read_text())['estop'])

    def test_prior_preserves_previous_and_refuses_running_job(self):
        runtime = self.home / 'go2w_humble/runtime_v1'
        site = runtime / 'root/work/site'
        site.mkdir(parents=True)
        (runtime / 'manager.py').touch()
        (site / 'prior.pcd').write_text('previous')
        cells = bytes([0, 205, 254, 0])
        body = dict(id=self.token, width=2, height=2, ox=-3.2, oy=1.5, floor=-.41,
                    cells=base64.b64encode(cells).decode())
        manager = Mock()
        with patch.dict(sys.modules, manager=manager), patch.object(sys, 'path', sys.path.copy()):
            manager.job.return_value = {'kind': 'patrol'}
            with self.assertRaises(ValueError):
                maps.handle('prior', body)
            manager.job.return_value = None
            with self.assertRaises(ValueError):
                maps.handle('prior', dict(body, cells=''))
            self.assertEqual((site / 'prior.pcd').read_text(), 'previous')
            result = maps.handle('prior', body)
        self.assertEqual((Path(result['backup']) / 'prior.pcd').read_text(), 'previous')
        self.assertEqual((site / 'prior.pcd').read_bytes(), self.source.read_bytes())
        self.assertEqual((site / 'nav.pgm').read_bytes(), b'P5\n2 2\n255\n' + cells)
        self.assertEqual(json.loads((site / 'nav.yaml').read_text())['origin'], [-3.2,1.5,0])
        self.assertEqual(json.loads((site / 'floor.yaml').read_text())['floor'], -.41)
        self.assertEqual(json.loads((site / 'source.json').read_text())['name'], self.source.name)

    def test_status_and_disconnected(self):
        meta = dict(name='校园.pcd',floor=-.5)
        result = 'MAP_SOURCE '+json.dumps(meta)+'\n{"ok": true, "running": false}\n'
        with patch.dict(viewer.state, connected=True,batchOk=True), patch.object(
                viewer,'run_remote_bash',return_value=(0,result,'')):
            self.assertEqual(viewer.run_humble('status')['priorSource'], meta)
        with patch.dict(viewer.state, connected=False):
            with self.assertRaises(ValueError):
                viewer.run_maps('list', {})
