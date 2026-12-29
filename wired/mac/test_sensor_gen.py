import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sensor_gen


class SensorGenTest(unittest.TestCase):
    def test_valid_default_and_script(self):
        cfg = sensor_gen.validate_sensor_config(sensor_gen.DEFAULT_CONFIG)
        self.assertEqual(cfg["lidar"]["ip"], "192.168.123.20")
        self.assertFalse(cfg["camera"]["enable_imu"])
        yml = sensor_gen.render_sensor_yaml(cfg)
        sh = sensor_gen.render_restart_script(cfg)
        self.assertIn("192.168.123.20", yml)
        self.assertIn("uvc_backend:=v4l2 ldp_power_level:=2", sh)
        self.assertIn("user_config.yaml.orig", sh)
        self.assertIn("enable_accel:=false", sh)

    def test_enable_imu_args(self):
        raw = json_copy(sensor_gen.DEFAULT_CONFIG)
        raw["camera"]["enable_imu"] = True
        raw["camera"]["hz"] = 200
        raw["camera"]["g"] = 8
        raw["camera"]["dps"] = 1000
        sh = sensor_gen.render_restart_script(raw)
        self.assertIn("enable_accel:=true enable_gyro:=true", sh)
        self.assertIn("accel_rate:=200hz gyro_rate:=200hz", sh)
        self.assertIn("accel_range:=8g gyro_range:=1000dps", sh)

    def test_reject_injection_and_invalid_ranges(self):
        bad = json_copy(sensor_gen.DEFAULT_CONFIG)
        bad["lidar"]["ip"] = "192.168.123.20; rm -rf /"
        with self.assertRaises(ValueError):
            sensor_gen.validate_sensor_config(bad)

        bad2 = json_copy(sensor_gen.DEFAULT_CONFIG)
        bad2["body"]["nic"] = "eth0 && whoami"
        with self.assertRaises(ValueError):
            sensor_gen.validate_sensor_config(bad2)

        bad3 = json_copy(sensor_gen.DEFAULT_CONFIG)
        bad3["lidar"]["min"] = 10
        bad3["lidar"]["max"] = 5
        with self.assertRaises(ValueError):
            sensor_gen.validate_sensor_config(bad3)

        bad4 = json_copy(sensor_gen.DEFAULT_CONFIG)
        bad4["body"]["vx"] = 2.0
        with self.assertRaises(ValueError):
            sensor_gen.validate_sensor_config(bad4)


def json_copy(d):
    import json
    return json.loads(json.dumps(d))


if __name__ == "__main__":
    unittest.main()
