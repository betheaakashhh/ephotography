"""What this PC can handle: memory, cores, graphics provider, and the tier (A-D) that follows from it.

Why: a studio PC with 4 or 8 GB of memory must not be asked to run the heaviest settings by default. The tier
gives the *ceiling* for working resolution, mirrored averaging and the hair pass (see ``adaptive.py`` for how a
photo that still fails is stepped down). The tier never raises anything above what the user chose.

  tier   typical PC                     ceiling (working resolution / mirrored average / hair pass / fine-hair matting)
  ----   ----------------------------   ------------------------------------------------------------------------------
  A      16 GB+ and 4+ cores            Maximum / yes / yes / yes
  B      12 GB, or 16 GB with 2 cores   Maximum / no  / yes / yes
  C      6-10 GB                        Balanced / no / yes (opt-in) / no
  D      4 GB or less                   Fast / no / no / no

The tier limits are first estimates, not measurements. What is measured: the PC's total memory (from the operating
system) and the cleanup stage's peak memory per working resolution (``MEMORY_GIB``, with ``bench/real.py --memory``).
What is only an allowance: the network's own memory (``NETWORK_HEADROOM_GIB``) until it has been measured on real
hardware (``scripts/inspect-model.py``). Set ``EPHOTO_TIER=A|B|C|D`` to force a tier (testing, support).
"""
from __future__ import annotations

import os
import platform
import subprocess
from dataclasses import dataclass
from typing import Dict, Optional

from . import runtime

GIB = 1024 ** 3

# Total memory (GiB, as the operating system reports it: a "16 GB" PC shows ~15.5) at which a tier starts.
# Installed memory is smaller than the sticker (graphics reserve, firmware), so the limits sit a little low.
TIER_MIN_GIB = (("A", 14.0), ("B", 10.0), ("C", 5.0), ("D", 0.0))
ORDER = "ABCD"  # strongest first


@dataclass(frozen=True)
class Tier:
    letter: str
    label: str
    max_quality: str   # highest working resolution preset
    flip: bool         # mirrored averaging allowed
    hair_pass: bool    # extra hair pass allowed
    budget_s: int      # a photo slower than this (without model loading) lowers the next photos by one step
    matte: bool = False  # fine-hair matting stage allowed (2.5.0; it also needs Maximum and the optional model)
    enhance_big: bool = False  # the large upscaling model (Enhance to 2K, 2.7.0) may be used; class C and D PCs use the small one


TIERS: Dict[str, Tier] = {
    "A": Tier("A", "strong", "max", True, True, 90, True, True),
    "B": Tier("B", "good", "max", False, True, 120, True, True),
    "C": Tier("C", "basic", "balanced", False, True, 150, False),
    "D": Tier("D", "minimal", "fast", False, False, 180, False),
}

# Peak memory (GiB) of everything except the AI network, per working-resolution preset. Measured with
# `python -m bench.real --memory` (a drawn 22 MP head-and-shoulders photo, Linux, Python + NumPy + OpenCV included):
#   fast 0.44   balanced 0.78   max 2.01
# The values below are those plus 25%. Run the same command on a Windows PC to compare.
MEMORY_GIB = {"fast": 0.6, "balanced": 1.0, "max": 2.6}
NETWORK_HEADROOM_GIB = 2.0   # allowance for the network and the system: an estimate until scripts/inspect-model.py has measured it


# ------------------------------------------------------------------ memory
def _parse_meminfo(text: str) -> Dict[str, float]:
    out: Dict[str, float] = {}
    for line in text.splitlines():
        key, _, rest = line.partition(":")
        parts = rest.split()
        if parts and parts[0].isdigit():
            out[key.strip()] = int(parts[0]) * 1024.0  # kB -> bytes
    return out


def memory_bytes() -> Dict[str, Optional[float]]:
    """{'total', 'available'} in bytes; None where the system does not say."""
    try:
        import psutil  # type: ignore

        vm = psutil.virtual_memory()
        return {"total": float(vm.total), "available": float(vm.available)}
    except Exception:  # noqa: BLE001
        pass
    try:
        if os.name == "nt":
            import ctypes

            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                            ("sullAvailExtendedVirtual", ctypes.c_ulonglong)]

            st = MEMORYSTATUSEX()
            st.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st))  # type: ignore[attr-defined]
            return {"total": float(st.ullTotalPhys), "available": float(st.ullAvailPhys)}
        if platform.system() == "Darwin":
            total = float(subprocess.check_output(["sysctl", "-n", "hw.memsize"], timeout=3).strip())
            return {"total": total, "available": None}
        with open("/proc/meminfo", encoding="ascii", errors="replace") as f:
            info = _parse_meminfo(f.read())
        return {"total": info.get("MemTotal"), "available": info.get("MemAvailable", info.get("MemFree"))}
    except Exception:  # noqa: BLE001
        return {"total": None, "available": None}


def peak_rss_gib() -> Optional[float]:
    """Highest memory this process has used so far (GiB)."""
    try:
        import psutil  # type: ignore

        mi = psutil.Process().memory_info()
        peak = getattr(mi, "peak_wset", None)  # Windows
        if peak:
            return peak / GIB
    except Exception:  # noqa: BLE001
        pass
    try:
        import resource  # POSIX only

        v = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return (v if platform.system() == "Darwin" else v * 1024) / GIB
    except Exception:  # noqa: BLE001
        return None


# ------------------------------------------------------------------- tiers
def classify(total_gib: Optional[float], cores: int) -> str:
    """Tier letter from total memory (GiB) and physical cores. Unknown memory counts as a basic PC (C):
    a wrong guess towards "lighter" costs some sharpness, a wrong guess towards "heavier" can crash a photo."""
    if total_gib is None or total_gib <= 0:
        return "C"
    letter = next(l for l, lo in TIER_MIN_GIB if total_gib >= lo)
    i = ORDER.index(letter)
    if cores <= 2 and i < len(ORDER) - 1:
        i += 1  # a slow CPU makes the heavy settings take minutes per photo
    return ORDER[i]


def tier_for(total_gib: Optional[float], cores: int) -> Tier:
    forced = os.environ.get("EPHOTO_TIER", "").strip().upper()
    return TIERS[forced] if forced in TIERS else TIERS[classify(total_gib, cores)]


def fits(quality: str, available_gib: Optional[float]) -> bool:
    """Is there enough free memory right now for the cleanup stage of ``quality`` plus the network allowance?"""
    if available_gib is None:
        return True
    return available_gib >= MEMORY_GIB.get(quality, MEMORY_GIB["balanced"]) + NETWORK_HEADROOM_GIB


def available_gib() -> Optional[float]:
    a = memory_bytes()["available"]
    return None if a is None else a / GIB


def probe() -> Dict[str, object]:
    """Everything the app shows and logs about this PC. Cheap (a few ms), safe to call at any time."""
    mem = memory_bytes()
    total = None if mem["total"] is None else mem["total"] / GIB
    avail = None if mem["available"] is None else mem["available"] / GIB
    cores = runtime.physical_cores()
    tier = tier_for(total, cores)
    providers = [p for p in runtime.available_providers() if p in runtime.GPU_PROVIDERS]
    return {
        "ramGiB": None if total is None else round(total, 1),
        "availableGiB": None if avail is None else round(avail, 1),
        "cores": cores,
        "gpuProviders": providers,
        "tier": tier.letter,
        "label": tier.label,
        "caps": {"quality": tier.max_quality, "flip": tier.flip, "hairPass": tier.hair_pass, "matte": tier.matte,
                 "enhanceBig": tier.enhance_big},
        "budgetSeconds": tier.budget_s,
        "forced": os.environ.get("EPHOTO_TIER", "").strip().upper() in TIERS,
    }


def describe(info: Dict[str, object]) -> str:
    """One line for the Output log."""
    ram = f"{info['ramGiB']} GB memory" if info.get("ramGiB") else "memory unknown"
    gpu = ", ".join(str(p).replace("ExecutionProvider", "") for p in info.get("gpuProviders") or []) or "no GPU"
    caps = info["caps"]  # type: ignore[index]
    names = {"fast": "Fast", "balanced": "Balanced", "max": "Maximum"}
    return (f"This PC: {ram}, {info['cores']} cores, {gpu} -> class {info['tier']} ({info['label']}); "
            f"highest working resolution: {names[caps['quality']]}"  # type: ignore[index]
            f"{'' if caps['flip'] else ', no mirrored averaging'}"  # type: ignore[index]
            f"{'' if caps['hairPass'] else ', no extra hair pass'}"  # type: ignore[index]
            f"{'' if caps['matte'] else ', no fine-hair matting'}")  # type: ignore[index]
