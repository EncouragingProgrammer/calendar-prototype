"""Configured event sources."""
from scraper.sources import (
    estevan_aquatic_schedule,
    estevan_events,
    sample_news,
    southeast_library,
)

LIVE_SOURCES = [estevan_events, southeast_library, estevan_aquatic_schedule]
SOURCES = [*LIVE_SOURCES, sample_news]
