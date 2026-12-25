"""Interactive and non-interactive setup wizard for ``busyscrape``."""

from __future__ import annotations

import copy
import getpass
import os
from typing import Any, Callable

from busyscrape.config import (
    DEFAULT_DB_PATH,
    DEFAULT_PROMPT_PATH,
    resolve_ai_endpoint,
    resolve_search_endpoint,
    save_config_file,
)
from busyscrape.llm_client import OpenAICompatClient
from busyscrape.providers import (
    PROVIDER_PRESETS,
    SEARCH_PROVIDER_PRESETS,
    get_provider_preset,
    get_search_preset,
    list_provider_names,
    list_search_provider_names,
    mask_secret,
)


def format_providers_table() -> str:
    """Format all built-in AI and web-search provider presets as a readable table."""
    lines = ["Built-in AI provider/router presets (for `rate`):"]
    for idx, name in enumerate(list_provider_names(), start=1):
        p = PROVIDER_PRESETS[name]
        env_info = p.env_key or "(none needed)"
        base = p.api_base or "(custom URL)"
        lines.append(
            f"  {idx}. {p.name:10s} — {p.display_name}\n"
            f"     base={base} | key_env={env_info} | rate={p.default_rate_model}"
        )
    lines.append("\nBuilt-in web-search enrichment presets (for `search`):")
    for idx, name in enumerate(list_search_provider_names(), start=1):
        sp = SEARCH_PROVIDER_PRESETS[name]
        env_info = sp.env_key or "(none needed)"
        lines.append(
            f"  {idx}. {sp.name:10s} — {sp.display_name} ({sp.notes})\n"
            f"     base={sp.base_url} | key_env={env_info}"
        )
    return "\n".join(lines)


def format_effective_config(
    config_data: dict[str, Any],
    config_path: str | None,
) -> str:
    """Format the effective resolved configuration with masked API keys."""
    gen = config_data.get("general") or {}
    prb = config_data.get("probe") or {}
    rt_cfg = config_data.get("rate") or {}
    rt_ep = resolve_ai_endpoint("rate", config_data=config_data)
    sr_ep = resolve_search_endpoint(config_data=config_data)

    lines = [
        "=== busyscrape effective config ===",
        f"Config file: {config_path or '(none — using env vars and built-in defaults)'}",
        f"[general] db={gen.get('db', DEFAULT_DB_PATH)} | prompt={gen.get('prompt', DEFAULT_PROMPT_PATH)}",
        (
            f"[probe]   concurrency={prb.get('concurrency', 8)} | "
            f"delay={prb.get('delay', 0.1)}s | jitter={prb.get('jitter', 0.1)}s | "
            f"max_internal_pages={prb.get('max_internal_pages', 3)}"
        ),
        (
            f"[search]  provider={sr_ep.provider or '(not configured)'} | "
            f"base={sr_ep.base_url or '(none)'} | "
            f"key={mask_secret(sr_ep.api_key)} (source={sr_ep.api_key_source})"
        ),
        (
            f"[rate]    provider={rt_ep.provider or 'custom'} | base={rt_ep.api_base} | "
            f"model={rt_ep.model} | batch_size={rt_cfg.get('batch_size', 6)} | "
            f"concurrency={rt_cfg.get('concurrency', 8)} | "
            f"key={mask_secret(rt_ep.api_key)} (source={rt_ep.api_key_source})"
        ),
    ]
    return "\n".join(lines)


def test_configured_endpoints(
    config_data: dict[str, Any],
    *,
    client_factory: Callable[..., Any] | None = None,
) -> tuple[bool, list[str]]:
    """Test connectivity and auth for the resolved ``rate`` AI endpoint."""
    factory = client_factory or OpenAICompatClient
    rt_ep = resolve_ai_endpoint("rate", config_data=config_data)
    client = factory(
        api_base=rt_ep.api_base,
        api_key=rt_ep.api_key,
        model=rt_ep.model,
        extra_headers=rt_ep.extra_headers,
        timeout=20.0,
        max_retries=0,
    )
    ok, msg = client.test_connection()
    return ok, [f"[rate] {rt_ep.api_base} ({rt_ep.model}): {msg}"]


def _prompt_choice(
    prompt: str,
    default: str,
    *,
    input_fn: Callable[[str], str],
) -> str:
    raw = input_fn(f"{prompt} [{default}]: ").strip()
    return raw if raw else default


def _prompt_provider(
    default_name: str,
    *,
    input_fn: Callable[[str], str],
    print_fn: Callable[[str], None],
) -> str:
    names = list_provider_names()
    print_fn("\nSelect AI provider/router for `rate`:")
    for idx, name in enumerate(names, start=1):
        p = PROVIDER_PRESETS[name]
        marker = " (default)" if name == default_name else ""
        print_fn(f"  {idx}. {p.name:10s} - {p.display_name}{marker}")
    raw = input_fn(f"Choice (1-{len(names)} or name) [{default_name}]: ").strip().lower()
    if not raw:
        return default_name
    if raw.isdigit():
        num = int(raw)
        if 1 <= num <= len(names):
            return names[num - 1]
    if raw in PROVIDER_PRESETS:
        return raw
    print_fn(f"Unknown choice '{raw}', using '{default_name}'.")
    return default_name


def _prompt_api_key(
    env_name: str | None,
    requires_key: bool,
    existing_key: str | None,
    *,
    secret_fn: Callable[[str], str],
    print_fn: Callable[[str], None],
) -> tuple[str | None, str | None]:
    if not requires_key and not env_name:
        return None, None
    if env_name and os.environ.get(env_name):
        print_fn(f"Detected {env_name} in environment ({mask_secret(os.environ.get(env_name))}).")
        entered = secret_fn(
            f"API key (Enter to use env {env_name}, or paste key to store in config): "
        ).strip()
        if not entered:
            return None, env_name
        return entered, None

    hint = f"keep {mask_secret(existing_key)}" if existing_key else f"leave blank to use {env_name} env later"
    entered = secret_fn(f"API key ({hint}): ").strip()
    if entered:
        return entered, None
    if existing_key:
        return existing_key, None
    return None, env_name


def build_noninteractive_config(
    existing_data: dict[str, Any],
    *,
    provider: str | None = None,
    api_base: str | None = None,
    api_key: str | None = None,
    api_key_env: str | None = None,
    rate_model: str | None = None,
    rate_batch_size: int | None = None,
    rate_concurrency: int | None = None,
    search_provider: str | None = None,
    search_base_url: str | None = None,
    search_api_key: str | None = None,
    search_api_key_env: str | None = None,
    probe_concurrency: int | None = None,
    probe_delay: float | None = None,
    prompt_path: str | None = None,
) -> dict[str, Any]:
    """Merge non-interactive setup flags into a copy of ``existing_data``."""
    data = copy.deepcopy(existing_data) if existing_data else {}
    gen = data.setdefault("general", {})
    prb = data.setdefault("probe", {})
    sr = data.setdefault("search", {})
    ai = data.setdefault("ai", {})
    rt = data.setdefault("rate", {})

    if prompt_path:
        gen["prompt"] = prompt_path
    if probe_concurrency is not None:
        prb["concurrency"] = probe_concurrency
    if probe_delay is not None:
        prb["delay"] = probe_delay

    if provider:
        preset = get_provider_preset(provider)
        ai["provider"] = provider
        if preset and preset.api_base and not api_base:
            ai["api_base"] = preset.api_base
        if preset and not api_key and not api_key_env and preset.env_key:
            ai["api_key_env"] = preset.env_key
            ai.pop("api_key", None)
    if api_base:
        ai["api_base"] = api_base
    if api_key:
        ai["api_key"] = api_key
        ai.pop("api_key_env", None)
    elif api_key_env:
        ai["api_key_env"] = api_key_env
        ai.pop("api_key", None)

    if rate_model:
        rt["model"] = rate_model
    if rate_batch_size is not None:
        rt["batch_size"] = rate_batch_size
    if rate_concurrency is not None:
        rt["concurrency"] = rate_concurrency

    if search_provider:
        sp = get_search_preset(search_provider)
        sr["provider"] = search_provider
        if sp and sp.base_url and not search_base_url:
            sr["base_url"] = sp.base_url
        if sp and not search_api_key and not search_api_key_env and sp.env_key:
            sr["api_key_env"] = sp.env_key
            sr.pop("api_key", None)
    if search_base_url:
        sr["base_url"] = search_base_url
    if search_api_key:
        sr["api_key"] = search_api_key
        sr.pop("api_key_env", None)
    elif search_api_key_env:
        sr["api_key_env"] = search_api_key_env
        sr.pop("api_key", None)

    return data


def run_interactive_setup(
    existing_data: dict[str, Any],
    *,
    target_path: str,
    input_fn: Callable[[str], str] = input,
    secret_fn: Callable[[str], str] = getpass.getpass,
    print_fn: Callable[[str], None] = print,
    client_factory: Callable[..., Any] | None = None,
) -> tuple[dict[str, Any], str]:
    """Run an interactive terminal setup wizard and write ``target_path``."""
    data = copy.deepcopy(existing_data) if existing_data else {}
    gen = data.setdefault("general", {})
    prb = data.setdefault("probe", {})
    sr = data.setdefault("search", {})
    ai = data.setdefault("ai", {})
    rt = data.setdefault("rate", {})

    print_fn("=== busyscrape setup wizard ===")
    gen["db"] = _prompt_choice("SQLite database path", str(gen.get("db", DEFAULT_DB_PATH)), input_fn=input_fn)
    gen["prompt"] = _prompt_choice("Rating prompt path", str(gen.get("prompt", DEFAULT_PROMPT_PATH)), input_fn=input_fn)

    # AI provider
    default_provider = str(ai.get("provider") or "openrouter")
    provider = _prompt_provider(default_provider, input_fn=input_fn, print_fn=print_fn)
    preset = get_provider_preset(provider)
    ai["provider"] = provider
    default_base = (preset.api_base if preset and preset.api_base else str(ai.get("api_base") or "http://localhost:11434/v1"))
    ai["api_base"] = _prompt_choice("AI API base URL", default_base, input_fn=input_fn).rstrip("/")
    key_val, key_env = _prompt_api_key(
        preset.env_key if preset else "OPENAI_API_KEY",
        preset.requires_api_key if preset else False,
        ai.get("api_key"),
        secret_fn=secret_fn,
        print_fn=print_fn,
    )
    if key_val:
        ai["api_key"] = key_val
        ai.pop("api_key_env", None)
    elif key_env:
        ai["api_key_env"] = key_env
        ai.pop("api_key", None)

    default_model = str(rt.get("model") or (preset.default_rate_model if preset else "gpt-4o-mini"))
    rt["model"] = _prompt_choice("Rating model", default_model, input_fn=input_fn)
    rt["batch_size"] = int(_prompt_choice("Rating batch size", str(rt.get("batch_size", 6)), input_fn=input_fn))
    rt["concurrency"] = int(_prompt_choice("Rating concurrency", str(rt.get("concurrency", 8)), input_fn=input_fn))

    # Optional search enrichment
    sp_choice = _prompt_choice(
        f"Optional search provider ({'/'.join(list_search_provider_names())}/none)",
        str(sr.get("provider") or "brave"),
        input_fn=input_fn,
    ).lower()
    if sp_choice and sp_choice != "none" and sp_choice in SEARCH_PROVIDER_PRESETS:
        sp = get_search_preset(sp_choice)
        sr["provider"] = sp_choice
        assert sp is not None
        sr["base_url"] = _prompt_choice("Search API base URL", str(sr.get("base_url") or sp.base_url), input_fn=input_fn).rstrip("/")
        s_val, s_env = _prompt_api_key(
            sp.env_key,
            sp.requires_api_key,
            sr.get("api_key"),
            secret_fn=secret_fn,
            print_fn=print_fn,
        )
        if s_val:
            sr["api_key"] = s_val
            sr.pop("api_key_env", None)
        elif s_env:
            sr["api_key_env"] = s_env
            sr.pop("api_key", None)

    # Probe defaults
    prb["concurrency"] = int(_prompt_choice("Probe concurrency", str(prb.get("concurrency", 8)), input_fn=input_fn))
    prb["delay"] = float(_prompt_choice("Probe delay (seconds)", str(prb.get("delay", 0.1)), input_fn=input_fn))

    written_path = save_config_file(target_path, data)
    print_fn(f"\nSaved configuration to {written_path}")

    do_test = input_fn("Test AI endpoint connectivity now? [y/N]: ").strip().lower()
    if do_test in ("y", "yes"):
        ok, lines = test_configured_endpoints(data, client_factory=client_factory)
        for line in lines:
            print_fn(line)
        if not ok:
            print_fn("Warning: endpoint test failed; you can adjust settings anytime with `busyscrape setup`.")

    return data, written_path
