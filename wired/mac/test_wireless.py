import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import viewer


class WirelessDiscoveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cache = Path(tmp.name) / "address"
        self.cache.write_text("172.27.8.76\n")
        self.mock(patch.object(viewer.campus, "STATE", self.cache.parent))
        self.mock(patch.object(viewer, "OFFLINE", False))
        self.mock(patch.dict(viewer.state, connected=False, connecting=False))
        self.announcements = self.mock(patch.object(viewer.campus, "announcements", return_value=[]))
        self.mock(patch.object(viewer.campus, "local_addr", return_value="172.27.1.21"))
        self.run = self.mock(patch.object(subprocess, "run"))
        self.run.return_value = subprocess.CompletedProcess([], 0, viewer.cug_robot_pub().read_bytes())

    def mock(self, patcher):
        self.addCleanup(patcher.stop)
        return patcher.start()

    def test_live_address_preferred_without_login_or_cache_update(self):
        self.announcements.return_value = ["172.27.2.1"]
        self.assertEqual(viewer.discover_cug_hosts()["wireless"],
                         [{"host": "172.27.2.1", "port": 22222, "verified": True}])
        self.announcements.assert_called_once_with(5.0)
        self.run.assert_called_once()
        cmd = self.run.call_args.args[0]
        self.assertEqual((cmd[0], cmd[-1]), ("ssh-keyscan", "172.27.2.1"))
        self.assertEqual(self.cache.read_text(), "172.27.8.76\n")

    def test_reassigned_cached_ip_rejected(self):
        self.run.return_value = subprocess.CompletedProcess([], 0, b"host ssh-ed25519 wrong-key")
        self.assertEqual(viewer.discover_cug_hosts()["wireless"], [])
        self.run.assert_called_once()

    def test_matching_cache_allowed_if_beacons_absent(self):
        self.assertEqual(viewer.discover_cug_hosts()["wireless"][0]["host"], "172.27.8.76")

    def test_no_off_network_or_self_probe(self):
        self.announcements.return_value = ["172.27.1.21", "192.168.123.18"]
        self.cache.write_text("127.0.0.1")
        self.assertEqual(viewer.discover_cug_hosts()["wireless"], [])
        self.run.assert_not_called()

    def test_no_action_offline_or_connected(self):
        for flag in ("connecting", "connected"):
            with patch.dict(viewer.state, {flag: True}):
                self.assertFalse(viewer.discover_cug_hosts()["wireless"])
        with patch.object(viewer, "OFFLINE", True):
            self.assertFalse(viewer.discover_cug_hosts()["wireless"])
        self.announcements.assert_not_called()
        self.run.assert_not_called()

    def test_missing_pin_never_falls_back_to_accept_new(self):
        with patch.object(viewer, "cug_robot_pub", return_value=self.cache.parent / "missing.pub"):
            self.assertFalse(viewer.discover_cug_hosts()["wireless"])
            with self.assertRaises(RuntimeError):
                viewer.base_ssh_cmd(profile="cug_wireless")
        self.run.assert_not_called()
