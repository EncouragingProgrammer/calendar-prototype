# Project Agent Rules (`calendar-prototype`)

These rules apply to all agents and contributors working in `calendar-prototype`:

1. **Role Split & Python Scraper Ownership:**
   - Do **NOT** build JavaScript web scrapers in Node/Express. All event collection lives in `python_scraper/` (evolving from Stage 1 offline fixtures to Stage 2 polite real-world Southeast Saskatchewan collectors honoring `robots.txt`, rate limits, `ETag`/`Last-Modified` caching, `User-Agent` identification, and `source_url` provenance, while strictly blocking unauthorized requests to `discoverestevan.com` and `estevan.gwevents.ca`) pushing normalized JSON payloads to `POST /api/ingest`.
2. **Clean-Room UI & Moderation Gate:**
   - Never copy proprietary assets, HTML/CSS, logos, or trademarks from `discoverestevan.com` or other external websites; use an original, clean-room Southeast Saskatchewan broadcast-news palette inspired by regional community news portals. Route all scraped events into `pending` moderation review before public display.
3. **Production Data Integrity:**
   - Never ship, commit, or push synthetic or fake events into production or staging databases. Keep test fixtures strictly isolated inside `test/`, and populate live environments only from real community submissions and verified real-world Southeast Saskatchewan & Treaty 4 First Nations sources (**Estevan**, **RM of Estevan**, **Weyburn**, **Bienfait**, **Macoun**, **Carlyle**, **Oxbow**, **Lampman**, **Midale**, **Stoughton**, **Carnduff**, **Alameda**, **Torquay**, **Benson**, **Ocean Man First Nation**, **Pheasant Rump Nakota First Nation**, and **White Bear First Nations**) reviewed through the `pending` moderation queue.
4. **Primary Web/API Stack:**
   - Keep **Node.js / Express + SQLite** as the web/API/database stack (do not rewrite in Next.js or Rails).
5. **Read-Only Reference Siblings:**
   - Treat `../calendar-prototype-python-ref` and `../calendar-prototype-research` as strictly **READ-ONLY**. Never modify files inside them.
6. **Testing & Accessibility Gate:**
   - Run `npm test` (`workflow.test.js`, `collector_and_maps.test.js`, `startup_entry.test.js`) and `npm run test:browser` (`test/browser.mjs`) after every milestone, keep local runtime artifacts (`.env`, `python_scraper/sources/sources.json`, `*.db*`) untracked, and enforce **WCAG 2.2 AA** (zero duplicate DOM IDs; pair category colors with visible text labels and icons).
7. **Non-Destructive Git History:**
   - Never run `git rebase`, `git reset --hard`, `git commit --amend`, or `git push --force`; preserve all existing branches and commit history.
8. **Cross-Platform ESM Entry-Point Guards:**
   - Executable Node ESM entry scripts must guard direct execution using `isMainModule(import.meta.url)` from `services/isMainModule.js` rather than raw case-sensitive `pathToFileURL(resolve(process.argv[1])).href === import.meta.url` comparisons so Windows drive-letter casing and symlinked paths execute reliably.
