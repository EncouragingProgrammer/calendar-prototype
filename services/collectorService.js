import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startScrapeRun, finishScrapeRun } from './eventService.js';

const execFileAsync = promisify(execFile);
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function parseCollectorJson(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    try {
      return JSON.parse(line);
    } catch {
      // Keep scanning in case earlier diagnostic text appeared on stdout.
    }
  }
  return null;
}

export function createCollectorRunner({ ingestApiKey, execCollector } = {}) {
  let running = false;
  let startedAt = null;
  let finishedAt = null;
  let lastResult = null;
  let lastError = null;

  async function runCollector(req) {
    if (running) {
      throw Object.assign(
        new Error('Collector is already running. Please wait for the current run to finish.'),
        { status: 409 },
      );
    }

    running = true;
    startedAt = new Date().toISOString();
    lastError = null;
    const runId = startScrapeRun('Python Collector');
    const localPort = req.socket?.localPort || Number(process.env.PORT || 3000);
    const localIngestUrl = `http://127.0.0.1:${localPort}/api/ingest`;
    const activeKey = ingestApiKey || process.env.INGEST_API_KEY || '';

    try {
      let stdout = '';
      let stderr = '';
      let exitError = null;

      try {
        if (typeof execCollector === 'function') {
          ({ stdout = '', stderr = '' } = await execCollector(req));
        } else {
          ({ stdout, stderr } = await execFileAsync(
            'python',
            ['-m', 'python_scraper.run', '--json', '--api-url', localIngestUrl],
            {
              cwd: repoRoot,
              encoding: 'utf8',
              timeout: Number(process.env.COLLECTOR_TIMEOUT_MS || 180000),
              env: {
                ...process.env,
                INGEST_API_KEY: activeKey,
                COLLECTOR_MANAGED_RUN: '1',
              },
            },
          ));
        }
      } catch (err) {
        stdout = err.stdout || '';
        stderr = err.stderr || err.message || '';
        exitError = err;
      }

      const parsed = parseCollectorJson(stdout);
      if (!parsed) {
        const message = (stderr || exitError?.message || 'Collector failed to produce a JSON summary').trim();
        lastError = message;
        finishedAt = new Date().toISOString();
        finishScrapeRun(runId, { added: 0, updated: 0, skipped: 0 }, [message]);
        throw Object.assign(new Error(message), { status: 500 });
      }

      const stderrText = String(stderr || '').trim();
      const errors = Array.isArray(parsed.errors) ? [...parsed.errors] : [];
      if (exitError && stderrText && !errors.length) {
        errors.push(stderrText);
      }

      const created = Number(parsed.created || 0);
      const updated = Number(parsed.updated || 0);
      const unchanged = Number(parsed.unchanged || 0);
      const duplicates = Number(parsed.duplicates || 0);
      const filtered = Number(parsed.filtered || 0);
      const accepted = Number(parsed.accepted ?? (created + updated));
      const sources = Array.isArray(parsed.sources) ? parsed.sources : [];
      const skippedDetails = Array.isArray(parsed.skipped_details) ? parsed.skipped_details : [];

      for (const src of sources) {
        const label = src.municipality ? `${src.name} (${src.municipality})` : src.name;
        const srcRunId = startScrapeRun(label);
        finishScrapeRun(
          srcRunId,
          {
            added: Number(src.kept || 0),
            updated: 0,
            skipped: Number(src.filtered || 0),
          },
          src.notice ? [src.notice] : [],
        );
      }

      finishScrapeRun(
        runId,
        {
          added: created,
          updated,
          skipped: unchanged + duplicates + filtered + errors.length,
        },
        errors,
        skippedDetails,
      );

      const summary = {
        ok: errors.length === 0,
        activeFeeds: Number(parsed.active_feeds || 0),
        disabledCount: Number(parsed.disabled_count || 0),
        fetched: Number(parsed.fetched || 0),
        accepted,
        created,
        updated,
        unchanged,
        duplicates,
        filtered,
        errors,
        sources,
        message: parsed.message || 'Collector run completed.',
      };
      lastResult = summary;
      finishedAt = new Date().toISOString();

      return {
        ...summary,
        stdout: String(stdout || '').trim(),
        stderr: stderrText,
      };
    } finally {
      running = false;
    }
  }

  runCollector.getStatus = () => ({
    running,
    startedAt,
    finishedAt,
    lastResult,
    lastError,
  });

  return runCollector;
}
