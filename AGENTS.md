# Project Agent Rules (`calendar-prototype`)

These rules apply to all agents and contributors working in `calendar-prototype`:

1. **Project Authority, Architecture & Ownership (Ryan Gustafson's Dec 8, 2026 Combined Plan):**
   - **Jesse's hybrid architecture** (`feat/hybrid-clean-room`) is the designated foundation for the unified application and future `main` branch. Preserve the existing Node.js/Express + SQLite application, API compatibility, review interface, public calendar, iCalendar export, and recurrence handling (do not rewrite in Next.js, Rails, or Flask).
   - **Ownership:**
     - **Jesse:** JavaScript/Express web application, SQLite database and migrations, Bronze/Silver/Gold data layers, ingestion API, review GUI, public calendar, and cross-source deduplication.
     - **Erik:** Python collectors (`python_scraper/`), source adapters, event extraction, data parsers, PDF/flyer extraction, and Python tests.
     - **Ryan:** Project oversight, architectural decisions, pull request approval and merging, and Golden West/partner communication.
     - **Daniel:** Human event verification, approval/rejection decisions, and final duplicate resolution.
   - **Integration Order:** Follow Ryan's prescribed order: (1) promote `feat/hybrid-clean-room` to `main` with branch protection, (2) integrate Erik's Estevan Events iCalendar feed, library source, and PDF/flyer functionality, (3) port Erik's Python tests, (4) Bronze storage and ingestion extension, (5) Silver formalization, (6) Gold cross-source matching and duplicate review, (7) database-backed source config and scheduling, (8) approved future features only.
2. **Role Split, Data Layers & Python Collector Boundaries:**
   - Do **NOT** build JavaScript web scrapers in Node/Express. All event collection lives in `python_scraper/`, communicating exclusively through `POST /api/ingest`. **Python collectors must never write directly to SQLite.**
   - Honor `robots.txt`, polite rate limits, `ETag`/`Last-Modified` caching, an approved contact email in `User-Agent`, and `source_url` provenance. Scraping Facebook, `discoverestevan.com`, and `gwevents.ca` (including `estevan.gwevents.ca`) is explicitly prohibited under the current project scope, and all existing security and authorization requirements must be respected.
   - Preserve complete Bronze source data (raw responses, URLs, fetch timestamps, HTTP status, content hashes, and original evidence), using content-addressed file storage for large responses rather than bloating SQLite.
3. **Clean-Room UI & Moderation Gate:**
   - Never copy proprietary assets, HTML/CSS, logos, or trademarks from `discoverestevan.com` or other external websites; use an original, clean-room Southeast Saskatchewan broadcast-news palette inspired by regional community news portals. Route all scraped events into `pending` moderation review before public display.
4. **Production Data Integrity:**
   - Never ship, commit, or push synthetic or fake events into production or staging databases. Keep test fixtures strictly isolated inside `test/`, and populate live environments only from real community submissions and verified real-world Southeast Saskatchewan & Treaty 4 First Nations sources (**Estevan**, **RM of Estevan**, **Weyburn**, **Bienfait**, **Macoun**, **Carlyle**, **Oxbow**, **Lampman**, **Midale**, **Stoughton**, **Carnduff**, **Alameda**, **Torquay**, **Benson**, **Ocean Man First Nation**, **Pheasant Rump Nakota First Nation**, and **White Bear First Nations**) reviewed through the `pending` moderation queue.
5. **Read-Only Reference Worktrees:**
   - Treat sibling reference worktrees (such as `../calendar-eric-scraper`) as strictly **READ-ONLY**. Never modify files inside them.
6. **Testing, PR Discipline & Accessibility Gate:**
   - Keep pull requests small (one purpose per PR, under a few hundred changed lines), independently testable, and cross-reviewed by Jesse and Erik before Ryan merges. New JavaScript code requires JavaScript tests; new Python code requires Python tests.
   - Run `npm test` (`workflow.test.js`, `collector_and_maps.test.js`, `startup_entry.test.js`) and `npm run test:browser` (`test/browser.mjs`) after every milestone, keep local runtime artifacts (`.env`, `python_scraper/sources/sources.json`, `*.db*`) untracked, and enforce **WCAG 2.2 AA** (zero duplicate DOM IDs; pair category colors with visible text labels and icons).
7. **Non-Destructive Git History:**
   - Never run `git rebase`, `git reset --hard`, `git commit --amend`, or `git push --force`; never push directly to `main` regardless of its current branch protection status; preserve all existing branches and commit history.
8. **Cross-Platform ESM Entry-Point Guards:**
   - Executable Node ESM entry scripts must guard direct execution using `isMainModule(import.meta.url)` from `services/isMainModule.js` rather than raw case-sensitive `pathToFileURL(resolve(process.argv[1])).href === import.meta.url` comparisons so Windows drive-letter casing and symlinked paths execute reliably.
