"""Entrypoint for ``python -m busyscrape``."""

from __future__ import annotations

from busyscrape.cli import main

if __name__ == "__main__":
    raise SystemExit(main())
