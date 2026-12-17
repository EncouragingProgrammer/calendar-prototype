// Local reviewer login, live collection controls, and pending-event queue.

const loginPanel = document.getElementById('login-panel');
const reviewPanel = document.getElementById('review-panel');
const loginForm = document.getElementById('login-form');
const loginMessage = document.getElementById('login-message');
const passwordInput = document.getElementById('review-password');
const collectorButton = document.getElementById('run-collector');
const collectorStatus = document.getElementById('collector-status');
const queue = document.getElementById('queue');
const reviewSearch = document.getElementById('review-search');
const reviewCategory = document.getElementById('review-category');
const queueStatus = document.getElementById('queue-status');
const organizerApplications = document.getElementById('organizer-applications');
const organizerChangeRequests = document.getElementById('organizer-change-requests');
const mapLocationForm = document.getElementById('map-location-form');
const mapLocationEvent = document.getElementById('map-location-event');
const mapCoordinateFields = document.getElementById('map-coordinate-fields');
const mapLatitude = document.getElementById('map-latitude');
const mapLongitude = document.getElementById('map-longitude');
const mapLocationConfirm = document.getElementById('map-location-confirm');
const mapLocationStatus = document.getElementById('map-location-status');
const removeMapLocation = document.getElementById('remove-map-location');
const approvedCommunityControls = document.getElementById('approved-community-controls');
const approvedEventCommunity = document.getElementById('approved-event-community');
const saveApprovedCommunity = document.getElementById('save-approved-community');
const approvedCommunityStatus = document.getElementById('approved-community-status');
let pendingEvents = [];
let communities = [];
let approvedMapEvents = [];
const practicalTagLabels = {
  free: 'Free',
  'family-friendly': 'Family-friendly',
  accessibility: 'Accessibility information',
};

function getPracticalTags(event) {
  let tags = event.verified_tags;
  if (typeof tags === 'string') {
    try {
      tags = JSON.parse(tags);
    } catch {
      return [];
    }
  }
  return Array.isArray(tags)
    ? tags.filter((tag) => Object.prototype.hasOwnProperty.call(practicalTagLabels, tag))
    : [];
}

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

function showLogin(message = '') {
  reviewPanel.hidden = true;
  loginPanel.hidden = false;
  loginMessage.textContent = message;
  passwordInput.focus();
}

function showReviewPanel() {
  loginPanel.hidden = true;
  reviewPanel.hidden = false;
  loginMessage.textContent = '';
  load();
}

async function load() {
  try {
    const events = await getJson('/api/events?status=pending');
    let categories;
    try {
      categories = await getJson('/api/categories?status=pending');
    } catch (error) {
      if (error.status !== 404) throw error;
      categories = [...new Set(
        events.map((event) => String(event.category ?? '').trim()).filter(Boolean),
      )].sort((left, right) => left.localeCompare(right));
    }
    communities = await getJson('/api/communities');
    pendingEvents = events;
    const selectedCategory = reviewCategory.value;
    reviewCategory.replaceChildren(new Option('All categories', ''));
    categories.forEach((category) => reviewCategory.add(new Option(category, category)));
    if (categories.includes(selectedCategory)) reviewCategory.value = selectedCategory;
    renderQueue();
    await Promise.all([loadOrganizerControls(), loadMapCoordinates()]);
  } catch (error) {
    if (error.status === 401) {
      showLogin('Your reviewer session expired. Sign in again.');
      return;
    }
    queue.textContent = error.message;
  }
}

async function loadMapCoordinates() {
  try {
    approvedMapEvents = await getJson('/api/reviewer/map-events');
    const selectedId = mapLocationEvent.value;
    mapLocationEvent.replaceChildren(new Option('Select an event', ''));
    approvedMapEvents.forEach((event) => {
      const community = event.community_name ? ` · ${event.community_name}` : '';
      mapLocationEvent.add(new Option(
        `${event.title} · ${formatEventDate(event.start_time)}${community}`,
        String(event.id),
      ));
    });
    if (approvedMapEvents.some((event) => String(event.id) === selectedId)) {
      mapLocationEvent.value = selectedId;
    }
    approvedEventCommunity.replaceChildren(new Option('Not assigned', ''));
    communities.forEach((community) => {
      approvedEventCommunity.add(new Option(community.name, community.slug));
    });
    showSelectedMapEvent();
    if (!approvedMapEvents.length) {
      mapLocationStatus.textContent = 'No active approved events are available to map yet.';
    }
  } catch (error) {
    mapLocationStatus.textContent = `Could not load approved events: ${error.message}`;
  }
}

function showSelectedMapEvent() {
  const selected = approvedMapEvents.find(
    (event) => String(event.id) === mapLocationEvent.value,
  );
  mapCoordinateFields.hidden = !selected;
  approvedCommunityControls.hidden = !selected;
  if (!selected) {
    approvedCommunityStatus.textContent = '';
    return;
  }
  approvedEventCommunity.value = selected.community_slug || '';
  approvedCommunityStatus.textContent = selected.community_name
    ? `Currently assigned to ${selected.community_name}.`
    : 'No community is assigned.';
  mapLatitude.value = selected.latitude ?? '';
  mapLongitude.value = selected.longitude ?? '';
  mapLocationConfirm.checked = Boolean(selected.coordinates_verified);
  mapLocationStatus.textContent = selected.coordinates_verified
    ? 'This event has a reviewer-verified map pin.'
    : 'No public map pin is set for this event.';
}

async function loadOrganizerControls() {
  try {
    const [applications, changeRequests] = await Promise.all([
      getJson('/api/reviewer/organizers?status=pending'),
      getJson('/api/reviewer/organizer-requests?status=pending'),
    ]);
    organizerApplications.innerHTML = applications.length
      ? applications.map((organizer) => `
        <article class="organizer-review-item">
          <strong>${esc(organizer.organization_name)}</strong>
          <span>${esc(organizer.contact_name)} · ${esc(organizer.email)}</span>
          <span class="meta">Registered ${esc(organizer.created_at)}</span>
          <button type="button" data-organizer-id="${organizer.id}" data-organizer-status="verified">Verify</button>
          <button type="button" data-organizer-id="${organizer.id}" data-organizer-status="rejected">Reject</button>
        </article>
      `).join('')
      : '<p>No organizer registrations need review.</p>';

    organizerChangeRequests.innerHTML = changeRequests.length
      ? changeRequests.map((item) => `
        <article class="organizer-review-item" data-request-id="${item.id}">
          <strong>${esc(item.organization_name)} · ${esc(item.request_type)}</strong>
          <span>${esc(item.current_title)} → ${esc(item.proposed.title || item.current_title)}</span>
          <span class="meta">Submitted ${esc(item.submitted_at)} · ${esc(item.proposed.start_time || item.current_start_time)}</span>
          <label>Reviewer note
            <input class="organizer-review-note" maxlength="2000" type="text">
          </label>
          <button type="button" data-change-request-id="${item.id}" data-review-status="approved">Approve</button>
          <button type="button" data-change-request-id="${item.id}" data-review-status="rejected">Reject</button>
        </article>
      `).join('')
      : '<p>No organizer event changes need review.</p>';
  } catch (error) {
    organizerApplications.textContent = error.message;
    organizerChangeRequests.textContent = error.message;
  }
}

function renderQueue() {
  const query = reviewSearch.value.trim().toLocaleLowerCase();
  const category = reviewCategory.value;
  const filteredEvents = pendingEvents.filter((event) => {
    const matchesCategory = !category || event.category.trim().toLocaleLowerCase()
      === category.toLocaleLowerCase();
    const searchableText = [event.title, event.description, event.location, event.category]
      .join(' ')
      .toLocaleLowerCase();
    return matchesCategory && (!query || searchableText.includes(query));
  });

  if (pendingEvents.length === 0) {
      queue.innerHTML = '<p>Nothing to review. Run the collector to check for new events.</p>';
      queueStatus.textContent = '';
      return;
  }
  if (filteredEvents.length === 0) {
    queue.innerHTML = '<p>No pending events match those filters.</p>';
    queueStatus.textContent = `${pendingEvents.length} pending events`;
    return;
  }

  queueStatus.textContent = `Showing ${filteredEvents.length} of ${pendingEvents.length} pending events`;
  queue.innerHTML = filteredEvents.map((event) => {
      const sourceUrl = safeHttpUrl(event.source_url);
      const source = sourceUrl
        ? `<a href="${esc(sourceUrl)}" target="_blank" rel="noopener">${esc(event.source_name)}</a>`
        : esc(event.source_name);
      return `
        <article class="card">
          <h3>${esc(event.title)}</h3>
          <p class="meta">${esc(formatEventDate(event.start_time))} | ${esc(event.location)} | ${esc(event.category)}</p>
          ${event.has_flyer ? `<p><a href="/api/reviewer/events/${encodeURIComponent(event.id)}/flyer">Download submitted flyer</a></p>` : ''}
          <label class="meta community-field">
            Community
            <select class="community-select" data-event-id="${esc(event.id)}" aria-label="Assign community for ${esc(event.title)}">
              <option value="" ${event.community ? '' : 'selected'}>Not assigned</option>
              ${communities.map((community) => `
                <option value="${esc(community.slug)}" ${event.community?.slug === community.slug ? 'selected' : ''}>
                  ${esc(community.name)}
                </option>
              `).join('')}
            </select>
          </label>
          <p>${esc(event.description)}</p>
          <p class="meta">Source: ${source}</p>
          <details class="review-tag-editor">
            <summary>Verify practical tags</summary>
            <p class="meta">Select only details confirmed by the source or submitted flyer. Add a short evidence note.</p>
            <div class="review-tag-options">
              ${Object.entries(practicalTagLabels).map(([tag, label]) => `
                <label><input type="checkbox" data-verified-tag="${tag}" ${getPracticalTags(event).includes(tag) ? 'checked' : ''}> ${esc(label)}</label>
              `).join('')}
            </div>
            <label class="tag-evidence-label">Evidence note
              <textarea class="verified-tag-evidence" maxlength="500" rows="2">${esc(event.verified_tag_evidence || '')}</textarea>
            </label>
            <button type="button" class="quiet-button" data-save-event-tags="${esc(event.id)}">Save verified tags</button>
            <p class="tag-save-status" role="status" aria-live="polite"></p>
          </details>
          <button class="approve" type="button" data-event-id="${esc(event.id)}" data-status="approved" aria-label="Approve ${esc(event.title)}">Approve</button>
          <button class="reject" type="button" data-event-id="${esc(event.id)}" data-status="rejected" aria-label="Reject ${esc(event.title)}">Reject</button>
        </article>
      `;
    }).join('');
}

queue.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-save-event-tags]');
  if (!button) return;
  const card = button.closest('.card');
  const status = card.querySelector('.tag-save-status');
  const tags = [...card.querySelectorAll('input[data-verified-tag]:checked')]
    .map((input) => input.dataset.verifiedTag);
  const evidence = card.querySelector('.verified-tag-evidence').value;
  button.disabled = true;
  status.textContent = 'Saving verified tags…';
  try {
    const result = await getJson(
      `/api/reviewer/events/${encodeURIComponent(button.dataset.saveEventTags)}/tags`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags, evidence }),
      },
    );
    const eventIndex = pendingEvents.findIndex(
      (item) => String(item.id) === button.dataset.saveEventTags,
    );
    if (eventIndex !== -1) pendingEvents[eventIndex] = result.event;
    status.textContent = 'Verified tags saved.';
  } catch (error) {
    status.textContent = `Could not save tags: ${error.message}`;
  } finally {
    button.disabled = false;
  }
});

function safeHttpUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function formatEventDate(value) {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const date = new Date(Date.UTC(
      Number(dateOnly[1]),
      Number(dateOnly[2]) - 1,
      Number(dateOnly[3]),
      12,
    ));
    return new Intl.DateTimeFormat(undefined, {
      timeZone: 'America/Regina',
      dateStyle: 'medium',
    }).format(date);
  }

  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return value;
  return new Intl.DateTimeFormat(undefined, {
    timeZone: 'America/Regina',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  loginMessage.textContent = 'Signing in…';
  try {
    await getJson('/api/reviewer/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: passwordInput.value }),
    });
    passwordInput.value = '';
    collectorStatus.textContent = '';
    showReviewPanel();
  } catch (error) {
    loginMessage.textContent = error.message;
    passwordInput.select();
  }
});

document.getElementById('sign-out').addEventListener('click', async () => {
  try {
    await getJson('/api/reviewer/logout', { method: 'POST' });
    showLogin('You are signed out.');
  } catch (error) {
    loginMessage.textContent = error.message;
  }
});

collectorButton.addEventListener('click', async () => {
  collectorButton.disabled = true;
  collectorStatus.textContent = 'Checking the live calendar feed…';
  try {
    const result = await getJson('/api/collector/run', { method: 'POST' });
    const totals = result.totals;
    const failures = result.sources.filter((source) => source.error);
    collectorStatus.textContent =
      `Found ${totals.found}; added ${totals.new}; duplicates ${totals.duplicates}; filtered ${totals.filtered}.` +
      (failures.length
        ? ` Source errors: ${failures.map((source) => `${source.source_name}: ${source.error}`).join(' | ')}`
        : '');
    await load();
  } catch (error) {
    if (error.status === 401) {
      showLogin('Your reviewer session expired. Sign in again.');
    } else {
      collectorStatus.textContent = error.message;
    }
  } finally {
    collectorButton.disabled = false;
  }
});

reviewSearch.addEventListener('input', renderQueue);
reviewCategory.addEventListener('change', renderQueue);

mapLocationEvent.addEventListener('change', showSelectedMapEvent);
saveApprovedCommunity.addEventListener('click', async () => {
  const selectedId = mapLocationEvent.value;
  if (!selectedId) return;
  saveApprovedCommunity.disabled = true;
  approvedEventCommunity.disabled = true;
  approvedCommunityStatus.textContent = 'Saving community assignment…';
  try {
    const result = await getJson(`/api/events/${selectedId}/community`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        community_slug: approvedEventCommunity.value || null,
      }),
    });
    const selected = approvedMapEvents.find(
      (event) => String(event.id) === selectedId,
    );
    if (selected) {
      selected.community_slug = result.event.community?.slug || null;
      selected.community_name = result.event.community?.name || null;
    }
    const option = [...mapLocationEvent.options].find((item) => item.value === selectedId);
    if (option) {
      const event = approvedMapEvents.find((item) => String(item.id) === selectedId);
      const titleAndDate = `${event.title} · ${formatEventDate(event.start_time)}`;
      option.textContent = `${titleAndDate}${event.community_name ? ` · ${event.community_name}` : ''}`;
    }
    approvedCommunityStatus.textContent =
      `Community saved: ${result.event.community?.name || 'Not assigned'}.`;
  } catch (error) {
    if (error.status === 401) {
      showLogin('Your reviewer session expired. Sign in again.');
    } else {
      approvedCommunityStatus.textContent = `Could not save community: ${error.message}`;
    }
  } finally {
    saveApprovedCommunity.disabled = false;
    approvedEventCommunity.disabled = false;
  }
});
mapLatitude.addEventListener('input', () => {
  mapLocationConfirm.checked = false;
});
mapLongitude.addEventListener('input', () => {
  mapLocationConfirm.checked = false;
});

mapLocationForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const selectedId = mapLocationEvent.value;
  if (!selectedId) return;
  if (!mapLocationConfirm.checked) {
    mapLocationStatus.textContent = 'Confirm that you checked the exact event location before saving.';
    return;
  }

  const button = mapLocationForm.querySelector('button[type="submit"]');
  button.disabled = true;
  mapLocationStatus.textContent = 'Saving verified map pin…';
  try {
    await getJson(`/api/reviewer/map-events/${selectedId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        latitude: Number(mapLatitude.value),
        longitude: Number(mapLongitude.value),
        verified: true,
      }),
    });
    await loadMapCoordinates();
    mapLocationEvent.value = selectedId;
    showSelectedMapEvent();
    mapLocationStatus.textContent = 'Verified map pin saved.';
  } catch (error) {
    mapLocationStatus.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

removeMapLocation.addEventListener('click', async () => {
  const selectedId = mapLocationEvent.value;
  if (!selectedId) return;
  removeMapLocation.disabled = true;
  try {
    await getJson(`/api/reviewer/map-events/${selectedId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ latitude: null, longitude: null }),
    });
    await loadMapCoordinates();
    mapLocationEvent.value = selectedId;
    showSelectedMapEvent();
    mapLocationStatus.textContent = 'Map pin removed.';
  } catch (error) {
    mapLocationStatus.textContent = error.message;
  } finally {
    removeMapLocation.disabled = false;
  }
});

queue.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-event-id]');
  if (!button) return;

  button.disabled = true;
  try {
    await getJson(`/api/events/${button.dataset.eventId}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: button.dataset.status }),
    });
    await load();
  } catch (error) {
    if (error.status === 401) {
      showLogin('Your reviewer session expired. Sign in again.');
    } else {
      collectorStatus.textContent = error.message;
      button.disabled = false;
    }
  }
});

queue.addEventListener('change', async (event) => {
  const select = event.target.closest('select[data-event-id]');
  if (!select) return;

  const previousSlug = pendingEvents.find(
    (pendingEvent) => String(pendingEvent.id) === select.dataset.eventId,
  )?.community?.slug ?? '';
  select.disabled = true;
  try {
    const result = await getJson(
      `/api/events/${select.dataset.eventId}/community`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ community_slug: select.value || null }),
      },
    );
    const index = pendingEvents.findIndex(
      (pendingEvent) => pendingEvent.id === result.event.id,
    );
    if (index >= 0) pendingEvents[index] = result.event;
    collectorStatus.textContent =
      `Community saved: ${result.event.community?.name || 'Not assigned'}.`;
  } catch (error) {
    select.value = previousSlug;
    if (error.status === 401) {
      showLogin('Your reviewer session expired. Sign in again.');
    } else {
      collectorStatus.textContent = error.message;
    }
  } finally {
    select.disabled = false;
  }
});

organizerApplications.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-organizer-id]');
  if (!button) return;
  button.disabled = true;
  try {
    await getJson(`/api/reviewer/organizers/${button.dataset.organizerId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: button.dataset.organizerStatus }),
    });
    await load();
  } catch (error) {
    organizerApplications.textContent = error.message;
    button.disabled = false;
  }
});

organizerChangeRequests.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-change-request-id]');
  if (!button) return;
  button.disabled = true;
  const card = button.closest('[data-request-id]');
  const notes = card.querySelector('.organizer-review-note').value;
  try {
    await getJson(`/api/reviewer/organizer-requests/${button.dataset.changeRequestId}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: button.dataset.reviewStatus, notes }),
    });
    await load();
  } catch (error) {
    organizerChangeRequests.textContent = error.message;
    button.disabled = false;
  }
});

getJson('/api/reviewer/session')
  .then((state) => {
    if (state.authenticated) showReviewPanel();
    else showLogin();
  })
  .catch((error) => showLogin(error.message));
