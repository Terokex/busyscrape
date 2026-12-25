"""Polite website prober: redirect/parking checks, internal-page discovery, and technical/UX extraction."""

from __future__ import annotations

import logging
import random
import re
import threading
import time
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urljoin, urlparse

import requests
from bs4 import BeautifulSoup
from requests.adapters import HTTPAdapter

from busyscrape.config import ProbeConfig
from busyscrape.db import Database, utc_now_iso
from busyscrape.filters import fold_latvian, load_filters_config
from busyscrape.logging_utils import PeriodicLogger
from busyscrape.progress import ProgressTracker, format_duration
from busyscrape.url_utils import normalize_url

logger = logging.getLogger(__name__)

_COPYRIGHT_RE = re.compile(r"(?:©|&copy;|copyright)\s*(?:20\d{2}\s*[-–—]\s*)?(20\d{2})", re.IGNORECASE)
_SPACE_RE = re.compile(r"\s+")

_PARKED_PHRASES = (
    "domain is for sale",
    "this domain is for sale",
    "buy this domain",
    "domain parked",
    "parked free",
    "sedoparking",
    "dan.com",
    "hugedomains",
    "godaddy",
    "welcome to nginx",
    "apache2 ubuntu default page",
    "apache2 debian default page",
    "test page for the nginx",
    "domēns ir reģistrēts",
    "domēns tiek pārdots",
    "nano.lv",
    "hostnet.lv",
    "area.lv",
)

_ABOUT_SLUGS = ("par-mums", "par_mums", "about", "stasts", "story", "komanda", "team")
_SERVICE_SLUGS = ("pakalpojumi", "services", "edienkarte", "menu", "cenas", "prices", "pricing", "galerija", "gallery", "portfolio")
_CONTACT_SLUGS = ("kontakti", "contact", "kur-mes-esam", "location", "rezervacija", "booking")

_LV_STOPWORDS = {"un", "ir", "par", "ar", "uz", "no", "pie", "kas", "mums", "pakalpojumi", "kontakti", "latvija", "rīga"}
_EN_STOPWORDS = {"and", "the", "for", "with", "about", "services", "contact", "welcome", "our", "menu", "hours"}
_RU_CYRILLIC_RE = re.compile(r"[а-яА-ЯёЁ]{3,}")


@dataclass
class ProbeSummary:
    """Aggregate counts returned by ``run_probe``."""

    total_candidates: int = 0
    active: int = 0
    dead: int = 0
    parked: int = 0
    redirected_social: int = 0
    redirected_merged: int = 0


def detect_cms_platform(html_lower: str, generator: str = "") -> str:
    """Detect CMS or website builder deterministically from HTML markers."""
    gen = generator.lower()
    if "wordpress" in gen or "wp-content/" in html_lower or "wp-includes/" in html_lower:
        return "WordPress"
    if "mozello" in gen or "mozello.com" in html_lower or "cat-moz" in html_lower:
        return "Mozello"
    if "wix.com" in gen or "wixstatic.com" in html_lower or "x-wix" in html_lower:
        return "Wix"
    if "squarespace" in gen or "static1.squarespace.com" in html_lower:
        return "Squarespace"
    if "tilda" in gen or "tildacdn." in html_lower or "tilda.ws" in html_lower:
        return "Tilda"
    if "webflow" in gen or "website-files.com" in html_lower:
        return "Webflow"
    if "shopify" in gen or "cdn.shopify.com" in html_lower:
        return "Shopify"
    if "drupal" in gen or "/sites/default/files" in html_lower:
        return "Drupal"
    if "joomla" in gen or "/media/jui/" in html_lower:
        return "Joomla"
    if "prestashop" in gen or "prestashop" in html_lower:
        return "PrestaShop"
    if "/_next/static/" in html_lower:
        return "Next.js"
    return "Custom/Static"


def detect_booking_or_shop_widget(html_lower: str) -> str:
    """Detect e-commerce or booking widget presence from HTML markers."""
    checks = (
        ("woocommerce", "woocommerce"),
        ("shopify", "cdn.shopify.com"),
        ("mozello_shop", "moz-cart"),
        ("booksy", "booksy.com"),
        ("treatwell", "treatwell."),
        ("fresha", "fresha.com"),
        ("wolt", "wolt.com"),
        ("calendly", "calendly.com"),
        ("simplybook", "simplybook."),
        ("setmore", "setmore.com"),
        ("tablein", "tablein.com"),
        ("opentable", "opentable.com"),
    )
    for label, marker in checks:
        if marker in html_lower:
            return label
    return "none"


def detect_languages(soup: BeautifulSoup, clean_text: str) -> tuple[list[str], int]:
    """Detect site languages (``lv``, ``en``, ``ru``) and whether a language switcher exists."""
    langs: list[str] = []
    html_el = soup.find("html")
    if html_el:
        raw_lang = str(html_el.get("lang") or "").lower().strip()
        for code in ("lv", "en", "ru"):
            if raw_lang.startswith(code) and code not in langs:
                langs.append(code)

    hreflang_codes: set[str] = set()
    for link in soup.find_all("link", attrs={"rel": True, "hreflang": True}):
        hl = str(link.get("hreflang") or "").lower()[:2]
        if hl in ("lv", "en", "ru"):
            hreflang_codes.add(hl)
            if hl not in langs:
                langs.append(hl)

    words = set(re.findall(r"[a-zA-ZāčēģīķļņšūžĀČĒĢĪĶĻŅŠŪŽ]+", clean_text.lower()))
    if len(words & _LV_STOPWORDS) >= 2 and "lv" not in langs:
        langs.append("lv")
    if len(words & _EN_STOPWORDS) >= 2 and "en" not in langs:
        langs.append("en")
    if len(_RU_CYRILLIC_RE.findall(clean_text)) >= 3 and "ru" not in langs:
        langs.append("ru")

    # Language switcher heuristic: >=2 hreflangs OR nav links labeled LV/EN/RU
    switcher_tokens: set[str] = set()
    for a in soup.find_all("a", href=True):
        txt = a.get_text(" ", strip=True).upper()
        if txt in ("LV", "EN", "ENG", "RU", "RUS", "LAT", "LATVIEŠU", "ENGLISH", "РУССКИЙ"):
            switcher_tokens.add(txt[:2])
    has_switcher = 1 if (len(hreflang_codes) >= 2 or len(switcher_tokens) >= 2) else 0
    return langs, has_switcher


def discover_key_internal_links(
    base_url: str,
    soup: BeautifulSoup,
    *,
    max_pages: int = 3,
) -> list[str]:
    """Find up to ``max_pages`` key internal pages (about, services/menu, contact)."""
    if max_pages <= 0:
        return []
    base_parsed = urlparse(base_url)
    base_host = (base_parsed.hostname or "").lower().removeprefix("www.")
    base_norm = base_url.rstrip("/")

    buckets: dict[str, str | None] = {"about": None, "services": None, "contact": None}
    skip_exts = (".pdf", ".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".zip", ".mp4")
    skip_parts = ("wp-admin", "wp-login", "cart", "checkout", "privacy", "cookie", "terms")

    for a in soup.find_all("a", href=True):
        href = str(a.get("href") or "").strip()
        if not href or href.startswith(("#", "mailto:", "tel:", "javascript:")):
            continue
        full = urljoin(base_url, href)
        parsed = urlparse(full)
        if parsed.scheme not in ("http", "https"):
            continue
        host = (parsed.hostname or "").lower().removeprefix("www.")
        if host != base_host:
            continue
        clean_full = f"{parsed.scheme}://{parsed.netloc}{parsed.path or '/'}"
        if clean_full.rstrip("/") == base_norm:
            continue
        path_low = fold_latvian(parsed.path or "").lower()
        if path_low.endswith(skip_exts) or any(sp in path_low for sp in skip_parts):
            continue

        if buckets["about"] is None and any(s in path_low for s in _ABOUT_SLUGS):
            buckets["about"] = clean_full
        elif buckets["services"] is None and any(s in path_low for s in _SERVICE_SLUGS):
            buckets["services"] = clean_full
        elif buckets["contact"] is None and any(s in path_low for s in _CONTACT_SLUGS):
            buckets["contact"] = clean_full

        if all(buckets.values()):
            break

    chosen = [u for u in (buckets["about"], buckets["services"], buckets["contact"]) if u]
    return chosen[:max_pages]


def _extract_clean_visible_text(html: str) -> str:
    soup = BeautifulSoup(html, "lxml")
    for tag in soup(["script", "style", "noscript", "svg", "iframe", "template"]):
        tag.decompose()
    lines = [
        _SPACE_RE.sub(" ", ln).strip()
        for ln in soup.get_text("\n").splitlines()
    ]
    return "\n".join(ln for ln in lines if ln and len(ln) >= 2)


def _is_parked_page(title: str, visible_text: str) -> bool:
    combined = f"{title} {visible_text[:2000]}".lower()
    if any(phrase in combined for phrase in _PARKED_PHRASES):
        if len(visible_text) < 2500:
            return True
    return False


def analyze_site_html(
    *,
    final_url: str,
    homepage_html: str,
    internal_pages: list[tuple[str, str]],
    filters_cfg: dict[str, Any],
    load_time_ms: int,
    http_status: int,
    max_text_chars: int = 6000,
) -> dict[str, Any]:
    """Extract technical/UX signals and clean text from homepage + internal pages.

    Explicitly does NOT extract or store emails, phone numbers, or social handles.
    """
    norm_final = normalize_url(final_url, filters_cfg)
    if norm_final and norm_final.is_blocked_non_standalone:
        return {
            "status": "redirected_social",
            "status_reason": f"redirected to {norm_final.registrable_domain}",
            "http_status": http_status,
            "uses_https": final_url.lower().startswith("https://"),
            "load_time_ms": load_time_ms,
            "html_bytes": len(homepage_html.encode("utf-8", errors="ignore")),
        }

    soup = BeautifulSoup(homepage_html, "lxml")
    page_title = soup.title.get_text(" ", strip=True)[:300] if soup.title else None

    meta_desc_el = soup.find("meta", attrs={"name": re.compile(r"^description$", re.I)})
    meta_desc = str(meta_desc_el.get("content") or "").strip()[:500] if meta_desc_el else None

    gen_el = soup.find("meta", attrs={"name": re.compile(r"^generator$", re.I)})
    generator = str(gen_el.get("content") or "") if gen_el else ""

    html_lower = homepage_html.lower()
    home_text = _extract_clean_visible_text(homepage_html)

    if _is_parked_page(page_title or "", home_text):
        return {
            "canonical_url": final_url,
            "status": "parked",
            "status_reason": "parked or default registrar/server page",
            "http_status": http_status,
            "uses_https": final_url.lower().startswith("https://"),
            "load_time_ms": load_time_ms,
            "html_bytes": len(homepage_html.encode("utf-8", errors="ignore")),
            "page_title": page_title,
        }

    has_viewport = 1 if soup.find("meta", attrs={"name": re.compile(r"^viewport$", re.I)}) else 0
    has_favicon = 1 if soup.find("link", attrs={"rel": re.compile(r"icon", re.I)}) else 0
    has_meta_desc = 1 if bool(meta_desc) else 0
    has_og = 1 if soup.find("meta", attrs={"property": re.compile(r"^og:", re.I)}) else 0
    has_ld = 1 if (
        soup.find("script", attrs={"type": "application/ld+json"})
        or soup.find(attrs={"itemscope": True})
    ) else 0

    h1_count = len(soup.find_all("h1"))
    imgs = soup.find_all("img")
    img_count = len(imgs)
    img_missing_alt = sum(1 for im in imgs if not str(im.get("alt") or "").strip())

    # Contact form check (non-search form with email/textarea/text input)
    has_contact_form = 0
    for form in soup.find_all("form"):
        role = str(form.get("role") or "").lower()
        action = str(form.get("action") or "").lower()
        if role == "search" or "search" in action:
            continue
        if form.find("textarea") or form.find("input", attrs={"type": re.compile(r"^(email|text|tel)$", re.I)}):
            has_contact_form = 1
            break

    # Deduplicate lines across homepage + internal pages
    seen_lines: set[str] = set()
    merged_lines: list[str] = []
    crawled_urls = [final_url]
    all_html_lower = [html_lower]

    def _append_lines(txt: str) -> None:
        for ln in txt.splitlines():
            if ln not in seen_lines:
                seen_lines.add(ln)
                merged_lines.append(ln)

    _append_lines(home_text)
    for int_url, int_html in internal_pages:
        crawled_urls.append(int_url)
        all_html_lower.append(int_html.lower())
        _append_lines(_extract_clean_visible_text(int_html))

    combined_text = "\n".join(merged_lines)[:max_text_chars]
    combined_html_lower = "\n".join(all_html_lower)

    langs, has_switcher = detect_languages(soup, combined_text)
    current_year = datetime.now(timezone.utc).year
    years = [int(y) for y in _COPYRIGHT_RE.findall(combined_text) if 2000 <= int(y) <= current_year]
    copyright_year = max(years) if years else None

    return {
        "canonical_url": final_url,
        "status": "active",
        "status_reason": None,
        "http_status": http_status,
        "uses_https": final_url.lower().startswith("https://"),
        "load_time_ms": load_time_ms,
        "html_bytes": len(homepage_html.encode("utf-8", errors="ignore")),
        "cms_platform": detect_cms_platform(combined_html_lower, generator),
        "has_viewport_meta": has_viewport,
        "has_favicon": has_favicon,
        "has_meta_description": has_meta_desc,
        "has_og_tags": has_og,
        "has_structured_data": has_ld,
        "h1_count": h1_count,
        "img_count": img_count,
        "img_missing_alt_count": img_missing_alt,
        "detected_languages": langs,
        "has_lang_switcher": has_switcher,
        "copyright_year": copyright_year,
        "has_contact_form": has_contact_form,
        "booking_or_shop_widget": detect_booking_or_shop_widget(combined_html_lower),
        "page_title": page_title,
        "meta_description": meta_desc,
        "pages_crawled_count": len(crawled_urls),
        "crawled_urls": crawled_urls,
        "text_char_count": len(combined_text),
        "site_text_clean": combined_text,
    }


class _ProbeSessionManager:
    """Thread-local HTTP session manager with polite delay/jitter."""

    def __init__(self, config: ProbeConfig) -> None:
        self.config = config
        self._local = threading.local()

    @property
    def session(self) -> requests.Session:
        sess = getattr(self._local, "session", None)
        if sess is None:
            sess = requests.Session()
            adapter = HTTPAdapter(pool_connections=16, pool_maxsize=16)
            sess.mount("https://", adapter)
            sess.mount("http://", adapter)
            sess.headers.update(
                {
                    "User-Agent": "busyscrape/0.1.0 (+Riga local business website audit)",
                    "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
                    "Accept-Language": "lv,en;q=0.8,ru;q=0.5",
                }
            )
            if self.config.proxy:
                sess.proxies.update({"http": self.config.proxy, "https": self.config.proxy})
            self._local.session = sess
        return sess

    def fetch_page(self, url: str) -> tuple[requests.Response | None, str | None, int, str | None]:
        """Fetch ``url`` returning ``(response, html, elapsed_ms, error_reason)``."""
        for attempt in range(self.config.max_retries + 1):
            t0 = time.monotonic()
            try:
                resp = self.session.get(
                    url,
                    timeout=self.config.timeout,
                    allow_redirects=True,
                )
                elapsed_ms = int((time.monotonic() - t0) * 1000)
                if resp.status_code in (429, 502, 503, 504) and attempt < self.config.max_retries:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                if resp.status_code >= 400:
                    return resp, None, elapsed_ms, f"http_{resp.status_code}"
                ctype = (resp.headers.get("Content-Type") or "").lower()
                if "html" not in ctype and "text" not in ctype and ctype:
                    return resp, None, elapsed_ms, f"non_html:{ctype[:40]}"
                raw_bytes = resp.content[:1_500_000]
                encoding = resp.encoding or resp.apparent_encoding or "utf-8"
                html = raw_bytes.decode(encoding, errors="replace")
                return resp, html, elapsed_ms, None
            except requests.RequestException as exc:
                if attempt < self.config.max_retries:
                    time.sleep(1.0 * (attempt + 1))
                    continue
                return None, None, int((time.monotonic() - t0) * 1000), type(exc).__name__
        return None, None, 0, "max_retries"


def _probe_single_domain(
    domain_row: dict[str, Any],
    mgr: _ProbeSessionManager,
    filters_cfg: dict[str, Any],
    config: ProbeConfig,
) -> tuple[str, dict[str, Any], str | None]:
    """Probe one domain + up to N key internal pages. Returns ``(domain_key, result, redirect_target_key)``."""
    dkey = domain_row["domain_key"]
    seed_url = domain_row["seed_url"]

    if config.delay > 0 or config.jitter > 0:
        time.sleep(config.delay + random.uniform(0.0, config.jitter))

    resp, html, elapsed_ms, err = mgr.fetch_page(seed_url)
    if err or resp is None or html is None:
        return (
            dkey,
            {
                "status": "dead",
                "status_reason": err or "empty_response",
                "http_status": resp.status_code if resp is not None else None,
                "uses_https": seed_url.lower().startswith("https://"),
                "load_time_ms": elapsed_ms,
            },
            None,
        )

    final_url = resp.url
    norm_final = normalize_url(final_url, filters_cfg)
    redirect_target_key: str | None = None
    if norm_final and not norm_final.is_blocked_non_standalone and norm_final.domain_key != dkey:
        redirect_target_key = norm_final.domain_key

    soup = BeautifulSoup(html, "lxml")
    internal_urls = discover_key_internal_links(
        final_url, soup, max_pages=config.max_internal_pages
    )
    internal_pages: list[tuple[str, str]] = []
    for iurl in internal_urls:
        if config.delay > 0:
            time.sleep(config.delay * 0.5)
        iresp, ihtml, _, ierr = mgr.fetch_page(iurl)
        if not ierr and iresp is not None and ihtml:
            internal_pages.append((iresp.url, ihtml))

    fields = analyze_site_html(
        final_url=final_url,
        homepage_html=html,
        internal_pages=internal_pages,
        filters_cfg=filters_cfg,
        load_time_ms=elapsed_ms,
        http_status=resp.status_code,
        max_text_chars=config.max_text_chars,
    )
    return dkey, fields, redirect_target_key


def run_probe(db: Database, config: ProbeConfig) -> ProbeSummary:
    """Probe pending/selected domains concurrently and persist technical/UX signals."""
    filters_cfg = load_filters_config(config.filters_file)
    rows = db.get_domains_to_probe(
        force=config.force,
        retry_dead=config.retry_dead,
        neighborhood=config.neighborhood,
        category=config.category,
        limit=config.limit,
    )
    candidates = [dict(r) for r in rows]
    summary = ProbeSummary(total_candidates=len(candidates))

    if not candidates:
        logger.info("No domains pending probe.")
        return summary

    logger.info(
        "Probing %d domain(s) with concurrency=%d, max_internal_pages=%d",
        len(candidates),
        config.concurrency,
        config.max_internal_pages,
    )
    mgr = _ProbeSessionManager(config)
    tracker = ProgressTracker(total=len(candidates))
    throttle = PeriodicLogger(every_n=10, interval_sec=2.0)

    existing_keys = {
        r["domain_key"]
        for r in db.conn.execute("SELECT domain_key FROM domains").fetchall()
    }

    with ThreadPoolExecutor(max_workers=max(1, config.concurrency)) as pool:
        in_flight: dict[Future[tuple[str, dict[str, Any], str | None]], str] = {}
        it = iter(candidates)
        max_q = max(2, config.concurrency * 2)

        while True:
            while len(in_flight) < max_q:
                try:
                    item = next(it)
                except StopIteration:
                    break
                fut = pool.submit(_probe_single_domain, item, mgr, filters_cfg, config)
                in_flight[fut] = item["domain_key"]

            if not in_flight:
                break

            done, _ = wait(in_flight.keys(), return_when=FIRST_COMPLETED)
            for fut in done:
                dkey = in_flight.pop(fut)
                try:
                    _, fields, redirect_target = fut.result()
                    if redirect_target and redirect_target in existing_keys:
                        db.merge_redirected_domain(
                            old_domain_key=dkey,
                            target_domain_key=redirect_target,
                        )
                        summary.redirected_merged += 1
                    else:
                        db.save_probe_result(dkey, fields)
                        st = fields["status"]
                        if st == "active":
                            summary.active += 1
                        elif st == "parked":
                            summary.parked += 1
                        elif st == "redirected_social":
                            summary.redirected_social += 1
                        else:
                            summary.dead += 1
                except Exception as exc:
                    logger.warning("Probe worker error for %s: %s", dkey, exc)
                    db.save_probe_result(
                        dkey,
                        {"status": "dead", "status_reason": str(exc)[:120]},
                    )
                    summary.dead += 1

                tracker.update(1)
                if throttle.should_log(tracker.completed, tracker.total):
                    logger.info(
                        "[Probe %s] active=%d dead=%d parked=%d | %s",
                        tracker.format_count(),
                        summary.active,
                        summary.dead,
                        summary.parked,
                        tracker.format_metrics("sites"),
                    )

    if summary.redirected_merged > 0:
        max_chain = int(((filters_cfg.get("chain_blocklist") or {}).get("max_chain_locations", 8)))
        db.rebuild_domain_rollups(max_chain_locations=max_chain)

    logger.info(
        "Probe complete in %s: active=%d, dead=%d, parked=%d, redirected_social=%d, redirected_merged=%d",
        format_duration(tracker.elapsed()),
        summary.active,
        summary.dead,
        summary.parked,
        summary.redirected_social,
        summary.redirected_merged,
    )
    return summary
