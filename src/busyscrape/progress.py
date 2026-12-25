"""Progress, throughput, and smoothed ETA formatting utilities."""

from __future__ import annotations

import math
import time
from typing import Callable


def format_duration(seconds: float | None) -> str:
    """Format a duration in seconds as ``MM:SS`` or ``Hh MMm SSs``."""
    if seconds is None or not math.isfinite(seconds) or seconds < 0:
        return "--:--"
    total_sec = int(round(seconds))
    hours, rem = divmod(total_sec, 3600)
    minutes, secs = divmod(rem, 60)
    if hours > 0:
        return f"{hours}h {minutes:02d}m {secs:02d}s"
    return f"{minutes:02d}:{secs:02d}"


class ProgressTracker:
    """Tracks item progress, throughput, elapsed time, and smoothed ETA."""

    def __init__(
        self,
        total: int | None = None,
        *,
        clock: Callable[[], float] = time.monotonic,
        ema_alpha: float = 0.2,
    ) -> None:
        self.total = total
        self._clock = clock
        self._alpha = ema_alpha
        self.completed = 0
        self.start_time = self._clock()
        self._last_time = self.start_time
        self._ema_dt: float | None = None

    def set_total(self, total: int | None) -> None:
        """Update expected total count dynamically."""
        self.total = total

    def update(self, n: int = 1) -> None:
        """Advance completed count by ``n`` and update EMA duration."""
        if n <= 0:
            return
        now = self._clock()
        dt_per_item = max(0.0, now - self._last_time) / n
        if self._ema_dt is None:
            self._ema_dt = dt_per_item
        else:
            self._ema_dt = self._alpha * dt_per_item + (1.0 - self._alpha) * self._ema_dt
        self._last_time = now
        self.completed += n

    def elapsed(self) -> float:
        """Return elapsed seconds since tracker creation."""
        return max(0.0, self._clock() - self.start_time)

    def rate(self) -> float:
        """Return average throughput in items per second."""
        el = self.elapsed()
        if el <= 0 or self.completed <= 0:
            return 0.0
        return self.completed / el

    def _effective_rate(self) -> float:
        avg = self.rate()
        if self._ema_dt is not None and self._ema_dt > 0:
            ema_rate = 1.0 / self._ema_dt
            if avg > 0:
                return 0.5 * avg + 0.5 * ema_rate
            return ema_rate
        return avg

    def eta_seconds(self) -> float | None:
        """Estimate remaining seconds until completion."""
        if self.total is None or self.completed <= 0:
            return None
        if self.completed >= self.total:
            return 0.0
        eff_rate = self._effective_rate()
        if eff_rate <= 0:
            return None
        return (self.total - self.completed) / eff_rate

    def pct(self) -> float | None:
        """Return completion percentage (0..100)."""
        if self.total is None or self.total <= 0:
            return None
        return min(100.0, (self.completed / self.total) * 100.0)

    def format_count(self) -> str:
        """Format completed/total count with percentage."""
        if self.total is None:
            return str(self.completed)
        pct = self.pct()
        if pct is None:
            return f"{self.completed}/{self.total}"
        return f"{self.completed}/{self.total} ({pct:.1f}%)"

    def format_metrics(self, unit: str = "items", *, eta_override: float | None = None) -> str:
        """Format throughput, elapsed time, and ETA into a compact suffix."""
        eta = eta_override if eta_override is not None else self.eta_seconds()
        return (
            f"{self.rate():.2f} {unit}/s | "
            f"elapsed {format_duration(self.elapsed())} | "
            f"ETA {format_duration(eta)}"
        )
