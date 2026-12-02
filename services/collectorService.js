import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCollectorState } from './collectorState.js';
import { startScrapeRun, finishScrapeRun } from './eventService.js';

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

function runStreamingPythonCollector(args, { cwd, env, timeoutMs, onStderrLine }) {
  return new Promise(resolve => {
    const child = spawn('python', args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let stderrCarry = '';
    let settled = false;
    let exitError = null;

    const flushLine = line => {
      if (typeof onStderrLine === 'function' && line.trim()) {
        onStderrLine(line);
      }
    };

    const finish = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stderrCarry) {
        flushLine(stderrCarry);
        stderrCarry = '';
      }
      resolve({ stdout, stderr, exitError: err || exitError });
    };

    const timer = setTimeout(() => {
      const timeoutErr = new Error(`Collector process timed out after ${timeoutMs}ms`);
      exitError = timeoutErr;
      try {
        child.kill();
      } catch {
        // Ignore cleanup kill errors on exited processes.
      }
      finish(timeoutErr);
    }, timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      stdout += chunk;
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      stderr += chunk;
      stderrCarry += chunk;
      const parts = stderrCarry.split(/\r?\n/);
      stderrCarry = parts.pop() || '';
      for (const line of parts) flushLine(line);
    });

    child.on('error', err => {
      exitError = err;
      finish(err);
    });

    child.on('close', code => {
      if (code !== 0 && !exitError) {
        exitError = new Error(`Collector exited with code ${code}`);
      }
      finish(exitError);
    });
  });
}

export function createCollectorRunner({ ingestApiKey, execCollector } = {}) {
  const state = createCollectorState();

  async function runCollector(req) {
    if (state.getSnapshot().running) {
      throw Object.assign(
        new Error('Collector is already running. Please wait for the current run to finish.'),
        { status: 409 },
      );
    }

    state.beginRun();
    const runId = startScrapeRun('Python Collector');
    const localPort = req.socket?.localPort || Number(process.env.PORT || 3000);
    const localIngestUrl = `http://127.0.0.1:${localPort}/api/ingest`;
    const activeKey = ingestApiKey || process.env.INGEST_API_KEY || '';
    const timeoutMs = Number(process.env.COLLECTOR_TIMEOUT_MS || 180000);

    try {
      let stdout = '';
      let stderr = '';
      let exitError = null;

      try {
        if (typeof execCollector === 'function') {
          ({ stdout = '', stderr = '' } = await execCollector(req, {
            log: (line, level) => state.appendLog(line, level),
          }));
          for (const line of String(stderr || '').split(/\r?\n/)) {
            if (line.trim()) state.appendLog(line);
          }
        } else {
          ({ stdout, stderr, exitError } = await runStreamingPythonCollector(
            ['-m', 'python_scraper.run', '--json', '--api-url', localIngestUrl],
            {
              cwd: repoRoot,
              timeoutMs,
              env: {
                ...process.env,
                PYTHONUNBUFFERED: '1',
                INGEST_API_KEY: activeKey,
                COLLECTOR_MANAGED_RUN: '1',
              },
              onStderrLine: line => state.appendLog(line),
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
        state.failRun(message);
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
      state.completeRun(summary);

      return {
        ...summary,
        stdout: String(stdout || '').trim(),
        stderr: stderrText,
      };
    } catch (err) {
      if (state.getSnapshot().running) {
        state.failRun(err?.message || 'Collector run failed');
      }
      throw err;
    }
  }

  runCollector.getStatus = () => state.getSnapshot();

  return runCollector;
}
