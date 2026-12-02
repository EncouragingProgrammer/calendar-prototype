"""Registered Python collector sources."""

from python_scraper.sources.municipal_feeds import FeedSource, load_feed_sources


def load_sources(sources_config=None):
    """Return active verified feed sources configured for this deployment."""
    return load_feed_sources(sources_config)


SOURCES = load_sources()

__all__ = ["FeedSource", "SOURCES", "load_sources"]
