"""SQLite persistence helpers for the Discover Estevan calendar."""

# I now import the standard-library tools needed for portable file paths and SQLite access.
import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path


# I now identify the repository root so the backend works from any current working directory.
ROOT = Path(__file__).resolve().parent
SCHEMA_PATH = ROOT / "data" / "schema.sql"
COMMUNITIES = (
    ("estevan", "Estevan", None, 1),
    ("ocean-man-first-nation", "Ocean Man First Nation", "near Stoughton", 0),
    ("white-bear-first-nations", "White Bear First Nations", "north of Carlyle", 0),
    (
        "pheasant-rump-nakota-first-nation",
        "Pheasant Rump Nakota First Nation",
        "near Kisbey/Carlyle",
        0,
    ),
    ("weyburn", "Weyburn", None, 0),
    ("macoun", "Macoun", None, 0),
    ("bienfait", "Bienfait", None, 0),
    ("carlyle", "Carlyle", None, 0),
    ("oxbow", "Oxbow", None, 0),
    ("carnduff", "Carnduff", None, 0),
    ("stoughton", "Stoughton", None, 0),
    ("lampman", "Lampman", None, 0),
    ("frobisher", "Frobisher", None, 0),
    ("midale", "Midale", None, 0),
    ("arcola", "Arcola", None, 0),
    ("roche-percee", "Roche Percee", None, 0),
    ("outram", "Outram", None, 0),
)


def get_db_path(path=None):
    """Return the configured SQLite path, or the repository-local default."""

    # I now allow each computer to choose another database through an environment variable.
    configured_path = path or os.environ.get("CALENDAR_DB_PATH")
    if configured_path:
        return Path(configured_path).expanduser().resolve()

    # I now keep the default database beside the Python files for a simple local setup.
    return ROOT / "calendar.db"


@contextmanager
def connect(path=None):
    """Open a row-producing SQLite connection."""

    # I now create the parent folder when a custom database path is used.
    database_path = get_db_path(path)
    database_path.parent.mkdir(parents=True, exist_ok=True)

    # I now set a timeout so a short SQLite lock does not immediately fail a request.
    connection = sqlite3.connect(database_path, timeout=10)
    # I now enable community foreign keys on every connection, not just during migrations.
    connection.execute("PRAGMA foreign_keys = ON")
    connection.row_factory = sqlite3.Row
    try:
        # I now yield the connection to the caller while preserving normal transaction behavior.
        yield connection
    except Exception:
        # I now roll back incomplete work before exposing the original database error.
        connection.rollback()
        raise
    else:
        # I now commit successful writes because this helper owns the connection lifecycle.
        connection.commit()
    finally:
        # I now close the file handle explicitly because Windows locks open SQLite files.
        connection.close()


def init_db(path=None):
    """Create tables and safely add community and organizer support to existing databases."""

    # I now load the shared schema instead of duplicating SQL in application code.
    schema_sql = SCHEMA_PATH.read_text(encoding="utf-8")
    with connect(path) as connection:
        connection.executescript(schema_sql)
        connection.execute("BEGIN IMMEDIATE")
        connection.executemany(
            """INSERT OR IGNORE INTO communities
               (slug, name, area_note, is_primary_hub)
               VALUES (?, ?, ?, ?)""",
            COMMUNITIES,
        )

        columns = {
            row["name"] for row in connection.execute("PRAGMA table_info(events)")
        }
        migrations = {
            "community_slug": """TEXT REFERENCES communities(slug) ON DELETE RESTRICT""",
            "organizer_id": """INTEGER REFERENCES organizer_accounts(id) ON DELETE SET NULL""",
            "event_state": """TEXT NOT NULL DEFAULT 'scheduled'
                CHECK (event_state IN ('scheduled', 'cancelled'))""",
            "recurrence_frequency": """TEXT
                CHECK (recurrence_frequency IN ('daily', 'weekly', 'monthly'))""",
            "recurrence_interval": "INTEGER CHECK (recurrence_interval BETWEEN 1 AND 4)",
            "recurrence_until": "TEXT",
            "recurrence_weekdays": "TEXT",
            "latitude": "REAL",
            "longitude": "REAL",
            "coordinates_verified": """INTEGER NOT NULL DEFAULT 0
                CHECK (coordinates_verified IN (0, 1))""",
            "verified_tags": "TEXT NOT NULL DEFAULT '[]'",
            "verified_tag_evidence": "TEXT",
        }
        for column, definition in migrations.items():
            if column not in columns:
                connection.execute(
                    f"ALTER TABLE events ADD COLUMN {column} {definition}"
                )
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_events_community_slug ON events(community_slug)"
        )
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_events_organizer_id ON events(organizer_id)"
        )


def save_event(event, path=None):
    """Insert a scraped event as pending and report whether it was new."""

    # I now apply safe defaults so source adapters can return only the fields they know.
    values = {
        "description": None,
        "end_time": None,
        "location": None,
        "category": "Other",
        "community_slug": None,
        **event,
    }

    community_slug = values["community_slug"]
    if community_slug is not None and not isinstance(community_slug, str):
        raise ValueError("community_slug must be a known community slug")

    with connect(path) as connection:
        if community_slug is not None:
            known_community = connection.execute(
                "SELECT 1 FROM communities WHERE slug = ?", [community_slug]
            ).fetchone()
            if known_community is None:
                raise ValueError("community_slug must be a known community slug")

        # I now use the database uniqueness rule to prevent duplicate source records.
        cursor = connection.execute(
            """INSERT OR IGNORE INTO events
               (title, description, start_time, end_time, location, category, source_name, source_url, community_slug)
               VALUES (:title, :description, :start_time, :end_time, :location, :category, :source_name, :source_url, :community_slug)""",
            values,
        )
        return cursor.rowcount == 1
