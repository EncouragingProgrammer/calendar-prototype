"""Local-review adapter for Southeast Regional Library public events."""

from datetime import date
from urllib.parse import urljoin, urlparse

import requests
from bs4 import BeautifulSoup

from scraper.flyer_parser import parse_flyer_events
from scraper.pdf_extract import extract_document_text

NAME = "Southeast Regional Library"
URL = "https://southeastlibrary.ca/events"
HEADERS = {
    "Accept": "text/html",
    "User-Agent": "DiscoverEstevanCalendar/0.1 (local community-calendar test)",
}
MAX_PAGE_BYTES = 2_000_000
ALLOWED_HOSTS = {"southeastlibrary.ca", "www.southeastlibrary.ca"}
DOCUMENT_SUFFIXES = (".pdf", ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".webp")


def parse_events(content, page_url=URL):
    """Parse dated event cards while preserving each library event's detail URL."""

    soup = BeautifulSoup(content, "html.parser")
    cards = soup.select(
        "article, .views-row, .event-card, .view-content > div"
    )
    events = []
    seen_urls = set()

    for card in cards:
        title_element = card.select_one(
            "h2 a, h3 a, .field--name-title a, .event-title a"
        )
        time_element = card.select_one("time[datetime]")
        if title_element is None or time_element is None:
            continue

        title = title_element.get_text(" ", strip=True)
        start_time = time_element.get("datetime", "").strip()
        if not title or not start_time:
            continue

        event_url = urljoin(page_url, title_element.get("href", ""))
        if event_url in seen_urls:
            continue
        seen_urls.add(event_url)

        description_element = card.select_one(
            ".field--name-body, .field--name-field-description, .event-description"
        )
        location_element = card.select_one(
            ".field--name-field-location, .event-location, [itemprop='location']"
        )
        category_element = card.select_one(
            ".field--name-field-category, .event-category"
        )
        events.append(
            {
                "title": title,
                "description": (
                    description_element.get_text(" ", strip=True)
                    if description_element
                    else ""
                ),
                "start_time": start_time,
                "end_time": (
                    card.select_one("time[datetime][data-end]").get("data-end")
                    if card.select_one("time[datetime][data-end]")
                    else None
                ),
                "location": (
                    location_element.get_text(" ", strip=True)
                    if location_element
                    else "Estevan Public Library"
                ),
                "category": (
                    category_element.get_text(" ", strip=True)
                    if category_element
                    else "Community"
                ),
                "source_url": event_url,
            }
        )
    return events


def scrape():
    """Fetch the public events listing once and parse any current entries."""

    response = requests.get(URL, headers=HEADERS, timeout=20)
    response.raise_for_status()
    if len(response.content) > MAX_PAGE_BYTES:
        raise ValueError("Southeast Regional Library events page exceeded 2 MB")
    events = parse_events(response.content, response.url)
    soup = BeautifulSoup(response.content, "html.parser")
    for card in soup.select("article, .views-row, .event-card"):
        if card.select_one("time[datetime]"):
            continue
        for link in card.select("a[href]"):
            document_url = urljoin(response.url, link["href"])
            parsed_url = urlparse(document_url)
            if (
                parsed_url.scheme != "https"
                or parsed_url.hostname not in ALLOWED_HOSTS
                or not parsed_url.path.lower().endswith(DOCUMENT_SUFFIXES)
            ):
                continue

            document_response = requests.get(
                document_url,
                headers=HEADERS,
                timeout=20,
                allow_redirects=False,
            )
            document_response.raise_for_status()
            if len(document_response.content) > MAX_PAGE_BYTES:
                raise ValueError("Library flyer exceeded the 2 MB safety limit")
            text = extract_document_text(
                document_response.content,
                filename=parsed_url.path,
                content_type=document_response.headers.get("Content-Type", ""),
            )
            events.extend(
                parse_flyer_events(
                    text,
                    source_url=document_url,
                    category="Community",
                    reference_date=date.today(),
                )
            )
            break
    return events
