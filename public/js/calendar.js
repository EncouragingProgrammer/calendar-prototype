// Discover page: approved events, date/community filters, calendar, and verified map.

const searchBox = document.getElementById('search');
const categoryBox = document.getElementById('category');
const communityBox = document.getElementById('community');
const practicalTagBox = document.getElementById('practical-tag');
const feedIcsLink = document.getElementById('feed-ics-link');
const fromDateBox = document.getElementById('from-date');
const toDateBox = document.getElementById('to-date');
const clearFiltersButton = document.getElementById('clear-filters');
const feedStatus = document.getElementById('feed-status');
const calendarStatus = document.getElementById('calendar-status');
const mapStatus = document.getElementById('map-status');
const feedContainer = document.getElementById('upcoming-events');
const feedView = document.getElementById('feed-view');
const calendarView = document.getElementById('calendar-view');
const mapView = document.getElementById('map-view');
const mapContainer = document.getElementById('event-map');
const mapEmpty = document.getElementById('map-empty');
const mappedEventsList = document.getElementById('mapped-events');
let activeView = 'feed';
let leafletMap;
let markerLayer;
let searchTimer;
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

async function getJson(url) {
  const response = await fetch(url);
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

async function loadCategories() {
  let categories;
  try {
    categories = await getJson('/api/categories');
  } catch (error) {
    if (!error.message.includes('(404)')) throw error;
    const events = await getJson('/api/events?status=approved');
    categories = [...new Set(
      events.map((event) => String(event.category ?? '').trim()).filter(Boolean),
    )].sort((left, right) => left.localeCompare(right));
  }

  const selected = categoryBox.value;
  categoryBox.replaceChildren(new Option('All categories', ''));
  categories.forEach((category) => categoryBox.add(new Option(category, category)));
  if (categories.includes(selected)) categoryBox.value = selected;
}

async function loadCommunities() {
  const communities = await getJson('/api/communities');
  const selected = communityBox.value;
  communityBox.replaceChildren(new Option('All communities', ''));
  communities.forEach((community) => {
    communityBox.add(new Option(community.name, community.slug));
  });
  if (communities.some((community) => community.slug === selected)) {
    communityBox.value = selected;
  }
}

function reginaDateString(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Regina',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addDays(dateString, days) {
  const value = new Date(`${dateString}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return [
    value.getUTCFullYear(),
    String(value.getUTCMonth() + 1).padStart(2, '0'),
    String(value.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

function weekendRange() {
  const today = reginaDateString();
  const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
  const daysUntilFriday = weekday === 0 ? -2 : weekday === 6 ? -1 : 5 - weekday;
  const friday = addDays(today, daysUntilFriday);
  return [friday, addDays(friday, 2)];
}

function dateRangeError() {
  return fromDateBox.value && toDateBox.value && fromDateBox.value > toDateBox.value
    ? 'The start date must be on or before the end date.'
    : '';
}

function eventParams() {
  const params = new URLSearchParams({ status: 'approved' });
  if (searchBox.value.trim()) params.set('q', searchBox.value.trim());
  if (categoryBox.value) params.set('category', categoryBox.value);
  if (communityBox.value) params.set('community', communityBox.value);
  if (practicalTagBox.value) params.set('tag', practicalTagBox.value);
  if (fromDateBox.value) params.set('from', fromDateBox.value);
  if (toDateBox.value) params.set('to', toDateBox.value);
  return params;
}

function safeHttpUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function formatEventDate(value, includeTime = true) {
  if (!value) return 'Date to be confirmed';
  const dateValue = value.includes('T') ? value : `${value}T12:00:00`;
  const date = new Date(dateValue);
  if (Number.isNaN(date.valueOf())) return value;
  return new Intl.DateTimeFormat(undefined, {
    timeZone: 'America/Regina',
    dateStyle: 'medium',
    ...(includeTime && value.includes('T') ? { timeStyle: 'short' } : {}),
  }).format(date);
}

function dateBadge(value) {
  const dateValue = value.includes('T') ? value : `${value}T12:00:00`;
  const date = new Date(dateValue);
  if (Number.isNaN(date.valueOf())) return { month: 'EVENT', day: '?' };
  const month = new Intl.DateTimeFormat('en', {
    timeZone: 'America/Regina',
    month: 'short',
  }).format(date).toUpperCase();
  const day = new Intl.DateTimeFormat('en', {
    timeZone: 'America/Regina',
    day: 'numeric',
  }).format(date);
  return { month, day };
}

function renderFeed(events) {
  if (!events.length) {
    feedContainer.innerHTML = `
      <div class="empty-state">
        <p class="eyebrow">Nothing on the calendar yet</p>
        <h3>No events match those filters.</h3>
        <p>Try another date or community, or share an event for local review.</p>
        <a class="button-link" href="/organizer.html">Share an event</a>
      </div>
    `;
    return;
  }

  feedContainer.innerHTML = events.map((event) => {
    const badge = dateBadge(event.start_time);
    const community = event.community?.name || 'Community not specified';
    const detailUrl = `/event.html?id=${encodeURIComponent(event.id)}`;
    const description = String(event.description || '').trim();
    const sourceName = event.source_name || 'Local community source';
    const sourceUrl = safeHttpUrl(event.source_url);
    const practicalTags = getPracticalTags(event)
      .map((tag) => `<span class="event-tag event-tag-practical">${esc(practicalTagLabels[tag])}</span>`)
      .join('');
    const sourceAttribution = sourceUrl
      ? `Source: <a href="${esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">${esc(sourceName)}</a>`
      : `Submitted by verified organizer: ${esc(sourceName)}`;
    return `
      <article class="event-card">
        <div class="event-date-badge" aria-label="${esc(formatEventDate(event.start_time, false))}">
          <span>${esc(badge.month)}</span>
          <strong>${esc(badge.day)}</strong>
        </div>
        <div class="event-card-content">
          <div class="event-card-tags">
            <span class="event-tag event-tag-reviewed">Reviewer approved</span>
            <span class="event-tag">${esc(community)}</span>
            <span class="event-tag event-tag-category">${esc(event.category || 'Community')}</span>
            ${practicalTags}
            ${event.event_state === 'cancelled' ? '<span class="event-tag event-tag-cancelled">Cancelled</span>' : ''}
          </div>
          <h3><a href="${detailUrl}">${esc(event.title)}</a></h3>
          <p class="event-card-time">${esc(formatEventDate(event.start_time))}</p>
          <p class="event-card-location">${esc(event.location || 'Location to be announced')}</p>
          <p class="event-card-source">${sourceAttribution}</p>
          ${description ? `<p class="event-card-description">${esc(description)}</p>` : ''}
          <a class="event-card-link" href="${detailUrl}">Event details <span aria-hidden="true">→</span></a>
          <a class="event-card-link" href="/events/${encodeURIComponent(event.id)}.ics" download>${event.recurrence_frequency ? 'Add series to calendar' : 'Add to calendar (.ics)'}</a>
        </div>
      </article>
    `;
  }).join('');
}

async function loadUpcomingEvents() {
  const rangeError = dateRangeError();
  if (rangeError) {
    feedStatus.textContent = rangeError;
    renderFeed([]);
    return;
  }

  feedStatus.textContent = 'Finding local events…';
  try {
    const events = await getJson(`/api/events?${eventParams()}`);
    events.sort((left, right) => left.start_time.localeCompare(right.start_time));
    renderFeed(events);
    feedStatus.textContent = events.length === 1
      ? '1 approved event found.'
      : `${events.length} approved events found.`;
  } catch (error) {
    feedStatus.textContent = `Could not load events: ${error.message}`;
    renderFeed([]);
  }
}

function makePopup(event) {
  const popup = document.createElement('div');
  const link = document.createElement('a');
  link.href = `/event.html?id=${encodeURIComponent(event.id)}`;
  link.textContent = event.title;
  const date = document.createElement('p');
  date.textContent = formatEventDate(event.start_time);
  const location = document.createElement('p');
  location.textContent = event.location || event.community?.name || 'Location not listed';
  popup.append(link, date, location);
  return popup;
}

function renderMappedEventLinks(events) {
  mappedEventsList.replaceChildren();
  events.forEach((event) => {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = `/event.html?id=${encodeURIComponent(event.id)}`;
    link.textContent = `${event.title} — ${formatEventDate(event.start_time)}`;
    item.append(link);
    mappedEventsList.append(item);
  });
}

async function loadMapEvents() {
  const rangeError = dateRangeError();
  if (rangeError) {
    mapStatus.textContent = rangeError;
    mapContainer.hidden = true;
    mapEmpty.hidden = false;
    mappedEventsList.replaceChildren();
    return;
  }

  mapStatus.textContent = 'Loading verified event locations…';
  try {
    const events = await getJson(`/api/events?${eventParams()}`);
    const mapped = events.filter((event) =>
      event.event_state !== 'cancelled'
      && event.coordinates_verified === true
      && event.latitude !== null
      && event.longitude !== null
      && Number.isFinite(Number(event.latitude))
      && Number.isFinite(Number(event.longitude)),
    );
    renderMappedEventLinks(mapped);

    if (!mapped.length) {
      mapContainer.hidden = true;
      mapEmpty.hidden = false;
      mapStatus.textContent = 'No verified event locations match these filters.';
      return;
    }

    if (!window.L) {
      mapContainer.hidden = true;
      mapEmpty.hidden = false;
      mapStatus.textContent = 'The map library did not load. The verified event list is still available below.';
      return;
    }

    mapEmpty.hidden = true;
    mapContainer.hidden = false;
    if (!leafletMap) {
      leafletMap = L.map(mapContainer, {
        scrollWheelZoom: false,
        keyboard: true,
      });
      markerLayer = L.featureGroup().addTo(leafletMap);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors',
      }).addTo(leafletMap);
    }

    markerLayer.clearLayers();
    mapped.forEach((event) => {
      const marker = L.marker([Number(event.latitude), Number(event.longitude)], {
        title: event.title,
        alt: `Verified location for ${event.title}`,
        keyboard: true,
      });
      marker.bindPopup(makePopup(event));
      markerLayer.addLayer(marker);
    });

    leafletMap.invalidateSize();
    if (mapped.length === 1) {
      leafletMap.setView(
        [Number(mapped[0].latitude), Number(mapped[0].longitude)],
        13,
      );
    } else {
      leafletMap.fitBounds(markerLayer.getBounds().pad(0.15), { maxZoom: 13 });
    }
    mapStatus.textContent = `${mapped.length} approved event${mapped.length === 1 ? '' : 's'} with verified locations.`;
  } catch (error) {
    mapContainer.hidden = true;
    mapEmpty.hidden = false;
    mapStatus.textContent = `Could not load map locations: ${error.message}`;
  }
}

function refreshFilteredContent(jumpToSelectedDate = false) {
  feedIcsLink.href = `/events.ics?${eventParams()}`;
  const rangeError = dateRangeError();
  if (rangeError) {
    feedStatus.textContent = rangeError;
    calendarStatus.textContent = rangeError;
    if (activeView === 'map') mapStatus.textContent = rangeError;
    calendar.refetchEvents();
    void loadUpcomingEvents();
    if (activeView === 'map') void loadMapEvents();
    return;
  }

  let calendarWillFetch = false;
  const targetDate = fromDateBox.value || toDateBox.value;
  if (jumpToSelectedDate && targetDate) {
    const target = new Date(`${targetDate}T12:00:00`);
    if (target < calendar.view.activeStart || target >= calendar.view.activeEnd) {
      calendar.gotoDate(target);
      calendarWillFetch = true;
    }
  }
  if (!calendarWillFetch) calendar.refetchEvents();
  void loadUpcomingEvents();
  if (activeView === 'map') void loadMapEvents();
}

function setDatePreset(preset, refresh = true) {
  const today = reginaDateString();
  if (preset === 'today') {
    fromDateBox.value = today;
    toDateBox.value = today;
  } else if (preset === 'weekend') {
    [fromDateBox.value, toDateBox.value] = weekendRange();
  } else {
    fromDateBox.value = today;
    toDateBox.value = '';
  }

  document.querySelectorAll('[data-date-preset]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.datePreset === preset));
  });
  if (refresh) refreshFilteredContent(true);
}

function showView(viewName) {
  activeView = viewName;
  feedView.hidden = viewName !== 'feed';
  calendarView.hidden = viewName !== 'calendar';
  mapView.hidden = viewName !== 'map';
  document.querySelectorAll('[data-event-view]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.eventView === viewName));
  });

  if (viewName === 'calendar') {
    requestAnimationFrame(() => calendar.updateSize());
  } else if (viewName === 'map') {
    requestAnimationFrame(() => {
      if (leafletMap) leafletMap.invalidateSize();
      void loadMapEvents();
    });
  }
}

const isNarrow = () => window.innerWidth < 700;
const calendar = new FullCalendar.Calendar(document.getElementById('calendar'), {
  initialView: isNarrow() ? 'listMonth' : 'dayGridMonth',
  height: 'auto',
  headerToolbar: {
    left: 'prev,next today',
    center: 'title',
    right: 'dayGridMonth,timeGridWeek,listMonth',
  },
  eventDisplay: 'block',
  dayMaxEvents: 3,
  eventTimeFormat: { hour: 'numeric', minute: '2-digit', meridiem: 'short' },
  events: async (_info, success, failure) => {
    if (dateRangeError()) {
      calendarStatus.textContent = dateRangeError();
      success([]);
      return;
    }
    try {
      const events = await getJson(`/api/events?${eventParams()}`);
      calendarStatus.textContent = '';
      success(events.map((event) => ({
        id: event.occurrence_id || String(event.id),
        title: event.event_state === 'cancelled' ? `CANCELLED: ${event.title}` : event.title,
        start: event.start_time,
        end: event.end_time,
        classNames: [
          `cat-${(event.category || 'other').toLowerCase()}`,
          ...(event.event_state === 'cancelled' ? ['event-cancelled'] : []),
        ],
        extendedProps: { eventId: event.id },
      })));
    } catch (error) {
      calendarStatus.textContent = error.message;
      failure(error);
    }
  },
  eventClick: (info) => {
    info.jsEvent.preventDefault();
    window.location = `/event.html?id=${encodeURIComponent(info.event.extendedProps.eventId)}`;
  },
});

setDatePreset('upcoming', false);
calendar.render();

let wasNarrow = isNarrow();
window.addEventListener('resize', () => {
  const narrow = isNarrow();
  if (narrow === wasNarrow) return;
  wasNarrow = narrow;
  if (narrow && calendar.view.type !== 'listMonth') {
    calendar.changeView('listMonth');
  } else if (!narrow && calendar.view.type === 'listMonth') {
    calendar.changeView('dayGridMonth');
  }
});

document.querySelectorAll('[data-date-preset]').forEach((button) => {
  button.addEventListener('click', () => setDatePreset(button.dataset.datePreset));
});
document.querySelectorAll('[data-event-view]').forEach((button) => {
  button.addEventListener('click', () => showView(button.dataset.eventView));
});

searchBox.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => refreshFilteredContent(), 200);
});
categoryBox.addEventListener('change', () => refreshFilteredContent());
communityBox.addEventListener('change', () => refreshFilteredContent());
practicalTagBox.addEventListener('change', () => refreshFilteredContent());

function updateCustomDateRange() {
  document.querySelectorAll('[data-date-preset]').forEach((button) => {
    button.setAttribute('aria-pressed', 'false');
  });
  refreshFilteredContent(true);
}

fromDateBox.addEventListener('change', updateCustomDateRange);
toDateBox.addEventListener('change', updateCustomDateRange);
clearFiltersButton.addEventListener('click', () => {
  searchBox.value = '';
  categoryBox.value = '';
  communityBox.value = '';
  practicalTagBox.value = '';
  setDatePreset('upcoming', false);
  refreshFilteredContent(true);
  searchBox.focus();
});

Promise.all([loadCategories(), loadCommunities()])
  .then(() => refreshFilteredContent())
  .catch((error) => {
    feedStatus.textContent = `Could not load filter options: ${error.message}`;
    void loadUpcomingEvents();
  });
