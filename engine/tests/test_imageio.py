"""Atomic image saves: concurrent writers and short Windows file locks."""
from __future__ import annotations

import os
import tempfile
import threading
import unittest
from unittest import mock

import numpy as np

from ephoto_engine import imageio


def _img(v: int) -> np.ndarray:
    return np.full((64, 48, 3), v, np.uint8)


class AtomicSaveTests(unittest.TestCase):
    def test_concurrent_saves_to_one_path(self):
        # The editor can ask for the same preview twice at once. With a shared temp name this
        # failed on Windows (WinError 32) and could leave a half-written file.
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "proxy.jpg")
            errors: list[BaseException] = []
            barrier = threading.Barrier(8)

            def work(i: int) -> None:
                try:
                    barrier.wait()
                    for _ in range(10):
                        imageio.save_jpeg(_img(20 + i), path, 90)
                except BaseException as e:  # noqa: BLE001
                    errors.append(e)

            ts = [threading.Thread(target=work, args=(i,)) for i in range(8)]
            [t.start() for t in ts]
            [t.join() for t in ts]
            self.assertEqual(errors, [])
            self.assertEqual(imageio.image_size(path), (48, 64))  # a complete, readable JPEG
            self.assertEqual([f for f in os.listdir(d) if ".tmp-" in f], [])  # no temp files left

    def test_retries_a_short_lock(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "a.png")
            real = os.replace
            calls = {"n": 0}

            def flaky(src, dst):
                calls["n"] += 1
                if calls["n"] <= 3:
                    raise PermissionError(32, "The process cannot access the file")
                return real(src, dst)

            with mock.patch.object(imageio.os, "replace", flaky), mock.patch.object(imageio.time, "sleep"):
                imageio.save_png(_img(5), path)
            self.assertEqual(calls["n"], 4)
            self.assertTrue(os.path.exists(path))

    def test_gives_up_and_cleans_the_temp_file(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "a.png")

            def locked(src, dst):
                raise PermissionError(32, "locked")

            with mock.patch.object(imageio.os, "replace", locked), mock.patch.object(imageio.time, "sleep"):
                with self.assertRaises(PermissionError):
                    imageio.save_png(_img(5), path)
            self.assertEqual(os.listdir(d), [])


if __name__ == "__main__":
    unittest.main()
