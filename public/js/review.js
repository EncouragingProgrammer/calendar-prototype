const queue = document.getElementById('queue');
const statusEl = document.getElementById('admin-status');
const loginForm = document.getElementById('login-form');
const controls = document.getElementById('admin-controls');
const dialog = document.getElementById('edit-dialog');
const editForm = document.getElementById('edit-form');
const runCollectorBtn = document.getElementById('run-collector-btn');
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

let filter = 'pending';
let events = [];
let visibleEvents = [];
const selectedIds = new Set();
let pendingUndoItems = null;
let collectorRunning = false;

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

async function api(path, method = 'GET', data) {
  const response = await fetch(path, {
    method,
    cache: 'no-cache',
    headers: { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status})`);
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

function renderProvenance(event) {
  const isCommunity = event.source_name === 'User Form' || event.license_type === 'first_party_submission';
  const badgeClass = isCommunity ? 'provenance-community' : 'provenance-collector';
  const label = isCommunity ? 'Community Form' : `Python Collector · ${event.source_name}`;
  const sourceLink = /^https?:\/\//i.test(event.source_url || '')
    ? `<a href="${esc(event.source_url)}" target="_blank" rel="noopener noreferrer">Original listing</a>`
    : '';
  return `<div class="review-card-badges">
    <span class="provenance-badge ${badgeClass}">${esc(label)}</span>
    ${sourceLink}
  </div>`;
}

function renderQueue() {
  visibleEvents = events.filter(matchesQueueFilter);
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
    <article class="card">
      <div class="review-card-header">
        <input type="checkbox" id="select-event-${event.id}" class="event-select-checkbox" data-id="${event.id}" aria-label="Select ${esc(event.title)}"${checkedAttr} />
        <div>
          <h3>${esc(event.title)}</h3>
          <p class="review-card-datetime">${esc(formattedDateTime)}</p>
          ${metaParts.length ? `<p class="meta">${esc(metaParts.join(' · '))}</p>` : ''}
        </div>
      </div>
      ${renderProvenance(event)}
      ${event.description ? `<p>${esc(event.description)}</p>` : ''}
      ${filter === 'pending' && dupMatches.length ? `<div class="card-dup-warning" role="note"><strong>Possible duplicate:</strong> Matches ${dupMatches.map(d => `${esc(d.title)} (${esc(window.CalendarDates.formatDateTimeRange(d.start_time))}, ${esc(d.status)})`).join('; ')}</div>` : ''}
      ${event.filter_reason ? `<div class="card-filter-reason"><strong>Filter reason:</strong> ${esc(event.filter_reason)}</div>` : ''}
      ${event.review_notes ? `<p>Review notes — ${esc(event.review_notes)}</p>` : ''}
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
  }).join('') : '<p>No events in this view.</p>';

  document.querySelectorAll('[data-filter]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.filter === filter)));
  syncBulkControls();
}

async function load() {
  events = await api('/api/events?' + new URLSearchParams({ status: filter }));
  renderQueue();
  await Promise.all([loadCounts(), loadImports()]);
}

async function loadImports() {
  const { changes, runs } = await api('/api/imports');
  const container = document.getElementById('imports');
  container.replaceChildren();
  for (const change of changes) {
    const card = document.createElement('article');
    card.className = 'card';
    const proposed = JSON.parse(change.proposed);
    const current = await api('/api/events/' + change.event_id);
    card.innerHTML = `<h3>Source update — ${esc(change.title)}</h3><p>Review these values before replacing the listing details.</p><table><thead><tr><th>Field</th><th>Current</th><th>Source proposes</th></tr></thead><tbody>${Object.keys(proposed).filter(key => (current[key] ?? null) !== proposed[key]).map(key => `<tr><th>${esc(key.replaceAll('_', ' '))}</th><td>${esc(current[key])}</td><td>${esc(proposed[key])}</td></tr>`).join('')}</tbody></table>`;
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
  document.getElementById('scrape-runs').textContent = runs.map(run => `${run.source_name} — ${run.started_at}: ${run.added} added, ${run.updated} updates, ${run.skipped} skipped${run.error ? '. Error: ' + run.error : ''}`).join('\n') || 'No imports have run yet.';
}

async function refreshSession() {
  const { authenticated } = await api('/api/session');
  loginForm.hidden = authenticated;
  controls.hidden = !authenticated;
  queue.replaceChildren();
  if (authenticated) {
    await load();
  } else {
    selectedIds.clear();
    hideUndoToast();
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
    const summary = src.status === 'error' || src.status === 'blocked'
      ? `Notice: ${src.notice || src.status}`
      : `${src.fetched} fetched, ${src.kept} queued, ${src.filtered} filtered`;
    return `<li><strong>${esc(label)}:</strong> ${esc(summary)}</li>`;
  }).join('');
  collectorSourcesEl.innerHTML = `<h3>Source Breakdown</h3><ul>${listItems}</ul>`;
  collectorSourcesEl.hidden = false;
}

async function runCollector() {
  if (collectorRunning) return;
  collectorRunning = true;
  if (runCollectorBtn) {
    runCollectorBtn.disabled = true;
    runCollectorBtn.textContent = 'Running collector...';
  }
  statusEl.textContent = 'Running feed collector...';
  try {
    const result = await api('/api/admin/scrape', 'POST', {});
    statusEl.textContent = result.message || 'Collector run completed.';
    renderCollectorSources(result.sources);
    if (!controls.hidden && !dialog.open) {
      await load();
    } else if (!controls.hidden) {
      await Promise.all([loadCounts(), loadImports()]);
    }
  } catch (error) {
    statusEl.textContent = error.message;
  } finally {
    collectorRunning = false;
    if (runCollectorBtn) {
      runCollectorBtn.disabled = false;
      runCollectorBtn.textContent = 'Run Collector Now';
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
    void runCollector();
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
document.getElementById('archive-past-btn').addEventListener('click', () => perform(async () => {
  const result = await api('/api/events/archive-past', 'POST', {});
  statusEl.textContent = `${result.archived} events archived.`;
  await load();
}));

perform(refreshSession);
