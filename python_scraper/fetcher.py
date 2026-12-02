"""Polite HTTP client honoring robots.txt, rate limits, conditional caching, and domain denylist."""

import json
from pathlib import Path
import time
import urllib.error
import urllib.parse
import urllib.request
import urllib.robotparser

DENIED_DOMAINS = ("discoverestevan.com", "gwevents.ca")
DEFAULT_USER_AGENT = "SoutheastSK-CommunityCalendar-Collector/1.0 (polite Southeast Saskatchewan municipal & community feed collector)"


class BlockedDomainError(ValueError):
    """Raised when a URL targets a domain excluded by policy or robots.txt."""


def assert_allowed_url(url):
    """Reject non-HTTP(S) URLs and any blocked domain (or subdomain) before any network I/O."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
        raise ValueError(f"Unsupported URL: {url}")
    host = parsed.hostname.lower().rstrip(".")
    for denied in DENIED_DOMAINS:
        if host == denied or host.endswith(f".{denied}"):
            raise BlockedDomainError(f"Domain '{host}' is blocked by project policy")
    return parsed


class PoliteFetcher:
    """Rate-limited HTTP fetcher with robots.txt, Retry-After, and ETag/Last-Modified support."""

    def __init__(
        self,
        user_agent=DEFAULT_USER_AGENT,
        min_delay_seconds=2.0,
        cache_path=None,
        timeout=15,
        opener=None,
    ):
        self.user_agent = user_agent
        self.min_delay_seconds = min_delay_seconds
        self.cache_path = Path(cache_path) if cache_path else None
        self.timeout = timeout
        self._opener = opener
        self._last_request_at = {}
        self._robots_cache = {}
        self._cache = self._load_cache()

    def _load_cache(self):
        if self.cache_path and self.cache_path.exists():
            try:
                return json.loads(self.cache_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                return {}
        return {}

    def _save_cache(self):
        if not self.cache_path:
            return
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        self.cache_path.write_text(json.dumps(self._cache, indent=2), encoding="utf-8")

    def _open(self, request):
        if self._opener is not None:
            return self._opener(request, timeout=self.timeout)
        return urllib.request.urlopen(request, timeout=self.timeout)

    def _throttle(self, host):
        previous = self._last_request_at.get(host)
        if previous is not None:
            elapsed = time.monotonic() - previous
            if elapsed < self.min_delay_seconds:
                time.sleep(self.min_delay_seconds - elapsed)
        self._last_request_at[host] = time.monotonic()

    def _check_robots(self, parsed):
        origin = f"{parsed.scheme}://{parsed.netloc}"
        parser = self._robots_cache.get(origin)
        if parser is None:
            parser = urllib.robotparser.RobotFileParser()
            robots_url = f"{origin}/robots.txt"
            req = urllib.request.Request(robots_url, headers={"User-Agent": self.user_agent})
            try:
                self._throttle(parsed.hostname.lower())
                with self._open(req) as response:
                    body = response.read().decode("utf-8", errors="replace")
                parser.parse(body.splitlines())
            except urllib.error.HTTPError as exc:
                if exc.code in {401, 403}:
                    parser.disallow_all = True
                else:
                    parser.allow_all = True
            except Exception:
                parser.allow_all = True
            self._robots_cache[origin] = parser

        if not parser.can_fetch(self.user_agent, parsed.geturl()):
            raise BlockedDomainError(f"robots.txt disallows fetching {parsed.geturl()}")

    def fetch_text(self, url, encoding="utf-8"):
        """Fetch URL text respectfully; returns cached body on HTTP 304."""
        parsed = assert_allowed_url(url)
        self._check_robots(parsed)
        host = parsed.hostname.lower()
        cached = self._cache.get(url, {})

        for attempt in range(2):
            headers = {"User-Agent": self.user_agent}
            if cached.get("etag"):
                headers["If-None-Match"] = cached["etag"]
            if cached.get("last_modified"):
                headers["If-Modified-Since"] = cached["last_modified"]

            req = urllib.request.Request(url, headers=headers)
            self._throttle(host)
            try:
                with self._open(req) as response:
                    text = response.read().decode(encoding, errors="replace")
                    self._cache[url] = {
                        "etag": response.headers.get("ETag"),
                        "last_modified": response.headers.get("Last-Modified"),
                        "body": text,
                    }
                    self._save_cache()
                    return text
            except urllib.error.HTTPError as exc:
                if exc.code == 304 and "body" in cached:
                    return cached["body"]
                if exc.code in {429, 503} and attempt == 0:
                    retry_after = exc.headers.get("Retry-After") if exc.headers else None
                    delay = min(float(retry_after), 10.0) if retry_after and retry_after.isdigit() else self.min_delay_seconds
                    time.sleep(delay)
                    continue
                raise
        raise RuntimeError(f"Failed to fetch {url}")
