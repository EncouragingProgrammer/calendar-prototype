const PROGRESS_RE = /^\[PROGRESS\]\s+(\d+)\/(\d+)\s+(.*)$/;
const FETCHING_RE = /^Fetching\s+(.+?)\.\.\.$/i;
const FINISHED_RE = /^Finished\s+(.+?)\s+\(/i;

function classifyLogLevel(line, explicitLevel = 'info') {
  if (explicitLevel && explicitLevel !== 'info') return explicitLevel;
  if (/^\[(?:ERROR|BLOCKED)\]/i.test(line)) return 'error';
  if (/^\[(?:PAUSED|FILTER|WARN)\]/i.test(line)) return 'warn';
  return 'info';
}

export function createCollectorState({ maxLogLines = 80 } = {}) {
  const cap = Number.isInteger(maxLogLines) && maxLogLines > 0 ? maxLogLines : 80;
  let running = false;
  let startedAt = null;
  let finishedAt = null;
  let startedAtMs = null;
  let finishedAtMs = null;
  let stage = 'idle';
  let currentSource = null;
  let completedSources = 0;
  let totalSources = 0;
  let percent = null;
  let logs = [];
  let lastResult = null;
  let lastError = null;

  function pushLog(text, level = 'info') {
    const cleaned = String(text || '').replace(/\r/g, '').trim();
    if (!cleaned) return;
    logs.push({
      ts: new Date().toISOString(),
      level: classifyLogLevel(cleaned, level),
      text: cleaned.slice(0, 400),
    });
    if (logs.length > cap) {
      logs = logs.slice(logs.length - cap);
    }
  }

  function appendLog(rawLine, level = 'info') {
    const line = String(rawLine || '').replace(/\r/g, '').trim();
    if (!line) return;

    const progressMatch = PROGRESS_RE.exec(line);
    if (progressMatch) {
      const done = Number(progressMatch[1]);
      const total = Number(progressMatch[2]);
      const detail = progressMatch[3].trim();
      completedSources = Number.isFinite(done) ? done : completedSources;
      totalSources = Number.isFinite(total) ? total : totalSources;
      if (totalSources > 0) {
        const clamped = Math.max(0, Math.min(completedSources, totalSources));
        percent = Math.round((clamped / totalSources) * 100);
      }

      if (/^Ingesting\b/i.test(detail)) {
        stage = 'ingesting';
        currentSource = null;
      } else {
        stage = 'collecting';
        const fetchingMatch = FETCHING_RE.exec(detail);
        if (fetchingMatch) {
          currentSource = fetchingMatch[1].trim();
        } else {
          const finishedMatch = FINISHED_RE.exec(detail);
          if (finishedMatch && currentSource === finishedMatch[1].trim()) {
            currentSource = null;
          }
        }
      }
      pushLog(detail, level);
      return;
    }

    pushLog(line, level);
  }

  function beginRun() {
    running = true;
    startedAtMs = Date.now();
    startedAt = new Date(startedAtMs).toISOString();
    finishedAt = null;
    finishedAtMs = null;
    stage = 'starting';
    currentSource = null;
    completedSources = 0;
    totalSources = 0;
    percent = null;
    logs = [];
    lastError = null;
    pushLog('Starting Python feed collector...');
  }

  function completeRun(summary) {
    running = false;
    finishedAtMs = Date.now();
    finishedAt = new Date(finishedAtMs).toISOString();
    stage = summary?.ok === false ? 'error' : 'completed';
    currentSource = null;
    const activeFeeds = Number(summary?.activeFeeds || 0);
    if (totalSources === 0 && activeFeeds > 0) {
      totalSources = activeFeeds;
    }
    if (totalSources > 0) {
      completedSources = totalSources;
    }
    percent = 100;
    lastResult = summary;
    pushLog(summary?.message || 'Collector run completed.', summary?.ok === false ? 'warn' : 'info');
  }

  function failRun(message) {
    running = false;
    finishedAtMs = Date.now();
    finishedAt = new Date(finishedAtMs).toISOString();
    stage = 'error';
    currentSource = null;
    lastError = String(message || 'Collector run failed');
    pushLog(`Error: ${lastError}`, 'error');
  }

  function getSnapshot() {
    let elapsedMs = 0;
    if (startedAtMs !== null) {
      elapsedMs = running
        ? Math.max(0, Date.now() - startedAtMs)
        : finishedAtMs !== null
          ? Math.max(0, finishedAtMs - startedAtMs)
          : 0;
    }
    return {
      running,
      startedAt,
      finishedAt,
      elapsedMs,
      stage,
      currentSource,
      completedSources,
      totalSources,
      percent,
      logs: logs.map(entry => ({ ...entry })),
      lastResult,
      lastError,
    };
  }

  return {
    beginRun,
    appendLog,
    completeRun,
    failRun,
    getSnapshot,
  };
}
