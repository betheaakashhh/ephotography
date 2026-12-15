"""engine.shutdown must end the engine quietly.

The app stops the engine by sending ``engine.shutdown`` and closing its pipe (every restart and every quit).
The engine used to close its own input inside the handler, so the read loop that called it then tripped over the
closed file and printed a ``ValueError: readline of closed file`` traceback into the log each time.

Run from the engine folder:  python -m unittest tests.test_rpc_shutdown -v
"""
import io
import json
import unittest

from ephoto_engine.rpc import Server


def _lines(*messages):
    return b"".join(json.dumps(m).encode() + b"\n" for m in messages)


def _replies(out: io.BytesIO):
    return [json.loads(line) for line in out.getvalue().splitlines() if line.strip()]


class ShutdownTest(unittest.TestCase):
    def _serve(self, data: bytes):
        out = io.BytesIO()
        server = Server(inp=io.BytesIO(data), out=out, heavy_workers=1, light_workers=1)
        server.method("ping")(lambda params, ctx: "pong")
        server.serve_forever()
        return _replies(out)

    def test_shutdown_returns_without_an_error(self):
        replies = self._serve(_lines({"jsonrpc": "2.0", "id": 1, "method": "engine.shutdown", "params": {}}))
        self.assertTrue(any(r.get("id") == 1 and r.get("result") is True for r in replies))

    def test_nothing_after_the_shutdown_is_run(self):
        replies = self._serve(_lines(
            {"jsonrpc": "2.0", "id": 1, "method": "engine.shutdown", "params": {}},
            {"jsonrpc": "2.0", "id": 2, "method": "ping", "params": {}},
        ))
        self.assertFalse(any(r.get("id") == 2 for r in replies))

    def test_closing_the_pipe_still_ends_the_loop(self):
        replies = self._serve(_lines({"jsonrpc": "2.0", "id": 1, "method": "ping", "params": {}}))
        self.assertTrue(any(r.get("id") == 1 and r.get("result") == "pong" for r in replies))

    def test_an_input_closed_under_the_loop_is_not_an_error(self):
        out = io.BytesIO()
        inp = io.BytesIO(b"")
        server = Server(inp=inp, out=out, heavy_workers=1, light_workers=1)
        inp.close()
        server.serve_forever()  # must return, not raise


if __name__ == "__main__":
    unittest.main()
