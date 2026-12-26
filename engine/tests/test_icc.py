"""Photos with an embedded colour profile (iPhone, camera Adobe RGB) are converted to sRGB."""
from __future__ import annotations

import io
import os
import struct
import tempfile
import unittest

import numpy as np
from PIL import Image, ImageCms

from ephoto_engine import imageio


def _xyz(x: float, y: float, z: float) -> bytes:
    return b"XYZ " + bytes(4) + struct.pack(">3i", *(round(v * 65536) for v in (x, y, z)))


def _wide_profile() -> bytes:
    """A minimal RGB matrix profile with Display P3 primaries and gamma 2.2."""
    gamma = b"curv" + bytes(4) + struct.pack(">IH", 1, round(2.2 * 256)) + bytes(2)
    desc = b"desc" + bytes(4) + struct.pack(">I", 5) + b"wide\0" + bytes(78)
    tags = {
        b"desc": desc,
        b"wtpt": _xyz(0.9642, 1.0, 0.8249),
        b"rXYZ": _xyz(0.5151, 0.2412, -0.0011),
        b"gXYZ": _xyz(0.2920, 0.6922, 0.0419),
        b"bXYZ": _xyz(0.1571, 0.0666, 0.7841),
        b"rTRC": gamma,
        b"gTRC": gamma,
        b"bTRC": gamma,
    }
    table, data = b"", b""
    offset = 128 + 4 + 12 * len(tags)
    for sig, body in tags.items():
        table += sig + struct.pack(">II", offset + len(data), len(body))
        data += body + bytes(-len(body) % 4)
    header = bytearray(128)
    header[8:12] = struct.pack(">I", 0x02100000)
    header[12:24] = b"mntrRGB XYZ "
    header[36:40] = b"acsp"
    header[68:80] = struct.pack(">3i", round(0.9642 * 65536), 65536, round(0.8249 * 65536))
    body = struct.pack(">I", len(tags)) + table + data
    header[0:4] = struct.pack(">I", 128 + len(body))
    return bytes(header) + body


class EmbeddedProfileTests(unittest.TestCase):
    def _load(self, mode: str, color, icc: bytes | None) -> np.ndarray:
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "p.png")
            Image.new(mode, (8, 8), color).save(path, icc_profile=icc)
            return imageio.load_rgb(path)[0, 0].astype(int)

    def test_wide_gamut_colours_are_converted(self):
        plain = self._load("RGB", (200, 80, 80), None)
        converted = self._load("RGB", (200, 80, 80), _wide_profile())
        self.assertEqual(plain.tolist(), [200, 80, 80])
        self.assertGreater(converted[0], 208)  # the same numbers mean a stronger red in the wider space
        self.assertLess(converted[1], 76)

    def test_alpha_is_still_flattened_onto_white(self):
        self.assertEqual(self._load("RGBA", (200, 80, 80, 0), _wide_profile()).tolist(), [255, 255, 255])

    def test_srgb_and_unusable_profiles_leave_pixels_alone(self):
        srgb = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
        for icc in (srgb, b"not a profile"):
            self.assertEqual(self._load("RGB", (200, 80, 80), icc).tolist(), [200, 80, 80])


if __name__ == "__main__":
    unittest.main()
