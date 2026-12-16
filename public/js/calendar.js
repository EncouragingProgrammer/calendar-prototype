// Public calendar page. Shows APPROVED events only.
// Default view is a mobile-first Day-Grouped Agenda with Month & Week grid options.

const ALLOWED_VIEWS = ['agenda', 'month', 'week'];
const ALLOWED_CATEGORIES = ['Arts', 'Community', 'Family', 'Sports'];
const ALLOWED_EVENT_STATUSES = ['Cancelled', 'Postponed', 'Rescheduled'];
const ALLOWED_RANGES = ['today', 'weekend', 'month', 'next30'];
const KNOWN_QUERY_KEYS = new Set(['q', 'town', 'category', 'status', 'view', 'date', 'range']);
const RETURN_URL_STORAGE_KEY = 'sesk_calendar_return_url';
const EVENT_LIST_STORAGE_KEY = 'sesk_calendar_event_list';

const searchBox = document.getElementById('search');
const townBox = document.getElementById('town');
const BASE_TOWNS = Array.from(townBox.options).map(o => o.value).filter(Boolean);
const statusEl = document.getElementById('calendar-status');
const agendaEl = document.getElementById('agenda-view');
const emptyBannerEl = document.getElementById('calendar-empty-banner');
const calendarEl = document.getElementById('calendar');
const dayDetailEl = document.getElementById('calendar-day-detail');
const icsLink = document.getElementById('ics-subscribe-link');
const viewButtons = Array.from(document.querySelectorAll('.view-btn'));
const rangeButtons = Array.from(document.querySelectorAll('.range-preset-btn'));
const jumpMonthEl = document.getElementById('jump-month');
const jumpYearEl = document.getElementById('jump-year');
const categoryChipsEl = document.getElementById('category-chips');
const activeFilterBarEl = document.getElementById('active-filter-bar');
const controlsBarEl = document.querySelector('.controls-bar');
const categoryButtons = Array.from(document.querySelectorAll('.cat-chip'));

const MONTH_LABELS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function isValidDateKey(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function formatDateParts(year, month1Based, day) {
  return `${String(year).padStart(4, '0')}-${String(month1Based).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function formatLocalDateObject(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  return formatDateParts(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

function getTodayReginaKey() {
  return window.CalendarDates.getReginaDateKey(new Date());
}

function addDaysToDateKey(dateKey, days) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  return formatDateParts(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function getMonthBounds(year, month1Based) {
  const start = formatDateParts(year, month1Based, 1);
  const lastDay = new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
  const end = formatDateParts(year, month1Based, lastDay);
  return { start, end };
}

function formatMonthYearLabel(dateKey) {
  if (!isValidDateKey(dateKey)) return '';
  const [y, m] = dateKey.split('-').map(Number);
  return `${MONTH_LABELS[m - 1] || ''} ${y}`.trim();
}

function getRangeWindow(rangeKey) {
  const today = getTodayReginaKey();
  if (rangeKey === 'today') {
    return { start: today, end: today, label: 'Today', anchorDate: today };
  }
  if (rangeKey === 'weekend') {
    const [y, m, d] = today.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay();
    if (dow === 6) {
      return { start: today, end: addDaysToDateKey(today, 1), label: 'This Weekend', anchorDate: today };
    }
    if (dow === 0) {
      return { start: today, end: today, label: 'This Weekend', anchorDate: today };
    }
    const fri = addDaysToDateKey(today, 5 - dow);
    const sun = addDaysToDateKey(today, 7 - dow);
    return { start: fri, end: sun, label: 'This Weekend', anchorDate: fri };
  }
  if (rangeKey === 'month') {
    const [y, m] = today.split('-').map(Number);
    const bounds = getMonthBounds(y, m);
    return { ...bounds, label: 'This Month', anchorDate: bounds.start };
  }
  if (rangeKey === 'next30') {
    return { start: today, end: addDaysToDateKey(today, 30), label: 'Next 30 Days', anchorDate: today };
  }
  return null;
}

function parseInitialState() {
  const params = new URLSearchParams(window.location.search);
  const rawView = (params.get('view') || '').toLowerCase();
  const normalizedView = rawView === 'list' ? 'agenda' : rawView;
  const rawTown = params.get('town') || '';
  const rawCategory = params.get('category') || '';
  const rawStatus = params.get('status') || '';
  const rawDate = params.get('date') || '';
  const rawRange = (params.get('range') || '').toLowerCase();
  let rawQ = params.get('q') || '';
  if (!rawQ) {
    for (const [key, val] of params.entries()) {
      if (val === '' && !KNOWN_QUERY_KEYS.has(key.toLowerCase())) {
        rawQ = key;
        break;
      }
    }
  }
  return {
    q: rawQ,
    town: BASE_TOWNS.find(t => t.toLowerCase() === rawTown.toLowerCase()) || '',
    category: ALLOWED_CATEGORIES.find(c => c.toLowerCase() === rawCategory.toLowerCase()) || '',
    eventStatus: ALLOWED_EVENT_STATUSES.find(s => s.toLowerCase() === rawStatus.toLowerCase()) || '',
    date: isValidDateKey(rawDate) ? rawDate : '',
    range: ALLOWED_RANGES.includes(rawRange) ? rawRange : '',
    view: ALLOWED_VIEWS.includes(normalizedView) ? normalizedView : 'agenda',
  };
}

const state = parseInitialState();
let viewTouched = new URLSearchParams(window.location.search).has('view');
let agendaMonthFiltered = Boolean(state.date) && state.view === 'agenda';
let calendar = null;
let agendaRequestId = 0;
let lastCalendarEvents = [];

function normalizeEventCategory(event) {
  return ALLOWED_CATEGORIES.includes(event?.category) ? event.category : 'Community';
}

function matchesTown(event, town) {
  const target = String(town || '').trim();
  if (!target) return true;
  if (target.toLowerCase() === 'online') {
    return (
      event.attendance_mode === 'online'
      || event.attendance_mode === 'mixed'
      || String(event.municipality || '').trim().toLowerCase() === 'online'
    );
  }
  return String(event.municipality || '').trim().toLowerCase() === target.toLowerCase();
}

function matchesCategory(event, category) {
  if (!category) return true;
  return normalizeEventCategory(event) === category;
}

function matchesEventStatus(event, eventStatus) {
  if (!eventStatus) return true;
  return String(event?.event_status || 'scheduled').toLowerCase() === eventStatus.toLowerCase();
}

function matchesDateWindow(event) {
  const occStart = event.occurrence_start || event.start_time;
  const occDate = window.CalendarDates.getReginaDateKey(occStart);
  if (state.range) {
    if (state.view !== 'agenda' && state.range === 'month') return true;
    const win = getRangeWindow(state.range);
    if (win) return occDate >= win.start && occDate <= win.end;
  }
  if (state.view === 'agenda' && agendaMonthFiltered && state.date) {
    return occDate.slice(0, 7) === state.date.slice(0, 7);
  }
  return true;
}

function populateJumpYears(extraYear = null) {
  if (!jumpYearEl) return;
  const currentYear = Number(getTodayReginaKey().slice(0, 4));
  const years = new Set();
  for (let y = currentYear - 1; y <= currentYear + 5; y++) {
    years.add(y);
  }
  if (extraYear && Number.isFinite(Number(extraYear))) {
    years.add(Number(extraYear));
  }
  const sortedYears = [...years].sort((a, b) => a - b);
  const frag = document.createDocumentFragment();
  for (const year of sortedYears) {
    const opt = document.createElement('option');
    opt.value = String(year);
    opt.textContent = String(year);
    frag.appendChild(opt);
  }
  jumpYearEl.replaceChildren(frag);
}

function syncMonthYearControls() {
  if (!jumpMonthEl || !jumpYearEl) return;
  const anchor = isValidDateKey(state.date) ? state.date : getTodayReginaKey();
  const [yearStr, monthStr] = anchor.split('-');
  populateJumpYears(Number(yearStr));
  jumpMonthEl.value = monthStr;
  jumpYearEl.value = yearStr;
}

function getCurrentReturnPath() {
  return `${window.location.pathname}${window.location.search}`;
}

function persistCalendarContext(orderedEvents = null) {
  try {
    sessionStorage.setItem(RETURN_URL_STORAGE_KEY, getCurrentReturnPath());
    if (Array.isArray(orderedEvents)) {
      const seenIds = new Set();
      const compactList = [];
      for (const item of orderedEvents) {
        if (!item?.id || seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        compactList.push({ id: item.id, title: item.title || '' });
      }
      sessionStorage.setItem(EVENT_LIST_STORAGE_KEY, JSON.stringify(compactList));
    }
  } catch {
    // Ignore storage quota or private-browsing errors cleanly.
  }
}

function buildEventDetailHref(eventId) {
  const returnPath = getCurrentReturnPath();
  return `/event.html?id=${encodeURIComponent(eventId)}&return=${encodeURIComponent(returnPath)}`;
}

function getVenueFilterQuery(event) {
  const loc = String(event?.location || '').trim().replace(/,\s*[A-Z]{2}$/, '').trim();
  if (loc) return loc;
  const muni = String(event?.municipality || '').trim();
  if (muni) return muni;
  if (event?.attendance_mode === 'online') return 'Online';
  return '';
}

function resolveEventImageUrl(event) {
  for (const candidate of [event?.photo_url, event?.image_url, event?.image]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (/^https?:\/\//i.test(trimmed) || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) {
      return trimmed;
    }
  }
  return '';
}

function formatCardExcerpt(description, maxLen = 175) {
  const cleaned = String(description || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  const slice = cleaned.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  const cutoff = lastSpace >= maxLen - 35 ? lastSpace : maxLen;
  return `${cleaned.slice(0, cutoff).trimEnd()}…`;
}

function createEventSummaryElement(excerpt, detailHref) {
  const summary = document.createElement('p');
  summary.className = 'event-summary';
  const summaryLink = document.createElement('a');
  summaryLink.className = 'event-summary-link';
  summaryLink.href = detailHref;
  summaryLink.textContent = excerpt;
  summary.appendChild(summaryLink);
  return summary;
}

function scrollToFilteredResults() {
  const target = controlsBarEl || activeFilterBarEl || categoryChipsEl || agendaEl;
  if (target && typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  if (statusEl && typeof statusEl.focus === 'function') {
    if (!statusEl.hasAttribute('tabindex')) statusEl.setAttribute('tabindex', '-1');
    statusEl.focus({ preventScroll: true });
  }
}

function renderActiveFilterBar() {
  if (!activeFilterBarEl) return;
  activeFilterBarEl.replaceChildren();
  const qTrimmed = state.q.trim();
  const showDateChip = state.view === 'agenda' && agendaMonthFiltered && Boolean(state.date) && !state.range;
  const hasAnyFilter = Boolean(
    qTrimmed || state.town || state.category || state.eventStatus || state.range || showDateChip,
  );
  if (!hasAnyFilter) {
    activeFilterBarEl.hidden = true;
    return;
  }

  const label = document.createElement('span');
  label.className = 'active-filter-label';
  label.textContent = 'Active filters:';
  activeFilterBarEl.appendChild(label);

  if (qTrimmed) {
    const searchClearBtn = document.createElement('button');
    searchClearBtn.id = 'clear-search-filter-btn';
    searchClearBtn.type = 'button';
    searchClearBtn.className = 'active-filter-clear filter-search';
    searchClearBtn.setAttribute('aria-label', `Clear search filter "${qTrimmed}"`);
    searchClearBtn.textContent = `Search: "${qTrimmed}" ×`;
    searchClearBtn.addEventListener('click', () => {
      clearTimeout(searchTimer);
      state.q = '';
      syncControlsFromState();
      syncUrl();
      refreshActiveView();
    });
    activeFilterBarEl.appendChild(searchClearBtn);
  }

  if (state.town) {
    const townClearBtn = document.createElement('button');
    townClearBtn.id = 'clear-town-filter-btn';
    townClearBtn.type = 'button';
    townClearBtn.className = 'active-filter-clear filter-town';
    townClearBtn.setAttribute('aria-label', `Clear ${state.town} town filter`);
    townClearBtn.textContent = `Town: ${state.town} ×`;
    townClearBtn.addEventListener('click', () => {
      state.town = '';
      syncControlsFromState();
      syncUrl();
      updateIcsLink();
      refreshActiveView();
    });
    activeFilterBarEl.appendChild(townClearBtn);
  }

  if (state.category) {
    const catClearBtn = document.createElement('button');
    catClearBtn.id = 'clear-category-filter-btn';
    catClearBtn.type = 'button';
    catClearBtn.className = `active-filter-clear filter-category cat-${state.category.toLowerCase()}`;
    catClearBtn.setAttribute('aria-label', `Clear ${state.category} category filter`);
    catClearBtn.textContent = `Category: ${state.category} ×`;
    catClearBtn.addEventListener('click', resetCategoryFilter);
    activeFilterBarEl.appendChild(catClearBtn);
  }

  if (state.range) {
    const win = getRangeWindow(state.range);
    const rangeClearBtn = document.createElement('button');
    rangeClearBtn.id = 'clear-range-filter-btn';
    rangeClearBtn.type = 'button';
    rangeClearBtn.className = 'active-filter-clear filter-range';
    rangeClearBtn.setAttribute('aria-label', `Clear ${win?.label || state.range} range filter`);
    rangeClearBtn.textContent = `Range: ${win?.label || state.range} ×`;
    rangeClearBtn.addEventListener('click', () => {
      state.range = '';
      syncControlsFromState();
      syncUrl();
      refreshActiveView();
    });
    activeFilterBarEl.appendChild(rangeClearBtn);
  }

  if (showDateChip) {
    const monthLabel = formatMonthYearLabel(state.date);
    const dateClearBtn = document.createElement('button');
    dateClearBtn.id = 'clear-date-filter-btn';
    dateClearBtn.type = 'button';
    dateClearBtn.className = 'active-filter-clear filter-date';
    dateClearBtn.setAttribute('aria-label', `Clear ${monthLabel} month filter`);
    dateClearBtn.textContent = `Month: ${monthLabel} ×`;
    dateClearBtn.addEventListener('click', () => {
      state.date = '';
      agendaMonthFiltered = false;
      syncControlsFromState();
      syncUrl();
      refreshActiveView();
    });
    activeFilterBarEl.appendChild(dateClearBtn);
  }

  if (state.eventStatus) {
    const statusClearBtn = document.createElement('button');
    statusClearBtn.id = 'clear-status-filter-btn';
    statusClearBtn.type = 'button';
    statusClearBtn.className = `active-filter-clear status-${state.eventStatus.toLowerCase()}`;
    statusClearBtn.setAttribute('aria-label', `Clear ${state.eventStatus} status filter`);
    statusClearBtn.textContent = `Status: ${state.eventStatus} ×`;
    statusClearBtn.addEventListener('click', () => {
      state.eventStatus = '';
      syncControlsFromState();
      syncUrl();
      refreshActiveView();
    });
    activeFilterBarEl.appendChild(statusClearBtn);
  }

  const clearAllBtn = document.createElement('button');
  clearAllBtn.id = 'active-filter-clear-all-btn';
  clearAllBtn.type = 'button';
  clearAllBtn.className = 'active-filter-clear-all';
  clearAllBtn.textContent = 'Clear filters';
  clearAllBtn.addEventListener('click', clearFilters);
  activeFilterBarEl.appendChild(clearAllBtn);

  activeFilterBarEl.hidden = false;
}

function updateFacetControls(baseEvents) {
  const statusScoped = baseEvents.filter(e => matchesEventStatus(e, state.eventStatus) && matchesDateWindow(e));
  // 1. Live town counts scoped to active search + category + status filter
  const townDataset = statusScoped.filter(e => matchesCategory(e, state.category));
  const townCounts = new Map(BASE_TOWNS.map(t => [t, 0]));
  const lowerLookup = new Map(BASE_TOWNS.map(t => [t.toLowerCase(), t]));

  for (const ev of townDataset) {
    if (matchesTown(ev, 'Online') && townCounts.has('Online')) {
      townCounts.set('Online', townCounts.get('Online') + 1);
    }
    const rawMuni = String(ev.municipality || '').trim();
    if (!rawMuni) continue;
    const key = rawMuni.toLowerCase();
    if (key === 'online') continue;
    const canonical = lowerLookup.get(key) || rawMuni;
    if (!lowerLookup.has(key)) lowerLookup.set(key, canonical);
    townCounts.set(canonical, (townCounts.get(canonical) || 0) + 1);
  }

  const sortedTowns = [...townCounts.entries()].sort((a, b) =>
    (b[1] - a[1]) || a[0].localeCompare(b[0], 'en', { sensitivity: 'base' }),
  );

  const selectedTownLower = state.town.toLowerCase();
  const townFragment = document.createDocumentFragment();
  const allTownsOpt = document.createElement('option');
  allTownsOpt.value = '';
  allTownsOpt.textContent = `All Towns (${townDataset.length})`;
  townFragment.appendChild(allTownsOpt);

  let matchedTownValue = '';
  for (const [name, count] of sortedTowns) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = `${name} (${count})`;
    if (selectedTownLower && name.toLowerCase() === selectedTownLower) {
      matchedTownValue = name;
    }
    townFragment.appendChild(opt);
  }
  townBox.replaceChildren(townFragment);
  townBox.value = matchedTownValue;

  // 2. Live category counts scoped to active search + town + status filter
  const catDataset = statusScoped.filter(e => matchesTown(e, state.town));
  const catCounts = new Map(ALLOWED_CATEGORIES.map(c => [c, 0]));
  for (const ev of catDataset) {
    const cat = normalizeEventCategory(ev);
    catCounts.set(cat, (catCounts.get(cat) || 0) + 1);
  }

  const allChip = categoryButtons.find(btn => (btn.dataset.category || '') === '');
  if (allChip) {
    const allCountEl = allChip.querySelector('[data-cat-count]');
    if (allCountEl) allCountEl.textContent = String(catDataset.length);
  }

  const specificChips = categoryButtons
    .filter(btn => Boolean(btn.dataset.category))
    .sort((btnA, btnB) => {
      const catA = btnA.dataset.category;
      const catB = btnB.dataset.category;
      const diff = (catCounts.get(catB) || 0) - (catCounts.get(catA) || 0);
      return diff || catA.localeCompare(catB, 'en', { sensitivity: 'base' });
    });

  for (const chip of specificChips) {
    const cat = chip.dataset.category;
    const countEl = chip.querySelector('[data-cat-count]');
    if (countEl) countEl.textContent = String(catCounts.get(cat) || 0);
  }

  if (categoryChipsEl) {
    if (allChip) categoryChipsEl.appendChild(allChip);
    for (const chip of specificChips) {
      categoryChipsEl.appendChild(chip);
    }
  }
}

function syncControlsFromState() {
  searchBox.value = state.q;
  townBox.value = state.town;
  for (const btn of viewButtons) {
    btn.setAttribute('aria-pressed', String(btn.dataset.view === state.view));
  }
  for (const chip of categoryButtons) {
    chip.setAttribute('aria-pressed', String(chip.dataset.category === state.category));
  }
  for (const btn of rangeButtons) {
    btn.setAttribute('aria-pressed', String(btn.dataset.range === state.range));
  }
  syncMonthYearControls();
  renderActiveFilterBar();
}

function syncUrl() {
  const params = new URLSearchParams();
  const q = state.q.trim();
  if (q) params.set('q', q);
  if (state.town) params.set('town', state.town);
  if (state.category) params.set('category', state.category);
  if (state.eventStatus) params.set('status', state.eventStatus);
  if (state.range) params.set('range', state.range);
  if (state.date) params.set('date', state.date);
  if (viewTouched || state.view !== 'agenda') params.set('view', state.view);

  const query = params.toString();
  const nextUrl = query ? `${window.location.pathname}?${query}` : window.location.pathname;
  window.history.replaceState(null, '', nextUrl);
  persistCalendarContext();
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
  const prefix = [state.eventStatus, state.category].filter(Boolean).join(' ');
  parts.push(prefix ? `${prefix} events` : 'events');
  if (state.town) parts.push(`in ${state.town}`);
  if (state.q.trim()) parts.push(`matching "${state.q.trim()}"`);
  if (state.range) {
    const win = getRangeWindow(state.range);
    if (win) parts.push(`for ${win.label}`);
  } else if (state.view === 'agenda' && agendaMonthFiltered && state.date) {
    parts.push(`in ${formatMonthYearLabel(state.date)}`);
  }
  return parts.join(' ');
}

function applyCategoryFilter(category) {
  state.category = ALLOWED_CATEGORIES.includes(category) ? category : '';
  syncControlsFromState();
  syncUrl();
  updateIcsLink();
  refreshActiveView();
  scrollToFilteredResults();
}

function applyVenueFilter(venueQuery) {
  clearTimeout(searchTimer);
  state.q = String(venueQuery || '').trim();
  syncControlsFromState();
  syncUrl();
  refreshActiveView();
  scrollToFilteredResults();
}

function applyStatusFilter(statusLabel) {
  const matched = ALLOWED_EVENT_STATUSES.find(s => s.toLowerCase() === String(statusLabel || '').toLowerCase());
  state.eventStatus = matched || '';
  syncControlsFromState();
  syncUrl();
  refreshActiveView();
  scrollToFilteredResults();
}

function resetCategoryFilter() {
  state.category = '';
  syncControlsFromState();
  syncUrl();
  updateIcsLink();
  refreshActiveView();
}

function clearFilters() {
  clearTimeout(searchTimer);
  state.q = '';
  state.town = '';
  state.category = '';
  state.eventStatus = '';
  state.range = '';
  agendaMonthFiltered = false;
  if (state.view === 'agenda') state.date = '';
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

  const hasFilters = Boolean(
    state.q.trim() || state.town || state.category || state.eventStatus || state.range,
  );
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

  if (state.town || state.q.trim() || state.eventStatus || state.range) {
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

function buildInteractiveBadgeRow(event, { includeRecurrence = true } = {}) {
  const category = normalizeEventCategory(event);
  const catSlug = category.toLowerCase();

  const badgeRow = document.createElement('div');
  badgeRow.className = 'badge-row';

  const catBadge = document.createElement('button');
  catBadge.type = 'button';
  catBadge.className = `cat-badge cat-${catSlug} pill-interactive`;
  catBadge.dataset.filterCategory = category;
  catBadge.setAttribute('aria-label', `Filter by ${category} category`);
  catBadge.appendChild(createIconSvg(CATEGORY_PATHS[category] || CATEGORY_PATHS.Community));
  const catText = document.createElement('span');
  catText.textContent = category;
  catBadge.appendChild(catText);
  catBadge.addEventListener('click', (clickEvent) => {
    clickEvent.stopPropagation();
    applyCategoryFilter(category);
  });
  badgeRow.appendChild(catBadge);

  const placeLabel = formatPlaceLabel(event);
  const venueQuery = getVenueFilterQuery(event);
  if (placeLabel) {
    if (venueQuery) {
      const placePill = document.createElement('button');
      placePill.type = 'button';
      placePill.className = 'place-pill pill-interactive';
      placePill.dataset.filterVenue = venueQuery;
      placePill.setAttribute('aria-label', `Filter events at ${venueQuery}`);
      placePill.appendChild(createIconSvg([
        { tag: 'path', d: 'M8 14s4.5-4 4.5-7.5a4.5 4.5 0 1 0-9 0C3.5 10 8 14 8 14Z' },
        { tag: 'circle', cx: '8', cy: '6.5', r: '1.5' },
      ]));
      const placeText = document.createElement('span');
      placeText.textContent = placeLabel;
      placePill.appendChild(placeText);
      placePill.addEventListener('click', (clickEvent) => {
        clickEvent.stopPropagation();
        applyVenueFilter(venueQuery);
      });
      badgeRow.appendChild(placePill);
    } else {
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
  }

  const mapUrl = window.CalendarMaps?.buildMapUrl ? window.CalendarMaps.buildMapUrl(event) : '';
  if (mapUrl) {
    const mapLink = document.createElement('a');
    mapLink.className = 'event-map-link map-pill-link';
    mapLink.href = mapUrl;
    mapLink.target = '_blank';
    mapLink.rel = 'noopener noreferrer';
    mapLink.setAttribute('aria-label', `Open ${placeLabel || 'location'} in Google Maps`);
    mapLink.textContent = 'Map ↗';
    mapLink.addEventListener('click', (clickEvent) => {
      clickEvent.stopPropagation();
    });
    badgeRow.appendChild(mapLink);
  }

  if (event.event_status && event.event_status !== 'scheduled') {
    const statusLabel = event.event_status.charAt(0).toUpperCase() + event.event_status.slice(1);
    const statusBadge = document.createElement('button');
    statusBadge.type = 'button';
    statusBadge.className = `status-badge status-${event.event_status} pill-interactive`;
    statusBadge.dataset.filterStatus = statusLabel;
    statusBadge.setAttribute('aria-label', `Filter by ${statusLabel} events`);
    statusBadge.textContent = statusLabel;
    statusBadge.addEventListener('click', (clickEvent) => {
      clickEvent.stopPropagation();
      applyStatusFilter(statusLabel);
    });
    badgeRow.appendChild(statusBadge);
  }

  if (includeRecurrence && event.rrule) {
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

  return badgeRow;
}

function renderAgenda(events) {
  clearCalendarEmptyBanner();
  agendaEl.replaceChildren();

  if (!events.length) {
    const hasFilters = Boolean(
      state.q.trim() || state.town || state.category || state.eventStatus || state.range || (state.view === 'agenda' && agendaMonthFiltered && state.date),
    );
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
        msg.textContent = `There are currently 0 ${filterDesc} in the upcoming Agenda. Try adjusting your search keywords or filters, or submit a community event.`;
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

      if (state.town || state.q.trim() || state.eventStatus || state.range || state.date || !state.category) {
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

  const hasActiveFilters = Boolean(
    state.q.trim() || state.town || state.category || state.eventStatus || state.range || (state.view === 'agenda' && agendaMonthFiltered && state.date),
  );
  statusEl.textContent = hasActiveFilters
    ? `Showing ${events.length} ${events.length === 1 ? 'event' : 'events'} matching ${describeActiveFilters()}`
    : `Showing ${events.length} ${events.length === 1 ? 'event' : 'events'}`;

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

      const category = normalizeEventCategory(event);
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

      const cardMain = document.createElement('div');
      cardMain.className = 'event-card-main';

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
      cardMain.appendChild(dateTimeEl);

      const titleEl = document.createElement('h3');
      titleEl.id = titleId;
      titleEl.className = `event-title${event.event_status === 'cancelled' ? ' is-cancelled' : ''}`;
      const detailHref = buildEventDetailHref(event.id);
      const link = document.createElement('a');
      link.href = detailHref;
      link.textContent = event.title;
      titleEl.appendChild(link);
      cardMain.appendChild(titleEl);

      cardMain.appendChild(buildInteractiveBadgeRow(event, { includeRecurrence: true }));
      cardBody.appendChild(cardMain);

      const excerpt = formatCardExcerpt(event.description);
      const imageUrl = resolveEventImageUrl(event);
      if (excerpt || imageUrl) {
        const aside = document.createElement('div');
        aside.className = 'event-card-aside';

        if (excerpt) {
          aside.appendChild(createEventSummaryElement(excerpt, detailHref));
        }

        if (imageUrl) {
          const thumbLink = document.createElement('a');
          thumbLink.className = 'event-card-thumb-link';
          thumbLink.href = detailHref;
          thumbLink.setAttribute('aria-label', `View details and image for ${event.title}`);
          const thumbImg = document.createElement('img');
          thumbImg.className = 'event-card-thumb';
          thumbImg.src = imageUrl;
          thumbImg.alt = '';
          thumbImg.loading = 'lazy';
          thumbImg.decoding = 'async';
          thumbImg.addEventListener('error', () => {
            thumbLink.remove();
            if (!aside.hasChildNodes()) aside.remove();
          });
          thumbLink.appendChild(thumbImg);
          aside.appendChild(thumbLink);
        }

        cardBody.appendChild(aside);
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

function clearDayDetail() {
  if (!dayDetailEl) return;
  dayDetailEl.hidden = true;
  dayDetailEl.replaceChildren();
}

function renderDayDetail(dateKey) {
  if (!dayDetailEl || !dateKey) return;
  dayDetailEl.replaceChildren();

  const dayEvents = lastCalendarEvents.filter(ev => {
    const startVal = ev.occurrence_start || ev.start_time;
    return window.CalendarDates.getReginaDateKey(startVal) === dateKey;
  });

  const header = document.createElement('div');
  header.className = 'calendar-day-detail-header';

  const heading = document.createElement('h2');
  heading.textContent = window.CalendarDates.formatFullDate(dateKey);
  header.appendChild(heading);

  const closeBtn = document.createElement('button');
  closeBtn.id = 'close-day-detail-btn';
  closeBtn.type = 'button';
  closeBtn.className = 'btn-secondary';
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', clearDayDetail);
  header.appendChild(closeBtn);
  dayDetailEl.appendChild(header);

  if (!dayEvents.length) {
    const emptyMsg = document.createElement('p');
    emptyMsg.className = 'meta';
    emptyMsg.textContent = 'No matching events on this date.';
    dayDetailEl.appendChild(emptyMsg);
    dayDetailEl.hidden = false;
    return;
  }

  const list = document.createElement('ul');
  list.className = 'calendar-day-detail-list';

  for (const ev of dayEvents) {
    const li = document.createElement('li');
    li.className = 'calendar-day-detail-item';

    const detailHref = buildEventDetailHref(ev.id);
    const link = document.createElement('a');
    link.className = 'calendar-day-detail-title';
    link.href = detailHref;
    link.textContent = ev.event_status === 'cancelled' ? `[Cancelled] ${ev.title}` : ev.title;
    li.appendChild(link);

    const occStart = ev.occurrence_start || ev.start_time;
    const occEnd = ev.occurrence_end || ev.end_time;
    const timeEl = document.createElement('p');
    timeEl.className = 'meta';
    timeEl.textContent = window.CalendarDates.formatTimeRange(occStart, occEnd);
    li.appendChild(timeEl);

    const excerpt = formatCardExcerpt(ev.description);
    if (excerpt) {
      li.appendChild(createEventSummaryElement(excerpt, detailHref));
    }

    li.appendChild(buildInteractiveBadgeRow(ev, { includeRecurrence: false }));
    list.appendChild(li);
  }

  dayDetailEl.appendChild(list);
  dayDetailEl.hidden = false;
  if (typeof dayDetailEl.scrollIntoView === 'function') {
    dayDetailEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

async function fetchAgenda() {
  const reqId = ++agendaRequestId;
  clearDayDetail();
  statusEl.textContent = 'Loading events...';

  const params = new URLSearchParams({
    status: 'approved',
    expand: 'true',
    q: state.q.trim(),
  });

  try {
    const res = await fetch(`/api/events?${params}`, { cache: 'no-cache' });
    if (!res.ok) throw new Error('Could not load events');
    const allEvents = await res.json();
    if (reqId !== agendaRequestId || state.view !== 'agenda') return;
    updateFacetControls(allEvents);
    const filtered = allEvents.filter(e =>
      matchesTown(e, state.town)
      && matchesCategory(e, state.category)
      && matchesEventStatus(e, state.eventStatus)
      && matchesDateWindow(e),
    );
    persistCalendarContext(filtered);
    renderAgenda(filtered);
  } catch {
    if (reqId !== agendaRequestId) return;
    agendaEl.replaceChildren();
    statusEl.textContent = 'Events could not load. Check your connection and refresh.';
  }
}

function getFullCalendarViewType() {
  if (state.view === 'month') return 'dayGridMonth';
  return window.innerWidth <= 640 ? 'listWeek' : 'timeGridWeek';
}

function ensureCalendar() {
  if (calendar) return calendar;

  calendar = new FullCalendar.Calendar(calendarEl, {
    initialView: getFullCalendarViewType(),
    initialDate: isValidDateKey(state.date) ? state.date : undefined,
    height: 'auto',
    headerToolbar: { left: 'prev,next today', center: 'title', right: '' },
    eventDisplay: 'block',
    dayMaxEvents: window.innerWidth <= 640 ? 2 : 3,
    moreLinkClick: 'popover',
    eventTimeFormat: { hour: 'numeric', minute: '2-digit', meridiem: 'short' },

    datesSet: (info) => {
      if (state.view === 'agenda' || calendarEl.hidden) return;
      const activeDate = formatLocalDateObject(info.view.currentStart);
      if (!activeDate) return;
      state.date = activeDate;
      if (state.range && state.range !== 'month') {
        const win = getRangeWindow(state.range);
        const startStr = formatLocalDateObject(info.start);
        const endInclusive = formatLocalDateObject(new Date(info.end.getTime() - 86400000));
        if (win && (win.end < startStr || win.start > endInclusive)) {
          state.range = '';
        }
      }
      syncControlsFromState();
      syncUrl();
    },

    events: async (info, success, failure) => {
      try {
        const params = new URLSearchParams({
          status: 'approved',
          expand: 'true',
          from: info.startStr,
          to: info.endStr,
          q: state.q.trim(),
        });
        const res = await fetch(`/api/events?${params}`, { cache: 'no-cache' });
        if (!res.ok) throw new Error('Could not load events');
        const allEvents = await res.json();
        updateFacetControls(allEvents);
        const events = allEvents.filter(e =>
          matchesTown(e, state.town)
          && matchesCategory(e, state.category)
          && matchesEventStatus(e, state.eventStatus)
          && matchesDateWindow(e),
        );
        lastCalendarEvents = events;
        persistCalendarContext(events);

        const rangeLabel = calendar?.view?.title || (state.view === 'month' ? 'this month' : 'this week');
        const hasFilters = Boolean(state.q.trim() || state.town || state.category || state.eventStatus || state.range);
        const filterDesc = describeActiveFilters();

        if (!events.length) {
          clearDayDetail();
          statusEl.textContent = hasFilters
            ? `No ${filterDesc} in ${rangeLabel}.`
            : `No events scheduled in ${rangeLabel}.`;
          renderCalendarEmptyBanner(rangeLabel);
        } else {
          clearCalendarEmptyBanner();
          statusEl.textContent = `Showing ${events.length} ${events.length === 1 ? 'event' : 'events'}${hasFilters ? ` matching ${filterDesc}` : ''} in ${rangeLabel}`;
        }

        success(events.map((e, idx) => {
          const catSlug = normalizeEventCategory(e).toLowerCase();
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

    dateClick: (info) => {
      const dateKey = String(info.dateStr || '').slice(0, 10);
      renderDayDetail(dateKey);
    },

    eventClick: (info) => {
      info.jsEvent.preventDefault();
      window.location = buildEventDetailHref(info.event.extendedProps.eventId);
    },
  });

  calendar.render();
  return calendar;
}

function refreshActiveView() {
  if (state.view === 'agenda') {
    agendaEl.hidden = false;
    calendarEl.hidden = true;
    clearDayDetail();
    fetchAgenda();
    return;
  }

  agendaEl.hidden = true;
  calendarEl.hidden = false;
  clearDayDetail();
  const fc = ensureCalendar();
  const targetType = getFullCalendarViewType();
  if (fc.view.type !== targetType) fc.changeView(targetType);
  if (isValidDateKey(state.date)) {
    if (formatLocalDateObject(fc.view.currentStart) !== state.date) {
      fc.gotoDate(state.date);
    }
  } else {
    state.date = formatLocalDateObject(fc.view.currentStart);
    syncControlsFromState();
    syncUrl();
  }
  fc.setOption('dayMaxEvents', window.innerWidth <= 640 ? 2 : 3);
  fc.updateSize();
  fc.refetchEvents();
}

function setView(nextView) {
  if (!ALLOWED_VIEWS.includes(nextView)) return;
  state.view = nextView;
  viewTouched = true;
  if (nextView === 'agenda') {
    agendaMonthFiltered = false;
  }
  syncControlsFromState();
  syncUrl();
  refreshActiveView();
}

function applyRangePreset(rangeKey) {
  if (!ALLOWED_RANGES.includes(rangeKey)) return;
  const nextRange = state.range === rangeKey ? '' : rangeKey;
  state.range = nextRange;
  agendaMonthFiltered = false;
  if (nextRange) {
    const win = getRangeWindow(nextRange);
    if (win && state.view !== 'agenda') {
      state.date = win.anchorDate;
    } else if (state.view === 'agenda') {
      state.date = '';
    }
  }
  syncControlsFromState();
  syncUrl();
  refreshActiveView();
}

function applyMonthYearJump() {
  if (!jumpMonthEl || !jumpYearEl) return;
  const monthVal = jumpMonthEl.value;
  const yearVal = jumpYearEl.value;
  const targetDate = `${yearVal}-${monthVal}-01`;
  if (!isValidDateKey(targetDate)) return;
  state.range = '';
  state.date = targetDate;
  agendaMonthFiltered = state.view === 'agenda';
  syncControlsFromState();
  syncUrl();
  refreshActiveView();
}

let searchTimer;
searchBox.addEventListener('input', () => {
  state.q = searchBox.value;
  renderActiveFilterBar();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    syncUrl();
    refreshActiveView();
  }, 200);
});

townBox.addEventListener('change', () => {
  state.town = townBox.value;
  renderActiveFilterBar();
  syncUrl();
  updateIcsLink();
  refreshActiveView();
});

window.addEventListener('popstate', () => {
  Object.assign(state, parseInitialState());
  viewTouched = new URLSearchParams(window.location.search).has('view');
  agendaMonthFiltered = Boolean(state.date) && state.view === 'agenda';
  syncControlsFromState();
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

for (const btn of rangeButtons) {
  btn.addEventListener('click', () => {
    applyRangePreset(btn.dataset.range);
  });
}

jumpMonthEl?.addEventListener('change', applyMonthYearJump);
jumpYearEl?.addEventListener('change', applyMonthYearJump);

window.addEventListener('resize', () => {
  if (!calendar) return;
  calendar.setOption('dayMaxEvents', window.innerWidth <= 640 ? 2 : 3);
  if (state.view === 'week') {
    const wanted = getFullCalendarViewType();
    if (calendar.view.type !== wanted) calendar.changeView(wanted);
  }
});

syncControlsFromState();
syncUrl();
updateIcsLink();
refreshActiveView();
