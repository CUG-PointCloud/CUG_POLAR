import io
import struct
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import viewer


class TransportProtocolTest(unittest.TestCase):
    def test_ws_accept_key_rfc6455(self):
        # RFC 6455 官方示例向量
        key = "dGhlIHNhbXBsZSBub25jZQ=="
        self.assertEqual(viewer.ws_accept_key(key), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")

    def test_ws_encode_binary_lengths(self):
        small = b"hello"
        f1 = viewer.ws_encode_binary(small)
        self.assertEqual(f1[0], 0x82)
        self.assertEqual(f1[1], 5)
        self.assertEqual(f1[2:], small)

        mid = b"A" * 1024
        f2 = viewer.ws_encode_binary(mid)
        self.assertEqual(f2[0], 0x82)
        self.assertEqual(f2[1], 126)
        self.assertEqual(struct.unpack("!H", f2[2:4])[0], 1024)
        self.assertEqual(f2[4:], mid)

        big = b"B" * 70000
        f3 = viewer.ws_encode_binary(big)
        self.assertEqual(f3[0], 0x82)
        self.assertEqual(f3[1], 127)
        self.assertEqual(struct.unpack("!Q", f3[2:10])[0], 70000)
        self.assertEqual(len(f3[10:]), 70000)

    def test_g2wb_frame_roundtrip_and_validation(self):
        payload = b'{"radar":[]}'
        frame = viewer.encode_g2wb_frame(viewer.MSG_TELEMETRY_JSON, payload)
        self.assertEqual(frame[:4], b"G2WB")
        parsed = viewer.decode_g2wb_header(frame[:9])
        self.assertEqual(parsed, (viewer.MSG_TELEMETRY_JSON, len(payload)))
        self.assertIsNone(viewer.decode_g2wb_header(b"BAD!xxxxx"))
        bad_len = b"G2WB" + struct.pack("<BI", 1, viewer.MAX_G2WB_PAYLOAD + 1)
        self.assertIsNone(viewer.decode_g2wb_header(bad_len))


if __name__ == "__main__":
    unittest.main()
