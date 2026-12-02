// Live collector run progress, elapsed timer, back-room terminal log, and source breakdown panel.
(() => {
  const STAGE_LABELS = {
    idle: 'Idle',
    starting: 'Starting collector...',
    collecting: 'Collecting feeds...',
    ingesting: 'Ingesting events...',
    completed: 'Collector completed',
    error: 'Collector stopped with errors',
  };

  function formatElapsed(ms) {
    const totalSeconds = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes === 0) return `${seconds}s`;
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }

  function formatLogTime(isoString) {
    if (!isoString) return '--:--:--';
    const dt = new Date(isoString);
    if (Number.isNaN(dt.getTime())) return '--:--:--';
    return dt.toTimeString().slice(0, 8);
  }

  function create({
    api,
    esc,
    statusEl,
    runCollectorBtn,
    runCollectorLabelEl,
    sourcesEl,
    livePanelEl,
    onRunFinished,
  }) {
    const stageEl = livePanelEl?.querySelector('#collector-live-stage');
    const countsEl = livePanelEl?.querySelector('#collector-live-counts');
    const elapsedEl = livePanelEl?.querySelector('#collector-live-elapsed');
    const toggleBtn = livePanelEl?.querySelector('#collector-terminal-toggle');
    const dismissBtn = livePanelEl?.querySelector('#collector-panel-dismiss');
    const progressBarEl = livePanelEl?.querySelector('#collector-progress-bar');
    const detailEl = livePanelEl?.querySelector('#collector-live-detail');
    const terminalEl = livePanelEl?.querySelector('#collector-terminal-log');

    let running = false;
    let pollTimer = null;
    let elapsedTimer = null;
    let waitingForExternalRun = false;
    let terminalExpanded = false;
    let activeStartMs = null;

    function renderButtonState(isRunning, statusMessage = null) {
      running = Boolean(isRunning);
      if (runCollectorBtn) {
        runCollectorBtn.disabled = running;
        runCollectorBtn.classList.toggle('is-running', running);
        runCollectorBtn.setAttribute('aria-busy', String(running));
        const nextLabel = running ? 'Running collector...' : 'Run Collector Now';
        if (runCollectorLabelEl) {
          runCollectorLabelEl.textContent = nextLabel;
        } else {
          runCollectorBtn.textContent = nextLabel;
        }
      }
      if (statusMessage !== null && statusEl) {
        statusEl.textContent = statusMessage;
      }
    }

    function stopElapsedTimer() {
      if (elapsedTimer !== null) {
        clearInterval(elapsedTimer);
        elapsedTimer = null;
      }
    }

    function updateElapsedText(explicitMs = null) {
      if (!elapsedEl) return;
      const ms = explicitMs !== null
        ? explicitMs
        : activeStartMs !== null
          ? Date.now() - activeStartMs
          : 0;
      elapsedEl.textContent = `Elapsed ${formatElapsed(ms)}`;
    }

    function startElapsedTimer(startedAtIso = null) {
      const parsedMs = startedAtIso ? Date.parse(startedAtIso) : NaN;
      activeStartMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
      updateElapsedText();
      if (elapsedTimer === null) {
        elapsedTimer = setInterval(() => updateElapsedText(), 500);
      }
    }

    function syncTerminalVisibility() {
      if (terminalEl) {
        terminalEl.hidden = !terminalExpanded;
      }
      if (toggleBtn) {
        toggleBtn.setAttribute('aria-expanded', String(terminalExpanded));
        toggleBtn.textContent = terminalExpanded ? 'Hide log' : 'Show log';
      }
    }

    function renderTerminalLogs(logs) {
      if (!terminalEl) return;
      if (!Array.isArray(logs) || logs.length === 0) {
        terminalEl.textContent = 'Waiting for collector output...';
        return;
      }
      terminalEl.textContent = logs
        .map(entry => `[${formatLogTime(entry.ts)}] ${entry.text}`)
        .join('\n');
      terminalEl.scrollTop = terminalEl.scrollHeight;
    }

    function renderSources(sources) {
      if (!sourcesEl) return;
      if (!Array.isArray(sources) || sources.length === 0) {
        sourcesEl.hidden = true;
        sourcesEl.replaceChildren();
        return;
      }
      const listItems = sources.map(src => {
        const label = src.municipality ? `${src.name} (${src.municipality})` : src.name;
        let summary;
        if (src.status === 'error' || src.status === 'blocked') {
          summary = `Notice: ${src.notice || src.status}`;
        } else if (src.status === 'unchanged') {
          summary = src.notice || 'No changes detected since last fetch (HTTP 304)';
        } else if (src.status === 'paused') {
          summary = src.notice || 'Paused after repeated fetch failures';
        } else {
          summary = `${src.fetched} fetched, ${src.kept} queued, ${src.filtered} filtered`;
        }
        return `<li><strong>${esc(label)}:</strong> ${esc(summary)}</li>`;
      }).join('');
      sourcesEl.innerHTML = `<h3>Source Breakdown</h3><ul>${listItems}</ul>`;
      sourcesEl.hidden = false;
    }

    function renderLiveStatus(status) {
      if (!livePanelEl || !status) return;
      livePanelEl.hidden = false;
      livePanelEl.classList.toggle('is-running', Boolean(status.running));
      livePanelEl.classList.toggle('is-error', status.stage === 'error' || Boolean(status.lastError));

      if (stageEl) {
        stageEl.textContent = STAGE_LABELS[status.stage] || STAGE_LABELS.idle;
      }

      const completed = Number(status.completedSources || 0);
      const total = Number(status.totalSources || 0);
      if (countsEl) {
        countsEl.textContent = total > 0 ? `${completed} / ${total} feeds` : 'Preparing feeds';
      }

      if (progressBarEl) {
        const hasDeterminate = typeof status.percent === 'number'
          && Number.isFinite(status.percent)
          && (!status.running || total > 0);
        if (hasDeterminate) {
          progressBarEl.value = Math.max(0, Math.min(100, status.percent));
        } else {
          progressBarEl.removeAttribute('value');
        }
      }

      if (detailEl) {
        if (status.running && status.currentSource) {
          detailEl.textContent = `Active feed: ${status.currentSource}`;
        } else if (status.running) {
          const lastEntry = Array.isArray(status.logs) && status.logs.length
            ? status.logs[status.logs.length - 1].text
            : 'Running configured collectors...';
          detailEl.textContent = lastEntry;
        } else if (status.lastError) {
          detailEl.textContent = status.lastError;
        } else if (status.lastResult?.message) {
          detailEl.textContent = status.lastResult.message;
        } else {
          detailEl.textContent = '';
        }
      }

      if (status.running) {
        startElapsedTimer(status.startedAt);
      } else {
        stopElapsedTimer();
        updateElapsedText(status.elapsedMs ?? 0);
      }

      if (dismissBtn) {
        dismissBtn.hidden = Boolean(status.running);
      }

      renderTerminalLogs(status.logs);
      syncTerminalVisibility();
    }

    function stopPolling() {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      waitingForExternalRun = false;
    }

    function schedulePoll(intervalMs = 500) {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
      }
      pollTimer = setTimeout(() => {
        pollTimer = null;
        void pollStatus();
      }, intervalMs);
    }

    async function refreshStatusPanelSnapshot() {
      try {
        const status = await api('/api/admin/scrape/status');
        renderLiveStatus(status);
        return status;
      } catch {
        return null;
      }
    }

    async function pollStatus() {
      try {
        const status = await api('/api/admin/scrape/status');
        if (status?.running) {
          renderButtonState(true, waitingForExternalRun ? 'Collector run in progress...' : null);
          renderLiveStatus(status);
          schedulePoll(500);
          return;
        }
        const wasExternal = waitingForExternalRun;
        stopPolling();
        if (wasExternal) {
          renderButtonState(false);
          renderLiveStatus(status);
          const doneMsg = status?.lastResult?.message || status?.lastError || 'Collector run completed.';
          if (statusEl) statusEl.textContent = doneMsg;
          renderSources(status?.lastResult?.sources);
          if (typeof onRunFinished === 'function') {
            await onRunFinished(status?.lastResult || null);
          }
        }
      } catch {
        if (running || waitingForExternalRun) {
          schedulePoll(800);
        }
      }
    }

    async function startRun() {
      if (running) return;
      stopPolling();
      terminalExpanded = false;
      renderButtonState(true, 'Running feed collector...');
      renderLiveStatus({
        running: true,
        startedAt: new Date().toISOString(),
        elapsedMs: 0,
        stage: 'starting',
        currentSource: null,
        completedSources: 0,
        totalSources: 0,
        percent: null,
        logs: [{ ts: new Date().toISOString(), level: 'info', text: 'Starting Python feed collector...' }],
        lastResult: null,
        lastError: null,
      });
      schedulePoll(400);

      let attachedToExternalRun = false;
      try {
        const result = await api('/api/admin/scrape', 'POST', {});
        stopPolling();
        renderButtonState(false, result.message || 'Collector run completed.');
        const finalStatus = await refreshStatusPanelSnapshot();
        if (!finalStatus) {
          renderLiveStatus({
            running: false,
            elapsedMs: activeStartMs ? Date.now() - activeStartMs : 0,
            stage: result.ok === false ? 'error' : 'completed',
            completedSources: Number(result.activeFeeds || 0),
            totalSources: Number(result.activeFeeds || 0),
            percent: 100,
            logs: [{ ts: new Date().toISOString(), level: 'info', text: result.message || 'Collector run completed.' }],
            lastResult: result,
            lastError: null,
          });
        }
        renderSources(result.sources);
        if (typeof onRunFinished === 'function') {
          await onRunFinished(result);
        }
      } catch (error) {
        if (error?.status === 409) {
          attachedToExternalRun = true;
          waitingForExternalRun = true;
          renderButtonState(true, 'Collector run in progress...');
          await refreshStatusPanelSnapshot();
          schedulePoll(500);
          return;
        }
        stopPolling();
        renderButtonState(false, error.message);
        const finalStatus = await refreshStatusPanelSnapshot();
        if (!finalStatus) {
          renderLiveStatus({
            running: false,
            elapsedMs: activeStartMs ? Date.now() - activeStartMs : 0,
            stage: 'error',
            completedSources: 0,
            totalSources: 0,
            percent: null,
            logs: [{ ts: new Date().toISOString(), level: 'error', text: error.message }],
            lastResult: null,
            lastError: error.message,
          });
        }
      } finally {
        if (!attachedToExternalRun && !waitingForExternalRun) {
          stopElapsedTimer();
          renderButtonState(false);
        }
      }
    }

    async function syncStatus() {
      try {
        const status = await api('/api/admin/scrape/status');
        if (status?.running) {
          waitingForExternalRun = true;
          renderButtonState(true, 'Collector run in progress...');
          renderLiveStatus(status);
          schedulePoll(500);
        } else {
          stopPolling();
          stopElapsedTimer();
          renderButtonState(false);
        }
      } catch {
        // Ignore transient status probe failures during session refresh.
      }
    }

    function reset() {
      stopPolling();
      stopElapsedTimer();
      activeStartMs = null;
      terminalExpanded = false;
      renderButtonState(false);
      if (livePanelEl) {
        livePanelEl.hidden = true;
        livePanelEl.classList.remove('is-running', 'is-error');
      }
      syncTerminalVisibility();
      if (sourcesEl) {
        sourcesEl.hidden = true;
        sourcesEl.replaceChildren();
      }
    }

    toggleBtn?.addEventListener('click', () => {
      terminalExpanded = !terminalExpanded;
      syncTerminalVisibility();
      if (terminalExpanded && terminalEl) {
        terminalEl.scrollTop = terminalEl.scrollHeight;
      }
    });

    dismissBtn?.addEventListener('click', () => {
      if (running || !livePanelEl) return;
      livePanelEl.hidden = true;
    });

    syncTerminalVisibility();

    return {
      isRunning: () => running,
      startRun,
      syncStatus,
      renderSources,
      reset,
    };
  }

  globalThis.CollectorPanel = { create };
})();
