import json
import shlex
import unittest
from unittest.mock import patch
import viewer


class PlanRouting(unittest.TestCase):
    def setUp(self):
        self.state = patch.dict(viewer.state, connected=True, batchOk=True)
        self.state.start()
        self.addCleanup(self.state.stop)
        fake = patch.object(viewer, "run_remote_bash", return_value=(0, '{"ok":true}', ""))
        self.ssh = fake.start()
        self.addCleanup(fake.stop)

    def test_dispatch(self):
        for mapper in ('fastlio_live', 'fastlio_go2w_r1', 'fast_lio', 'lio_sam'):
            for planner in ('off', 'explore', 'prior', 'octo_d1', 'octo_mppi'):
                self.ssh.reset_mock()
                spec = dict(mapper=mapper, planner=planner)
                res = viewer.run_humble("mission", [0, 1, -45], spec)
                if mapper == 'lio_sam' and planner != 'off':
                    self.assertFalse(res['ok'])
                    self.ssh.assert_not_called()
                    continue
                self.assertTrue(res['ok'])
                cmd, body = shlex.split(self.ssh.call_args.args[1])
                self.assertEqual(cmd, 'mission')
                self.assertEqual(json.loads(body), dict(**spec, pose=[0, 1, -45] if planner=='prior' else []))

    def test_reject_motion_and_invalid_specs(self):
        for delta in [dict(mapper='../unknown'),dict(planner='nav2'),dict(enableMotion=True),
                      dict(confirmMotion=True),dict(planner='prior'),dict(mapper=None)]:
            spec = {'mapper':'fastlio_live', 'planner':'off', **delta}
            self.assertFalse(viewer.run_humble('mission', None, spec)['ok'])
        self.ssh.assert_not_called()

    def test_existing_motion_gate(self):
        self.assertFalse(viewer.run_humble('navigate', None, dict(goal=[1, 2, None], enableMotion=True))['ok'])
        self.ssh.assert_not_called()
