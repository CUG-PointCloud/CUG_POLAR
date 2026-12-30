import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import viewer


class VscodeRemoteTest(unittest.TestCase):
    def test_render_managed_ssh_block_wireless_and_wired(self):
        wl = viewer.render_managed_ssh_block(
            "go2w-robot",
            "172.27.21.95",
            22222,
            "unitree",
            "cug_wireless",
            "/Users/demo/.ssh/go2w_cug_ed25519",
            "/Users/demo/.ssh/go2w_cug_known_hosts",
        )
        self.assertIn(viewer.SSH_MANAGED_START, wl)
        self.assertIn("Host go2w-robot", wl)
        self.assertIn("HostName 172.27.21.95", wl)
        self.assertIn("Port 22222", wl)
        self.assertIn("HostKeyAlias go2w-cug-device", wl)
        self.assertIn("StrictHostKeyChecking yes", wl)
        self.assertIn(viewer.SSH_MANAGED_END, wl)

        wired = viewer.render_managed_ssh_block(
            "go2w-robot", "192.168.123.18", 22, "unitree", "wired"
        )
        self.assertIn("HostName 192.168.123.18", wired)
        self.assertIn("Port 22", wired)
        self.assertIn("StrictHostKeyChecking accept-new", wired)

    def test_upsert_ssh_config_preserves_existing_hosts_and_is_idempotent(self):
        existing = (
            "Host remote-wsl-lzd\n"
            "    HostName 172.27.11.176\n"
            "    Port 2222\n"
        )
        b1 = viewer.render_managed_ssh_block("go2w-robot", "172.27.21.10", 22222, "unitree", "cug_wireless")
        out1 = viewer.upsert_ssh_config_text(existing, b1)
        self.assertIn("Host remote-wsl-lzd", out1)
        self.assertIn("HostName 172.27.21.10", out1)
        self.assertEqual(out1.count(viewer.SSH_MANAGED_START), 1)

        b2 = viewer.render_managed_ssh_block("go2w-robot", "172.27.21.95", 22222, "unitree", "cug_wireless")
        out2 = viewer.upsert_ssh_config_text(out1, b2)
        self.assertIn("Host remote-wsl-lzd", out2)
        self.assertNotIn("172.27.21.10", out2)
        self.assertIn("HostName 172.27.21.95", out2)
        self.assertEqual(out2.count(viewer.SSH_MANAGED_START), 1)

    def test_build_vscode_folder_uri(self):
        uri = viewer.build_vscode_folder_uri("go2w-robot", "/home/unitree/go2w_algorithms/tools/go2w_fast_bridge")
        self.assertEqual(
            uri,
            "vscode-remote://ssh-remote+go2w-robot/home/unitree/go2w_algorithms/tools/go2w_fast_bridge",
        )

    def test_resolve_vscode_remote_path_whitelist(self):
        algos = [
            {
                "id": "go2w_fast_bridge",
                "displayName": "C++17 桥梁",
                "path": "/home/unitree/go2w_algorithms/tools/go2w_fast_bridge",
                "workspacePath": "/home/unitree/go2w_fast_bridge_ws",
            },
            {
                "id": "evil_escape",
                "displayName": "越权测试",
                "path": "/etc/passwd",
                "workspacePath": "/tmp/evil",
            },
            {
                "id": "no_ws",
                "displayName": "无工作空间",
                "path": "/home/unitree/go2w_algorithms/localization/fastlio_live",
                "workspacePath": "",
            },
        ]
        self.assertEqual(
            viewer.resolve_vscode_remote_path(algos, "root", "", "algo"),
            ("/home/unitree/go2w_algorithms", "机载算法库根目录"),
        )
        self.assertEqual(
            viewer.resolve_vscode_remote_path(algos, "algo", "go2w_fast_bridge", "algo"),
            ("/home/unitree/go2w_algorithms/tools/go2w_fast_bridge", "C++17 桥梁"),
        )
        self.assertEqual(
            viewer.resolve_vscode_remote_path(algos, "algo", "go2w_fast_bridge", "workspace"),
            ("/home/unitree/go2w_fast_bridge_ws", "C++17 桥梁 源码工作空间"),
        )
        for bad_args in (
            ("algo", "../etc", "algo"),
            ("algo", "missing", "algo"),
            ("algo", "evil_escape", "algo"),
            ("algo", "evil_escape", "workspace"),
            ("algo", "no_ws", "workspace"),
        ):
            with self.assertRaises(ValueError):
                viewer.resolve_vscode_remote_path(algos, *bad_args)


if __name__ == "__main__":
    unittest.main()
