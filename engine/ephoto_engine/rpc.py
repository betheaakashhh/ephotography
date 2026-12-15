"""Line-delimited JSON-RPC 2.0 over stdin/stdout.

Why stdio instead of HTTP?
  * no port to pick, no firewall prompt on Windows, no CORS
  * the parent (Electron) owns the process lifetime - if the app dies, stdin
    closes and the engine exits on its own
  * images are never sent over the pipe; both processes share the local disk,
    so requests carry *file paths* only (zero-copy, no base64 overhead)

Two executors keep the UI responsive while a batch is running:
  * ``heavy``  - 1 worker, AI inference (ONNX sessions are used serially)
  * ``light``  - 2 workers, compose / sheet render / quick ops
"""
from __future__ import annotations

import json
import sys
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict, Optional


class RpcError(Exception):
    def __init__(self, code: int, message: str, data: Any = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data


class Cancelled(Exception):
    """Raised inside a handler when the client sent ``$/cancel``."""


# JSON-RPC / LSP-style error codes
PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603
APP_ERROR = -32000
REQUEST_CANCELLED = -32800


class Context:
    """Per-request helper passed to every handler."""

    def __init__(self, server: "Server", req_id: Any):
        self.server = server
        self.id = req_id
        self.cancelled = threading.Event()
        self._last_progress = 0.0

    def progress(self, stage: str, pct: float, **extra: Any) -> None:
        # throttle to ~20 msgs/s so a fast loop cannot flood the pipe
        now = time.monotonic()
        if pct < 100 and now - self._last_progress < 0.05:
            return
        self._last_progress = now
        self.server.notify("$/progress", {"id": self.id, "stage": stage, "pct": round(float(pct), 1), **extra})

    def check(self) -> None:
        if self.cancelled.is_set():
            raise Cancelled()

    def log(self, message: str, level: str = "info") -> None:
        self.server.notify("$/log", {"level": level, "message": message})


Handler = Callable[[Dict[str, Any], Context], Any]


class Server:
    def __init__(self, inp=None, out=None, heavy_workers: int = 1, light_workers: int = 2):
        self.inp = inp or sys.stdin.buffer
        self.out = out or sys.stdout.buffer
        self._methods: Dict[str, tuple[Handler, bool]] = {}
        self._out_lock = threading.Lock()
        self._active: Dict[Any, Context] = {}
        self._active_lock = threading.Lock()
        self.heavy = ThreadPoolExecutor(max_workers=heavy_workers, thread_name_prefix="heavy")
        self.light = ThreadPoolExecutor(max_workers=light_workers, thread_name_prefix="light")
        self._stop = threading.Event()

    # ------------------------------------------------------------------ api
    def method(self, name: str, heavy: bool = False):
        def deco(fn: Handler) -> Handler:
            self._methods[name] = (fn, heavy)
            return fn

        return deco

    def send(self, obj: Dict[str, Any]) -> None:
        data = json.dumps(obj, separators=(",", ":"), default=_json_default).encode("utf-8") + b"\n"
        with self._out_lock:
            self.out.write(data)
            self.out.flush()

    def notify(self, method: str, params: Any) -> None:
        self.send({"jsonrpc": "2.0", "method": method, "params": params})

    # ---------------------------------------------------------------- loop
    def serve_forever(self) -> None:
        self.notify("$/ready", {"pid": _pid(), "methods": sorted(self._methods)})
        while not self._stop.is_set():
            try:
                raw = self.inp.readline()
            except ValueError:  # the input was closed under the loop: that is a stop, not an error
                break
            if not raw:  # the app closed its end of the pipe
                break
            line = raw.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception as exc:  # noqa: BLE001
                self.send({"jsonrpc": "2.0", "id": None, "error": {"code": PARSE_ERROR, "message": str(exc)}})
                continue
            self._dispatch(msg)
        self.shutdown()

    def shutdown(self) -> None:
        self._stop.set()
        with self._active_lock:
            for ctx in self._active.values():
                ctx.cancelled.set()
        self.heavy.shutdown(wait=False, cancel_futures=True)
        self.light.shutdown(wait=False, cancel_futures=True)

    # ------------------------------------------------------------ internal
    def _dispatch(self, msg: Dict[str, Any]) -> None:
        method = msg.get("method")
        req_id = msg.get("id")
        params = msg.get("params") or {}

        if method == "$/cancel":
            target = params.get("id")
            with self._active_lock:
                ctx = self._active.get(target)
            if ctx:
                ctx.cancelled.set()
            return
        if method == "engine.shutdown":
            self.send({"jsonrpc": "2.0", "id": req_id, "result": True})
            self._stop.set()  # the read loop ends on this; the input is left open (closing it here broke the loop)
            return

        entry = self._methods.get(method or "")
        if entry is None:
            if req_id is not None:
                self.send({"jsonrpc": "2.0", "id": req_id,
                           "error": {"code": METHOD_NOT_FOUND, "message": f"Unknown method: {method}"}})
            return

        fn, heavy = entry
        ctx = Context(self, req_id)
        if req_id is not None:
            with self._active_lock:
                self._active[req_id] = ctx
        (self.heavy if heavy else self.light).submit(self._run, fn, params, ctx)

    def _run(self, fn: Handler, params: Dict[str, Any], ctx: Context) -> None:
        try:
            ctx.check()
            result = fn(params, ctx)
            if ctx.id is not None:
                self.send({"jsonrpc": "2.0", "id": ctx.id, "result": result})
        except Cancelled:
            if ctx.id is not None:
                self.send({"jsonrpc": "2.0", "id": ctx.id,
                           "error": {"code": REQUEST_CANCELLED, "message": "Cancelled"}})
        except RpcError as exc:
            if ctx.id is not None:
                self.send({"jsonrpc": "2.0", "id": ctx.id,
                           "error": {"code": exc.code, "message": exc.message, "data": exc.data}})
        except Exception as exc:  # noqa: BLE001
            tb = traceback.format_exc()
            sys.stderr.write(tb)
            if ctx.id is not None:
                self.send({"jsonrpc": "2.0", "id": ctx.id,
                           "error": {"code": APP_ERROR, "message": f"{type(exc).__name__}: {exc}", "data": {"trace": tb}}})
        finally:
            with self._active_lock:
                self._active.pop(ctx.id, None)


def _json_default(o: Any):
    try:
        import numpy as np  # local import keeps rpc.py dependency-free

        if isinstance(o, np.generic):
            return o.item()
        if isinstance(o, np.ndarray):
            return o.tolist()
    except Exception:  # noqa: BLE001
        pass
    return str(o)


def _pid() -> int:
    import os

    return os.getpid()
