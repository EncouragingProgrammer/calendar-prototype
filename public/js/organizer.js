const authPanel = document.getElementById('organizer-auth');
const portalPanel = document.getElementById('organizer-portal');
const loginForm = document.getElementById('organizer-login-form');
const registerForm = document.getElementById('organizer-register-form');
const loginMessage = document.getElementById('organizer-login-message');
const registerMessage = document.getElementById('organizer-register-message');
const organizerStatus = document.getElementById('organizer-status');
const eventForm = document.getElementById('organizer-event-form');
const flyerInput = document.getElementById('event-flyer');
const flyerPreview = document.getElementById('flyer-preview');
const eventList = document.getElementById('organizer-events');
const requestList = document.getElementById('organizer-requests');
const editDialog = document.getElementById('edit-dialog');
const editForm = document.getElementById('edit-event-form');
const editMessage = document.getElementById('edit-message');
let organizerEvents = [];
let organizerRequests = [];
let editingEventId = null;
let flyerPreviewUrl = null;

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[character]));

async function getJson(url, options = {}) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function showAuth(message = '') {
  portalPanel.hidden = true;
  authPanel.hidden = false;
  if (message) loginMessage.textContent = message;
}

async function showPortal(organizer) {
  authPanel.hidden = true;
  portalPanel.hidden = false;
  document.getElementById('organizer-heading').textContent =
    `${organizer.organization_name} organizer portal`;
  await loadPortalData();
}

function fillCommunityOptions(communities) {
  document.querySelectorAll('select[name="community_slug"]').forEach((select) => {
    const selected = select.value;
    select.replaceChildren(new Option('Not specified', ''));
    communities.forEach((community) => {
      select.add(new Option(community.name, community.slug));
    });
    select.value = selected;
  });
}

function recurrencePayload(form) {
  const frequency = form.elements.namedItem('frequency').value;
  return {
    frequency,
    interval: Number(form.elements.namedItem('interval').value || 1),
    until: form.elements.namedItem('until').value || null,
    weekdays: [...form.querySelectorAll('input[name="weekday"]:checked')]
      .map((checkbox) => checkbox.value),
  };
}

function eventPayload(form) {
  return {
    title: form.elements.namedItem('title').value,
    description: form.elements.namedItem('description').value,
    start_time: form.elements.namedItem('start_time').value,
    end_time: form.elements.namedItem('end_time').value || null,
    location: form.elements.namedItem('location').value,
    category: form.elements.namedItem('category').value,
    community_slug: form.elements.namedItem('community_slug').value || null,
    source_url: form.elements.namedItem('source_url').value,
    recurrence: recurrencePayload(form),
  };
}

function updateRecurrenceFields(form) {
  const frequency = form.elements.namedItem('frequency').value;
  form.querySelector('.recurrence-fields').hidden = !frequency;
  form.querySelector('.weekday-fields').hidden = frequency !== 'weekly';
}

function formatDate(value) {
  if (!value) return 'No date';
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf())
    ? value
    : new Intl.DateTimeFormat(undefined, {
      timeZone: 'America/Regina',
      dateStyle: 'medium',
      timeStyle: value.includes('T') ? 'short' : undefined,
    }).format(parsed);
}

function formatRecurrence(event) {
  if (!event.recurrence_frequency) return '';
  const interval = event.recurrence_interval > 1
    ? ` every ${event.recurrence_interval}`
    : '';
  return `Repeats ${event.recurrence_frequency}${interval} until ${event.recurrence_until}`;
}

function renderEvents() {
  if (!organizerEvents.length) {
    eventList.innerHTML = '<p>No submissions yet. New events enter the reviewer queue.</p>';
    return;
  }
  eventList.innerHTML = organizerEvents.map((event) => {
    const pendingRequest = organizerRequests.find(
      (item) => item.event_id === event.id && item.status === 'pending',
    );
    const sourceUrl = event.source_url && /^https?:\/\//i.test(event.source_url)
      ? `<a href="${esc(event.source_url)}" target="_blank" rel="noopener noreferrer">Event link</a>`
      : '';
    const canRequestChange = event.status === 'approved' && event.event_state === 'scheduled';
    const recurrence = formatRecurrence(event);
    return `
      <article class="card organizer-event" data-event-id="${event.id}">
        <h3>${esc(event.title)}</h3>
        <p class="meta">${esc(formatDate(event.start_time))} | ${esc(event.location || 'Location not set')} | ${esc(event.category)}</p>
        <p>Status: <strong>${esc(event.event_state === 'cancelled' ? 'Cancelled' : event.status)}</strong>
          ${event.community ? ` | ${esc(event.community.name)}` : ''}</p>
        ${recurrence ? `<p class="meta">${esc(recurrence)}</p>` : ''}
        ${sourceUrl ? `<p>${sourceUrl}</p>` : ''}
        ${event.has_flyer ? `<p><a href="/api/organizer/events/${event.id}/flyer">Download your flyer</a></p>` : ''}
        ${pendingRequest ? `<p class="meta">A ${esc(pendingRequest.request_type)} request is awaiting review.</p>` : ''}
        <div class="organizer-actions">
          ${canRequestChange && !pendingRequest ? `<button type="button" data-edit-event="${event.id}">Request edit</button>
            <button type="button" data-cancel-event="${event.id}">Request cancellation</button>` : ''}
          <button type="button" data-history-event="${event.id}">Show history</button>
        </div>
        <details id="history-${event.id}" class="event-history">
          <summary>Revision history</summary>
          <div class="history-content">Select “Show history” to load decisions and prior values.</div>
        </details>
      </article>
    `;
  }).join('');
}

function renderRequests() {
  if (!organizerRequests.length) {
    requestList.innerHTML = '<p>No change requests yet.</p>';
    return;
  }
  requestList.innerHTML = organizerRequests.map((item) => {
    const event = organizerEvents.find((entry) => entry.id === item.event_id);
    return `
      <article class="card">
        <h3>${esc(item.request_type === 'cancellation' ? 'Cancellation' : 'Edit')} request: ${esc(event?.title || 'Event')}</h3>
        <p class="meta">Submitted ${esc(formatDate(item.submitted_at))} · ${esc(item.status)}
          ${item.resolved_at ? ` · reviewed ${esc(formatDate(item.resolved_at))}` : ''}</p>
        ${item.reviewer_notes ? `<p>Reviewer note: ${esc(item.reviewer_notes)}</p>` : ''}
      </article>
    `;
  }).join('');
}

async function loadPortalData() {
  try {
    const data = await getJson('/api/organizer/events');
    organizerEvents = data.events;
    organizerRequests = data.requests;
    renderEvents();
    renderRequests();
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      showAuth('Your organizer session is no longer active. Sign in again.');
    } else {
      organizerStatus.textContent = error.message;
    }
  }
}

function setFormValue(form, name, value) {
  const input = form.elements.namedItem(name);
  if (input) input.value = value ?? '';
}

function openEditForm(event) {
  editingEventId = event.id;
  editForm.reset();
  setFormValue(editForm, 'title', event.title);
  setFormValue(editForm, 'description', event.description);
  setFormValue(editForm, 'start_time', event.start_time);
  setFormValue(editForm, 'end_time', event.end_time);
  setFormValue(editForm, 'location', event.location);
  setFormValue(editForm, 'category', event.category);
  setFormValue(editForm, 'community_slug', event.community?.slug);
  setFormValue(editForm, 'source_url', event.source_url);
  setFormValue(editForm, 'frequency', event.recurrence_frequency);
  setFormValue(editForm, 'interval', event.recurrence_interval || 1);
  setFormValue(editForm, 'until', event.recurrence_until);
  const weekdays = (event.recurrence_weekdays || '').split(',');
  editForm.querySelectorAll('input[name="weekday"]').forEach((checkbox) => {
    checkbox.checked = weekdays.includes(checkbox.value);
  });
  updateRecurrenceFields(editForm);
  editMessage.textContent = '';
  editDialog.showModal();
}

registerForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  registerMessage.textContent = 'Submitting registration…';
  const form = new FormData(registerForm);
  try {
    const result = await getJson('/api/organizer/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(form.entries())),
    });
    registerForm.reset();
    registerMessage.textContent = result.message;
  } catch (error) {
    registerMessage.textContent = error.message;
  }
});

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  loginMessage.textContent = 'Signing in…';
  try {
    const result = await getJson('/api/organizer/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(new FormData(loginForm).entries())),
    });
    loginForm.reset();
    await showPortal(result.organizer);
  } catch (error) {
    loginMessage.textContent = error.message;
  }
});

document.getElementById('organizer-sign-out').addEventListener('click', async () => {
  try {
    await getJson('/api/organizer/logout', { method: 'POST' });
    showAuth('You are signed out.');
  } catch (error) {
    organizerStatus.textContent = error.message;
  }
});

eventForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const flyer = flyerInput.files[0];
  if (flyer && flyer.size > 12_000_000) {
    organizerStatus.textContent = 'Please choose a flyer that is 12 MB or smaller.';
    flyerInput.focus();
    return;
  }
  const start = eventForm.elements.namedItem('start_time');
  const end = eventForm.elements.namedItem('end_time');
  if (end.value && end.value <= start.value) {
    end.setCustomValidity('End date and time must be after the start.');
    end.reportValidity();
    return;
  }
  end.setCustomValidity('');

  const submitButton = eventForm.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  organizerStatus.textContent = 'Submitting event for review…';
  const submission = new FormData();
  submission.append('event', JSON.stringify(eventPayload(eventForm)));
  if (flyer) submission.append('flyer', flyer);
  try {
    await getJson('/api/organizer/events', {
      method: 'POST',
      body: submission,
    });
    eventForm.reset();
    eventForm.elements.namedItem('end_time').min = '';
    eventForm.elements.namedItem('end_time').setCustomValidity('');
    flyerPreview.replaceChildren();
    if (flyerPreviewUrl) URL.revokeObjectURL(flyerPreviewUrl);
    flyerPreviewUrl = null;
    eventForm.elements.namedItem('category').value = 'Community';
    eventForm.elements.namedItem('interval').value = '1';
    updateRecurrenceFields(eventForm);
    organizerStatus.textContent = 'Event submitted. It will appear publicly after reviewer approval.';
    await loadPortalData();
  } catch (error) {
    organizerStatus.textContent = error.message;
  } finally {
    submitButton.disabled = false;
  }
});

function updateFlyerPreview() {
  flyerPreview.replaceChildren();
  if (flyerPreviewUrl) URL.revokeObjectURL(flyerPreviewUrl);
  flyerPreviewUrl = null;
  const flyer = flyerInput.files[0];
  if (!flyer) return;
  if (flyer.size > 12_000_000) {
    organizerStatus.textContent = 'This flyer is larger than 12 MB. Choose a smaller file.';
    return;
  }

  flyerPreviewUrl = URL.createObjectURL(flyer);
  const details = document.createElement('p');
  details.className = 'flyer-file-details';
  details.textContent = `${flyer.name} · ${(flyer.size / 1_000_000).toFixed(1)} MB`;
  flyerPreview.append(details);
  if (flyer.type.startsWith('image/')) {
    const image = document.createElement('img');
    image.src = flyerPreviewUrl;
    image.alt = `Preview of ${flyer.name}`;
    flyerPreview.append(image);
  } else if (flyer.type === 'application/pdf' || flyer.name.toLowerCase().endsWith('.pdf')) {
    const link = document.createElement('a');
    link.href = flyerPreviewUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Preview PDF flyer';
    flyerPreview.append(link);
  }
  organizerStatus.textContent = '';
}

flyerInput.addEventListener('change', updateFlyerPreview);
eventForm.elements.namedItem('start_time').addEventListener('input', () => {
  const start = eventForm.elements.namedItem('start_time').value;
  const end = eventForm.elements.namedItem('end_time');
  end.min = start;
  if (!end.value || end.value > start) end.setCustomValidity('');
});
eventForm.elements.namedItem('end_time').addEventListener('input', () => {
  const start = eventForm.elements.namedItem('start_time').value;
  const end = eventForm.elements.namedItem('end_time');
  end.setCustomValidity(end.value && end.value <= start
    ? 'End date and time must be after the start.'
    : '');
});

document.querySelectorAll('.recurrence-frequency').forEach((select) => {
  select.addEventListener('change', () => updateRecurrenceFields(select.form));
});

document.getElementById('close-edit-dialog').addEventListener('click', () => editDialog.close());

editForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!editingEventId) return;
  editMessage.textContent = 'Sending change request…';
  try {
    await getJson(`/api/organizer/events/${editingEventId}/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'edit', ...eventPayload(editForm) }),
    });
    editDialog.close();
    organizerStatus.textContent = 'Change request submitted for reviewer approval.';
    await loadPortalData();
  } catch (error) {
    editMessage.textContent = error.message;
  }
});

eventList.addEventListener('click', async (event) => {
  const editButton = event.target.closest('button[data-edit-event]');
  if (editButton) {
    const eventRecord = organizerEvents.find((item) => item.id === Number(editButton.dataset.editEvent));
    if (eventRecord) openEditForm(eventRecord);
    return;
  }

  const cancelButton = event.target.closest('button[data-cancel-event]');
  if (cancelButton) {
    const eventId = Number(cancelButton.dataset.cancelEvent);
    if (!window.confirm('Send this event cancellation to a reviewer for approval?')) return;
    cancelButton.disabled = true;
    try {
      await getJson(`/api/organizer/events/${eventId}/requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'cancellation' }),
      });
      organizerStatus.textContent = 'Cancellation request submitted for reviewer approval.';
      await loadPortalData();
    } catch (error) {
      organizerStatus.textContent = error.message;
      cancelButton.disabled = false;
    }
    return;
  }

  const historyButton = event.target.closest('button[data-history-event]');
  if (!historyButton) return;
  const eventId = Number(historyButton.dataset.historyEvent);
  const details = document.getElementById(`history-${eventId}`);
  const content = details.querySelector('.history-content');
  historyButton.disabled = true;
  try {
    const history = await getJson(`/api/organizer/events/${eventId}/history`);
    content.textContent = history.length
      ? history.map((entry) => {
        const oldTitle = entry.previous.title || 'Event';
        const newTitle = entry.proposed.title || oldTitle;
        return `${formatDate(entry.created_at)} · ${entry.change_type} ${entry.decision}: ${oldTitle} → ${newTitle}` +
          (entry.reviewer_notes ? ` · Note: ${entry.reviewer_notes}` : '');
      }).join('\n')
      : 'No reviewed changes yet.';
    details.open = true;
  } catch (error) {
    content.textContent = error.message;
  } finally {
    historyButton.disabled = false;
  }
});

async function initialize() {
  try {
    const communities = await getJson('/api/communities');
    fillCommunityOptions(communities);
    const state = await getJson('/api/organizer/session');
    if (state.authenticated) await showPortal(state.organizer);
    else showAuth();
  } catch (error) {
    showAuth(error.message);
  }
}

initialize();
