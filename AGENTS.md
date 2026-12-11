# Project Agent Rules (`calendar-prototype`)

These rules apply to all agents and contributors working in `calendar-prototype`.

## 1. Project Authority, Architecture & Ownership

**Ryan Gustafson's December 8, 2026 Combined Plan is the authoritative project architecture and integration roadmap.**

- **Jesse's hybrid architecture** (`feat/hybrid-clean-room`) is the designated foundation for the unified application and future `main` branch. Preserve the existing Node.js/Express + SQLite application, API compatibility, review interface, public calendar, iCalendar export, and recurrence handling. Do not rewrite the application in Next.js, Rails, or Flask.

### Ownership

- **Jesse:** JavaScript/Express web application, SQLite database and migrations, Bronze/Silver/Gold data layers, ingestion API, review GUI, public calendar, and cross-source deduplication.
- **Erik:** Python collectors (`python_scraper/`), source adapters, event extraction, data parsers, PDF/flyer extraction, and Python tests.
- **Ryan:** Project oversight, architectural decisions, pull request approval and merging, and Golden West/partner communication.
- **Daniel:** Human event verification, approval/rejection decisions, and final duplicate resolution.

### Integration Order

Follow Ryan's prescribed order:

1. Promote `feat/hybrid-clean-room` to `main` with branch protection.
2. Integrate Erik's Estevan Events iCalendar feed, library source, and PDF/flyer functionality.
3. Port Erik's Python tests.
4. Implement Bronze storage and ingestion extension.
5. Formalize the Silver data layer.
6. Implement Gold cross-source matching and duplicate review.
7. Implement database-backed source configuration and scheduling.
8. Implement approved future features only.

Do not independently change the architecture, integration order, project scope, or assigned responsibilities without appropriate human approval.

## 2. Role Split, Data Layers & Python Collector Boundaries

- Do **NOT** build JavaScript web scrapers in Node/Express.
- All event collection lives in `python_scraper/`, communicating exclusively through `POST /api/ingest`.
- **Python collectors must never write directly to SQLite.**
- Honor `robots.txt`, polite rate limits, `ETag`/`Last-Modified` caching, an approved contact email in `User-Agent`, and `source_url` provenance.
- Scraping Facebook, `discoverestevan.com`, and `gwevents.ca` (including `estevan.gwevents.ca`) is explicitly prohibited under the current project scope.
- All existing security and authorization requirements must be respected.
- Preserve complete Bronze source data, including raw responses, URLs, fetch timestamps, HTTP status, content hashes, and original evidence.
- Use content-addressed file storage for large responses rather than bloating SQLite.
- Do not duplicate another contributor's assigned work.
- Report cross-component defects with supporting evidence to the responsible contributor.

## 3. Clean-Room UI & Moderation Gate

- Never copy proprietary assets, HTML/CSS, logos, or trademarks from `discoverestevan.com` or other external websites.
- Use an original, clean-room Southeast Saskatchewan broadcast-news palette inspired by regional community news portals.
- Route all scraped events into `pending` moderation review before public display.
- Preserve human oversight of event approval, rejection, and final duplicate resolution.
- Do not bypass moderation requirements to increase apparent event coverage.

## 4. Production Data Integrity & Real-Data-First Engineering

**The objective is to build a useful, trustworthy, real-world community calendar using genuine data that the project is authorized to collect, retain, process, and publish.**

### Real Data First

- Real, authorized community event data is the default for development, investigation, debugging, and validation.
- Inspect existing databases, retained source responses, collection logs, and genuine historical records before creating any new test material.
- Reuse existing authorized data and infrastructure whenever practical.
- Do not assume that publicly accessible information is automatically authorized for collection or republication.
- Never invent missing information to make the application appear more complete.

### Synthetic Data Restrictions

- Do not generate new synthetic events, mock datasets, example databases, demonstration records, fabricated URLs, or invented licensing and partnership metadata unless technically necessary, explicitly justified, and approved by Jesse before implementation.
- Before proposing synthetic data, explain the specific technical requirement and why existing genuine data cannot reasonably satisfy it.
- Never modify real event dates, locations, descriptions, or other factual information merely to make tests pass.
- Use isolated test environments and controlled test clocks where necessary.
- Preserve existing automated tests and fixtures.
- Any newly approved synthetic test material must remain strictly isolated inside `test/` and must never enter operational, staging, or production databases.
- Never ship, seed, commit, or push synthetic or fabricated events as operational event data.

### Database Protection

- Inspect operational databases in read-only mode during investigations.
- Perform destructive or state-changing tests only against isolated, consistent database snapshots or approved test environments.
- Never overwrite, delete, reset, reseed, or contaminate operational databases without explicit authorization.
- Preserve existing genuine event records, database backups, and historical evidence.
- Do not commit operational database snapshots or sensitive source records to Git.

### Provenance & Data Quality

- Preserve original source URLs, timestamps, content hashes, licensing information, and historical evidence.
- Never fabricate source provenance, permissions, licensing, or partnership agreements.
- Distinguish confirmed information from assumptions, missing information, and unverified claims.
- Investigate genuine event coverage failures using available evidence.
- Distinguish source collection failures from extraction, normalization, ingestion, persistence, classification, moderation, deduplication, and display failures.
- Do not claim a defect has been resolved unless the relevant behavior has been validated.

### Authorized Regional Coverage

Populate live environments only from authorized community submissions and verified real-world Southeast Saskatchewan and Treaty 4 First Nations sources, including:

- Estevan
- RM of Estevan
- Weyburn
- Bienfait
- Macoun
- Carlyle
- Oxbow
- Lampman
- Midale
- Stoughton
- Carnduff
- Alameda
- Torquay
- Benson
- Ocean Man First Nation
- Pheasant Rump Nakota First Nation
- White Bear First Nations

All collected events must pass through the `pending` moderation queue before public publication.

### Real-World Success Criteria

Prioritize measurable improvements in:

- Event coverage.
- Data accuracy.
- Data completeness.
- Source reliability.
- Geographic representation.
- Duplicate prevention.
- Moderation integrity.
- Application reliability.
- Community usefulness.

Passing automated tests alone does not establish real-world correctness. Synthetic test success must never be presented as evidence that actual community event coverage has improved.

## 5. Read-Only Reference Worktrees

- Treat sibling reference worktrees, such as `../calendar-eric-scraper`, as strictly **READ-ONLY**.
- Never modify files inside reference worktrees.
- Reference worktrees exist for code comparison, research, and approved integration.
- Verify the active repository, working directory, and Git branch before making changes.
- Restrict implementation to the explicitly assigned development repository and branch.

## 6. Testing, PR Discipline & Accessibility Gate

### Engineering Discipline

- Keep pull requests small, with one purpose per PR and under a few hundred changed lines wherever practical.
- Changes must be independently testable and cross-reviewed by Jesse and Erik before Ryan merges.
- New JavaScript code requires appropriate JavaScript tests.
- New Python code requires appropriate Python tests.
- Preserve existing working functionality and automated test coverage.
- Do not rewrite functioning components without a demonstrated technical requirement.
- Follow the real-data-first requirements in Section 4 when developing new tests.

### Validation

Run the appropriate existing tests during development and complete the following after every milestone:

- `npm test`
  - `workflow.test.js`
  - `collector_and_maps.test.js`
  - `startup_entry.test.js`
- `npm run test:browser`
  - `test/browser.mjs`

Report actual test results, failures, skipped tests, and unresolved limitations accurately.

Do not claim tests passed unless they were executed successfully.

### Security & Local Artifacts

Keep local runtime artifacts untracked, including:

- `.env`
- `python_scraper/sources/sources.json`
- `*.db*`

Never commit credentials, API keys, tokens, secrets, or sensitive operational data.

### Accessibility

Enforce **WCAG 2.2 AA** requirements.

- Maintain zero duplicate DOM IDs.
- Pair category colors with visible text labels and icons.
- Preserve existing accessibility features.
- Validate that changes do not introduce accessibility regressions.

## 7. Non-Destructive Git History

- Never run `git rebase`.
- Never run `git reset --hard`.
- Never run `git commit --amend`.
- Never run `git push --force`.
- Never push directly to `main`, regardless of its current branch protection status.
- Preserve all existing branches and commit history.
- Do not delete another contributor's work.
- Do not automatically stage unrelated files or runtime artifacts.
- Present the relevant Git diff before requesting approval to commit implementation changes.
- Do not commit, push, merge, or approve pull requests without appropriate human authorization.

Ryan retains responsibility for final pull request approval and merging.

## 8. Cross-Platform ESM Entry-Point Guards

Executable Node ESM entry scripts must guard direct execution using:

`isMainModule(import.meta.url)`

Import this helper from:

`services/isMainModule.js`

Do not use raw case-sensitive comparisons such as:

`pathToFileURL(resolve(process.argv[1])).href === import.meta.url`

Preserve reliable execution across Windows drive-letter casing, symlinked paths, and supported development environments.

## 9. AI Resource Efficiency & Human-Led Engineering

### Resource Efficiency

AI agents are engineering assistants operating under human direction.

- Inspect existing code, documentation, tests, and data before generating replacements.
- Reuse existing components whenever possible.
- Avoid unnecessary file generation, duplicated functionality, example projects, and redundant documentation.
- Do not repeat completed architecture audits or investigations without a demonstrated reason.
- Do not perform repeated identical commands or test runs unless changes or new evidence justify them.
- Use targeted file inspection instead of repeatedly loading the entire repository.
- Keep prompts, tool calls, investigation scope, and generated output proportional to the task.
- Use the most resource-efficient available model or orchestration configuration appropriate for the complexity of the assignment.
- Do not launch additional independent agents or parallel investigations without a demonstrated benefit and appropriate authorization.

### Implementation Discipline

- Execute the assigned task rather than expanding its scope.
- Prioritize demonstrated real-world defects and approved implementation objectives.
- Make the smallest effective correction that preserves existing functionality.
- Do not manufacture unnecessary work simply to produce a code diff.
- If no defect exists within the assigned component, report that finding and stop.
- If an assignment conflicts with Ryan's plan or another contributor's responsibilities, identify the conflict before proceeding.
- Do not perform unapproved architecture changes.

### Human Learning & Review

Jesse and Erik must understand the systems they develop and be able to explain their contributions.

- Explain meaningful commands, SQL queries, architectural decisions, and code changes in clear technical language.
- Explain why a change is necessary, not merely what changed.
- Distinguish verified findings from assumptions.
- Identify important trade-offs and unresolved limitations.
- Keep changes small enough for meaningful human review.
- Encourage direct human participation in routine Git operations, database inspection, testing, and engineering decisions where practical.

### Task Completion

At the end of an implementation assignment, provide a concise report containing:

1. What was investigated or implemented.
2. Evidence supporting any identified defect.
3. Files changed and the purpose of each change.
4. Tests executed and their actual results.
5. Remaining blockers or limitations.
6. Relevant Git diff for human review.

Stop at the assigned completion boundary. Do not independently begin another task.

---

**Engineering principle:** Build useful software from genuine, authorized data. Preserve evidence, protect existing work, conserve computing resources, and maintain human accountability throughout development.