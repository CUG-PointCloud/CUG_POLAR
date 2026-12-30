"""Synthetic decoded scans, no ROS graph, bag or hardware."""
from importlib.util import find_spec
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest

from go2w_survey.archive import load, save
from go2w_survey.rebuild import options, rebuild


def scans(raw, profile):
    yield 'odom', 1000000001, (3., 0., 0., 0., 0., 0., 1.)
    yield 'registered', 1000000001, struct.pack('<ffffff', -.1, 0., 0., .01, .02, 0.)
    yield 'odom', 2000000001, (3., 3., 4., 0., 0., 0., 1.)
    yield 'registered', 2000000001, struct.pack('<ffffff', .02, .01, 0., .03, .03, 0.)


@unittest.skipUnless(find_spec('numpy'), '离线体素融合需要 numpy')
class RebuildTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        for key in ('raw', 'runs', 'calibration'):
            (self.root / key).mkdir()
        save(self.root / 'session.yaml', dict(phase='saved', active=False, plan={'record': True}))
        save(self.root / 'calibration/profile.yaml',
             load(Path(__file__).resolve().parents[1] / 'profile.json'))

    def test_voxel_centroids_and_no_second_transform(self):
        output = rebuild(self.root, .05, scans)
        quality = load(output / 'quality.json')
        self.assertEqual(quality['inputPoints'], 4)
        self.assertEqual(quality['outputPoints'], 2)
        self.assertEqual(quality['durationS'], 1)
        self.assertEqual(quality['pathLengthM'], 5.)
        pcd = (output / 'map.pcd').read_bytes()
        xyz = struct.unpack('<ffffff', pcd.split(b'DATA binary\n')[1])
        for x, expected in zip(xyz, (-.1, 0., 0., .02, .02, 0.)):
            self.assertAlmostEqual(x, expected)
        self.assertIn('1.000000001,3.0', (output / 'traj.csv').read_text())
        another = rebuild(self.root, .05, scans)
        self.assertNotEqual(output, another)
        self.assertEqual((output / 'map.pcd').read_bytes(), pcd)
        self.assertEqual(len(list((self.root / 'runs').iterdir())), 2)

    def test_failure_cleans_workarea_without_touching_original_run(self):
        original = self.root / 'runs/fastlio_001'
        original.mkdir()
        for data in [[], list(scans(None, None))[::2], list(scans(None, None))[::-1]]:
            with self.assertRaises(ValueError):
                rebuild(self.root, .05, lambda raw, profile: data)
            self.assertEqual(list((self.root / 'runs').iterdir()), [original])

    def test_refuse_untrusted_paths_voxels_and_options(self):
        for size in (True, -1, 0, .001, 1., float('nan')):
            with self.assertRaises(ValueError):
                rebuild(self.root, size, scans)
        option = self.root / 'options.json'
        save(option, dict(voxel=.1))
        self.assertEqual(options(option), .1)
        save(option, dict(voxel=.1, output='other'))
        with self.assertRaises(ValueError):
            options(option)
        (self.root / 'runs').rename(self.root / 'other')
        (self.root / 'runs').symlink_to(self.root / 'other')
        with self.assertRaises(ValueError):
            rebuild(self.root, .05, scans)
        self.assertEqual(list((self.root / 'other').iterdir()), [])

    def test_reject_interrupted_map(self):
        save(self.root / 'session.yaml', dict(phase='failed', active=False, plan={'record': True}))
        with self.assertRaises(ValueError):
            rebuild(self.root, .05, scans)
