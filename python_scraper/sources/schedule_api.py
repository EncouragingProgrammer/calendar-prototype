"""Pattern 1: Reusable JSON/HTML schedule adapter for ActiveNet & SJHL/HockeyTech feeds."""

from datetime import datetime, timezone
import hashlib
import json
import re

from python_scraper.fetcher import BlockedDomainError
from python_scraper.normalizer import normalize_local_datetime
from python_scraper.parsers import clean_html_text
from python_scraper.sources.estevan_activenet import (
    _parse_clock_token,
    _parse_date_only,
    derive_activenet_api_url,
    parse_activenet_html,
    parse_activenet_payload,
)
from python_scraper.sources.municipal_feeds import FeedSource
from python_scraper.venues import normalize_venue_and_municipality


def _combine_schedule_datetime(raw_date, raw_time):
    date_str = str(raw_date or "").strip()
    time_str = str(raw_time or "").strip()
    if date_str and ("T" in date_str or re.match(r"^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}", date_str)):
        return normalize_local_datetime(date_str)
    if time_str and ("T" in time_str or re.match(r"^\d{4}-\d{2}-\d{2}", time_str)):
        return normalize_local_datetime(time_str)
    parsed_date = _parse_date_only(date_str)
    if not parsed_date:
        return None
    if not time_str:
        return f"{parsed_date}T00:00"
    parsed_clock = _parse_clock_token(time_str)
    if not parsed_clock:
        return f"{parsed_date}T00:00"
    return f"{parsed_date}T{parsed_clock}"


def _extract_hockeytech_games(data):
    if isinstance(data, list):
        return data
    if not isinstance(data, dict):
        return []
    site_kit = data.get("SiteKit")
    if isinstance(site_kit, dict):
        for key in ("Schedule", "schedule", "Games", "games"):
            if isinstance(site_kit.get(key), list):
                return site_kit[key]
    for key in ("games", "schedule", "Schedule", "items", "events"):
        if isinstance(data.get(key), list):
            return data[key]
    return []


def parse_hockeytech_schedule(json_text, default_source_url, default_municipality=""):
    """Parse HockeyTech / SJHL JSON schedule payloads into normalized Sports event dicts."""
    if isinstance(json_text, (dict, list)):
        data = json_text
    else:
        try:
            data = json.loads(json_text or "{}")
        except json.JSONDecodeError:
            return []

    games = _extract_hockeytech_games(data)
    events = []
    seen = set()

    for game in games:
        if not isinstance(game, dict):
            continue
        home = clean_html_text(
            game.get("home_team_name")
            or game.get("home_team")
            or game.get("home_name")
            or game.get("home")
        )
        away = clean_html_text(
            game.get("visiting_team_name")
            or game.get("visiting_team")
            or game.get("away_team_name")
            or game.get("away_team")
            or game.get("visitor")
        )
        explicit_title = clean_html_text(game.get("title") or game.get("game_title"))
        if explicit_title:
            title = explicit_title
        elif home and away:
            title = f"{home} vs. {away}"
        else:
            continue

        start_time = _combine_schedule_datetime(
            game.get("date_played") or game.get("game_date") or game.get("date") or game.get("start_date"),
            game.get("schedule_time") or game.get("game_time") or game.get("time") or game.get("start_time"),
        )
        if not start_time:
            continue
        end_time = None
        if game.get("end_time"):
            end_time = _combine_schedule_datetime(
                game.get("date_played") or start_time[:10],
                game.get("end_time"),
            )

        raw_venue = clean_html_text(
            game.get("venue_name") or game.get("venue") or game.get("location")
        )
        raw_addr = clean_html_text(game.get("venue_location") or game.get("address"))
        clean_loc, resolved_muni = normalize_venue_and_municipality(
            location=raw_venue,
            municipality=game.get("municipality") or default_municipality,
            address=raw_addr,
            title=title,
            prefer_text_over_default=True,
        )

        game_id = game.get("game_id") or game.get("id")
        if game_id:
            external_uid = f"hockeytech-{game_id}"
        else:
            digest = hashlib.sha1(f"{title.lower()}|{start_time}|{(clean_loc or '').lower()}".encode("utf-8")).hexdigest()[:12]
            external_uid = f"hockeytech-{digest}"

        key = (title.lower(), start_time, (clean_loc or "").lower())
        if key in seen:
            continue
        seen.add(key)

        notes = clean_html_text(game.get("notes") or game.get("game_notes") or game.get("description"))
        league = clean_html_text(game.get("league_name")) or "SJHL"
        desc = notes or f"{league} matchup: {title}" + (f" at {clean_loc}." if clean_loc else ".")

        events.append(
            {
                "title": title,
                "description": desc,
                "start_time": start_time,
                "end_time": end_time,
                "location": clean_loc,
                "address": raw_addr,
                "municipality": resolved_muni or default_municipality or None,
                "province_code": "SK",
                "category": "Sports",
                "categories": ["Sports", league],
                "source_url": (game.get("game_url") or game.get("url") or default_source_url).strip(),
                "external_uid": external_uid,
                "source_meta": {
                    "provider": "hockeytech",
                    "game_id": str(game_id) if game_id is not None else None,
                    "league": league,
                    "home_team": home,
                    "visiting_team": away,
                    "raw_venue": raw_venue,
                },
            }
        )
    return events


class ScheduleApiSource(FeedSource):
    """Reusable adapter supporting ActiveNet facility schedules and SJHL/HockeyTech JSON feeds."""

    def __init__(
        self,
        *,
        name,
        source_id,
        municipality="",
        feed_url,
        api_url=None,
        provider="auto",
        license_type="open_municipal_feed",
        enabled=False,
        **kwargs,
    ):
        super().__init__(
            name=name,
            source_id=source_id,
            municipality=municipality,
            feed_url=feed_url,
            license_type=license_type,
            format="schedule_api",
            enabled=enabled,
        )
        self.API_URL = (api_url or "").strip() or None
        self.PROVIDER = (provider or "auto").strip().lower()
        del kwargs

    @staticmethod
    def _default_activenet_window():
        now = datetime.now(timezone.utc)
        start = now.strftime("%Y-%m-%d")
        end = datetime.fromtimestamp(now.timestamp() + 45 * 86400, tz=timezone.utc).strftime("%Y-%m-%d")
        return {
            "calendar_id": 1,
            "site_ids": [0],
            "activity_select_param": 2,
            "start_date": start,
            "end_date": end,
        }

    def _parse_json_payload(self, raw_json, source_url):
        try:
            data = json.loads(raw_json or "{}")
        except json.JSONDecodeError:
            return []

        if self.PROVIDER == "hockeytech" or (
            self.PROVIDER == "auto"
            and isinstance(data, dict)
            and ("SiteKit" in data or isinstance(data.get("games"), list) or isinstance(data.get("schedule"), list))
        ):
            return parse_hockeytech_schedule(
                data,
                default_source_url=source_url,
                default_municipality=self.MUNICIPALITY,
            )

        events = parse_activenet_payload(data, default_source_url=source_url)
        if events:
            return events
        return parse_hockeytech_schedule(
            data,
            default_source_url=source_url,
            default_municipality=self.MUNICIPALITY,
        )

    def collect(self, fetcher):
        """Fetch JSON or HTML schedule data from ActiveNet or HockeyTech and normalize venues."""
        if not self.ENABLED or not self.FEED_URL:
            return []

        if self.API_URL:
            raw_json = (
                fetcher.post_json(self.API_URL, self._default_activenet_window())
                if self.PROVIDER == "activenet"
                else fetcher.fetch_text(self.API_URL)
            )
            events = self._parse_json_payload(raw_json, self.FEED_URL)
            if events:
                return events

        body = fetcher.fetch_text(self.FEED_URL)
        stripped = (body or "").lstrip()
        if stripped.startswith("{") or stripped.startswith("["):
            events = self._parse_json_payload(stripped, self.FEED_URL)
        else:
            events = parse_activenet_html(body, default_source_url=self.FEED_URL)
            if not events:
                derived_api = derive_activenet_api_url(self.FEED_URL)
                if derived_api:
                    try:
                        raw_json = fetcher.post_json(derived_api, self._default_activenet_window())
                        events = parse_activenet_payload(raw_json, default_source_url=self.FEED_URL)
                    except BlockedDomainError:
                        raise
                    except Exception:
                        events = []

        for item in events:
            loc, muni = normalize_venue_and_municipality(
                location=item.get("location"),
                municipality=item.get("municipality") or self.MUNICIPALITY,
                address=item.get("address"),
                title=item.get("title"),
                description=item.get("description"),
                prefer_text_over_default=True,
            )
            item["location"] = loc
            item["municipality"] = muni or self.MUNICIPALITY or None
        return events
