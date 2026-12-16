"""Optional local Ollama zero-shot classification fallback (disabled by default)."""

import json
import os
import re
import urllib.error
import urllib.request

ALLOWED_CATEGORIES = ("Arts", "Community", "Family", "Sports")
DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434/api/generate"
DEFAULT_OLLAMA_MODEL = "llama3.2:3b"
DEFAULT_TIMEOUT_SECONDS = 4.0


def is_ollama_enabled(override=None):
    """Return True only when explicit override or OLLAMA_CLASSIFIER_ENABLED opts in."""
    if override is not None:
        return bool(override)
    raw = str(os.environ.get("OLLAMA_CLASSIFIER_ENABLED", "")).strip().lower()
    return raw in {"1", "true", "yes"}


def parse_ollama_category(response_text):
    """Extract a canonical category from Ollama text output, or return None."""
    raw = str(response_text or "").strip()
    if not raw:
        return None
    for category in ALLOWED_CATEGORIES:
        if re.search(rf"\b{re.escape(category)}\b", raw, re.IGNORECASE):
            return category
    return None


def classify_with_ollama(event, *, enabled=None, url=None, model=None, timeout=None):
    """Classify an ambiguous event using local Ollama; fail gracefully on unreachable host."""
    if not is_ollama_enabled(enabled):
        return None

    target_url = url or os.environ.get("OLLAMA_URL") or DEFAULT_OLLAMA_URL
    target_model = model or os.environ.get("OLLAMA_MODEL") or DEFAULT_OLLAMA_MODEL
    if timeout is None:
        env_timeout_ms = os.environ.get("OLLAMA_TIMEOUT_MS")
        timeout_sec = (float(env_timeout_ms) / 1000.0) if env_timeout_ms else DEFAULT_TIMEOUT_SECONDS
    else:
        timeout_sec = float(timeout)

    prompt = "\n".join(
        [
            "Classify this Southeast Saskatchewan community event into exactly ONE of:",
            "Arts, Community, Family, Sports.",
            "Reply with ONLY the single category word.",
            "",
            f"Title: {event.get('title') or ''}",
            f"Venue: {event.get('location') or ''}",
            f"Municipality: {event.get('municipality') or ''}",
            f"Source: {event.get('source_name') or ''}",
            f"Description: {str(event.get('description') or '')[:400]}",
        ]
    )

    payload = json.dumps(
        {
            "model": target_model,
            "prompt": prompt,
            "stream": False,
            "options": {"temperature": 0},
        }
    ).encode("utf-8")

    req = urllib.request.Request(
        target_url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=max(0.25, timeout_sec)) as resp:
            if getattr(resp, "status", 200) >= 300:
                return None
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
    except Exception:
        return None

    category = parse_ollama_category(data.get("response"))
    if not category:
        return None
    return category, "llm_fallback", f"ollama:{target_model}"
