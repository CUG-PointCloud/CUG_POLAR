"""Offline SQLite fixtures. Remote device access is deliberately disabled."""
from pathlib import Path
import sqlite3
import struct
import tempfile
import unittest
from unittest.mock import patch

import robot_bags as bags
import viewer


def message(value):
    # CDR time, string frame_id, padding to 8 bytes, IMU double fields.
    return b'\x00\x01\0\0' + struct.pack('<III4s', 7, 0, 4, b'imu\0') + struct.pack(
        '<37d', *([0.0]*13+[value, 2, 3]+[0.0]*9+[4, 5, 6]+[0.0]*9))


class BagReplay(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        home = Path(temp.name).resolve()
        mock = patch.object(bags, 'HOME', home)
        mock.start()
        self.addCleanup(mock.stop)
        self.folder = home / 'go2w_data/sessions/run/raw/raw_bag'
        self.folder.mkdir(parents=True)
        for i in range(2):
            db = sqlite3.connect(self.folder / ('part%d.db3' % i))
            with db:
                db.execute('CREATE TABLE topics(id INTEGER, name TEXT, type TEXT, serialization_format TEXT)')
                db.execute("INSERT INTO topics VALUES (?, '/imu','sensor_msgs/msg/Imu','cdr')", (i+1,))
                db.execute('CREATE TABLE messages(id INTEGER PRIMARY KEY,topic_id INTEGER,timestamp INTEGER,data BLOB)')
                db.execute('CREATE INDEX timestamp_idx ON messages(timestamp)')
                for n in (0, 9, 500, 5900):
                    stamp = 1700000000000000000 + (i*6000+n)*1000000
                    db.execute('INSERT INTO messages(topic_id,timestamp,data) VALUES(?,?,?)',
                               (i+1,stamp,message(i*6000+n)))
            db.close()
        (self.folder/'metadata.yaml').write_text('''rosbag2_bagfile_information:
  duration: {nanoseconds: 11900000000}
  relative_file_paths: [part0.db3, part1.db3]
  message_count: 8
  topics_with_message_count:
    - topic_metadata: {name: /imu, type: sensor_msgs/msg/Imu}
      message_count: 8
''')
        self.body = dict(id=bags.handle('list', {})['items'][0]['id'], block=1)

    def test_shard_timestamps_sampling_and_no_writes(self):
        before = {p.name:p.read_bytes() for p in self.folder.iterdir()}
        result = bags.handle('window', self.body)
        self.assertEqual(result['duration'],11.9)
        track, = result['tracks']
        self.assertEqual(track['frame'],'imu')
        self.assertEqual([r[0] for r in track['rows']],[5.9,6.009,6.5,11.9])
        self.assertEqual(track['rows'][1][1:],[6009,2,3,4,5,6])
        self.assertEqual(before,{p.name:p.read_bytes() for p in self.folder.iterdir()})

    def test_window_guards(self):
        for wrong in ({'id':'../'},{'block':False},{'block':-1},{'block':2}):
            with self.assertRaises(ValueError):
                bags.handle('window',{**self.body,**wrong})
        with patch.object(bags,'recorder_state',return_value={'task_id':'run'}):
            with self.assertRaises(ValueError):
                bags.handle('window',self.body)
        (self.folder/'metadata.yaml').unlink()
        with self.assertRaises(ValueError):
            bags.handle('window',self.body)

    def test_incomplete_cdr_and_invalid_remote_request(self):
        with self.assertRaises(ValueError):
            bags.numeric_frame(bags.Cdr(message(0)[:26]),'imu')
        with patch.dict(viewer.state,connected=True,batchOk=True),patch.object(viewer.subprocess,'run') as run:
            for key,n in [('',''),('abc',1),('a'*64,-1),('a'*64,True),('a'*64,1.1)]:
                with self.assertRaises(ValueError):
                    viewer.run_bags('window',key,n)
            run.assert_not_called()

    def test_analysis_session_artifacts_and_measurement_time(self):
        import base64
        session = self.folder.parents[1]
        run = session/'runs/r1'
        run.mkdir(parents=True)
        (run/'run.yaml').write_text('task_id: run\nrun_id: r1\nexit_phase: completed\n')
        (run/'trajectory.csv').write_text(
            't_unix,frame_id,child_frame_id,x,y,z,qx,qy,qz,qw\n'
            '1699999999,camera_init,base_link,1,2,3,0,0,0,1\n'
            '1700000001,camera_init,base_link,1,2,3,0,0,0,1\n'
            '1700000002,camera_init,base_link,4,5,6,0,0,0,1\n'
            '1700000003,camera_init,base_link,nan,5,6,0,0,0,1\n')
        path = run/'laser_map.pcd'
        path.write_bytes(b'FIELDS x y z\nDATA ascii\n1 2 3\n')
        (session/'logs').mkdir()
        log = session/'logs/export_pointcloud_cmd.log'
        log.write_text('SAVED '+str(path)+' points=1 (frame=camera_init, total=1)')
        (session/'calibration').mkdir()
        (session/'calibration/calibration.yaml').write_text(
            'xt16:\n  frame_id: rslidar\n  lidar_to_imu_translation_m: [0,0,0]\n'
            '  lidar_to_imu_rotation_rpy_deg: [0,0,90]\n')
        db = sqlite3.connect(self.folder/'part0.db3')
        with db:
            db.execute("INSERT INTO topics VALUES(7,'/Odometry','nav_msgs/msg/Odometry','cdr')")
            for ns in [200000000,400000000]:
                raw = b'\x00\x01\0\0'+struct.pack('<III12sI5s7x7d',1700000000,ns,12,
                    b'camera_init\0',5,b'body\0',1,2,3,0,0,0,1)
                db.execute('INSERT INTO messages(topic_id,timestamp,data) VALUES(7,?,?)',
                           (1700000000100000000+ns,raw))
        db.close()
        before = {p:p.read_bytes() for p in session.rglob('*') if p.is_file()}
        result = bags.handle('analysis',self.body)
        self.assertEqual(result['mount']['source'],'session')
        self.assertEqual([p[0] for p in result['tracks'][0]['rows']],[1,2])
        self.assertEqual([p[0] for p in result['tracks'][1]['rows']],[.2,.4])
        self.assertEqual(base64.b64decode(result['saved'][0]['data']),path.read_bytes())
        self.assertEqual(before,{p:p.read_bytes() for p in session.rglob('*') if p.is_file()})
        log.write_text('SAVED '+str(path)+' points=1 (frame=odom, total=1)')
        self.assertFalse(bags.handle('analysis',self.body)['saved'])

    def test_analysis_guards(self):
        with self.assertRaisesRegex(ValueError,'没有可以对齐'):
            bags.handle('analysis',self.body)
        with patch.dict(viewer.state,connected=True,batchOk=True),patch.object(viewer.subprocess,'run') as run:
            for key in ('', 'abc', '../../', None):
                with self.assertRaises(ValueError):
                    viewer.run_bags('analysis',key)
            run.assert_not_called()
        (self.folder/'part0.db3-wal').touch()
        with self.assertRaisesRegex(ValueError,'尚未写入完成'):
            bags.handle('analysis',self.body)
