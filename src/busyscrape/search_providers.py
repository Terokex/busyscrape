"""Pluggable web-search provider adapters for missing-website discovery."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

import requests


@dataclass(frozen=True)
class SearchResult:
    """Single organic search result returned by a search adapter."""

    title: str
    url: str
    snippet: str = ""


class SearchProvider(Protocol):
    """Protocol implemented by all web-search adapters."""

    name: str

    def search(self, query: str, count: int = 5) -> list[SearchResult]: ...


class BraveSearchProvider:
    """Brave Search Web API adapter."""

    name = "brave"

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str = "https://api.search.brave.com/res/v1/web/search",
        timeout: float = 15.0,
    ) -> None:
        self.api_key = api_key
        self.base_url = base_url
        self.timeout = timeout

    def search(self, query: str, count: int = 5) -> list[SearchResult]:
        resp = requests.get(
            self.base_url,
            params={"q": query, "count": count, "country": "LV"},
            headers={"Accept": "application/json", "X-Subscription-Token": self.api_key},
            timeout=self.timeout,
        )
        resp.raise_for_status()
        data = resp.json()
        items = (data.get("web") or {}).get("results") or []
        return [
            SearchResult(
                title=str(it.get("title") or ""),
                url=str(it.get("url") or ""),
                snippet=str(it.get("description") or ""),
            )
            for it in items
            if it.get("url")
        ]


class SerperSearchProvider:
    """Serper.dev Google SERP API adapter."""

    name = "serper"

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str = "https://google.serper.dev/search",
        timeout: float = 15.0,
    ) -> None:
        self.api_key = api_key
        self.base_url = base_url
        self.timeout = timeout

    def search(self, query: str, count: int = 5) -> list[SearchResult]:
        resp = requests.post(
            self.base_url,
            json={"q": query, "gl": "lv", "num": count},
            headers={"X-API-KEY": self.api_key, "Content-Type": "application/json"},
            timeout=self.timeout,
        )
        resp.raise_for_status()
        data = resp.json()
        items = data.get("organic") or []
        return [
            SearchResult(
                title=str(it.get("title") or ""),
                url=str(it.get("link") or ""),
                snippet=str(it.get("snippet") or ""),
            )
            for it in items
            if it.get("link")
        ]


class TavilySearchProvider:
    """Tavily Search API adapter."""

    name = "tavily"

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str = "https://api.tavily.com/search",
        timeout: float = 15.0,
    ) -> None:
        self.api_key = api_key
        self.base_url = base_url
        self.timeout = timeout

    def search(self, query: str, count: int = 5) -> list[SearchResult]:
        resp = requests.post(
            self.base_url,
            json={"api_key": self.api_key, "query": query, "max_results": count},
            timeout=self.timeout,
        )
        resp.raise_for_status()
        data = resp.json()
        items = data.get("results") or []
        return [
            SearchResult(
                title=str(it.get("title") or ""),
                url=str(it.get("url") or ""),
                snippet=str(it.get("content") or ""),
            )
            for it in items
            if it.get("url")
        ]


class SearXNGSearchProvider:
    """Self-hosted SearXNG JSON API adapter (no API key required)."""

    name = "searxng"

    def __init__(
        self,
        *,
        base_url: str = "http://localhost:8080",
        timeout: float = 15.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def search(self, query: str, count: int = 5) -> list[SearchResult]:
        resp = requests.get(
            f"{self.base_url}/search",
            params={"q": query, "format": "json"},
            timeout=self.timeout,
        )
        resp.raise_for_status()
        data = resp.json()
        items = (data.get("results") or [])[:count]
        return [
            SearchResult(
                title=str(it.get("title") or ""),
                url=str(it.get("url") or ""),
                snippet=str(it.get("content") or ""),
            )
            for it in items
            if it.get("url")
        ]


def build_search_provider(
    provider_name: str,
    *,
    api_key: str | None = None,
    base_url: str | None = None,
    timeout: float = 15.0,
) -> SearchProvider:
    """Instantiate a ``SearchProvider`` adapter by name."""
    name = provider_name.strip().lower()
    if name == "brave":
        if not api_key:
            raise ValueError("Brave Search requires an API key (BRAVE_API_KEY or --api-key)")
        return BraveSearchProvider(
            api_key=api_key,
            base_url=base_url or "https://api.search.brave.com/res/v1/web/search",
            timeout=timeout,
        )
    if name == "serper":
        if not api_key:
            raise ValueError("Serper Search requires an API key (SERPER_API_KEY or --api-key)")
        return SerperSearchProvider(
            api_key=api_key,
            base_url=base_url or "https://google.serper.dev/search",
            timeout=timeout,
        )
    if name == "tavily":
        if not api_key:
            raise ValueError("Tavily Search requires an API key (TAVILY_API_KEY or --api-key)")
        return TavilySearchProvider(
            api_key=api_key,
            base_url=base_url or "https://api.tavily.com/search",
            timeout=timeout,
        )
    if name == "searxng":
        return SearXNGSearchProvider(
            base_url=base_url or "http://localhost:8080",
            timeout=timeout,
        )
    raise ValueError(f"Unsupported search provider: {provider_name}")
