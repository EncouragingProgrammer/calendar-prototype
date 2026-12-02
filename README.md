# Community Calendar

Community calendar for the CSTTP project in Estevan. The scraper collects local
events, a reviewer checks them, and approved events show on the public calendar.

## How it fits together

There are two parts, and each one does one job.

| Part | Language | Job |
| --- | --- | --- |
| Web app (`server.js`, `routes/`, `services/`, `repositories/`, `public/`) | JavaScript (Node) | Owns the database. Serves the calendar, the submit form and the review page. |
| Scraper (`scraper/`) | Python | Collects events from sources and sends them to the web app. Never touches the database. |

```text
Python scraper  ──POST /api/ingest (with INGEST_TOKEN)──▶  Web app  ──▶  SQLite (calendar.db)
                                                              │
                         Public calendar  ◀── approved ───────┤
                         Review page      ◀── pending ────────┘
```

Scraped events always arrive as pending. Nothing reaches the public calendar
until a reviewer approves it.

## First time setup

You need Node.js 22.13 or newer and Python 3.10 or newer.

```powershell
copy .env.example .env      # then open .env and fill in the blanks
npm ci
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

On Mac or Linux use `cp` instead of `copy`, `python3` instead of `py -3`, and
`.venv/bin/python` instead of `.\.venv\Scripts\python.exe`.

In `.env`, set `INGEST_TOKEN` to a long random value. Both parts read the same
`.env`, so the scraper and web app automatically share it.

## Run it

Start the web app in one terminal.

```powershell
npm start
```

Run the scraper in a second terminal while the web app is running.

```powershell
.\.venv\Scripts\python.exe -m scraper.run           # scrape and send to the web app
.\.venv\Scripts\python.exe -m scraper.run --print   # scrape and print only, sends nothing
```

Then open these pages.

- Public calendar at http://localhost:3000
- Submit an event at http://localhost:3000/submit.html
- Review page at http://localhost:3000/review.html

If `ADMIN_PASSWORD` is blank, the terminal prints a random reviewer password
each time the web app starts.

All event times are Saskatchewan local time (America/Regina, UTC-6 all year),
written like `2026-11-20T19:30`.

## Adding a source

1. Read the site's Terms of Use and its `robots.txt`. Look for an RSS or iCal feed first.
2. Copy `scraper/sources/_template.py` to a new file, for example `scraper/sources/my_site.py`.
3. Set `NAME` and write `scrape()`. It returns a list of dictionaries with
   `title`, `start_time` and `source_url`, plus any of `description`, `end_time`,
   `location`, `address` and `category`.
4. Add it to the `SOURCES` list in `scraper/sources/__init__.py`.
5. Check it with `python -m scraper.run --print` before sending anything.

Give each event a stable `source_id` if the site has one. Otherwise its
`source_url` is its identity, so a listing page shared by many events is not a
good `source_url`. Categories the web app doesn't recognise become Other.

Running the same import twice adds nothing new. If a source changes an event's
details, the change waits under Source changes on the review page.

## Tests

```powershell
npm test                                                          # web app
.\.venv\Scripts\python.exe -m unittest discover -s tests -v       # scraper
npm run test:browser                                              # full browser run, needs Chrome
```

GitHub runs all of these on every push.

## Where things live

| Path | What it does |
| --- | --- |
| `server.js` | Starts Express, security settings, mounts the routes |
| `routes/` | HTTP endpoints for events, reviewer sign in, and scraper import |
| `services/` | Rules for validation, review, archiving, images and imports |
| `repositories/` | All SQL |
| `db.js` | Opens SQLite and upgrades older databases |
| `data/schema.sql` | Database tables |
| `public/` | Calendar, event page, submit form and review page |
| `scraper/` | Python scraper, filters and sources |
| `config.py` | Reads `.env` for the Python side |
| `test/` and `tests/` | JavaScript tests and Python tests |
| `docs/` | API reference, project plan and Eric's backend report |

## Data and deployment notes

Run `npm run backup` before any database change, and keep `uploads/` with the backup.
Production mode (`NODE_ENV=production`) requires `ADMIN_PASSWORD`, `SESSION_SECRET`
and HTTPS. Hosting behind a proxy still needs a review before going live.

Still to do: a scheduled scraper run, real local sources, individual reviewer
accounts, duplicate checks across sources, and sending approved events to Golden West.
