"""URL canonicalization, registrable-domain extraction, and builder-tenant isolation."""

from __future__ import annotations

import ipaddress
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

_MULTI_PART_SUFFIXES: set[str] = {
    "com.lv",
    "org.lv",
    "edu.lv",
    "gov.lv",
    "id.lv",
    "net.lv",
    "asn.lv",
    "conf.lv",
    "co.uk",
    "org.uk",
    "ac.uk",
    "co.ee",
    "com.ua",
    "com.pl",
    "co.jp",
    "com.au",
}

_TRACKING_PARAM_PREFIXES = ("utm_", "fbclid", "gclid", "mc_cid", "mc_eid", "yclid", "_ga")
_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")


@dataclass(frozen=True)
class NormalizedUrl:
    """Normalized standalone URL metadata."""

    canonical_url: str
    domain_key: str
    registrable_domain: str
    host: str
    is_custom_domain: bool
    builder_platform: str | None
    is_blocked_non_standalone: bool


def extract_registrable_domain(host: str) -> str:
    """Extract the registrable root domain (eTLD+1) from an ASCII hostname."""
    parts = [p for p in host.lower().strip(".").split(".") if p]
    if len(parts) <= 2:
        return ".".join(parts)
    last_two = ".".join(parts[-2:])
    if last_two in _MULTI_PART_SUFFIXES and len(parts) >= 3:
        return ".".join(parts[-3:])
    return last_two


def _is_ip_host(host: str) -> bool:
    try:
        ipaddress.ip_address(host.strip("[]"))
        return True
    except ValueError:
        return False


def _matches_domain_set(host: str, reg_domain: str, domain_set: set[str]) -> bool:
    if reg_domain in domain_set or host in domain_set:
        return True
    for blocked in domain_set:
        if host.endswith("." + blocked):
            return True
    return False


def normalize_url(
    raw_url: str | None,
    filters_cfg: dict[str, Any] | None = None,
) -> NormalizedUrl | None:
    """Normalize a raw website string into a canonical standalone URL and ``domain_key``.

    Returns ``None`` for invalid/non-HTTP URLs, IP addresses, or bare root builder
    domains without a tenant subdomain/path (e.g., ``https://mozello.lv``).
    """
    if not raw_url:
        return None
    s = raw_url.strip()
    if not s or " " in s and not s.startswith("http"):
        return None
    low = s.lower()
    if low.startswith(("mailto:", "tel:", "javascript:", "data:")):
        return None
    if not _SCHEME_RE.match(s):
        s = "https://" + s.lstrip("/")

    try:
        parsed = urlparse(s)
    except ValueError:
        return None

    if parsed.scheme.lower() not in ("http", "https"):
        return None

    host = (parsed.hostname or "").strip(".").lower()
    if not host or "." not in host or _is_ip_host(host):
        return None

    try:
        host = host.encode("idna").decode("ascii")
    except UnicodeError:
        return None

    if host.startswith("www."):
        host = host[4:]
    elif host.startswith("m.") and host.count(".") >= 2:
        host = host[2:]

    reg_domain = extract_registrable_domain(host)
    cfg = filters_cfg or {}
    non_standalone = {d.lower() for d in cfg.get("non_standalone_domains") or []}
    if _matches_domain_set(host, reg_domain, non_standalone):
        return NormalizedUrl(
            canonical_url=f"https://{host}{parsed.path or '/'}",
            domain_key=reg_domain,
            registrable_domain=reg_domain,
            host=host,
            is_custom_domain=True,
            builder_platform=None,
            is_blocked_non_standalone=True,
        )

    builders = cfg.get("builder_hosts") or {}
    sub_tenants: dict[str, str] = {
        k.lower(): v for k, v in (builders.get("subdomain_tenants") or {}).items()
    }
    path_tenants: dict[str, str] = {
        k.lower(): v for k, v in (builders.get("path_tenants") or {}).items()
    }

    is_custom = True
    builder_platform: str | None = None
    domain_key = reg_domain

    # Clean query tracking parameters
    kept_q = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=False)
        if not k.lower().startswith(_TRACKING_PARAM_PREFIXES)
    ]
    clean_query = urlencode(kept_q)
    clean_path = parsed.path or "/"

    if reg_domain in sub_tenants:
        # Must have a real tenant subdomain (e.g. cafe.mozello.lv != mozello.lv)
        if host == reg_domain:
            return None
        is_custom = False
        builder_platform = sub_tenants[reg_domain]
        domain_key = host
        clean_path = "/"
        clean_query = ""
    elif reg_domain in path_tenants:
        if host == reg_domain and reg_domain != "sites.google.com":
            return None
        segs = [seg for seg in parsed.path.split("/") if seg]
        if not segs:
            return None
        is_custom = False
        builder_platform = path_tenants[reg_domain]
        if segs[0].lower() == "view" and len(segs) >= 2:
            tenant_path = f"/view/{segs[1]}"
        else:
            tenant_path = f"/{segs[0]}"
        domain_key = f"{host}{tenant_path}"
        clean_path = tenant_path
        clean_query = ""
    else:
        # For custom domains, canonicalize to scheme://host/ (or keep non-root path if explicit?)
        # Keep root URL as canonical seed for website crawling.
        clean_path = "/" if clean_path in ("", "/") else clean_path

    scheme = parsed.scheme.lower()
    canonical = urlunparse((scheme, host, clean_path, "", clean_query, ""))
    return NormalizedUrl(
        canonical_url=canonical,
        domain_key=domain_key,
        registrable_domain=reg_domain,
        host=host,
        is_custom_domain=is_custom,
        builder_platform=builder_platform,
        is_blocked_non_standalone=False,
    )
