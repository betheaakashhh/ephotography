"""Matching the work to the PC: what a photo is asked to do, the ceiling of this PC, and stepping down.

A "plan" is the three things that make a photo heavier: the working resolution, the extra hair pass and the
mirrored averaging. Three rules use it:

  1. ceiling   - the PC's tier (``hardware.py``) caps the plan the user asked for.
  2. memory    - if a photo runs out of memory, retry it one working-resolution step lower
                 (the extras do not change the peak memory, the working image does).
  3. slowness  - if a photo took longer than the time budget, the next photos start one step lighter:
                 first the mirrored averaging goes, then the hair pass, then the working resolution.

The plan a request was lowered to is remembered per (model, requested plan) until the app restarts, and it never
goes back up by itself, so a PC that struggled once does not struggle again on every photo. Changing the settings
makes a new requested plan, which starts fresh. Nothing here changes a photo that is not adapted (``adapt`` off in the request).
"""
from __future__ import annotations

import threading
from dataclasses import dataclass, replace
from typing import Dict, List, Optional, Tuple

from . import hardware

QUALITY_ORDER = ("fast", "balanced", "max")  # lightest first
QUALITY_NAME = {"fast": "Fast", "balanced": "Balanced", "max": "Maximum"}


@dataclass(frozen=True)
class Plan:
    quality: str
    hair_pass: bool
    flip: bool

    def describe(self) -> str:
        extras = [n for on, n in ((self.hair_pass, "extra hair pass"), (self.flip, "mirrored averaging")) if on]
        return QUALITY_NAME.get(self.quality, self.quality) + (" + " + " + ".join(extras) if extras else "")


def requested_plan(p: Dict[str, object]) -> Plan:
    """The plan a request asks for. The extras default to on in Maximum, as the pipeline always did."""
    quality = str(p.get("quality") or "balanced")
    if quality not in QUALITY_ORDER:
        quality = "balanced"
    return Plan(quality, bool(p.get("hairPass", quality == "max")), bool(p.get("flipAverage", quality == "max")))


def apply_ceiling(plan: Plan, tier: hardware.Tier) -> Tuple[Plan, List[str]]:
    """Cap ``plan`` to what the tier allows. Returns the plan and the plain-language reasons for each change."""
    notes: List[str] = []
    out = plan
    if QUALITY_ORDER.index(out.quality) > QUALITY_ORDER.index(tier.max_quality):
        notes.append(f"working resolution {QUALITY_NAME[out.quality]} -> {QUALITY_NAME[tier.max_quality]}")
        out = replace(out, quality=tier.max_quality)
    if out.flip and not tier.flip:
        notes.append("mirrored averaging off")
        out = replace(out, flip=False)
    if out.hair_pass and not tier.hair_pass:
        notes.append("extra hair pass off")
        out = replace(out, hair_pass=False)
    return out, notes


def lower_quality(plan: Plan) -> Optional[Plan]:
    i = QUALITY_ORDER.index(plan.quality)
    return replace(plan, quality=QUALITY_ORDER[i - 1]) if i > 0 else None


def step_down(plan: Plan) -> Optional[Plan]:
    """One step lighter for slowness: mirrored averaging, then the hair pass, then the working resolution."""
    if plan.flip:
        return replace(plan, flip=False)
    if plan.hair_pass:
        return replace(plan, hair_pass=False)
    return lower_quality(plan)


def fit_memory(plan: Plan, available_gib: Optional[float]) -> Tuple[Plan, Optional[str]]:
    """Lower the working resolution until the cleanup stage fits into the memory that is free right now."""
    out = plan
    while not hardware.fits(out.quality, available_gib):
        lower = lower_quality(out)
        if lower is None:
            break
        out = lower
    if out.quality != plan.quality:
        return out, f"only {available_gib:.1f} GB of memory is free"
    return out, None


class Governor:
    """Remembers how far each requested plan has been lowered in this session (per model)."""

    def __init__(self) -> None:
        self._plans: Dict[Tuple[str, Plan], Plan] = {}
        self._lock = threading.Lock()

    def current(self, key: str, requested: Plan) -> Plan:
        with self._lock:
            return self._plans.get((key, requested), requested)

    def remember(self, key: str, requested: Plan, plan: Plan) -> None:
        with self._lock:
            self._plans[(key, requested)] = plan

    def reset(self) -> None:
        with self._lock:
            self._plans.clear()


GOVERNOR = Governor()


def is_slow(seconds: float, budget: float) -> bool:
    return budget > 0 and seconds > budget
