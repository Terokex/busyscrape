"""Built-in AI and web-search provider presets plus secret masking helpers."""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass(frozen=True)
class ProviderPreset:
    """Preset configuration for an OpenAI-compatible AI router or provider."""

    name: str
    display_name: str
    api_base: str
    env_key: str | None
    requires_api_key: bool
    default_rate_model: str
    extra_headers: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class SearchProviderPreset:
    """Preset configuration for a web-search enrichment adapter."""

    name: str
    display_name: str
    base_url: str
    env_key: str | None
    requires_api_key: bool
    notes: str


PROVIDER_PRESETS: dict[str, ProviderPreset] = {
    "openrouter": ProviderPreset(
        name="openrouter",
        display_name="OpenRouter (multi-model router)",
        api_base="https://openrouter.ai/api/v1",
        env_key="OPENROUTER_API_KEY",
        requires_api_key=True,
        default_rate_model="openai/gpt-4o-mini",
        extra_headers={
            "HTTP-Referer": "https://github.com/busyscrape",
            "X-Title": "busyscrape",
        },
    ),
    "openai": ProviderPreset(
        name="openai",
        display_name="OpenAI",
        api_base="https://api.openai.com/v1",
        env_key="OPENAI_API_KEY",
        requires_api_key=True,
        default_rate_model="gpt-4o-mini",
    ),
    "gemini": ProviderPreset(
        name="gemini",
        display_name="Google Gemini (OpenAI-compatible)",
        api_base="https://generativelanguage.googleapis.com/v1beta/openai",
        env_key="GEMINI_API_KEY",
        requires_api_key=True,
        default_rate_model="gemini-2.5-flash",
    ),
    "ollama": ProviderPreset(
        name="ollama",
        display_name="Ollama (local)",
        api_base="http://localhost:11434/v1",
        env_key=None,
        requires_api_key=False,
        default_rate_model="qwen2.5:14b",
    ),
    "lmstudio": ProviderPreset(
        name="lmstudio",
        display_name="LM Studio (local)",
        api_base="http://localhost:1234/v1",
        env_key=None,
        requires_api_key=False,
        default_rate_model="local-model",
    ),
    "groq": ProviderPreset(
        name="groq",
        display_name="Groq",
        api_base="https://api.groq.com/openai/v1",
        env_key="GROQ_API_KEY",
        requires_api_key=True,
        default_rate_model="llama-3.3-70b-versatile",
    ),
    "deepseek": ProviderPreset(
        name="deepseek",
        display_name="DeepSeek",
        api_base="https://api.deepseek.com/v1",
        env_key="DEEPSEEK_API_KEY",
        requires_api_key=True,
        default_rate_model="deepseek-chat",
    ),
    "custom": ProviderPreset(
        name="custom",
        display_name="Custom OpenAI-compatible gateway",
        api_base="",
        env_key="OPENAI_API_KEY",
        requires_api_key=False,
        default_rate_model="gpt-4o-mini",
    ),
}

SEARCH_PROVIDER_PRESETS: dict[str, SearchProviderPreset] = {
    "brave": SearchProviderPreset(
        name="brave",
        display_name="Brave Search API",
        base_url="https://api.search.brave.com/res/v1/web/search",
        env_key="BRAVE_API_KEY",
        requires_api_key=True,
        notes="$5/mo free credit (~1,000 queries/mo)",
    ),
    "serper": SearchProviderPreset(
        name="serper",
        display_name="Serper.dev (Google SERP)",
        base_url="https://google.serper.dev/search",
        env_key="SERPER_API_KEY",
        requires_api_key=True,
        notes="2,500 free queries on signup",
    ),
    "tavily": SearchProviderPreset(
        name="tavily",
        display_name="Tavily Search API",
        base_url="https://api.tavily.com/search",
        env_key="TAVILY_API_KEY",
        requires_api_key=True,
        notes="1,000 free queries/mo",
    ),
    "searxng": SearchProviderPreset(
        name="searxng",
        display_name="SearXNG (local / self-hosted)",
        base_url="http://localhost:8080",
        env_key=None,
        requires_api_key=False,
        notes="Zero-API-key self-hosted metasearch",
    ),
}


def get_provider_preset(name: str | None) -> ProviderPreset | None:
    """Return the AI ``ProviderPreset`` matching ``name``, or ``None``."""
    if not name:
        return None
    return PROVIDER_PRESETS.get(name.strip().lower())


def get_search_preset(name: str | None) -> SearchProviderPreset | None:
    """Return the ``SearchProviderPreset`` matching ``name``, or ``None``."""
    if not name:
        return None
    return SEARCH_PROVIDER_PRESETS.get(name.strip().lower())


def list_provider_names() -> list[str]:
    """Return built-in AI provider preset names."""
    return list(PROVIDER_PRESETS.keys())


def list_search_provider_names() -> list[str]:
    """Return built-in search provider preset names."""
    return list(SEARCH_PROVIDER_PRESETS.keys())


def mask_secret(secret: str | None) -> str:
    """Mask an API key for safe terminal display."""
    if not secret:
        return "(not set)"
    s = secret.strip()
    if len(s) <= 8:
        return "*" * len(s)
    return f"{s[:4]}...{s[-4:]}"
