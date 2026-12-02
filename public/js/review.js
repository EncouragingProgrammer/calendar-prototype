const queue = document.getElementById('queue');
const statusEl = document.getElementById('admin-status');
const loginForm = document.getElementById('login-form');
const controls = document.getElementById('admin-controls');
const dialog = document.getElementById('edit-dialog');
const editForm = document.getElementById('edit-form');
const runCollectorBtn = document.getElementById('run-collector-btn');
const runCollectorLabelEl = runCollectorBtn?.querySelector('.collector-btn-label');
const reclassifyBtn = document.getElementById('reclassify-unlocked-btn');
const adminSearchInput = document.getElementById('admin-search');
const adminTownSelect = document.getElementById('admin-town');
const selectAllCheckbox = document.getElementById('select-all-events');
const selectedCountEl = document.getElementById('selected-count');
const bulkApproveBtn = document.getElementById('bulk-approve-btn');
const bulkArchiveBtn = document.getElementById('bulk-archive-btn');
const undoToast = document.getElementById('undo-toast');
const undoToastMessage = document.getElementById('undo-toast-message');
const undoActionBtn = document.getElementById('undo-action-btn');
const undoDismissBtn = document.getElementById('undo-dismiss-btn');
const collectorSourcesEl = document.getElementById('collector-sources');

const INTERNAL_METADATA_FIELDS = new Set([
  'raw_payload_json',
  'content_hash',
  'classification_source',
  'classifier_version',
  'category_locked',
  'updated_at',
  'dedup_fingerprint',
]);

const DESCRIPTION_PREVIEW_LIMIT = 320;

let filter = 'pending';
let events = [];
let visibleEvents = [];
const selectedIds = new Set();
const expandedDescriptionIds = new Set();
const expandedSkippedRunIds = new Set();
let pendingUndoItems = null;
let collectorRunning = false;
let collectorPollTimer = null;
let waitingForExternalRun = false;

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

async function api(path, method = 'GET', data) {
  const response = await fetch(path, {
    method,
    cache: 'no-cache',
    headers: { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(result.error || `Request failed (${response.status})`), {
      status: response.status,
    });
  }
  return result;
}

async function perform(action) {
  try { await action(); }
  catch (error) {
    statusEl.textContent = error.message;
    document.getElementById('edit-status').textContent = error.message;
  }
}

function showUndoToast(message, previousItems) {
  if (!Array.isArray(previousItems) || previousItems.length === 0) return;
  pendingUndoItems = previousItems;
  undoToastMessage.textContent = message;
  undoToast.hidden = false;
}

function hideUndoToast() {
  pendingUndoItems = null;
  undoToastMessage.textContent = '';
  undoToast.hidden = true;
}

async function loadCounts() {
  const counts = await api('/api/admin/counts');
  document.querySelectorAll('[data-count-for]').forEach(el => {
    const key = el.dataset.countFor;
    el.textContent = String(counts[key] ?? 0);
  });
}

function matchesQueueFilter(event) {
  const q = (adminSearchInput?.value || '').trim().toLowerCase();
  const town = (adminTownSelect?.value || '').trim();
  if (town) {
    if (town.toLowerCase() === 'online') {
      if (event.attendance_mode === 'offline' && String(event.municipality || '').toLowerCase() !== 'online') {
        return false;
      }
    } else if (String(event.municipality || '').toLowerCase() !== town.toLowerCase()) {
      return false;
    }
  }
  if (q) {
    const haystack = [
      event.title,
      event.description,
      event.location,
      event.municipality,
      event.source_name,
    ].join(' ').toLowerCase();
    if (!haystack.includes(q)) return false;
  }
  return true;
}

function syncBulkControls() {
  const validVisibleIds = visibleEvents.map(event => event.id);
  for (const id of [...selectedIds]) {
    if (!validVisibleIds.includes(id)) selectedIds.delete(id);
  }
  const selectedCount = selectedIds.size;
  if (selectedCountEl) {
    selectedCountEl.textContent = `${selectedCount} selected`;
  }
  if (bulkApproveBtn) bulkApproveBtn.disabled = selectedCount === 0 || filter === 'approved';
  if (bulkArchiveBtn) bulkArchiveBtn.disabled = selectedCount === 0 || filter === 'archived';
  if (selectAllCheckbox) {
    selectAllCheckbox.disabled = validVisibleIds.length === 0;
    selectAllCheckbox.checked = validVisibleIds.length > 0 && validVisibleIds.every(id => selectedIds.has(id));
  }
}

function buildDescriptionPreview(rawText) {
  const full = String(rawText || '').trim();
  if (full.length <= DESCRIPTION_PREVIEW_LIMIT) {
    return { isLong: false, full, preview: full };
  }
  const slice = full.slice(0, DESCRIPTION_PREVIEW_LIMIT);
  const lastSpace = slice.lastIndexOf(' ');
  const cutoff = lastSpace >= DESCRIPTION_PREVIEW_LIMIT - 40 ? lastSpace : DESCRIPTION_PREVIEW_LIMIT;
  return {
    isLong: true,
    full,
    preview: `${full.slice(0, cutoff).trimEnd()}…`,
  };
}

function renderDescription(event) {
  if (!event.description) return '';
  const info = buildDescriptionPreview(event.description);
  if (!info.isLong) {
    return `<div class="review-card-description-block"><p class="review-card-description">${esc(info.full)}</p></div>`;
  }
  const expanded = expandedDescriptionIds.has(event.id);
  const bodyText = expanded ? info.full : info.preview;
  const toggleLabel = expanded ? 'Show less' : 'Show full description';
  return `<div class="review-card-description-block">
    <p id="review-desc-${event.id}" class="review-card-description">${esc(bodyText)}</p>
    <button type="button" class="review-desc-toggle" data-toggle-desc="${event.id}" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="review-desc-${event.id}">${toggleLabel}</button>
  </div>`;
}

function renderProvenance(event) {
  const isCommunity = event.source_name === 'User Form' || event.license_type === 'first_party_submission';
  const badgeClass = isCommunity ? 'provenance-community' : 'provenance-collector';
  const label = isCommunity ? 'Community Form' : `Python Collector · ${event.source_name}`;
  const isLocked = Number(event.category_locked) === 1;
  const classBadge = isLocked
    ? '<span class="provenance-badge provenance-locked">Locked (manual_override)</span>'
    : event.classification_source
      ? `<span class="provenance-badge provenance-rule">Rule: ${esc(event.classification_source)}</span>`
      : '';
  const sourceLink = /^https?:\/\//i.test(event.source_url || '')
    ? `<a class="review-source-link" href="${esc(event.source_url)}" target="_blank" rel="noopener noreferrer">Original listing</a>`
    : '';
  return `<div class="review-card-badges">
    <span class="provenance-badge ${badgeClass}">${esc(label)}</span>
    ${classBadge}
    ${sourceLink}
  </div>`;
}

function renderQueue() {
  visibleEvents = events.filter(matchesQueueFilter);
  const hasActiveFilter = Boolean((adminSearchInput?.value || '').trim() || (adminTownSelect?.value || '').trim());
  const emptyStateMarkup = filter === 'pending' && events.length === 0 && !hasActiveFilter
    ? '<div class="card"><p><strong>No pending events yet.</strong> Click <strong>Run Collector Now</strong> above to fetch configured community feeds, or submit an event via <a href="/submit.html">Submit Event</a>.</p></div>'
    : '<p>No events in this view.</p>';
  queue.innerHTML = visibleEvents.length ? visibleEvents.map(event => {
    const formattedDateTime = window.CalendarDates.formatDateTimeRange(event.start_time, event.end_time);
    const metaParts = [];
    if (event.location) metaParts.push(event.location);
    if (event.municipality) metaParts.push(`${event.municipality}, ${event.province_code || 'SK'}`);
    if (event.category) metaParts.push(event.category);
    if (event.attendance_mode && event.attendance_mode !== 'offline') metaParts.push(event.attendance_mode);
    if (event.event_status && event.event_status !== 'scheduled') metaParts.push(`Status: ${event.event_status}`);
    const dupMatches = Array.isArray(event.duplicate_matches) ? event.duplicate_matches : [];
    const checkedAttr = selectedIds.has(event.id) ? ' checked' : '';

    return `
    <article class="card review-card">
      <div class="review-card-header">
        <input type="checkbox" id="select-event-${event.id}" class="event-select-checkbox" data-id="${event.id}" aria-label="Select ${esc(event.title)}"${checkedAttr} />
        <div class="review-card-heading">
          <h3>${esc(event.title)}</h3>
          <p class="review-card-datetime">${esc(formattedDateTime)}</p>
          ${metaParts.length ? `<p class="meta review-card-meta">${esc(metaParts.join(' · '))}</p>` : ''}
        </div>
      </div>
      ${renderProvenance(event)}
      ${renderDescription(event)}
      ${filter === 'pending' && dupMatches.length ? `<div class="card-dup-warning" role="note"><strong>Possible duplicate:</strong> Matches ${dupMatches.map(d => `${esc(d.title)} (${esc(window.CalendarDates.formatDateTimeRange(d.start_time))}, ${esc(d.status)})`).join('; ')}</div>` : ''}
      ${event.filter_reason ? `<div class="card-filter-reason"><strong>Filter reason:</strong> ${esc(event.filter_reason)}</div>` : ''}
      ${event.review_notes ? `<p class="review-card-notes">Review notes — ${esc(event.review_notes)}</p>` : ''}
      <div class="review-card-actions">
        <button type="button" data-action="edit" data-id="${event.id}">Edit</button>
        ${filter === 'filtered' ? `<button type="button" data-action="pending" data-id="${event.id}">Rescue to Pending</button>` : ''}
        ${filter === 'rejected' || filter === 'archived' ? `<button type="button" data-action="pending" data-id="${event.id}">Restore to Pending</button>` : ''}
        ${filter !== 'approved' ? `<button type="button" class="approve" data-action="approved" data-id="${event.id}">Approve</button>` : ''}
        ${filter !== 'rejected' ? `<button type="button" class="reject" data-action="rejected" data-id="${event.id}">Reject</button>` : ''}
        ${filter !== 'archived' ? `<button type="button" data-action="archived" data-id="${event.id}">Archive</button>` : ''}
        ${filter === 'approved' ? `<a class="btn-secondary" href="/event.html?id=${event.id}" target="_blank" rel="noopener noreferrer">View Live Page</a>` : ''}
      </div>
    </article>`;
  }).join('') : emptyStateMarkup;

  document.querySelectorAll('[data-filter]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.filter === filter)));
  syncBulkControls();
}

async function load() {
  events = await api('/api/events?' + new URLSearchParams({ status: filter }));
  renderQueue();
  await Promise.all([loadCounts(), loadImports()]);
}

const SKIP_REASON_LABELS = {
  duplicate_unchanged: 'Unchanged duplicate',
  duplicate_cross_source: 'Cross-source duplicate',
  missing_start_date: 'Missing / invalid date',
  missing_title: 'Missing title',
  missing_source_url: 'Missing source URL',
  filtered_past: 'Past event',
  filtered_blocked_word: 'Blocked keyword',
  validation_error: 'Validation error',
  filtered: 'Filtered',
};

function formatSkipReason(reason) {
  const key = String(reason || '').trim().toLowerCase();
  if (SKIP_REASON_LABELS[key]) return SKIP_REASON_LABELS[key];
  if (!key) return 'Skipped';
  const spaced = key.replaceAll('_', ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function skipReasonToneClass(reason) {
  const key = String(reason || '').trim().toLowerCase();
  if (key.startsWith('duplicate')) return 'skip-reason-duplicate';
  if (key.startsWith('validation') || key.startsWith('missing')) return 'skip-reason-invalid';
  return 'skip-reason-filtered';
}

function renderScrapeRuns(runs) {
  const runsEl = document.getElementById('scrape-runs');
  if (!runsEl) return;
  if (!Array.isArray(runs) || runs.length === 0) {
    runsEl.innerHTML = '<p class="meta">No imports have run yet.</p>';
    return;
  }

  runsEl.innerHTML = runs.map(run => {
    const skippedCount = Number(run.skipped || 0);
    const details = Array.isArray(run.skipped_details) ? run.skipped_details : [];
    const hasDetails = skippedCount > 0 && details.length > 0;
    const isExpanded = hasDetails && expandedSkippedRunIds.has(run.id);
    const summaryText = `${run.source_name} — ${run.started_at}: ${run.added} added, ${run.updated} updates, ${skippedCount} skipped${run.error ? '. Error: ' + run.error : ''}`;

    const toggleHtml = hasDetails
      ? `<button type="button" class="scrape-skipped-toggle" data-toggle-skipped="${run.id}" aria-expanded="${isExpanded ? 'true' : 'false'}" aria-controls="skipped-panel-${run.id}">${isExpanded ? `Hide skipped (${skippedCount})` : `Show skipped (${skippedCount})`}</button>`
      : '';

    const rowsHtml = hasDetails
      ? details.map(item => {
        const reasonText = formatSkipReason(item.reason);
        const toneClass = skipReasonToneClass(item.reason);
        const sourceHtml = /^https?:\/\//i.test(item.source_url || '')
          ? `<a class="review-source-link" href="${esc(item.source_url)}" target="_blank" rel="noopener noreferrer">Source</a>`
          : '<span class="meta">—</span>';
        return `<tr>
          <td>${esc(item.title || '(untitled)')}</td>
          <td><span class="skip-reason-badge ${toneClass}">${esc(reasonText)}</span></td>
          <td>${sourceHtml}</td>
        </tr>`;
      }).join('')
      : '';

    const truncationNote = hasDetails && skippedCount > details.length
      ? `<p class="meta scrape-skipped-note">Showing first ${details.length} of ${skippedCount} skipped entries for this run.</p>`
      : '';

    const panelHtml = hasDetails
      ? `<div id="skipped-panel-${run.id}" class="scrape-skipped-panel"${isExpanded ? '' : ' hidden'}>
          <table class="scrape-skipped-table">
            <thead><tr><th>Event</th><th>Reason</th><th>Link</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
          ${truncationNote}
        </div>`
      : '';

    return `<div class="scrape-run-item">
      <div class="scrape-run-header">
        <p class="scrape-run-summary">${esc(summaryText)}</p>
        ${toggleHtml}
      </div>
      ${panelHtml}
    </div>`;
  }).join('');
}

async function loadImports() {
  const { changes, runs } = await api('/api/imports');
  const container = document.getElementById('imports');
  container.replaceChildren();
  for (const change of changes) {
    let proposed;
    try {
      proposed = JSON.parse(change.proposed);
    } catch {
      continue;
    }
    if (!proposed || typeof proposed !== 'object' || Array.isArray(proposed)) continue;
    const current = await api('/api/events/' + change.event_id);
    const categoryLocked = Number(current.category_locked) === 1;
    const diffKeys = Object.keys(proposed).filter(key =>
      !INTERNAL_METADATA_FIELDS.has(key)
      && !(categoryLocked && key === 'category')
      && (current[key] ?? null) !== (proposed[key] ?? null),
    );
    if (diffKeys.length === 0) continue;

    const card = document.createElement('article');
    card.className = 'card';
    card.innerHTML = `<h3>Source update — ${esc(change.title)}</h3><p>Review these values before replacing the listing details.</p><table><thead><tr><th>Field</th><th>Current</th><th>Source proposes</th></tr></thead><tbody>${diffKeys.map(key => `<tr><th>${esc(key.replaceAll('_', ' '))}</th><td>${esc(current[key])}</td><td>${esc(proposed[key])}</td></tr>`).join('')}</tbody></table>`;
    for (const accept of [true, false]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = accept ? 'Accept source details' : 'Keep current details';
      button.addEventListener('click', () => perform(async () => {
        await api('/api/imports/resolve', 'POST', { ...change, accept });
        await load();
      }));
      card.append(button);
    }
    container.append(card);
  }
  renderScrapeRuns(runs);
}

function setCollectorRunningUI(isRunning, statusMessage = null) {
  collectorRunning = Boolean(isRunning);
  if (runCollectorBtn) {
    runCollectorBtn.disabled = collectorRunning;
    runCollectorBtn.classList.toggle('is-running', collectorRunning);
    runCollectorBtn.setAttribute('aria-busy', String(collectorRunning));
    const nextLabel = collectorRunning ? 'Running collector...' : 'Run Collector Now';
    if (runCollectorLabelEl) {
      runCollectorLabelEl.textContent = nextLabel;
    } else {
      runCollectorBtn.textContent = nextLabel;
    }
  }
  if (statusMessage !== null) {
    statusEl.textContent = statusMessage;
  }
}

function stopCollectorPolling() {
  if (collectorPollTimer !== null) {
    clearTimeout(collectorPollTimer);
    collectorPollTimer = null;
  }
  waitingForExternalRun = false;
}

function scheduleCollectorPoll() {
  if (collectorPollTimer !== null) {
    clearTimeout(collectorPollTimer);
  }
  collectorPollTimer = setTimeout(() => {
    collectorPollTimer = null;
    void pollCollectorStatus();
  }, 800);
}

async function pollCollectorStatus() {
  try {
    const status = await api('/api/admin/scrape/status');
    if (status?.running) {
      waitingForExternalRun = true;
      setCollectorRunningUI(true, 'Collector run in progress...');
      scheduleCollectorPoll();
      return;
    }
    const wasWaiting = waitingForExternalRun;
    stopCollectorPolling();
    setCollectorRunningUI(false);
    if (wasWaiting) {
      const doneMsg = status?.lastResult?.message || status?.lastError || 'Collector run completed.';
      statusEl.textContent = doneMsg;
      renderCollectorSources(status?.lastResult?.sources);
      if ((status?.lastResult?.accepted ?? 0) > 0 && filter !== 'pending') {
        filter = 'pending';
      }
      if (!controls.hidden && !dialog.open) {
        await load();
      } else if (!controls.hidden) {
        await Promise.all([loadCounts(), loadImports()]);
      }
    }
  } catch {
    if (waitingForExternalRun && !controls.hidden) {
      scheduleCollectorPoll();
    }
  }
}

async function syncCollectorStatus() {
  try {
    const status = await api('/api/admin/scrape/status');
    if (status?.running) {
      waitingForExternalRun = true;
      setCollectorRunningUI(true, 'Collector run in progress...');
      scheduleCollectorPoll();
    } else {
      stopCollectorPolling();
      setCollectorRunningUI(false);
    }
  } catch {
    // Ignore transient status probe failures during session refresh.
  }
}

async function refreshSession() {
  const { authenticated } = await api('/api/session');
  loginForm.hidden = authenticated;
  controls.hidden = !authenticated;
  queue.replaceChildren();
  if (authenticated) {
    await Promise.all([load(), syncCollectorStatus()]);
  } else {
    selectedIds.clear();
    hideUndoToast();
    stopCollectorPolling();
    setCollectorRunningUI(false);
    if (collectorSourcesEl) {
      collectorSourcesEl.hidden = true;
      collectorSourcesEl.replaceChildren();
    }
  }
}

function renderCollectorSources(sources) {
  if (!collectorSourcesEl) return;
  if (!Array.isArray(sources) || sources.length === 0) {
    collectorSourcesEl.hidden = true;
    collectorSourcesEl.replaceChildren();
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
  collectorSourcesEl.innerHTML = `<h3>Source Breakdown</h3><ul>${listItems}</ul>`;
  collectorSourcesEl.hidden = false;
}

async function runCollector() {
  if (collectorRunning) return;
  stopCollectorPolling();
  setCollectorRunningUI(true, 'Running feed collector...');
  let attachedToActiveRun = false;
  try {
    const result = await api('/api/admin/scrape', 'POST', {});
    stopCollectorPolling();
    setCollectorRunningUI(false, result.message || 'Collector run completed.');
    renderCollectorSources(result.sources);
    if ((result?.accepted ?? 0) > 0 && filter !== 'pending') {
      filter = 'pending';
    }
    if (!controls.hidden && !dialog.open) {
      await load();
    } else if (!controls.hidden) {
      await Promise.all([loadCounts(), loadImports()]);
    }
  } catch (error) {
    if (error?.status === 409) {
      attachedToActiveRun = true;
      waitingForExternalRun = true;
      setCollectorRunningUI(true, 'Collector run in progress...');
      scheduleCollectorPoll();
      return;
    }
    stopCollectorPolling();
    setCollectorRunningUI(false, error.message);
  } finally {
    if (!attachedToActiveRun && !waitingForExternalRun) {
      setCollectorRunningUI(false);
    }
  }
}

loginForm.addEventListener('submit', event => {
  event.preventDefault();
  perform(async () => {
    await api('/api/session', 'POST', { password: new FormData(loginForm).get('password') });
    loginForm.reset();
    statusEl.textContent = 'Signed in. Starting feed sync...';
    await refreshSession();
    if (!collectorRunning) {
      void runCollector();
    }
  });
});

document.getElementById('logout').addEventListener('click', () => perform(async () => {
  await api('/api/session', 'DELETE', {});
  await refreshSession();
  statusEl.textContent = 'Signed out.';
}));

document.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => perform(async () => {
  filter = button.dataset.filter;
  selectedIds.clear();
  await load();
})));

adminSearchInput?.addEventListener('input', renderQueue);
adminTownSelect?.addEventListener('change', renderQueue);

selectAllCheckbox?.addEventListener('change', () => {
  if (selectAllCheckbox.checked) {
    for (const event of visibleEvents) selectedIds.add(event.id);
  } else {
    selectedIds.clear();
  }
  renderQueue();
});

queue.addEventListener('change', event => {
  const checkbox = event.target.closest('input.event-select-checkbox');
  if (!checkbox) return;
  const id = Number(checkbox.dataset.id);
  if (checkbox.checked) selectedIds.add(id);
  else selectedIds.delete(id);
  syncBulkControls();
});

async function runBulkReview(targetStatus, label) {
  const ids = [...selectedIds];
  if (!ids.length) return;
  const result = await api('/api/events/bulk-review', 'POST', { ids, status: targetStatus });
  selectedIds.clear();
  statusEl.textContent = `${result.updated} event(s) moved to ${label}.`;
  showUndoToast(`Moved ${result.updated} event(s) to ${label}.`, result.previous);
  await load();
}

bulkApproveBtn?.addEventListener('click', () => perform(() => runBulkReview('approved', 'Live Approved')));
bulkArchiveBtn?.addEventListener('click', () => perform(() => runBulkReview('archived', 'Cold Storage')));

undoActionBtn?.addEventListener('click', () => perform(async () => {
  if (!pendingUndoItems || !pendingUndoItems.length) return;
  const itemsToRestore = pendingUndoItems;
  hideUndoToast();
  await api('/api/events/bulk-review', 'POST', { items: itemsToRestore });
  statusEl.textContent = 'Action undone.';
  await load();
}));

undoDismissBtn?.addEventListener('click', hideUndoToast);

queue.addEventListener('click', event => perform(async () => {
  const toggleBtn = event.target.closest('button[data-toggle-desc]');
  if (toggleBtn) {
    const toggleId = Number(toggleBtn.dataset.toggleDesc);
    const matched = events.find(item => item.id === toggleId);
    if (!matched) return;
    const isExpanded = expandedDescriptionIds.has(toggleId);
    if (isExpanded) expandedDescriptionIds.delete(toggleId);
    else expandedDescriptionIds.add(toggleId);
    const nextExpanded = !isExpanded;
    const info = buildDescriptionPreview(matched.description);
    const descEl = document.getElementById(`review-desc-${toggleId}`);
    if (descEl) descEl.textContent = nextExpanded ? info.full : info.preview;
    toggleBtn.setAttribute('aria-expanded', String(nextExpanded));
    toggleBtn.textContent = nextExpanded ? 'Show less' : 'Show full description';
    return;
  }

  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const selected = events.find(item => item.id === Number(button.dataset.id));
  if (!selected) return;
  if (button.dataset.action === 'edit') {
    for (const input of editForm.elements) {
      if (input.name) input.value = selected[input.name] ?? '';
    }
    document.getElementById('edit-status').textContent = '';
    dialog.showModal();
    return;
  }
  const nextStatus = button.dataset.action;
  let notes;
  if (nextStatus === 'rejected') {
    notes = prompt('Reason for rejecting this event (optional)');
    if (notes === null) return;
  }
  const result = await api(`/api/events/${selected.id}/review`, 'POST', {
    status: nextStatus,
    ...(notes !== undefined ? { notes } : {}),
  });
  selectedIds.delete(selected.id);
  const labelMap = {
    approved: 'Live Approved',
    rejected: 'Rejected',
    archived: 'Cold Storage',
    pending: 'Pending Review',
  };
  showUndoToast(`Moved "${selected.title}" to ${labelMap[nextStatus] || nextStatus}.`, result.previous);
  await load();
}));

editForm.addEventListener('submit', event => {
  event.preventDefault();
  perform(async () => {
    const data = Object.fromEntries(new FormData(editForm));
    await api('/api/events/' + data.id, 'PUT', data);
    dialog.close();
    statusEl.textContent = 'Changes saved.';
    await load();
  });
});

document.getElementById('cancel-edit').addEventListener('click', () => dialog.close());
if (runCollectorBtn) {
  runCollectorBtn.addEventListener('click', () => runCollector());
}
if (reclassifyBtn) {
  reclassifyBtn.addEventListener('click', () => perform(async () => {
    reclassifyBtn.disabled = true;
    reclassifyBtn.textContent = 'Re-classifying...';
    try {
      const result = await api('/api/admin/reclassify', 'POST', {});
      statusEl.textContent = result.message || `Re-classified ${result.updated} unlocked event(s).`;
      await load();
    } finally {
      reclassifyBtn.disabled = false;
      reclassifyBtn.textContent = 'Re-classify Unlocked';
    }
  }));
}
document.getElementById('archive-past-btn').addEventListener('click', () => perform(async () => {
  const result = await api('/api/events/archive-past', 'POST', {});
  statusEl.textContent = `${result.archived} events archived.`;
  await load();
}));

document.getElementById('scrape-runs')?.addEventListener('click', event => {
  const toggleBtn = event.target.closest('button[data-toggle-skipped]');
  if (!toggleBtn) return;
  const runId = Number(toggleBtn.dataset.toggleSkipped);
  const panel = document.getElementById(`skipped-panel-${runId}`);
  if (!panel) return;
  const nextExpanded = panel.hidden;
  panel.hidden = !nextExpanded;
  if (nextExpanded) expandedSkippedRunIds.add(runId);
  else expandedSkippedRunIds.delete(runId);
  toggleBtn.setAttribute('aria-expanded', String(nextExpanded));
  const match = toggleBtn.textContent.match(/\((\d+)\)/);
  const countSuffix = match ? ` (${match[1]})` : '';
  toggleBtn.textContent = `${nextExpanded ? 'Hide skipped' : 'Show skipped'}${countSuffix}`;
});

perform(refreshSession);
