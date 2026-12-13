"""ONNX Runtime session management.

Speed decisions (no cloud GPU needed - everything runs on the user's PC):
  * sessions are created once and cached (model load is the slowest step)
  * GPU execution providers are used automatically when present:
      Windows -> DirectML (any DX12 GPU: NVIDIA / AMD / Intel iGPU)
      NVIDIA  -> CUDA
      macOS   -> CoreML (Apple Neural Engine / GPU)
    and we fall back to CPU if a provider fails to initialise *or* fails while
    running (e.g. DirectML "not enough memory" on an integrated GPU with a big
    model). A model that failed on the GPU is remembered (GPU_BLOCKED, persisted
    by the app) so later runs go straight to CPU instead of failing again.
  * CPU sessions use all physical cores with full graph optimisation
"""
from __future__ import annotations

import os
import platform
import threading
from collections import OrderedDict
from typing import Callable, Dict, List, Optional, Tuple

try:
    import onnxruntime as ort  # type: ignore

    # ORT's own C++ logger prints coloured "[E:onnxruntime ...]" lines to stderr for errors we
    # already catch and handle in Python - keep the app log readable (4 = fatal only).
    try:
        ort.set_default_logger_severity(4)
    except Exception:  # noqa: BLE001
        pass
except Exception:  # noqa: BLE001  - engine still works in "classic" mode without ORT
    ort = None

GPU_PROVIDERS = (
    "CUDAExecutionProvider",
    "DmlExecutionProvider",
    "CoreMLExecutionProvider",
    "ROCMExecutionProvider",
)


# Models (by absolute path) that failed on the GPU in this install -> run them on CPU.
GPU_BLOCKED: Dict[str, str] = {}
# Called as on_gpu_fallback(model_path, reason) when a model is moved from GPU to CPU.
on_gpu_fallback: Optional[Callable[[str, str], None]] = None

OOM_HINTS = ("not enough memory", "out of memory", "outofmemory", "insufficient memory", "failed to allocate",
             "unable to allocate", "cannot allocate memory", "bad allocation", "bad_alloc", "memoryallocation",
             "8007000e")


def is_oom(exc: BaseException) -> bool:
    """Did this error come from running out of memory (Python, NumPy, OpenCV, ONNX Runtime or DirectML)?"""
    if isinstance(exc, MemoryError):
        return True
    msg = f"{type(exc).__name__} {exc}".lower()
    return any(h in msg for h in OOM_HINTS)


def friendly_gpu_reason(exc: BaseException) -> str:
    msg = str(exc).lower()
    if is_oom(exc):
        return "the graphics card ran out of memory"
    if any(h in msg for h in ("887a0005", "887a0006", "device removed", "device hung")):
        return "the graphics driver reset"
    return "the GPU driver reported an error"


def block_gpu(path: str, reason: str) -> None:
    GPU_BLOCKED[os.path.abspath(path)] = reason
    SESSIONS.drop(path)
    cb = on_gpu_fallback
    if cb:
        try:
            cb(path, reason)
        except Exception:  # noqa: BLE001
            pass


def set_gpu_blocked(paths: List[str]) -> None:
    GPU_BLOCKED.clear()
    for p in paths or []:
        GPU_BLOCKED[os.path.abspath(p)] = "remembered"


def has_gpu(providers: List[str]) -> bool:
    return any(p in GPU_PROVIDERS for p in providers)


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


def choose_providers(path: str, device: str = "auto") -> Tuple[str, List[str]]:
    """Where does this model run? The one place that decides; everything else asks here.

    The CPU is used when the user asked for it, or when this model already failed on the GPU on this PC
    (``GPU_BLOCKED``, remembered by the app across restarts). Otherwise the graphics providers that exist
    (CUDA, DirectML, CoreML, ROCm) come first and the CPU is the last link of the chain.
    Returns (device the session is cached under, provider chain)."""
    if device != "cpu" and os.path.abspath(path) in GPU_BLOCKED:
        device = "cpu"
    return device, pick_providers(device)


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
        device, providers = choose_providers(path, device)
        key = (os.path.abspath(path), device)
        with self._lock:
            if key in self._items:
                self._items.move_to_end(key)
                return self._items[key]
        sess = self._create(path, providers, threads)
        with self._lock:
            self._items[key] = sess
            self._items.move_to_end(key)
            while len(self._items) > self.capacity:
                self._items.popitem(last=False)
        return sess

    def clear(self) -> None:
        with self._lock:
            self._items.clear()

    def drop(self, path: str) -> None:
        """Forget every session of one model (frees GPU memory before a CPU retry)."""
        ap = os.path.abspath(path)
        with self._lock:
            for key in [k for k in self._items if k[0] == ap]:
                del self._items[key]

    def _create(self, path: str, providers: List[str], threads: Optional[int]):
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
            so.log_severity_level = 4  # errors are raised to Python and reported by us
            try:
                sess = ort.InferenceSession(path, sess_options=so, providers=chain)
                self.last_providers[os.path.abspath(path)] = sess.get_providers()
                if chain is not providers and has_gpu(providers):
                    # GPU could not even load the model -> remember, like a failed run
                    GPU_BLOCKED[os.path.abspath(path)] = errors[-1] if errors else "load failed"
                    cb = on_gpu_fallback
                    if cb:
                        try:
                            cb(path, friendly_gpu_reason(Exception(errors[-1] if errors else "")))
                        except Exception:  # noqa: BLE001
                            pass
                return sess
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{chain}: {exc}")
                if chain == ["CPUExecutionProvider"] or not has_gpu(chain):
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
        "gpuBlocked": sorted(GPU_BLOCKED),
    }
