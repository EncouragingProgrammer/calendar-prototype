"""HTTP client for posting normalized event batches to POST /api/ingest."""

import json
import os
import urllib.error
import urllib.request


class IngestClient:
    """Posts normalized event payloads to the Express /api/ingest endpoint."""

    def __init__(self, api_url, api_key, timeout=20):
        self.api_url = api_url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout

    def post_batch(self, events):
        """Send a batch of normalized events and return the JSON summary."""
        if not self.api_key:
            raise ValueError("INGEST_API_KEY is required when posting to /api/ingest")
        body = json.dumps({"events": list(events)}).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "X-Ingest-Key": self.api_key,
        }
        if os.environ.get("COLLECTOR_MANAGED_RUN") == "1":
            headers["X-Collector-Managed-Run"] = "1"
        request = urllib.request.Request(
            self.api_url,
            data=body,
            method="POST",
            headers=headers,
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"Ingest HTTP {exc.code}: {detail}") from exc


def format_summary(summary):
    """Return a concise one-line batch summary string."""
    return (
        f"created={summary.get('created', 0)} "
        f"updated={summary.get('updated', 0)} "
        f"unchanged={summary.get('unchanged', 0)} "
        f"duplicate={summary.get('duplicate', 0)} "
        f"filtered={summary.get('filtered', 0)} "
        f"errors={len(summary.get('errors', []))}"
    )
