import math
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import teleop_remote
import viewer


class TeleopSafetyTest(unittest.TestCase):
    def test_clamp_rejects_invalid_and_bounds_limits(self):
        self.assertIsNone(teleop_remote.clamp_teleop_cmd(float("nan"), 0.0, 0.0))
        self.assertIsNone(teleop_remote.clamp_teleop_cmd(True, 0.0, 0.0))
        self.assertIsNone(teleop_remote.clamp_teleop_cmd("0.1", 0.0, 0.0))
        vx, vy, wz = teleop_remote.clamp_teleop_cmd(5.0, -2.0, 9.0)
        self.assertEqual(vx, teleop_remote.MAX_VX)
        self.assertEqual(vy, -teleop_remote.MAX_VY)
        self.assertEqual(wz, teleop_remote.MAX_WZ)
        self.assertEqual(teleop_remote.clamp_teleop_cmd(0.01, -0.01, 0.005), (0.0, 0.0, 0.0))

    def test_shape_zeroes_on_reversal_and_ramps(self):
        r1 = teleop_remote.shape_teleop_cmd(0.5, 0.0, 0.0, 0.05, (0.0, 0.0, 0.0))
        self.assertAlmostEqual(r1[0], 0.04, places=4)
        # 反方向指令立即先归零
        r2 = teleop_remote.shape_teleop_cmd(-0.3, 0.0, 0.0, 0.05, (0.2, 0.0, 0.0))
        self.assertEqual(r2[0], 0.0)

    def test_gate_blocks_estop_non_standing_and_timeout(self):
        now = 100.0
        fresh = {"vx": 0.2, "vy": 0.0, "wz": 0.1, "stop": False, "ts": now - 0.1}

        ok, vx, vy, wz, _ = teleop_remote.evaluate_teleop_gate(fresh, now, estop_latched=True)
        self.assertFalse(ok)
        self.assertEqual((vx, vy, wz), (0.0, 0.0, 0.0))

        for mode in (5, 7, 8):
            ok, vx, vy, wz, _ = teleop_remote.evaluate_teleop_gate(fresh, now, sport_mode=mode)
            self.assertFalse(ok)
            self.assertEqual((vx, vy, wz), (0.0, 0.0, 0.0))

        stale = {"vx": 0.2, "vy": 0.0, "wz": 0.1, "stop": False, "ts": now - 1.0}
        ok, vx, vy, wz, _ = teleop_remote.evaluate_teleop_gate(stale, now)
        self.assertFalse(ok)
        self.assertEqual((vx, vy, wz), (0.0, 0.0, 0.0))

        ok, vx, vy, wz, reason = teleop_remote.evaluate_teleop_gate(fresh, now, sport_mode=1, dt=0.1)
        self.assertTrue(ok)
        self.assertGreater(vx, 0.0)
        self.assertIn("手控", reason)

    def test_viewer_whitelists_and_control_shell_syntax(self):
        self.assertEqual(
            viewer.VALID_SENSORS,
            frozenset({"xt16", "camera", "unitree_slam", "wheel_odom", "utlidar"}),
        )
        self.assertEqual(viewer.VALID_SENSOR_ACTIONS, frozenset({"start", "stop", "restart"}))
        self.assertEqual(viewer.VALID_RUN_MODES, frozenset({"normal", "high_speed", "terrain"}))
        self.assertEqual(
            viewer.VALID_POSTURES,
            frozenset({"balance_stand", "stand_up", "stand_down", "recovery_stand"}),
        )
        self.assertEqual(viewer.VALID_MOTION_SWITCH, frozenset({"check", "ai-w", "normal"}))
        res = subprocess.run(["bash", "-n", str(HERE / "control.sh")], capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_run_mode_calls_and_dynamic_clamping(self):
        hs = teleop_remote.build_run_mode_calls("high_speed")
        self.assertEqual(hs, [("sport", 1011, {"data": 1}), ("sport", 1015, {"data": 1})])
        tr = teleop_remote.build_run_mode_calls("terrain")
        self.assertEqual(tr, [("sport", 1011, {"data": 2}), ("sport", 1015, {"data": 0})])
        nm = teleop_remote.build_run_mode_calls("normal")
        self.assertEqual(nm, [("sport", 1011, {"data": 0}), ("sport", 1015, {"data": 0})])
        with self.assertRaises(ValueError):
            teleop_remote.build_run_mode_calls("invalid")

        self.assertEqual(teleop_remote.clamp_teleop_cmd(0.80, 0.0, 0.0, run_mode="high_speed")[0], 0.80)
        self.assertEqual(teleop_remote.clamp_teleop_cmd(1.50, 0.0, 0.0, run_mode="high_speed")[0], 0.85)
        self.assertEqual(teleop_remote.clamp_teleop_cmd(0.80, 0.0, 0.0, run_mode="terrain")[0], 0.40)

    def test_advanced_calls_validation(self):
        calls = teleop_remote.build_advanced_calls({
            "gait": 2,
            "speed_level": 1,
            "continuous_gait": True,
            "posture": "balance_stand",
            "motion_switcher": "check",
        })
        self.assertEqual(len(calls), 5)
        self.assertEqual(calls[0][:3], ("sport", 1011, {"data": 2}))
        self.assertEqual(calls[1][:3], ("sport", 1015, {"data": 1}))
        self.assertEqual(calls[2][:3], ("sport", 1019, {"data": True}))
        self.assertEqual(calls[3][:3], ("sport", 1002, {}))
        self.assertEqual(calls[4][:3], ("motion_switcher", 1001, {}))
        self.assertTrue(calls[4][4])
        for bad in ({}, {"gait": 9}, {"speed_level": 2}, {"continuous_gait": "yes"}, {"posture": "flip"}, {"motion_switcher": "bad"}):
            with self.assertRaises(ValueError):
                teleop_remote.build_advanced_calls(bad)

    def test_evaluate_run_mode_result_soft_codes(self):
        ok, g_ok, l_ok, detail = teleop_remote.evaluate_run_mode_result(True, 0, True, 0, 1, 1)
        self.assertTrue(ok)
        self.assertTrue(g_ok)
        self.assertTrue(l_ok)
        self.assertIn("SwitchGait(1011,1)=OK", detail)
        self.assertIn("SpeedLevel(1015,1)=OK", detail)

        # SpeedLevel 返回 -1 或 3203 时只要主步态成功即判定生效并明确提示软件限速接管
        for soft_code in (-1, 3203):
            ok, g_ok, l_ok, detail = teleop_remote.evaluate_run_mode_result(
                True, 0, True, soft_code, 2, 0
            )
            self.assertTrue(ok)
            self.assertTrue(g_ok)
            self.assertFalse(l_ok)
            self.assertIn("SwitchGait(1011,2)=OK", detail)
            self.assertIn("已由软件限速接管", detail)

        # SwitchGait 失败必须返回 ok=False
        ok, g_ok, _, detail = teleop_remote.evaluate_run_mode_result(True, -1, True, 0, 2, 0)
        self.assertFalse(ok)
        self.assertFalse(g_ok)
        self.assertIn("当前步态/固件不支持(-1)", detail)

        # 无回执超时也必须返回 ok=False
        ok, _, _, detail = teleop_remote.evaluate_run_mode_result(False, None, True, 0, 0, 0)
        self.assertFalse(ok)
        self.assertIn("无回执(超时)", detail)


if __name__ == "__main__":
    unittest.main()
