# Contributing to Southeast Saskatchewan Community Calendar

Thank you for contributing to the regional community calendar for **Estevan**, **Weyburn**, **Bienfait**, **Macoun**, and **Ocean Man First Nation**.

## Core Engineering Rules

1. **Primary Stack:** Keep **Node.js / Express + SQLite (`node:sqlite`)** as the web/API/database runtime inside `calendar-prototype`.
2. **Role Split:** Do not add JavaScript HTML scrapers to Node.js. All external feed collection belongs in `python_scraper/` using Python 3 standard library modules and posting normalized batches to `POST /api/ingest`.
3. **Production Data Integrity:** Never commit or push synthetic/fake events into production or staging databases. Test fixtures belong strictly under `test/fixtures/` and must remain isolated to automated tests.
4. **Ethical Collection Only:** New `python_scraper/` sources must target verified open municipal/library/recreation feeds or feeds with written partner permission, respect `robots.txt` and per-host throttling via `PoliteFetcher`, and never target blocked third-party domains.
5. **Clean-Room UI & WCAG 2.2 AA:** Never copy proprietary markup, CSS, logos, or brand palettes from external sites. Keep zero duplicate DOM IDs, ensure `>= 44x44px` touch targets, maintain `>= 4.5:1` contrast, and pair category colors with `aria-hidden` SVG icons and visible text labels.
6. **Non-Destructive Git Workflow:** Work on dedicated feature branches (`feat/...`) and avoid history-rewriting commands (`git rebase`, `git reset --hard`, `git commit --amend`, `git push --force`).

## Local Setup & Verification Gate

Before opening a pull request, run both test suites from `calendar-prototype/`:

```powershell
npm install
npm test
npm run test:browser
```

Also verify the Python collector dry-run succeeds cleanly:

```powershell
python -m python_scraper.run --dry-run
```

Ensure `git status` shows zero committed local `.db` / `.sqlite` files, `.env` secrets, `uploads/` images, or `__pycache__/` bytecode artifacts.
