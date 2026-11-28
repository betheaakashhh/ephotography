"""ONNX Runtime session management.

Speed decisions (no cloud GPU needed - everything runs on the user's PC):
  * sessions are created once and cached (model load is the slowest step)
  * GPU execution providers are used automatically when present:
      Windows -> DirectML (any DX12 GPU: NVIDIA / AMD / Intel iGPU)
      NVIDIA  -> CUDA
      macOS   -> CoreML (Apple Neural Engine / GPU)
    and we silently fall back to CPU if a provider fails to initialise
  * CPU sessions use all physical cores with full graph optimisation
"""
from __future__ import annotations

import os
import platform
import threading
from collections import OrderedDict
from typing import Dict, List, Optional, Tuple

try:
    import onnxruntime as ort  # type: ignore
except Exception:  # noqa: BLE001  - engine still works in "classic" mode without ORT
    ort = None

GPU_PROVIDERS = (
    "CUDAExecutionProvider",
    "DmlExecutionProvider",
    "CoreMLExecutionProvider",
    "ROCMExecutionProvider",
)


def available() -> bool:
    return ort is not None


def available_providers() -> List[str]:
    return list(ort.get_available_providers()) if ort else []


def physical_cores() -> int:
    try:
        import psutil  # type: ignore

        n = psutil.cpu_count(logical=False)
        if n:
            return int(n)
    except Exception:  # noqa: BLE001
        pass
    n = os.cpu_count() or 2
    return max(1, n // 2 if n >= 8 else n)


def pick_providers(device: str = "auto") -> List[str]:
    avail = available_providers()
    order: List[str] = []
    if device in ("auto", "gpu"):
        order += [p for p in GPU_PROVIDERS if p in avail]
    order.append("CPUExecutionProvider")
    return order


class SessionCache:
    """Small LRU of ONNX sessions keyed by (model path, device)."""

    def __init__(self, capacity: int = 2):
        self.capacity = capacity
        self._items: "OrderedDict[Tuple[str, str], object]" = OrderedDict()
        self._lock = threading.Lock()
        self.last_providers: Dict[str, List[str]] = {}

    def get(self, path: str, device: str = "auto", threads: Optional[int] = None):
        if ort is None:
            raise RuntimeError("onnxruntime is not installed")
        key = (os.path.abspath(path), device)
        with self._lock:
            if key in self._items:
                self._items.move_to_end(key)
                return self._items[key]
        sess = self._create(path, device, threads)
        with self._lock:
            self._items[key] = sess
            self._items.move_to_end(key)
            while len(self._items) > self.capacity:
                self._items.popitem(last=False)
        return sess

    def clear(self) -> None:
        with self._lock:
            self._items.clear()

    def _create(self, path: str, device: str, threads: Optional[int]):
        providers = pick_providers(device)
        errors = []
        # try the preferred chain first, then CPU only
        for chain in (providers, ["CPUExecutionProvider"]):
            so = ort.SessionOptions()
            so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            so.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
            so.intra_op_num_threads = int(threads or physical_cores())
            so.inter_op_num_threads = 1
            if "DmlExecutionProvider" in chain:
                so.enable_mem_pattern = False  # required by DirectML
            so.log_severity_level = 3
            try:
                sess = ort.InferenceSession(path, sess_options=so, providers=chain)
                self.last_providers[os.path.abspath(path)] = sess.get_providers()
                return sess
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{chain}: {exc}")
                if chain == ["CPUExecutionProvider"]:
                    break
        raise RuntimeError("Could not load model: " + " | ".join(errors))


SESSIONS = SessionCache()


def system_info() -> Dict[str, object]:
    return {
        "platform": platform.system(),
        "machine": platform.machine(),
        "python": platform.python_version(),
        "onnxruntime": getattr(ort, "__version__", None),
        "providers": available_providers(),
        "gpu": any(p in available_providers() for p in GPU_PROVIDERS),
        "cores": physical_cores(),
        "logicalCores": os.cpu_count(),
    }
