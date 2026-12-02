// Public calendar page. Shows APPROVED events only.
// Default view is a mobile-first Day-Grouped Agenda with Month & Week grid options.

const ALLOWED_VIEWS = ['agenda', 'month', 'week'];
const ALLOWED_CATEGORIES = ['Arts', 'Community', 'Family', 'Sports', 'Other'];

const searchBox = document.getElementById('search');
const townBox = document.getElementById('town');
const ALLOWED_TOWNS = Array.from(townBox.options).map(o => o.value).filter(Boolean);
const statusEl = document.getElementById('calendar-status');
const agendaEl = document.getElementById('agenda-view');
const emptyBannerEl = document.getElementById('calendar-empty-banner');
const calendarEl = document.getElementById('calendar');
const icsLink = document.getElementById('ics-subscribe-link');
const viewButtons = Array.from(document.querySelectorAll('.view-btn'));
const categoryButtons = Array.from(document.querySelectorAll('.cat-chip'));

function parseInitialState() {
  const params = new URLSearchParams(window.location.search);
  const rawView = (params.get('view') || '').toLowerCase();
  const normalizedView = rawView === 'list' ? 'agenda' : rawView;
  const rawTown = params.get('town') || '';
  const rawCategory = params.get('category') || '';
  return {
    q: params.get('q') || '',
    town: ALLOWED_TOWNS.find(t => t.toLowerCase() === rawTown.toLowerCase()) || '',
    category: ALLOWED_CATEGORIES.find(c => c.toLowerCase() === rawCategory.toLowerCase()) || '',
    view: ALLOWED_VIEWS.includes(normalizedView) ? normalizedView : 'agenda',
  };
}

const state = parseInitialState();
let viewTouched = new URLSearchParams(window.location.search).has('view');
let calendar = null;
let agendaRequestId = 0;

function syncControlsFromState() {
  searchBox.value = state.q;
  townBox.value = state.town;
  for (const btn of viewButtons) {
    btn.setAttribute('aria-pressed', String(btn.dataset.view === state.view));
  }
  for (const chip of categoryButtons) {
    chip.setAttribute('aria-pressed', String(chip.dataset.category === state.category));
  }
}

function syncUrl() {
  const params = new URLSearchParams();
  const q = state.q.trim();
  if (q) params.set('q', q);
  if (state.town) params.set('town', state.town);
  if (state.category) params.set('category', state.category);
  if (viewTouched || state.view !== 'agenda') params.set('view', state.view);

  const query = params.toString();
  const nextUrl = query ? `${window.location.pathname}?${query}` : window.location.pathname;
  window.history.replaceState(null, '', nextUrl);
}

function updateIcsLink() {
  const params = new URLSearchParams();
  if (state.town) params.set('town', state.town);
  if (state.category) params.set('category', state.category);
  const query = params.toString();
  icsLink.href = query ? `/events.ics?${query}` : '/events.ics';

  const parts = [];
  if (state.category) parts.push(state.category);
  if (state.town) parts.push(state.town);
  icsLink.setAttribute(
    'aria-label',
    parts.length ? `Subscribe to ${parts.join(' in ')} iCalendar feed (.ics)` : 'Subscribe to all events iCalendar feed (.ics)',
  );
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const CATEGORY_PATHS = {
  Arts: [
    { tag: 'path', d: 'M12 2.5v7.5a2 2 0 1 1-1.5-1.94V4.5l-5 1v5.5a2 2 0 1 1-1.5-1.94V4l8-1.5Z' },
  ],
  Community: [
    { tag: 'circle', cx: '5.5', cy: '5.5', r: '2' },
    { tag: 'circle', cx: '11', cy: '6', r: '1.75' },
    { tag: 'path', d: 'M2 13.5c.3-2.2 1.8-3.5 3.5-3.5s3.2 1.3 3.5 3.5M9.5 13.5c.2-1.6 1.2-2.7 2.5-2.7 1.2 0 2.1.9 2.4 2.7' },
  ],
  Family: [
    { tag: 'path', d: 'M2.5 7.5 8 2.5l5.5 5M4 6.5v6.5h8V6.5' },
  ],
  Sports: [
    { tag: 'path', d: 'M5 2.5h6v3.5a3 3 0 0 1-6 0V2.5ZM3 3.5h2v2a2 2 0 0 1-2-2ZM13 3.5h-2v2a2 2 0 0 0 2-2ZM8 9v3.5M5.5 13.5h5' },
  ],
  Other: [
    { tag: 'path', d: 'M2.5 8.5V3.5a1 1 0 0 1 1-1h5l5 5-5 5-6-4Z' },
    { tag: 'circle', cx: '5.75', cy: '5.75', r: '0.75', fill: 'currentColor' },
  ],
};

function createIconSvg(paths) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  for (const spec of paths) {
    const el = document.createElementNS(SVG_NS, spec.tag);
    for (const [key, val] of Object.entries(spec)) {
      if (key !== 'tag') el.setAttribute(key, val);
    }
    svg.appendChild(el);
  }
  return svg;
}

function createDateTile(dateInput) {
  const parts = window.CalendarDates.getDateTileParts(dateInput);
  const tile = document.createElement('div');
  tile.className = 'date-tile';
  tile.setAttribute('aria-hidden', 'true');

  const monthEl = document.createElement('span');
  monthEl.className = 'date-tile-month';
  monthEl.textContent = parts.month;
  tile.appendChild(monthEl);

  const dayEl = document.createElement('span');
  dayEl.className = 'date-tile-day';
  dayEl.textContent = parts.day;
  tile.appendChild(dayEl);

  const weekdayEl = document.createElement('span');
  weekdayEl.className = 'date-tile-weekday';
  weekdayEl.textContent = parts.weekday;
  tile.appendChild(weekdayEl);

  return tile;
}

function formatPlaceLabel(event) {
  const province = event.province_code || 'SK';
  if (event.attendance_mode === 'online') {
    const loc = (event.location || '').trim();
    if (loc && !/^online\b/i.test(loc)) return `Online — ${loc}`;
    return 'Online';
  }

  let base = '';
  const loc = (event.location || '').trim();
  const muni = (event.municipality || '').trim();

  if (loc && muni) {
    if (loc.toLowerCase().includes(muni.toLowerCase())) {
      base = /,\s*[A-Z]{2}$/.test(loc) ? loc : `${loc}, ${province}`;
    } else {
      base = `${loc} · ${muni}, ${province}`;
    }
  } else if (muni) {
    base = `${muni}, ${province}`;
  } else if (loc) {
    base = loc;
  }

  if (event.attendance_mode === 'mixed') {
    return base ? `${base} (Hybrid)` : 'Hybrid (In-person + Online)';
  }
  return base;
}

function describeActiveFilters() {
  const parts = [];
  parts.push(state.category ? `${state.category} events` : 'events');
  if (state.town) parts.push(`in ${state.town}`);
  if (state.q.trim()) parts.push(`matching "${state.q.trim()}"`);
  return parts.join(' ');
}

function resetCategoryFilter() {
  state.category = '';
  syncControlsFromState();
  syncUrl();
  updateIcsLink();
  refreshActiveView();
}

function clearFilters() {
  state.q = '';
  state.town = '';
  state.category = '';
  syncControlsFromState();
  syncUrl();
  updateIcsLink();
  refreshActiveView();
}

function clearCalendarEmptyBanner() {
  if (!emptyBannerEl) return;
  emptyBannerEl.hidden = true;
  emptyBannerEl.replaceChildren();
}

function renderCalendarEmptyBanner(rangeLabel) {
  if (!emptyBannerEl) return;
  emptyBannerEl.replaceChildren();

  const hasFilters = Boolean(state.q.trim() || state.town || state.category);
  const filterDesc = describeActiveFilters();

  const textEl = document.createElement('p');
  textEl.className = 'empty-filter-banner-text';
  textEl.textContent = hasFilters
    ? `No ${filterDesc} in ${rangeLabel}.`
    : `No events scheduled in ${rangeLabel}.`;
  emptyBannerEl.appendChild(textEl);

  const actions = document.createElement('div');
  actions.className = 'empty-filter-banner-actions';

  if (state.category) {
    const resetCatBtn = document.createElement('button');
    resetCatBtn.id = 'banner-reset-category-btn';
    resetCatBtn.type = 'button';
    resetCatBtn.className = 'btn-primary';
    resetCatBtn.textContent = 'All Categories';
    resetCatBtn.addEventListener('click', resetCategoryFilter);
    actions.appendChild(resetCatBtn);
  }

  if (state.town || state.q.trim()) {
    const clearBtn = document.createElement('button');
    clearBtn.id = 'banner-clear-filters-btn';
    clearBtn.type = 'button';
    clearBtn.className = 'btn-secondary';
    clearBtn.textContent = 'Clear all filters';
    clearBtn.addEventListener('click', clearFilters);
    actions.appendChild(clearBtn);
  }

  const agendaBtn = document.createElement('button');
  agendaBtn.id = 'banner-switch-agenda-btn';
  agendaBtn.type = 'button';
  agendaBtn.className = 'btn-secondary';
  agendaBtn.textContent = 'View Agenda (All Dates)';
  agendaBtn.addEventListener('click', () => setView('agenda'));
  actions.appendChild(agendaBtn);

  if (!hasFilters) {
    const submitLink = document.createElement('a');
    submitLink.className = 'btn-primary';
    submitLink.href = '/submit.html';
    submitLink.textContent = 'Submit an event';
    actions.appendChild(submitLink);
  }

  emptyBannerEl.appendChild(actions);
  emptyBannerEl.hidden = false;
}

function renderAgenda(events) {
  clearCalendarEmptyBanner();
  agendaEl.replaceChildren();

  if (!events.length) {
    const hasFilters = Boolean(state.q.trim() || state.town || state.category);
    const empty = document.createElement('div');
    empty.className = 'card empty-state';

    const heading = document.createElement('h2');
    const msg = document.createElement('p');
    const actions = document.createElement('div');
    actions.className = 'empty-state-actions';

    if (hasFilters) {
      const filterDesc = describeActiveFilters();
      statusEl.textContent = `No ${filterDesc} in the upcoming Agenda.`;
      if (state.category) {
        heading.textContent = `No ${state.category} events found`;
        msg.textContent = `There are currently 0 ${filterDesc} in the upcoming Agenda. Reset back to All Categories to browse other events, or submit one.`;
      } else {
        heading.textContent = 'No matching events found';
        msg.textContent = `There are currently 0 ${filterDesc} in the upcoming Agenda. Try adjusting your search keywords or town filter, or submit a community event.`;
      }
      empty.appendChild(heading);
      empty.appendChild(msg);

      if (state.category) {
        const resetCatBtn = document.createElement('button');
        resetCatBtn.id = 'reset-category-btn';
        resetCatBtn.type = 'button';
        resetCatBtn.className = 'btn-primary';
        resetCatBtn.textContent = 'All Categories';
        resetCatBtn.addEventListener('click', resetCategoryFilter);
        actions.appendChild(resetCatBtn);
      }

      if (state.town || state.q.trim() || !state.category) {
        const resetBtn = document.createElement('button');
        resetBtn.id = 'clear-filters-btn';
        resetBtn.type = 'button';
        resetBtn.className = 'btn-secondary';
        resetBtn.textContent = state.category ? 'Clear all filters' : 'Clear filters';
        resetBtn.addEventListener('click', clearFilters);
        actions.appendChild(resetBtn);
      }

      const submitLink = document.createElement('a');
      submitLink.className = 'btn-secondary';
      submitLink.href = '/submit.html';
      submitLink.textContent = 'Submit an event';
      actions.appendChild(submitLink);
    } else {
      statusEl.textContent = 'No upcoming community events published yet.';
      heading.textContent = 'No upcoming events published yet';
      msg.textContent = 'Community submissions and verified regional municipal feeds across Estevan, Weyburn, Bienfait, Macoun, and Ocean Man First Nation appear here once approved.';
      empty.appendChild(heading);
      empty.appendChild(msg);

      const submitLink = document.createElement('a');
      submitLink.className = 'btn-primary';
      submitLink.href = '/submit.html';
      submitLink.textContent = 'Submit a community event';
      actions.appendChild(submitLink);
    }

    empty.appendChild(actions);
    agendaEl.appendChild(empty);
    return;
  }

  statusEl.textContent = `Showing ${events.length} ${events.length === 1 ? 'event' : 'events'}`;

  const groups = new Map();
  const occCounts = new Map();

  for (const event of events) {
    const occStart = event.occurrence_start || event.start_time;
    const dateKey = window.CalendarDates.getReginaDateKey(occStart);
    if (!groups.has(dateKey)) groups.set(dateKey, []);
    const occIndex = occCounts.get(event.id) || 0;
    occCounts.set(event.id, occIndex + 1);
    groups.get(dateKey).push({ event, occIndex, occStart, occEnd: event.occurrence_end || event.end_time });
  }

  for (const [dateKey, items] of groups.entries()) {
    const daySection = document.createElement('section');
    daySection.className = 'agenda-day';
    const headingId = `day-heading-${dateKey}`;
    daySection.setAttribute('aria-labelledby', headingId);

    const heading = document.createElement('h2');
    heading.id = headingId;
    heading.className = 'agenda-day-heading';
    heading.textContent = window.CalendarDates.formatFullDate(dateKey);
    daySection.appendChild(heading);

    const list = document.createElement('ul');
    list.className = 'agenda-list';

    for (const { event, occIndex, occStart, occEnd } of items) {
      const li = document.createElement('li');
      li.className = 'agenda-item';

      const category = ALLOWED_CATEGORIES.includes(event.category) ? event.category : 'Other';
      const catSlug = category.toLowerCase();

      const cardId = `event-card-${event.id}-${occIndex}`;
      const titleId = `event-title-${event.id}-${occIndex}`;

      const card = document.createElement('article');
      card.id = cardId;
      card.className = `card event-card cat-accent-${catSlug}`;
      card.setAttribute('aria-labelledby', titleId);

      const layout = document.createElement('div');
      layout.className = 'event-card-layout';
      layout.appendChild(createDateTile(occStart));

      const cardBody = document.createElement('div');
      cardBody.className = 'event-card-body';

      const dateTimeEl = document.createElement('p');
      dateTimeEl.className = 'event-datetime';
      dateTimeEl.appendChild(createIconSvg([
        { tag: 'circle', cx: '8', cy: '8', r: '6' },
        { tag: 'path', d: 'M8 4.5v3.5l2.5 1.5' },
      ]));
      const timeEl = document.createElement('time');
      timeEl.setAttribute('datetime', occStart);
      timeEl.textContent = window.CalendarDates.formatDateTimeRange(occStart, occEnd);
      dateTimeEl.appendChild(timeEl);
      cardBody.appendChild(dateTimeEl);

      const titleEl = document.createElement('h3');
      titleEl.id = titleId;
      titleEl.className = `event-title${event.event_status === 'cancelled' ? ' is-cancelled' : ''}`;
      const link = document.createElement('a');
      link.href = `/event.html?id=${event.id}`;
      link.textContent = event.title;
      titleEl.appendChild(link);
      cardBody.appendChild(titleEl);

      const badgeRow = document.createElement('div');
      badgeRow.className = 'badge-row';

      const catBadge = document.createElement('span');
      catBadge.className = `cat-badge cat-${catSlug}`;
      catBadge.appendChild(createIconSvg(CATEGORY_PATHS[category] || CATEGORY_PATHS.Other));
      const catText = document.createElement('span');
      catText.textContent = category;
      catBadge.appendChild(catText);
      badgeRow.appendChild(catBadge);

      const placeLabel = formatPlaceLabel(event);
      if (placeLabel) {
        const placePill = document.createElement('span');
        placePill.className = 'place-pill';
        placePill.appendChild(createIconSvg([
          { tag: 'path', d: 'M8 14s4.5-4 4.5-7.5a4.5 4.5 0 1 0-9 0C3.5 10 8 14 8 14Z' },
          { tag: 'circle', cx: '8', cy: '6.5', r: '1.5' },
        ]));
        const placeText = document.createElement('span');
        placeText.textContent = placeLabel;
        placePill.appendChild(placeText);
        badgeRow.appendChild(placePill);
      }

      if (event.event_status && event.event_status !== 'scheduled') {
        const statusBadge = document.createElement('span');
        statusBadge.className = `status-badge status-${event.event_status}`;
        statusBadge.textContent = event.event_status.charAt(0).toUpperCase() + event.event_status.slice(1);
        badgeRow.appendChild(statusBadge);
      }

      if (event.rrule) {
        const recBadge = document.createElement('span');
        recBadge.className = 'recurrence-badge';
        recBadge.appendChild(createIconSvg([
          { tag: 'path', d: 'M12.5 5A5 5 0 0 0 4 4.5M3.5 2v3h3M3.5 11A5 5 0 0 0 12 11.5M12.5 14v-3h-3' },
        ]));
        const recText = document.createElement('span');
        recText.textContent = event.recurrence_summary || 'Recurring';
        recBadge.appendChild(recText);
        badgeRow.appendChild(recBadge);
      }

      cardBody.appendChild(badgeRow);

      if (event.description) {
        const summary = document.createElement('p');
        summary.className = 'event-summary';
        summary.textContent = event.description.length > 160
          ? `${event.description.slice(0, 157).trimEnd()}...`
          : event.description;
        cardBody.appendChild(summary);
      }

      layout.appendChild(cardBody);
      card.appendChild(layout);
      li.appendChild(card);
      list.appendChild(li);
    }

    daySection.appendChild(list);
    agendaEl.appendChild(daySection);
  }
}

async function fetchAgenda() {
  const reqId = ++agendaRequestId;
  statusEl.textContent = 'Loading events...';

  const params = new URLSearchParams({
    status: 'approved',
    expand: 'true',
    q: state.q.trim(),
    town: state.town,
    category: state.category,
  });

  try {
    const res = await fetch(`/api/events?${params}`, { cache: 'no-cache' });
    if (!res.ok) throw new Error('Could not load events');
    const events = await res.json();
    if (reqId !== agendaRequestId || state.view !== 'agenda') return;
    renderAgenda(events);
  } catch {
    if (reqId !== agendaRequestId) return;
    agendaEl.replaceChildren();
    statusEl.textContent = 'Events could not load. Check your connection and refresh.';
  }
}

function getFullCalendarViewType() {
  if (state.view === 'month') return 'dayGridMonth';
  return window.innerWidth < 640 ? 'listWeek' : 'timeGridWeek';
}

function ensureCalendar() {
  if (calendar) return calendar;

  calendar = new FullCalendar.Calendar(calendarEl, {
    initialView: getFullCalendarViewType(),
    height: 'auto',
    headerToolbar: { left: 'prev,next today', center: 'title', right: '' },
    eventDisplay: 'block',
    dayMaxEvents: 3,
    eventTimeFormat: { hour: 'numeric', minute: '2-digit', meridiem: 'short' },

    events: async (info, success, failure) => {
      try {
        const params = new URLSearchParams({
          status: 'approved',
          expand: 'true',
          from: info.startStr,
          to: info.endStr,
          q: state.q.trim(),
          town: state.town,
          category: state.category,
        });
        const res = await fetch(`/api/events?${params}`, { cache: 'no-cache' });
        if (!res.ok) throw new Error('Could not load events');
        const events = await res.json();
        const rangeLabel = calendar?.view?.title || (state.view === 'month' ? 'this month' : 'this week');
        const hasFilters = Boolean(state.q.trim() || state.town || state.category);
        const filterDesc = describeActiveFilters();

        if (!events.length) {
          statusEl.textContent = hasFilters
            ? `No ${filterDesc} in ${rangeLabel}.`
            : `No events scheduled in ${rangeLabel}.`;
          renderCalendarEmptyBanner(rangeLabel);
        } else {
          clearCalendarEmptyBanner();
          statusEl.textContent = `Showing ${events.length} ${events.length === 1 ? 'event' : 'events'}${hasFilters ? ` matching ${filterDesc}` : ''} in ${rangeLabel}`;
        }

        success(events.map((e, idx) => {
          const catSlug = (ALLOWED_CATEGORIES.includes(e.category) ? e.category : 'Other').toLowerCase();
          const classes = [`cat-${catSlug}`];
          if (e.event_status === 'cancelled') classes.push('fc-event-cancelled');
          return {
            id: `${e.id}-${idx}`,
            title: e.event_status === 'cancelled' ? `[Cancelled] ${e.title}` : e.title,
            start: e.occurrence_start || e.start_time,
            end: e.occurrence_end || e.end_time,
            classNames: classes,
            extendedProps: { eventId: e.id },
          };
        }));
      } catch (err) {
        statusEl.textContent = 'Events could not load. Check your connection and refresh.';
        failure(err);
      }
    },

    eventClick: (info) => {
      info.jsEvent.preventDefault();
      window.location = `/event.html?id=${info.event.extendedProps.eventId}`;
    },
  });

  calendar.render();
  return calendar;
}

function refreshActiveView() {
  if (state.view === 'agenda') {
    agendaEl.hidden = false;
    calendarEl.hidden = true;
    fetchAgenda();
    return;
  }

  agendaEl.hidden = true;
  calendarEl.hidden = false;
  const fc = ensureCalendar();
  const targetType = getFullCalendarViewType();
  if (fc.view.type !== targetType) fc.changeView(targetType);
  fc.updateSize();
  fc.refetchEvents();
}

function setView(nextView) {
  if (!ALLOWED_VIEWS.includes(nextView)) return;
  state.view = nextView;
  viewTouched = true;
  syncControlsFromState();
  syncUrl();
  refreshActiveView();
}

let searchTimer;
searchBox.addEventListener('input', () => {
  state.q = searchBox.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    syncUrl();
    refreshActiveView();
  }, 200);
});

townBox.addEventListener('change', () => {
  state.town = townBox.value;
  syncUrl();
  updateIcsLink();
  refreshActiveView();
});

for (const chip of categoryButtons) {
  chip.addEventListener('click', () => {
    state.category = chip.dataset.category || '';
    syncControlsFromState();
    syncUrl();
    updateIcsLink();
    refreshActiveView();
  });
}

for (const btn of viewButtons) {
  btn.addEventListener('click', () => {
    setView(btn.dataset.view);
  });
}

window.addEventListener('resize', () => {
  if (state.view === 'week' && calendar) {
    const wanted = getFullCalendarViewType();
    if (calendar.view.type !== wanted) calendar.changeView(wanted);
  }
});

syncControlsFromState();
syncUrl();
updateIcsLink();
refreshActiveView();
