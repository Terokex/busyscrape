"""Export enriched Riga business domains to canonical JSONL, provider batches, or CSV."""

from __future__ import annotations

import csv
import json
import logging
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from busyscrape.config import ExportConfig
from busyscrape.db import Database
from busyscrape.enricher import build_enriched_records
from busyscrape.logging_utils import PeriodicLogger
from busyscrape.progress import ProgressTracker, format_duration

logger = logging.getLogger(__name__)


@dataclass
class ExportSummary:
    """Summary metadata returned by ``run_export``."""

    records_exported: int = 0
    output_path: str = ""
    format: str = "canonical"


def load_prompt_template(prompt_path: str) -> str:
    """Read and strip the LLM rating system prompt template from disk."""
    text = Path(prompt_path).read_text(encoding="utf-8").strip()
    logger.debug("Loaded prompt template from %s (%d chars)", prompt_path, len(text))
    return text


def _format_record(
    record: dict[str, Any],
    *,
    fmt: str,
    system_prompt: str,
    model: str,
    latest_rating: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if fmt == "canonical":
        out = dict(record)
        if latest_rating is not None:
            out["latest_rating"] = latest_rating
        return out

    if fmt == "openai-batch":
        return {
            "custom_id": record["domain_key"],
            "method": "POST",
            "url": "/v1/chat/completions",
            "body": {
                "model": model,
                "temperature": 0.1,
                "response_format": {"type": "json_object"},
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": record["llm_input_text"]},
                ],
            },
        }

    if fmt == "gemini-batch":
        return {
            "key": record["domain_key"],
            "request": {
                "system_instruction": {"parts": [{"text": system_prompt}]},
                "contents": [{"role": "user", "parts": [{"text": record["llm_input_text"]}]}],
                "generation_config": {
                    "temperature": 0.1,
                    "response_mime_type": "application/json",
                },
            },
        }

    if fmt == "ollama-jsonl":
        return {
            "custom_id": record["domain_key"],
            "model": model,
            "format": "json",
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": record["llm_input_text"]},
            ],
        }

    raise ValueError(f"Unsupported export format: {fmt}")


def _write_csv(
    out_path: str,
    records: list[dict[str, Any]],
    ratings_map: dict[str, dict[str, Any]],
    with_ratings: bool,
) -> None:
    fieldnames = [
        "domain_key",
        "canonical_url",
        "is_custom_domain",
        "builder_platform",
        "primary_name",
        "business_names",
        "primary_category",
        "categories",
        "primary_neighborhood",
        "neighborhoods",
        "location_count",
        "addresses",
        "website_source",
        "match_confidence",
        "status",
        "http_status",
        "uses_https",
        "load_time_ms",
        "cms_platform",
        "has_viewport_meta",
        "has_meta_description",
        "has_og_tags",
        "has_structured_data",
        "detected_languages",
        "has_contact_form",
        "booking_or_shop_widget",
        "copyright_year",
        "gap_flags",
        "page_title",
        "first_seen_at",
        "last_verified_at",
    ]
    if with_ratings:
        fieldnames.extend(
            [
                "overall_score",
                "lead_tier",
                "site_quality_score",
                "business_type",
                "issues",
                "opportunities",
                "summary",
            ]
        )

    with open(out_path, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for rec in records:
            sig = rec["signals"]
            ux = sig["ux_mobile"]
            seo = sig["seo_metadata"]
            conv = sig["conversion"]
            addresses = " | ".join(
                loc["address"] for loc in rec["locations"] if loc.get("address")
            )
            row: dict[str, Any] = {
                "domain_key": rec["domain_key"],
                "canonical_url": rec["canonical_url"],
                "is_custom_domain": rec["is_custom_domain"],
                "builder_platform": rec.get("builder_platform") or "",
                "primary_name": rec.get("primary_name") or "",
                "business_names": " | ".join(rec.get("business_names") or []),
                "primary_category": rec.get("primary_category") or "",
                "categories": ", ".join(rec.get("categories") or []),
                "primary_neighborhood": rec.get("primary_neighborhood") or "",
                "neighborhoods": ", ".join(rec.get("neighborhoods") or []),
                "location_count": rec["location_count"],
                "addresses": addresses,
                "website_source": rec["website_source"],
                "match_confidence": rec["match_confidence"],
                "status": rec["status"],
                "http_status": rec.get("http_status") or "",
                "uses_https": rec["uses_https"],
                "load_time_ms": rec.get("load_time_ms") or "",
                "cms_platform": rec.get("cms_platform") or "",
                "has_viewport_meta": ux["has_viewport_meta"],
                "has_meta_description": seo["has_meta_description"],
                "has_og_tags": seo["has_og_tags"],
                "has_structured_data": seo["has_structured_data"],
                "detected_languages": ", ".join(seo["detected_languages"]),
                "has_contact_form": conv["has_contact_form"],
                "booking_or_shop_widget": conv["booking_or_shop_widget"],
                "copyright_year": ux["copyright_year"] or "",
                "gap_flags": ", ".join(sig["detected_gap_flags"]),
                "page_title": rec.get("page_title") or "",
                "first_seen_at": rec.get("first_seen_at") or "",
                "last_verified_at": rec.get("last_verified_at") or "",
            }
            if with_ratings:
                rt = ratings_map.get(rec["domain_key"]) or {}
                row.update(
                    {
                        "overall_score": rt.get("overall_score", ""),
                        "lead_tier": rt.get("lead_tier", ""),
                        "site_quality_score": rt.get("site_quality_score", ""),
                        "business_type": rt.get("business_type", ""),
                        "issues": " | ".join(rt.get("issues") or []),
                        "opportunities": " | ".join(rt.get("opportunities") or []),
                        "summary": rt.get("summary", ""),
                    }
                )
            writer.writerow(row)


def run_export(db: Database, config: ExportConfig) -> ExportSummary:
    """Enrich filtered domains and write JSONL or CSV in the requested format."""
    records = build_enriched_records(
        db,
        include_inactive=config.include_inactive,
        neighborhood=config.neighborhood,
        category=config.category,
        cms=config.cms,
        custom_only=config.custom_only,
        builder_only=config.builder_only,
        limit=config.limit,
    )
    ratings_map = db.get_latest_ratings_map() if config.with_ratings else {}

    out_path = os.path.abspath(config.output)
    parent = os.path.dirname(out_path)
    if parent:
        os.makedirs(parent, exist_ok=True)

    total = len(records)
    logger.info(
        "Exporting %d domain(s) as '%s' -> %s (with_ratings=%s)",
        total,
        config.format,
        config.output,
        config.with_ratings,
    )
    tracker = ProgressTracker(total=total)

    if config.format == "csv":
        _write_csv(out_path, records, ratings_map, config.with_ratings)
        tracker.update(total)
    else:
        system_prompt = load_prompt_template(config.prompt_path)
        throttle = PeriodicLogger(every_n=250, interval_sec=1.0)
        with open(out_path, "w", encoding="utf-8") as f:
            for idx, rec in enumerate(records, start=1):
                formatted = _format_record(
                    rec,
                    fmt=config.format,
                    system_prompt=system_prompt,
                    model=config.model,
                    latest_rating=ratings_map.get(rec["domain_key"]),
                )
                f.write(json.dumps(formatted, ensure_ascii=False) + "\n")
                tracker.update(1)
                if throttle.should_log(idx, total):
                    logger.info(
                        "[Export %s] | %s",
                        tracker.format_count(),
                        tracker.format_metrics("domains"),
                    )

    size_bytes = os.path.getsize(out_path)
    size_str = (
        f"{size_bytes / (1024 * 1024):.2f} MB"
        if size_bytes >= 1024 * 1024
        else f"{size_bytes / 1024:.1f} KB"
    )
    logger.info(
        "Export complete: %d domain(s) written to %s (%s) in %s",
        total,
        config.output,
        size_str,
        format_duration(tracker.elapsed()),
    )
    return ExportSummary(
        records_exported=total,
        output_path=config.output,
        format=config.format,
    )
