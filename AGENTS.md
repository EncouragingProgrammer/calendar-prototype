# Project Agent Rules (`calendar-prototype`)

These rules apply to all agents and contributors working in `calendar-prototype`:

1. **Role Split & Python Scraper Ownership:**
   - Do **NOT** build JavaScript web scrapers in Node/Express. All event collection lives in `python_scraper/` (evolving from Stage 1 offline fixtures to Stage 2 polite real-world Southeast Saskatchewan collectors honoring `robots.txt`, rate limits, `ETag`/`Last-Modified` caching, `User-Agent` identification, and `source_url` provenance, while strictly blocking unauthorized requests to `discoverestevan.com` and `estevan.gwevents.ca`) pushing normalized JSON payloads to `POST /api/ingest`.
2. **Clean-Room UI & Moderation Gate:**
   - Never copy proprietary CSS, HTML templates, logos, or branding from external websites. Route all scraped events into `pending` moderation review before public display.
3. **Synthetic Southeast Saskatchewan Seed Data:**
   - Seed local development with synthetic Southeast SK events across **Estevan**, **Weyburn**, **Bienfait**, **Macoun**, and **Ocean Man First Nation**.
4. **Primary Web/API Stack:**
   - Keep **Node.js / Express + SQLite** as the web/API/database stack (do not rewrite in Next.js or Rails).
5. **Read-Only Reference Siblings:**
   - Treat `../calendar-prototype-python-ref` and `../calendar-prototype-research` as strictly **READ-ONLY**. Never modify files inside them.
6. **Testing & Accessibility Gate:**
   - Run `npm test` after every milestone and enforce **WCAG 2.2 AA** (zero duplicate DOM IDs; pair category colors with visible text labels and icons).
7. **Non-Destructive Git History:**
   - Never run `git rebase`, `git reset --hard`, `git commit --amend`, or `git push --force`; preserve all existing branches and commit history.
