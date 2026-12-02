"""Tests for the Python scraper. They never touch the network or a real database."""

import unittest
from datetime import datetime, timedelta
from unittest import mock

from scraper import run
from scraper.filters import SASKATCHEWAN, keep_event
from scraper.sources import sample_news


def event(**changes):
    base = {"title": "Community Walk", "start_time": "2099-06-01T10:00", "source_url": "https://example.com/walk"}
    base.update(changes)
    return base


class FilterTests(unittest.TestCase):
    def test_keeps_complete_future_event(self):
        self.assertEqual(keep_event(event()), (True, "ok"))

    def test_rejects_past_blocked_and_incomplete_events(self):
        self.assertEqual(keep_event(event(start_time="2020-01-01T10:00")), (False, "event is in the past"))
        self.assertIn("blocked word", keep_event(event(title="BUY CHEAP watches"))[1])
        self.assertEqual(keep_event(event(source_url="")), (False, "missing source_url"))
        self.assertEqual(keep_event(event(start_time="next Tuesday")), (False, "invalid start_time"))

    def test_local_time_is_saskatchewan_time(self):
        # An event three hours from now, written in local time, is still upcoming.
        soon = (datetime.now(SASKATCHEWAN) + timedelta(hours=3)).strftime("%Y-%m-%dT%H:%M")
        self.assertEqual(keep_event(event(start_time=soon)), (True, "ok"))


class SampleSourceTests(unittest.TestCase):
    def test_sample_page_returns_complete_events(self):
        events = sample_news.scrape()
        self.assertGreaterEqual(len(events), 5)
        for item in events:
            self.assertTrue(item["title"] and item["start_time"] and item["source_url"])


class RunTests(unittest.TestCase):
    def test_sends_each_source_to_the_web_app_with_the_token(self):
        reply = mock.Mock(status_code=200)
        reply.json.return_value = {"added": 1, "updated": 0, "skipped": 0, "errors": []}
        source = mock.Mock(NAME="Fake Source")
        source.scrape.return_value = [event(), event(title="Old", start_time="2020-01-01T10:00")]
        with mock.patch.object(run, "SOURCES", [source]), \
             mock.patch.object(run.config, "ingest_token", return_value="secret"), \
             mock.patch.object(run.config, "calendar_api_url", return_value="http://app.test"), \
             mock.patch.object(run.requests, "post", return_value=reply) as post:
            self.assertEqual(run.main([]), 0)
        url = post.call_args.args[0]
        sent = post.call_args.kwargs
        self.assertEqual(url, "http://app.test/api/ingest")
        self.assertEqual(sent["headers"]["Authorization"], "Bearer secret")
        self.assertEqual(sent["json"]["source_name"], "Fake Source")
        self.assertEqual([e["title"] for e in sent["json"]["events"]], ["Community Walk"])
        self.assertIn("Skipped Old: event is in the past", sent["json"]["errors"])

    def test_stops_without_a_token(self):
        with mock.patch.object(run.config, "ingest_token", return_value=""), \
             mock.patch.object(run.requests, "post") as post:
            self.assertEqual(run.main([]), 2)
        post.assert_not_called()

    def test_print_mode_sends_nothing(self):
        with mock.patch.object(run.config, "ingest_token", return_value=""), \
             mock.patch.object(run.requests, "post") as post, \
             mock.patch("builtins.print"):
            self.assertEqual(run.main(["--print"]), 0)
        post.assert_not_called()


if __name__ == "__main__":
    unittest.main()
