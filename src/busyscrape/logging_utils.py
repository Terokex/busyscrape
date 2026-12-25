"""Centralized, stage-tagged, terminal-colorized logging utilities for ``busyscrape``."""

from __future__ import annotations

import logging
import os
import sys
import time
from typing import Callable, TextIO

STAGE_TAGS: dict[str, str] = {
    "busyscrape.cli": "CLI",
    "busyscrape.db": "DB",
    "busyscrape.geo": "GEO",
    "busyscrape.url_utils": "URL",
    "busyscrape.filters": "FILTER",
    "busyscrape.osm": "OSM",
    "busyscrape.overture": "OVERTURE",
    "busyscrape.dedup": "DEDUP",
    "busyscrape.search_providers": "SEARCH",
    "busyscrape.enrich_search": "SEARCH",
    "busyscrape.prober": "PROBE",
    "busyscrape.enricher": "ENRICH",
    "busyscrape.exporter": "EXPORT",
    "busyscrape.llm_client": "LLM",
    "busyscrape.rater": "RATE",
    "busyscrape.progress": "PROGRESS",
    "busyscrape.logging_utils": "LOG",
}

_RESET = "\033[0m"
_DIM = "\033[2m"
_LEVEL_COLORS: dict[int, str] = {
    logging.DEBUG: "\033[36m",
    logging.INFO: "\033[32m",
    logging.WARNING: "\033[33m",
    logging.ERROR: "\033[31m",
    logging.CRITICAL: "\033[1;31m",
}
_TAG_COLORS: dict[str, str] = {
    "CLI": "\033[1;37m",
    "DB": "\033[34m",
    "GEO": "\033[36m",
    "URL": "\033[36m",
    "FILTER": "\033[33m",
    "OSM": "\033[1;36m",
    "OVERTURE": "\033[1;35m",
    "DEDUP": "\033[33m",
    "SEARCH": "\033[1;34m",
    "PROBE": "\033[1;36m",
    "ENRICH": "\033[1;32m",
    "EXPORT": "\033[1;32m",
    "LLM": "\033[35m",
    "RATE": "\033[1;33m",
    "PROGRESS": "\033[37m",
    "APP": "\033[37m",
}


def get_stage_tag(logger_name: str) -> str:
    """Resolve a dotted logger name into a short uppercase stage tag."""
    if logger_name in STAGE_TAGS:
        return STAGE_TAGS[logger_name]
    for prefix, tag in STAGE_TAGS.items():
        if logger_name.startswith(prefix):
            return tag
    return "APP"


def should_use_color(stream: TextIO | None, no_color: bool = False) -> bool:
    """Determine whether ANSI color escapes should be emitted for ``stream``."""
    if no_color or os.environ.get("NO_COLOR") or stream is None:
        return False
    isatty = getattr(stream, "isatty", None)
    return bool(isatty and isatty())


class StageFormatter(logging.Formatter):
    """Formats log records with timestamps, level, and stage tags."""

    def __init__(
        self,
        *,
        use_color: bool = False,
        include_logger_name: bool = False,
        datefmt: str = "%H:%M:%S",
    ) -> None:
        super().__init__(datefmt=datefmt)
        self.use_color = use_color
        self.include_logger_name = include_logger_name

    def format(self, record: logging.LogRecord) -> str:
        ts = self.formatTime(record, self.datefmt)
        tag = get_stage_tag(record.name)
        lvl = record.levelname
        msg = record.getMessage()

        if self.use_color:
            lvl_color = _LEVEL_COLORS.get(record.levelno, "")
            tag_color = _TAG_COLORS.get(tag, "")
            ts_str = f"{_DIM}{ts}{_RESET}"
            lvl_str = f"{lvl_color}[{lvl}]{_RESET}" if lvl_color else f"[{lvl}]"
            tag_str = f"{tag_color}[{tag}]{_RESET}" if tag_color else f"[{tag}]"
        else:
            ts_str = ts
            lvl_str = f"[{lvl}]"
            tag_str = f"[{tag}]"

        if self.include_logger_name:
            line = f"{ts_str} {lvl_str} {tag_str} ({record.name}) {msg}"
        else:
            line = f"{ts_str} {lvl_str} {tag_str} {msg}"

        if record.exc_info:
            line = f"{line}\n{self.formatException(record.exc_info)}"
        return line


def configure_logging(
    *,
    console_level: int = logging.INFO,
    log_file: str | None = None,
    no_color: bool = False,
    stream: TextIO | None = None,
) -> logging.Logger:
    """Configure root logging for console output and optional DEBUG log file."""
    target_stream = sys.stderr if stream is None else stream
    root = logging.getLogger()

    for existing in list(root.handlers):
        if getattr(existing, "_busyscrape_handler", False):
            root.removeHandler(existing)
            try:
                existing.close()
            except Exception:
                pass

    root.setLevel(logging.DEBUG if log_file else console_level)

    console_handler = logging.StreamHandler(target_stream)
    console_handler.setLevel(console_level)
    console_handler.setFormatter(
        StageFormatter(
            use_color=should_use_color(target_stream, no_color=no_color),
            include_logger_name=False,
            datefmt="%H:%M:%S",
        )
    )
    setattr(console_handler, "_busyscrape_handler", True)
    root.addHandler(console_handler)

    if log_file:
        abs_log = os.path.abspath(log_file)
        parent = os.path.dirname(abs_log)
        if parent:
            os.makedirs(parent, exist_ok=True)
        file_handler = logging.FileHandler(abs_log, encoding="utf-8")
        file_handler.setLevel(logging.DEBUG)
        file_handler.setFormatter(
            StageFormatter(
                use_color=False,
                include_logger_name=True,
                datefmt="%Y-%m-%d %H:%M:%S",
            )
        )
        setattr(file_handler, "_busyscrape_handler", True)
        root.addHandler(file_handler)

    return root


class PeriodicLogger:
    """Rate-limits periodic INFO progress logs by item interval or elapsed seconds."""

    def __init__(
        self,
        *,
        every_n: int = 25,
        interval_sec: float = 2.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.every_n = max(1, every_n)
        self.interval_sec = max(0.0, interval_sec)
        self._clock = clock
        self._last_log = self._clock()

    def should_log(self, index: int, total: int | None = None) -> bool:
        """Return ``True`` when progress should be emitted for item ``index``."""
        if total is not None and index >= total:
            self._last_log = self._clock()
            return True
        now = self._clock()
        if index % self.every_n == 0 or (now - self._last_log) >= self.interval_sec:
            self._last_log = now
            return True
        return False
