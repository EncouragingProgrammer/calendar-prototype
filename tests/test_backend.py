"""Focused tests for the portable Discover Estevan Python backend."""

# I now import the standard-library test tools so no extra test framework is required.
import json
import sqlite3
import tempfile
import unittest
from datetime import date, datetime, timezone
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

# I now import the application factory and database helpers under test.
import app as app_module
from app import create_app
import db
from scraper.filters import keep_event
from scraper.flyer_parser import parse_flyer_events
from scraper.pdf_extract import extract_pdf_text
from scraper.run import run_collector
from scraper.sources.estevan_aquatic_schedule import parse_schedule_tokens
from scraper.sources.estevan_events import parse_calendar
from scraper.sources.southeast_library import parse_events as parse_library_events
from scraper.text_quality import needs_ocr, text_quality


class BackendTests(unittest.TestCase):
    """Verify the API contract, review gate, and quality filter."""

    def setUp(self):
        # I now create a private temporary database so tests never change calendar.db.
        self.temp_dir = tempfile.TemporaryDirectory()
        self.database_path = Path(self.temp_dir.name) / "test-calendar.db"
        self.application = create_app(
            {
                "TESTING": True,
                "DB_PATH": self.database_path,
            }
        )
        self.client = self.application.test_client()

        # I now insert one approved event and one pending event for API checks.
        db.save_event(
            {
                "title": "Approved Community Walk",
                "start_time": "2099-06-01T10:00:00",
                "source_name": "Test Source",
                "source_url": "https://example.com/approved",
                "category": "Community",
            },
            self.database_path,
        )
        # I now mark the first fixture approved so it represents public calendar data.
        with db.connect(self.database_path) as connection:
            connection.execute(
                "UPDATE events SET status = 'approved' WHERE source_url = ?",
                ["https://example.com/approved"],
            )
        db.save_event(
            {
                "title": "Pending Art Workshop",
                "start_time": "2099-06-02T10:00:00",
                "source_name": "Test Source",
                "source_url": "https://example.com/pending",
                "category": "Arts",
            },
            self.database_path,
        )

    def sign_in(self):
        response = self.client.post(
            "/api/reviewer/login",
            json={"password": "local-review-pass"},
        )
        self.assertEqual(response.status_code, 200)

    def create_verified_organizer(self, email="events@example.org"):
        registered = self.client.post(
            "/api/organizer/register",
            json={
                "organization_name": "Community Group",
                "contact_name": "Event Contact",
                "email": email,
                "password": "correct-horse-battery",
            },
        )
        self.assertEqual(registered.status_code, 201)
        self.sign_in()
        verified = self.client.patch(
            f"/api/reviewer/organizers/{registered.json['organizer_id']}",
            json={"status": "verified"},
        )
        self.assertEqual(verified.status_code, 200)
        self.client.post("/api/reviewer/logout")
        login = self.client.post(
            "/api/organizer/login",
            json={"email": email, "password": "correct-horse-battery"},
        )
        self.assertEqual(login.status_code, 200)
        return registered.json["organizer_id"]

    def tearDown(self):
        # I now remove the temporary database after each test case.
        self.temp_dir.cleanup()

    def test_health_and_default_approved_list(self):
        # I now confirm that the service health endpoint responds with JSON.
        health_response = self.client.get("/health")
        self.assertEqual(health_response.status_code, 200)
        self.assertEqual(health_response.json["status"], "ok")

        # I now confirm that the public list defaults to approved events only.
        response = self.client.get("/api/events")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(response.json), 1)
        self.assertEqual(response.json[0]["status"], "approved")

    def test_pending_filter_and_search(self):
        self.sign_in()
        # I now confirm that reviewers can request pending records and filter by category.
        response = self.client.get("/api/events?status=pending&category=Arts&q=workshop")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(response.json), 1)
        self.assertEqual(response.json[0]["title"], "Pending Art Workshop")

    def test_calendar_exports_follow_public_filters_and_recurrence(self):
        response = self.client.get("/events.ics?q=Approved%20Community%20Walk")
        self.assertEqual(response.status_code, 200)
        self.assertIn("text/calendar", response.content_type)
        self.assertEqual(response.mimetype, "text/calendar")
        self.assertIn("SUMMARY:Approved Community Walk", response.get_data(as_text=True))
        self.assertIn("DTSTART:20990601T160000Z", response.get_data(as_text=True))
        self.assertNotIn("Pending Art Workshop", response.get_data(as_text=True))

        with db.connect(self.database_path) as connection:
            connection.execute(
                """INSERT INTO events
                   (title, start_time, end_time, source_name, source_url, status)
                   VALUES (?, ?, ?, ?, ?, 'approved')""",
                [
                    "All-day, fair; family",
                    "2099-06-08",
                    "2099-06-08",
                    "Test Source",
                    "https://example.com/all-day",
                ],
            )
        all_day = self.client.get("/events.ics?q=All-day").get_data(as_text=True)
        self.assertIn("SUMMARY:All-day\\, fair\\; family", all_day)
        self.assertIn("DTSTART;VALUE=DATE:20990608", all_day)
        self.assertIn("DTEND;VALUE=DATE:20990609", all_day)

        approved = self.client.get("/api/events?q=Approved%20Community%20Walk").json[0]
        individual = self.client.get(f"/events/{approved['id']}.ics")
        self.assertEqual(individual.status_code, 200)
        self.assertIn(f"discover-estevan-event-{approved['id']}.ics", individual.headers["Content-Disposition"])

        self.assertEqual(self.client.get("/events/2.ics").status_code, 404)
        self.assertEqual(
            self.client.get("/events.ics?tag=not-a-tag").status_code,
            400,
        )

    def test_reviewers_must_document_practical_tags_and_public_api_hides_evidence(self):
        approved = self.client.get("/api/events?q=Approved%20Community%20Walk").json[0]
        event_id = approved["id"]
        path = f"/api/reviewer/events/{event_id}/tags"
        self.assertEqual(
            self.client.patch(path, json={"tags": ["free"], "evidence": "Ticket info"}).status_code,
            401,
        )
        self.sign_in()
        self.assertEqual(
            self.client.patch(path, json={"tags": ["free"], "evidence": ""}).status_code,
            400,
        )
        self.assertEqual(
            self.client.patch(
                path,
                json={"tags": ["venue-implies-accessibility"], "evidence": "No evidence"},
            ).status_code,
            400,
        )

        saved = self.client.patch(
            path,
            json={"tags": ["free", "family-friendly"], "evidence": "Confirmed in the event listing."},
        )
        self.assertEqual(saved.status_code, 200)
        self.assertEqual(saved.json["event"]["verified_tags"], ["free", "family-friendly"])
        self.assertEqual(
            saved.json["event"]["verified_tag_evidence"],
            "Confirmed in the event listing.",
        )

        public_event = self.client.get(f"/api/events/{event_id}").json
        self.assertEqual(public_event["verified_tags"], ["free", "family-friendly"])
        self.assertNotIn("verified_tag_evidence", public_event)
        filtered = self.client.get("/api/events?tag=family-friendly").json
        self.assertEqual([event["id"] for event in filtered], [event_id])
        self.assertEqual(
            self.client.get("/api/events?tag=accessibility").json,
            [],
        )
        tagged_ics = self.client.get("/events.ics?tag=free")
        self.assertIn("SUMMARY:Approved Community Walk", tagged_ics.get_data(as_text=True))
        self.assertNotIn(
            "SUMMARY:Approved Community Walk",
            self.client.get("/events.ics?tag=accessibility").get_data(as_text=True),
        )

    def test_public_date_range_filters_recurring_occurrences_inclusively(self):
        with db.connect(self.database_path) as connection:
            connection.execute(
                """INSERT INTO events
                   (title, start_time, source_name, source_url, status,
                    recurrence_frequency, recurrence_interval, recurrence_until)
                   VALUES (?, ?, ?, ?, 'approved', 'daily', 1, ?)""",
                [
                    "Daily Community Walk",
                    "2099-06-01T10:00:00",
                    "Test Source",
                    "https://example.com/daily-walk",
                    "2099-06-03",
                ],
            )

        response = self.client.get("/api/events?from=2099-06-02&to=2099-06-02")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            [(event["title"], event["start_time"]) for event in response.json],
            [("Daily Community Walk", "2099-06-02T10:00")],
        )
        series = self.client.get(
            "/api/events?q=Daily%20Community%20Walk"
        ).json[0]
        series_ics = self.client.get(f"/events/{series['id']}.ics").get_data(as_text=True)
        self.assertIn("DTSTART:20990601T160000Z", series_ics)
        self.assertIn("DTSTART:20990603T160000Z", series_ics)

        self.assertEqual(
            self.client.get("/api/events?from=2099-06-03&to=2099-06-02").status_code,
            400,
        )
        self.assertEqual(
            self.client.get("/api/events?from=not-a-date").status_code,
            400,
        )

    def test_only_reviewers_can_add_verified_map_coordinates(self):
        approved_event = self.client.get(
            "/api/events?q=Approved%20Community%20Walk"
        ).json[0]
        event_id = approved_event["id"]
        self.assertEqual(self.client.get("/api/reviewer/map-events").status_code, 401)

        self.sign_in()
        self.assertEqual(
            self.client.patch(
                f"/api/reviewer/map-events/{event_id}",
                json={"latitude": 49.15, "longitude": -102.99, "verified": False},
            ).status_code,
            400,
        )
        self.assertEqual(
            self.client.patch(
                f"/api/reviewer/map-events/{event_id}",
                json={"latitude": 91, "longitude": -102.99, "verified": True},
            ).status_code,
            400,
        )

        verified = self.client.patch(
            f"/api/reviewer/map-events/{event_id}",
            json={"latitude": 49.15, "longitude": -102.99, "verified": True},
        )
        self.assertEqual(verified.status_code, 200)
        self.assertTrue(verified.json["event"]["coordinates_verified"])
        public_event = self.client.get(f"/api/events/{event_id}")
        self.assertEqual(public_event.json["latitude"], 49.15)
        self.assertEqual(public_event.json["longitude"], -102.99)

        cleared = self.client.patch(
            f"/api/reviewer/map-events/{event_id}",
            json={"latitude": None, "longitude": None},
        )
        self.assertEqual(cleared.status_code, 200)
        self.assertFalse(cleared.json["event"]["coordinates_verified"])
        self.assertIsNone(self.client.get(f"/api/events/{event_id}").json["latitude"])

    def test_category_options_and_filter_are_case_insensitive(self):
        response = self.client.get("/api/categories")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json, ["Community"])

        self.sign_in()
        pending_categories = self.client.get("/api/categories?status=pending")
        self.assertEqual(pending_categories.json, ["Arts"])
        filtered = self.client.get("/api/events?status=pending&category=arts")
        self.assertEqual([event["title"] for event in filtered.json], ["Pending Art Workshop"])

    def test_pending_categories_require_reviewer_sign_in(self):
        self.assertEqual(
            self.client.get("/api/categories?status=pending").status_code, 401
        )
        self.assertEqual(self.client.get("/api/categories?status=unknown").status_code, 400)

    def test_community_catalog_includes_primary_hub_and_requested_communities(self):
        response = self.client.get("/api/communities")
        self.assertEqual(response.status_code, 200)

        communities = {community["slug"]: community for community in response.json}
        self.assertEqual(
            {slug: community["name"] for slug, community in communities.items()},
            {
                "estevan": "Estevan",
                "ocean-man-first-nation": "Ocean Man First Nation",
                "white-bear-first-nations": "White Bear First Nations",
                "pheasant-rump-nakota-first-nation": "Pheasant Rump Nakota First Nation",
                "weyburn": "Weyburn",
                "macoun": "Macoun",
                "bienfait": "Bienfait",
                "carlyle": "Carlyle",
                "oxbow": "Oxbow",
                "carnduff": "Carnduff",
                "stoughton": "Stoughton",
                "lampman": "Lampman",
                "frobisher": "Frobisher",
                "midale": "Midale",
                "arcola": "Arcola",
                "roche-percee": "Roche Percee",
                "outram": "Outram",
            },
        )
        self.assertTrue(communities["estevan"]["is_primary_hub"])
        self.assertEqual(communities["estevan"]["region"], "Southeast Saskatchewan")
        self.assertEqual(
            sum(community["is_primary_hub"] for community in communities.values()), 1
        )
        self.assertEqual(
            communities["ocean-man-first-nation"]["area_note"], "near Stoughton"
        )
        self.assertEqual(
            communities["white-bear-first-nations"]["area_note"], "north of Carlyle"
        )
        self.assertEqual(
            communities["pheasant-rump-nakota-first-nation"]["area_note"],
            "near Kisbey/Carlyle",
        )
        self.assertIn("roche-percee", communities)
        self.assertIn("outram", communities)

    def test_community_filter_only_returns_explicitly_assigned_events(self):
        self.sign_in()
        db.save_event(
            {
                "title": "Explicit Ocean Man Event",
                "start_time": "2099-06-03T10:00:00",
                "location": "Community Hall",
                "source_name": "Test Source",
                "source_url": "https://example.com/ocean-man-explicit",
                "community_slug": "ocean-man-first-nation",
            },
            self.database_path,
        )
        db.save_event(
            {
                "title": "Unassigned Event Near Stoughton",
                "start_time": "2099-06-04T10:00:00",
                "location": "near Stoughton",
                "source_name": "Test Source",
                "source_url": "https://example.com/ocean-man-unassigned",
            },
            self.database_path,
        )

        response = self.client.get(
            "/api/events?status=pending&community=ocean-man-first-nation"
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            [event["title"] for event in response.json], ["Explicit Ocean Man Event"]
        )
        self.assertEqual(
            response.json[0]["community"],
            {
                "slug": "ocean-man-first-nation",
                "name": "Ocean Man First Nation",
                "region": "Southeast Saskatchewan",
                "area_note": "near Stoughton",
                "is_primary_hub": False,
            },
        )
        event_id = response.json[0]["id"]
        detail_response = self.client.get(f"/api/events/{event_id}")
        self.assertEqual(
            detail_response.json["community"]["slug"], "ocean-man-first-nation"
        )

        unassigned = self.client.get("/api/events?status=pending&q=Unassigned")
        self.assertIsNone(unassigned.json[0]["community"])

    def test_unknown_community_filter_and_assignment_are_rejected(self):
        response = self.client.get("/api/events?community=unknown-place")
        self.assertEqual(response.status_code, 400)

        with self.assertRaisesRegex(ValueError, "known community slug"):
            db.save_event(
                {
                    "title": "Unknown Community Event",
                    "start_time": "2099-06-05T10:00:00",
                    "source_name": "Test Source",
                    "source_url": "https://example.com/unknown-community",
                    "community_slug": "unknown-place",
                },
                self.database_path,
            )

    def test_legacy_database_migration_preserves_unassigned_events(self):
        legacy_path = Path(self.temp_dir.name) / "legacy-calendar.db"
        connection = sqlite3.connect(legacy_path)
        try:
            connection.executescript(
                """CREATE TABLE events (
                       id INTEGER PRIMARY KEY AUTOINCREMENT,
                       title TEXT NOT NULL,
                       description TEXT,
                       start_time TEXT NOT NULL,
                       end_time TEXT,
                       location TEXT,
                       category TEXT DEFAULT 'Other',
                       source_name TEXT NOT NULL,
                       source_url TEXT NOT NULL,
                       status TEXT NOT NULL DEFAULT 'pending',
                       review_notes TEXT,
                       reviewed_at TEXT,
                       scraped_at TEXT DEFAULT CURRENT_TIMESTAMP,
                       UNIQUE (source_url, title, start_time)
                   );
                   INSERT INTO events (title, start_time, source_name, source_url, location)
                   VALUES ('Legacy event', '2099-06-01T10:00:00', 'Legacy source',
                           'https://example.com/legacy', 'near Stoughton');"""
            )
        finally:
            connection.close()

        db.init_db(legacy_path)
        db.init_db(legacy_path)
        with db.connect(legacy_path) as connection:
            row = connection.execute(
                "SELECT title, location, community_slug, verified_tags FROM events"
            ).fetchone()
            self.assertEqual(row["title"], "Legacy event")
            self.assertEqual(row["location"], "near Stoughton")
            self.assertIsNone(row["community_slug"])
            self.assertEqual(row["verified_tags"], "[]")
            self.assertEqual(
                connection.execute("SELECT COUNT(*) FROM communities").fetchone()[0],
                17,
            )

    def test_review_changes_pending_event_to_approved(self):
        self.sign_in()
        # I now find the pending event through the documented API.
        pending_response = self.client.get("/api/events?status=pending")
        event_id = pending_response.json[0]["id"]

        # I now submit a valid reviewer decision with notes.
        review_response = self.client.post(
            f"/api/events/{event_id}/review",
            json={"status": "approved", "notes": "Confirmed for the demo."},
        )
        self.assertEqual(review_response.status_code, 200)

        # I now confirm the decision is visible in the stored event.
        event_response = self.client.get(f"/api/events/{event_id}")
        self.assertEqual(event_response.json["status"], "approved")
        self.assertEqual(event_response.json["review_notes"], "Confirmed for the demo.")
        self.assertIsNotNone(event_response.json["reviewed_at"])

    def test_reviewer_can_assign_and_clear_pending_event_community(self):
        self.sign_in()
        pending_event = self.client.get("/api/events?status=pending").json[0]
        event_id = pending_event["id"]

        assigned = self.client.patch(
            f"/api/events/{event_id}/community",
            json={"community_slug": "weyburn"},
        )
        self.assertEqual(assigned.status_code, 200)
        self.assertEqual(assigned.json["event"]["community"]["slug"], "weyburn")

        cleared = self.client.patch(
            f"/api/events/{event_id}/community",
            json={"community_slug": None},
        )
        self.assertEqual(cleared.status_code, 200)
        self.assertIsNone(cleared.json["event"]["community"])

        invalid = self.client.patch(
            f"/api/events/{event_id}/community",
            json={"community_slug": "unknown-place"},
        )
        self.assertEqual(invalid.status_code, 400)

        approved_event = self.client.get("/api/events?status=approved").json[0]
        assigned_approved = self.client.patch(
            f"/api/events/{approved_event['id']}/community",
            json={"community_slug": "estevan"},
        )
        self.assertEqual(assigned_approved.status_code, 200)
        self.assertEqual(assigned_approved.json["event"]["community"]["slug"], "estevan")
        self.assertIn(
            approved_event["id"],
            [event["id"] for event in self.client.get("/api/events?community=estevan").json],
        )

        cleared_approved = self.client.patch(
            f"/api/events/{approved_event['id']}/community",
            json={"community_slug": None},
        )
        self.assertEqual(cleared_approved.status_code, 200)
        self.assertIsNone(cleared_approved.json["event"]["community"])

    def test_invalid_review_is_rejected(self):
        self.sign_in()
        # I now confirm unsupported review statuses return a clear client error.
        response = self.client.post(
            "/api/events/1/review",
            json={"status": "published"},
        )
        self.assertEqual(response.status_code, 400)

    def test_reviewer_apis_require_local_password_sign_in(self):
        self.assertEqual(
            self.client.get("/api/events?status=pending").status_code, 401
        )
        self.assertEqual(
            self.client.post("/api/events/1/review", json={"status": "approved"}).status_code,
            401,
        )
        self.assertEqual(
            self.client.patch(
                "/api/events/1/community",
                json={"community_slug": "estevan"},
            ).status_code,
            401,
        )
        self.assertEqual(self.client.post("/api/collector/run").status_code, 401)

        wrong_password = self.client.post(
            "/api/reviewer/login",
            json={"password": "not-the-password"},
        )
        self.assertEqual(wrong_password.status_code, 401)

        remote_client = self.application.test_client()
        remote_response = remote_client.post(
            "/api/reviewer/login",
            json={"password": "local-review-pass"},
            environ_base={"REMOTE_ADDR": "192.0.2.10"},
        )
        self.assertEqual(remote_response.status_code, 403)

        self.sign_in()
        self.assertEqual(
            self.client.get("/api/events?status=pending").status_code, 200
        )

    def test_organizer_registration_requires_reviewer_verification(self):
        registration = self.client.post(
            "/api/organizer/register",
            json={
                "organization_name": "New Group",
                "contact_name": "Contact",
                "email": "new-group@example.org",
                "password": "correct-horse-battery",
            },
        )
        self.assertEqual(registration.status_code, 201)
        self.assertEqual(registration.json["status"], "pending")
        self.assertEqual(
            self.client.post(
                "/api/organizer/login",
                json={
                    "email": "new-group@example.org",
                    "password": "correct-horse-battery",
                },
            ).status_code,
            403,
        )
        self.assertEqual(self.client.get("/api/organizer/events").status_code, 401)

        self.sign_in()
        applications = self.client.get("/api/reviewer/organizers?status=pending")
        self.assertEqual(applications.status_code, 200)
        self.assertEqual(applications.json[0]["organization_name"], "New Group")
        approved = self.client.patch(
            f"/api/reviewer/organizers/{registration.json['organizer_id']}",
            json={"status": "verified"},
        )
        self.assertEqual(approved.status_code, 200)
        self.client.post("/api/reviewer/logout")
        login = self.client.post(
            "/api/organizer/login",
            json={
                "email": "NEW-GROUP@example.org",
                "password": "correct-horse-battery",
            },
        )
        self.assertEqual(login.status_code, 200)
        self.assertTrue(login.json["authenticated"])

    def test_organizer_event_is_owned_and_weekly_series_expands_for_public(self):
        self.create_verified_organizer()
        created = self.client.post(
            "/api/organizer/events",
            json={
                "title": "Weekly Community Walk",
                "description": "A weekly neighbourhood walk.",
                "start_time": "2099-06-01T10:00",
                "end_time": "2099-06-01T11:00",
                "location": "Town Hall",
                "category": "Community",
                "community_slug": "weyburn",
                "source_url": "",
                "recurrence": {
                    "frequency": "weekly",
                    "interval": 1,
                    "until": "2099-06-10",
                    "weekdays": ["MO", "WE"],
                },
            },
        )
        self.assertEqual(created.status_code, 201)
        event_id = created.json["event"]["id"]
        self.assertEqual(created.json["event"]["status"], "pending")
        self.assertEqual(created.json["event"]["source_url"], None)
        self.assertEqual(created.json["event"]["organizer_id"], 1)

        other_client = self.application.test_client()
        self.assertEqual(other_client.get("/api/organizer/events").status_code, 401)
        self.sign_in()
        self.assertEqual(
            self.client.post(
                f"/api/events/{event_id}/review",
                json={"status": "approved"},
            ).status_code,
            200,
        )
        occurrences = self.client.get(
            "/api/events?status=approved&q=Weekly%20Community%20Walk"
        ).json
        self.assertEqual(len(occurrences), 4)
        self.assertNotIn("organizer_id", occurrences[0])
        self.assertEqual(
            [item["start_time"] for item in occurrences],
            [
                "2099-06-01T10:00",
                "2099-06-03T10:00",
                "2099-06-08T10:00",
                "2099-06-10T10:00",
            ],
        )
        self.assertEqual(len({item["occurrence_id"] for item in occurrences}), 4)

    def test_organizer_flyer_is_private_and_available_to_reviewer(self):
        self.create_verified_organizer()
        response = self.client.post(
            "/api/organizer/events",
            data={
                "event": json.dumps(
                    {
                        "title": "Community Market",
                        "description": "A local winter market.",
                        "start_time": "2099-06-03T10:00",
                        "end_time": "2099-06-03T14:00",
                        "location": "Town Hall",
                        "category": "Community",
                        "community_slug": "estevan",
                        "source_url": "",
                        "recurrence": {"frequency": "", "interval": 1},
                    }
                ),
                "flyer": (BytesIO(b"%PDF-1.4\nFlyer test"), "market-flyer.pdf"),
            },
            content_type="multipart/form-data",
        )
        self.assertEqual(response.status_code, 201)
        event_id = response.json["event"]["id"]
        self.assertTrue(response.json["event"]["has_flyer"])
        owner_download = self.client.get(
            f"/api/organizer/events/{event_id}/flyer"
        )
        self.assertEqual(owner_download.status_code, 200)
        self.assertEqual(owner_download.data, b"%PDF-1.4\nFlyer test")
        self.assertIn("attachment", owner_download.headers["Content-Disposition"])

        self.sign_in()
        pending = self.client.get(
            "/api/events?status=pending&q=Community%20Market"
        )
        self.assertEqual(pending.status_code, 200)
        self.assertTrue(pending.json[0]["has_flyer"])
        reviewer_download = self.client.get(
            f"/api/reviewer/events/{event_id}/flyer"
        )
        self.assertEqual(reviewer_download.status_code, 200)
        self.assertEqual(reviewer_download.data, b"%PDF-1.4\nFlyer test")

        other_client = self.application.test_client()
        self.assertEqual(
            other_client.get(f"/api/reviewer/events/{event_id}/flyer").status_code,
            401,
        )
        self.assertEqual(
            other_client.get(f"/api/organizer/events/{event_id}/flyer").status_code,
            401,
        )
        self.assertNotIn("has_flyer", self.client.get("/api/events").json[0])

    def test_organizer_flyer_rejects_mismatched_file_content(self):
        self.create_verified_organizer()
        response = self.client.post(
            "/api/organizer/events",
            data={
                "event": json.dumps(
                    {
                        "title": "Untrusted flyer",
                        "start_time": "2099-06-03T10:00",
                        "category": "Community",
                    }
                ),
                "flyer": (BytesIO(b"not a PDF"), "flyer.pdf"),
            },
            content_type="multipart/form-data",
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("do not match", response.json["error"])

    def test_organizers_cannot_read_or_change_another_organizations_event(self):
        self.create_verified_organizer()
        created = self.client.post(
            "/api/organizer/events",
            json={
                "title": "Private Owner Test",
                "start_time": "2099-06-05T10:00",
                "category": "Community",
                "recurrence": {"frequency": "", "interval": 1, "weekdays": []},
            },
        )
        event_id = created.json["event"]["id"]

        other_client = self.application.test_client()
        registration = other_client.post(
            "/api/organizer/register",
            json={
                "organization_name": "Another Group",
                "contact_name": "Another Contact",
                "email": "other@example.org",
                "password": "another-correct-horse",
            },
        )
        self.assertEqual(registration.status_code, 201)
        self.sign_in()
        self.client.patch(
            f"/api/reviewer/organizers/{registration.json['organizer_id']}",
            json={"status": "verified"},
        )
        self.client.post("/api/reviewer/logout")
        login = other_client.post(
            "/api/organizer/login",
            json={"email": "other@example.org", "password": "another-correct-horse"},
        )
        self.assertEqual(login.status_code, 200)
        self.assertEqual(other_client.get("/api/organizer/events").json["events"], [])
        denied = other_client.post(
            f"/api/organizer/events/{event_id}/requests",
            json={"type": "cancellation"},
        )
        self.assertEqual(denied.status_code, 404)

    def test_organizer_edits_and_cancellations_are_approved_and_revised(self):
        self.create_verified_organizer()
        created = self.client.post(
            "/api/organizer/events",
            json={
                "title": "Partner Workshop",
                "description": "Original description",
                "start_time": "2099-06-05T10:00",
                "end_time": "2099-06-05T11:00",
                "location": "Community Hall",
                "category": "Community",
                "community_slug": "estevan",
                "source_url": "",
                "recurrence": {"frequency": "", "interval": 1, "weekdays": []},
            },
        )
        event_id = created.json["event"]["id"]
        self.sign_in()
        self.client.post(
            f"/api/events/{event_id}/review",
            json={"status": "approved"},
        )
        self.client.post("/api/reviewer/logout")
        self.client.post(
            "/api/organizer/login",
            json={
                "email": "events@example.org",
                "password": "correct-horse-battery",
            },
        )

        edit = self.client.post(
            f"/api/organizer/events/{event_id}/requests",
            json={
                "type": "edit",
                "title": "Updated Partner Workshop",
                "description": "Updated description",
                "start_time": "2099-06-06T10:00",
                "end_time": "2099-06-06T11:00",
                "location": "Library Hall",
                "category": "Arts",
                "community_slug": "weyburn",
                "source_url": "",
                "recurrence": {"frequency": "", "interval": 1, "weekdays": []},
            },
        )
        self.assertEqual(edit.status_code, 201, edit.json)
        duplicate = self.client.post(
            f"/api/organizer/events/{event_id}/requests",
            json={"type": "cancellation"},
        )
        self.assertEqual(duplicate.status_code, 409)

        self.sign_in()
        pending_requests = self.client.get("/api/reviewer/organizer-requests")
        self.assertEqual(len(pending_requests.json), 1)
        self.assertEqual(pending_requests.json[0]["proposed"]["title"], "Updated Partner Workshop")
        approved = self.client.post(
            f"/api/reviewer/organizer-requests/{edit.json['request_id']}/review",
            json={"status": "approved", "notes": "Change confirmed."},
        )
        self.assertEqual(approved.status_code, 200)
        updated = self.client.get(f"/api/events/{event_id}")
        self.assertEqual(updated.json["title"], "Updated Partner Workshop")
        self.client.post("/api/reviewer/logout")
        self.client.post(
            "/api/organizer/login",
            json={
                "email": "events@example.org",
                "password": "correct-horse-battery",
            },
        )

        cancellation = self.client.post(
            f"/api/organizer/events/{event_id}/requests",
            json={"type": "cancellation"},
        )
        self.assertEqual(cancellation.status_code, 201)
        self.sign_in()
        cancelled = self.client.post(
            f"/api/reviewer/organizer-requests/{cancellation.json['request_id']}/review",
            json={"status": "approved"},
        )
        self.assertEqual(cancelled.status_code, 200)
        public_event = self.client.get(f"/api/events/{event_id}")
        self.assertEqual(public_event.json["event_state"], "cancelled")

        self.client.post("/api/reviewer/logout")
        self.client.post(
            "/api/organizer/login",
            json={
                "email": "events@example.org",
                "password": "correct-horse-battery",
            },
        )
        history = self.client.get(f"/api/organizer/events/{event_id}/history")
        self.assertEqual(len(history.json), 2)
        self.assertEqual(history.json[0]["change_type"], "cancellation")
        self.assertEqual(history.json[0]["proposed"]["event_state"], "cancelled")
        self.assertEqual(history.json[0]["previous"]["event_state"], "scheduled")
        self.assertEqual(history.json[1]["previous"]["title"], "Partner Workshop")
        self.assertEqual(history.json[1]["proposed"]["title"], "Updated Partner Workshop")
        owned = self.client.get("/api/organizer/events")
        self.assertEqual(owned.status_code, 200)
        self.assertEqual(owned.json["events"][0]["id"], event_id)

    def test_rejected_organizer_edit_keeps_event_unchanged_and_in_history(self):
        self.create_verified_organizer()
        created = self.client.post(
            "/api/organizer/events",
            json={
                "title": "Original Organizer Event",
                "start_time": "2099-06-08T10:00",
                "category": "Community",
                "recurrence": {"frequency": "", "interval": 1, "weekdays": []},
            },
        )
        event_id = created.json["event"]["id"]
        self.sign_in()
        self.client.post(
            f"/api/events/{event_id}/review",
            json={"status": "approved"},
        )
        self.client.post("/api/reviewer/logout")
        self.client.post(
            "/api/organizer/login",
            json={
                "email": "events@example.org",
                "password": "correct-horse-battery",
            },
        )
        request_response = self.client.post(
            f"/api/organizer/events/{event_id}/requests",
            json={"type": "edit", "title": "Unapproved Organizer Edit"},
        )
        self.assertEqual(request_response.status_code, 201)
        self.sign_in()
        rejected = self.client.post(
            f"/api/reviewer/organizer-requests/{request_response.json['request_id']}/review",
            json={"status": "rejected", "notes": "Please confirm the date first."},
        )
        self.assertEqual(rejected.status_code, 200)
        self.assertEqual(
            self.client.get(f"/api/events/{event_id}").json["title"],
            "Original Organizer Event",
        )
        self.client.post("/api/reviewer/logout")
        self.client.post(
            "/api/organizer/login",
            json={
                "email": "events@example.org",
                "password": "correct-horse-battery",
            },
        )
        history = self.client.get(f"/api/organizer/events/{event_id}/history")
        self.assertEqual(history.status_code, 200)
        self.assertEqual(history.json[0]["decision"], "rejected")
        self.assertEqual(history.json[0]["reviewer_notes"], "Please confirm the date first.")
        self.assertEqual(history.json[0]["previous"]["title"], "Original Organizer Event")
        self.assertEqual(history.json[0]["proposed"]["title"], "Unapproved Organizer Edit")

    def test_collector_api_returns_source_results_after_sign_in(self):
        self.sign_in()
        result = {
            "ok": True,
            "sources": [],
            "totals": {"found": 2, "new": 1, "duplicates": 1, "filtered": 0},
        }
        with patch.object(app_module, "run_collector", return_value=result) as collect:
            response = self.client.post("/api/collector/run")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["totals"]["new"], 1)
        collect.assert_called_once_with(
            path=self.database_path,
            sources=app_module.LIVE_SOURCES,
        )

    def test_icalendar_parser_handles_fields_and_skips_cancellations(self):
        payload = """BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:future-event
DTSTART:20990601T170000Z
DTEND:20990601T180000Z
SUMMARY:Community\\, Picnic
DESCRIPTION:First line\\nSecond line
LOCATION:Park\\, Carlyle
URL:https://estevanevents.ca/event.php?id=101
CATEGORIES:Community
END:VEVENT
BEGIN:VEVENT
UID:all-day-event
DTSTART;VALUE=DATE:20990602
SUMMARY:Community Market
END:VEVENT
BEGIN:VEVENT
UID:cancelled-event
DTSTART:20990602T170000Z
SUMMARY:Cancelled event
STATUS:CANCELLED
END:VEVENT
END:VCALENDAR
"""
        events = parse_calendar(payload)
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0]["title"], "Community, Picnic")
        self.assertEqual(events[0]["start_time"], "2099-06-01T17:00:00+00:00")
        self.assertEqual(events[0]["location"], "Park, Carlyle")
        self.assertEqual(events[0]["category"], "Community")
        self.assertEqual(events[0]["source_url"], "https://estevanevents.ca/event.php?id=101")
        self.assertNotIn("community_slug", events[0])
        self.assertEqual(events[1]["start_time"], "2099-06-02")

    def test_icalendar_recurring_events_expand_and_honor_exceptions(self):
        payload = """BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:weekly-library-program
DTSTART;TZID=America/Regina:20261208T180000
DTEND;TZID=America/Regina:20261208T190000
RRULE:FREQ=WEEKLY;COUNT=4
EXDATE;TZID=America/Regina:20261215T180000
SUMMARY:Weekly Library Program
URL:https://example.com/library-program
END:VEVENT
BEGIN:VEVENT
UID:weekly-library-program
RECURRENCE-ID;TZID=America/Regina:20261222T180000
DTSTART;TZID=America/Regina:20261222T180000
STATUS:CANCELLED
END:VEVENT
END:VCALENDAR
"""
        events = parse_calendar(
            payload,
            now=datetime(2026, 12, 1, tzinfo=timezone.utc),
        )
        self.assertEqual(
            [event["start_time"] for event in events],
            [
                "2026-12-08T18:00:00-06:00",
                "2026-12-29T18:00:00-06:00",
            ],
        )
        self.assertTrue(all(event["end_time"].endswith("-06:00") for event in events))

    def test_recurring_expansion_is_bounded_to_requested_horizon(self):
        payload = """BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:daily-event
DTSTART:20261201T120000Z
RRULE:FREQ=DAILY
SUMMARY:Daily Event
END:VEVENT
END:VCALENDAR
"""
        events = parse_calendar(
            payload,
            now=datetime(2026, 12, 1, tzinfo=timezone.utc),
            recurrence_horizon_days=2,
        )
        self.assertEqual(len(events), 2)

    def test_flyer_parser_extracts_explicit_date_time_and_source(self):
        events = parse_flyer_events(
            "Holiday Market\n"
            "Saturday, Dec. 12, 2026 10:00 AM - 2:00 PM\n"
            "Local vendors and handmade gifts.\n"
            "October 4 to December 19, 2026",
            source_url="https://example.com/holiday-market.pdf",
            reference_date=date(2026, 12, 1),
        )
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["title"], "Holiday Market")
        self.assertEqual(events[0]["start_time"], "2026-12-12T10:00-06:00")
        self.assertEqual(events[0]["end_time"], "2026-12-12T14:00-06:00")
        self.assertIn("Local vendors", events[0]["description"])
        self.assertEqual(events[0]["source_url"], "https://example.com/holiday-market.pdf")

    def test_text_quality_uses_ocr_for_garbled_embedded_text(self):
        good_text = "Community market Saturday December 12 from 10 AM to 2 PM"
        junk_text = "1029384756 !@#$%^&* 1029384756 !@#$%^&*"
        self.assertGreater(text_quality(good_text), 0.68)
        self.assertFalse(needs_ocr(good_text))
        self.assertTrue(needs_ocr(junk_text))

    def test_pdf_extraction_replaces_garbled_embedded_text_with_ocr(self):
        import pymupdf

        document = pymupdf.open()
        page = document.new_page()
        page.insert_text((72, 72), "1029384756 !@#$%^&* 1029384756 !@#$%^&*")
        content = document.tobytes()
        document.close()

        with patch(
            "scraper.pdf_extract._ocr_image",
            return_value="Community market Saturday December 12 from 10 AM to 2 PM",
        ) as ocr:
            extracted = extract_pdf_text(content)

        self.assertIn("Community market", extracted)
        ocr.assert_called_once()

    def test_library_events_parser_keeps_original_event_urls(self):
        html = """
        <article class="views-row">
          <h2><a href="/events/reading-circle">Reading Circle</a></h2>
          <time datetime="2026-12-15T18:00:00-06:00">December 15, 2026</time>
          <div class="field--name-body">Monthly reading circle.</div>
          <div class="field--name-field-location">Estevan Public Library</div>
        </article>
        """
        events = parse_library_events(html, "https://southeastlibrary.ca/events")
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["title"], "Reading Circle")
        self.assertEqual(events[0]["source_url"], "https://southeastlibrary.ca/events/reading-circle")
        self.assertEqual(events[0]["location"], "Estevan Public Library")

    def test_aquatic_schedule_ocr_creates_bounded_recurring_occurrences(self):
        tokens = [
            {"text": "MONDAY", "left": 95, "top": 10, "width": 40, "height": 10},
            {"text": "TUESDAY", "left": 195, "top": 10, "width": 40, "height": 10},
            {"text": "WEDNESDAY", "left": 295, "top": 10, "width": 60, "height": 10},
            {"text": "THURSDAY", "left": 395, "top": 10, "width": 50, "height": 10},
            {"text": "FRIDAY", "left": 495, "top": 10, "width": 40, "height": 10},
            {"text": "SATURDAY", "left": 595, "top": 10, "width": 50, "height": 10},
            {"text": "SUNDAY", "left": 695, "top": 10, "width": 40, "height": 10},
            {"text": "LANE", "left": 100, "top": 40, "width": 30, "height": 10},
            {"text": "SWIM", "left": 100, "top": 52, "width": 30, "height": 10},
            {"text": "6am-9am", "left": 120, "top": 52, "width": 55, "height": 10},
            {"text": "No", "left": 100, "top": 70, "width": 15, "height": 10},
            {"text": "Oct", "left": 118, "top": 70, "width": 20, "height": 10},
            {"text": "12th", "left": 140, "top": 70, "width": 25, "height": 10},
        ]
        events = parse_schedule_tokens(
            (800, 200),
            tokens,
            "Leisure Centre schedule, October 4 to December 19, 2026",
            "https://www.estevan.ca/schedule.png",
        )
        self.assertEqual(len(events), 10)
        self.assertEqual(events[0]["title"], "Lane Swim")
        self.assertEqual(events[0]["start_time"], "2026-10-05T06:00-06:00")
        self.assertNotIn(
            "2026-10-12T06:00-06:00",
            [event["start_time"] for event in events],
        )
        self.assertTrue(all(event["source_url"].endswith("schedule.png") for event in events))

    def test_collector_reports_new_and_duplicate_events(self):
        class FixtureSource:
            NAME = "Fixture"

            @staticmethod
            def scrape():
                return [
                    {
                        "title": "Collector test event",
                        "start_time": "2099-06-10T10:00:00",
                        "source_url": "https://example.com/collector-event",
                    }
                ]

        first_run = run_collector(self.database_path, [FixtureSource])
        second_run = run_collector(self.database_path, [FixtureSource])
        self.assertEqual(first_run["totals"]["new"], 1)
        self.assertEqual(second_run["totals"]["duplicates"], 1)

    def test_quality_filter_rejects_past_and_blocked_events(self):
        # I now confirm old records cannot enter the review queue.
        accepted, reason = keep_event(
            {
                "title": "Old Event",
                "start_time": "2020-01-01T10:00:00",
                "source_url": "https://example.com/old",
            }
        )
        self.assertFalse(accepted)
        self.assertEqual(reason, "event is in the past")

        # I now confirm obvious promotional spam is rejected before persistence.
        accepted, reason = keep_event(
            {
                "title": "BUY CHEAP watches",
                "start_time": "2099-01-01T10:00:00",
                "source_url": "https://example.com/spam",
            }
        )
        self.assertFalse(accepted)
        self.assertIn("blocked word", reason)


if __name__ == "__main__":
    # I now allow this test file to run directly with the standard Python command.
    unittest.main()
