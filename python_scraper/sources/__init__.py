"""Registered Python collector sources."""

from python_scraper.sources.estevan_activenet import EstevanActiveNetSource
from python_scraper.sources.estevan_ca import EstevanMunicipalSource
from python_scraper.sources.estevan_community import EstevanCommunitySource
from python_scraper.sources.estevan_library import EstevanLibrarySource
from python_scraper.sources.ics_feed import IcsFeedSource, SourceHealthTracker
from python_scraper.sources.municipal_feeds import (
    FeedSource,
    inspect_feed_sources,
    load_feed_sources,
)
from python_scraper.sources.pdf_schedule import PdfScheduleSource
from python_scraper.sources.regional_hubs import RegionalHubSource
from python_scraper.sources.schedule_api import ScheduleApiSource


def load_sources(sources_config=None):
    """Return active verified feed sources configured for this deployment."""
    return load_feed_sources(sources_config)


SOURCES = load_sources()

__all__ = [
    "EstevanActiveNetSource",
    "EstevanCommunitySource",
    "EstevanLibrarySource",
    "EstevanMunicipalSource",
    "FeedSource",
    "IcsFeedSource",
    "PdfScheduleSource",
    "RegionalHubSource",
    "SOURCES",
    "ScheduleApiSource",
    "SourceHealthTracker",
    "inspect_feed_sources",
    "load_sources",
]
