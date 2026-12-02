// Event details page. Reads ?id= from the URL and asks the API for that event.

const ALLOWED_CATEGORIES = ['Arts', 'Community', 'Family', 'Sports'];
const RETURN_URL_STORAGE_KEY = 'sesk_calendar_return_url';
const EVENT_LIST_STORAGE_KEY = 'sesk_calendar_event_list';

const SVG_NS = 'http://www.w3.org/2000/svg';
const CATEGORY_ICONS = {
  Arts: '<path d="M12 2.5v7.5a2 2 0 1 1-1.5-1.94V4.5l-5 1v5.5a2 2 0 1 1-1.5-1.94V4l8-1.5Z" />',
  Community: '<circle cx="5.5" cy="5.5" r="2" /><circle cx="11" cy="6" r="1.75" /><path d="M2 13.5c.3-2.2 1.8-3.5 3.5-3.5s3.2 1.3 3.5 3.5M9.5 13.5c.2-1.6 1.2-2.7 2.5-2.7 1.2 0 2.1.9 2.4 2.7" />',
  Family: '<path d="M2.5 7.5 8 2.5l5.5 5M4 6.5v6.5h8V6.5" />',
  Sports: '<path d="M5 2.5h6v3.5a3 3 0 0 1-6 0V2.5ZM3 3.5h2v2a2 2 0 0 1-2-2ZM13 3.5h-2v2a2 2 0 0 0 2-2ZM8 9v3.5M5.5 13.5h5" />',
  Other: '<path d="M2.5 8.5V3.5a1 1 0 0 1 1-1h5l5 5-5 5-6-4Z" /><circle cx="5.75" cy="5.75" r=".75" fill="currentColor" />',
};

const params = new URLSearchParams(window.location.search);
const id = params.get('id');
const box = document.getElementById('event');

function sanitizeReturnPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '';
  return trimmed;
}

function resolveReturnUrl() {
  const fromQuery = sanitizeReturnPath(params.get('return'));
  if (fromQuery) return fromQuery;
  try {
    const fromStorage = sanitizeReturnPath(sessionStorage.getItem(RETURN_URL_STORAGE_KEY));
    if (fromStorage) return fromStorage;
  } catch {
    // Ignore storage access errors cleanly.
  }
  return '/';
}

function formatBackLabel(returnUrl) {
  const idx = returnUrl.indexOf('?');
  const query = idx >= 0 ? new URLSearchParams(returnUrl.slice(idx + 1)) : new URLSearchParams();
  const view = (query.get('view') || '').toLowerCase();
  const hasFilters = Boolean(
    query.get('q') || query.get('town') || query.get('category') || query.get('status') || query.get('range'),
  );
  if (view === 'month') return hasFilters ? 'Back to Month View (Filtered)' : 'Back to Month View';
  if (view === 'week') return hasFilters ? 'Back to Week View (Filtered)' : 'Back to Week View';
  if (hasFilters) return 'Back to Filtered Results';
  return 'Back to Calendar';
}

function applyBackNavigation(returnUrl) {
  const backLink = document.getElementById('back-to-calendar-link');
  const backLabel = document.getElementById('back-to-calendar-label');
  const headerCalendarLink = document.getElementById('nav-calendar-link');
  if (backLink) backLink.href = returnUrl;
  if (backLabel) backLabel.textContent = formatBackLabel(returnUrl);
  if (headerCalendarLink) headerCalendarLink.href = returnUrl;
}

async function populateAdjacentEvents(currentId, returnUrl) {
  const prevLink = document.getElementById('prev-event-link');
  const nextLink = document.getElementById('next-event-link');
  if (!prevLink && !nextLink) return;

  let orderedList = [];
  try {
    const rawList = sessionStorage.getItem(EVENT_LIST_STORAGE_KEY);
    const parsed = rawList ? JSON.parse(rawList) : null;
    if (Array.isArray(parsed)) orderedList = parsed;
  } catch {
    orderedList = [];
  }

  let index = orderedList.findIndex(item => Number(item?.id) === Number(currentId));
  if (index === -1) {
    try {
      const res = await fetch('/api/events?status=approved', { cache: 'no-cache' });
      if (res.ok) {
        const fetched = await res.json();
        const seen = new Set();
        orderedList = [];
        for (const item of fetched) {
          if (!item?.id || seen.has(item.id)) continue;
          seen.add(item.id);
          orderedList.push({ id: item.id, title: item.title || '' });
        }
        index = orderedList.findIndex(item => Number(item.id) === Number(currentId));
      }
    } catch {
      orderedList = [];
    }
  }

  if (index === -1) return;

  const encodedReturn = encodeURIComponent(returnUrl);
  if (prevLink && index > 0) {
    const prev = orderedList[index - 1];
    prevLink.href = `/event.html?id=${encodeURIComponent(prev.id)}&return=${encodedReturn}`;
    prevLink.setAttribute('aria-label', `Previous event: ${prev.title}`);
    prevLink.title = prev.title;
    prevLink.textContent = '← Previous';
    prevLink.hidden = false;
  }
  if (nextLink && index < orderedList.length - 1) {
    const next = orderedList[index + 1];
    nextLink.href = `/event.html?id=${encodeURIComponent(next.id)}&return=${encodedReturn}`;
    nextLink.setAttribute('aria-label', `Next event: ${next.title}`);
    nextLink.title = next.title;
    nextLink.textContent = 'Next →';
    nextLink.hidden = false;
  }
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function iconMarkup(body) {
  return `<svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

function formatPhone(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length === 10) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  return raw;
}

function formatPlace(event) {
  const province = event.province_code || 'SK';
  const loc = (event.location || '').trim();
  const muni = (event.municipality || '').trim();
  const addr = (event.address || '').trim();

  if (event.attendance_mode === 'online') {
    return loc && !/^online\b/i.test(loc) ? `Online — ${loc}` : 'Online (Virtual Event)';
  }

  let primary = loc || (muni ? `${muni}, ${province}` : 'Location TBA');
  if (loc && muni && !loc.toLowerCase().includes(muni.toLowerCase())) {
    primary = `${loc} · ${muni}, ${province}`;
  } else if (loc && !addr && muni && !/,\s*[A-Z]{2}$/.test(loc)) {
    primary = `${loc}, ${province}`;
  }

  if (addr) {
    return `${primary} (${addr})`;
  }
  return primary;
}

function formatPlacePillLabel(event) {
  const province = event.province_code || 'SK';
  if (event.attendance_mode === 'online') {
    const loc = (event.location || '').trim();
    return loc && !/^online\b/i.test(loc) ? `Online — ${loc}` : 'Online';
  }
  const loc = (event.location || '').trim();
  const muni = (event.municipality || '').trim();
  let base = '';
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

function getVenueFilterQuery(event) {
  const loc = String(event?.location || '').trim().replace(/,\s*[A-Z]{2}$/, '').trim();
  if (loc) return loc;
  const muni = String(event?.municipality || '').trim();
  if (muni) return muni;
  if (event?.attendance_mode === 'online') return 'Online';
  return '';
}

function formatAttendanceLabel(mode) {
  if (mode === 'online') return 'Online (Virtual attendance)';
  if (mode === 'mixed') return 'Hybrid (In-person and Online)';
  return 'In-person';
}

function toReginaIso(localIso) {
  if (!localIso) return undefined;
  const trimmed = String(localIso).trim();
  if (/(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) return trimmed;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) return `${trimmed}:00-06:00`;
  return trimmed;
}

function formatExportLocation(event) {
  const province = event.province_code || 'SK';
  const loc = (event.location || '').trim();
  const addr = (event.address || '').trim();
  const muni = (event.municipality || '').trim();
  const hasVirtual = Boolean(event.virtual_url && /^https?:\/\//i.test(event.virtual_url));

  if (event.attendance_mode === 'online') {
    const label = loc && !/^online\b/i.test(loc) ? `Online — ${loc}` : 'Online';
    return hasVirtual ? `${label} (${event.virtual_url})` : label;
  }

  const parts = [];
  if (loc) parts.push(loc);
  if (addr) {
    parts.push(addr);
  } else if (muni) {
    parts.push(`${muni}, ${province}`);
  }
  if (!addr && muni && loc && !loc.toLowerCase().includes(muni.toLowerCase()) && !parts.includes(`${muni}, ${province}`)) {
    parts.push(`${muni}, ${province}`);
  }
  if (event.attendance_mode === 'mixed' && hasVirtual) {
    parts.push(`Online: ${event.virtual_url}`);
  }
  return parts.join(', ');
}

function isLocalUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return true;
  try {
    const { hostname } = new URL(trimmed);
    const host = hostname.toLowerCase();
    return (
      host === 'localhost'
      || host === '0.0.0.0'
      || host === '::1'
      || host === '[::1]'
      || host.startsWith('127.')
      || host.endsWith('.localhost')
    );
  } catch {
    return true;
  }
}

function resolveExportEventUrl(event, pageUrl) {
  for (const candidate of [event?.registration_url, event?.url, event?.source_url]) {
    if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate.trim()) && !isLocalUrl(candidate)) {
      return candidate.trim();
    }
  }
  const metaBase = document.querySelector('meta[name="public-base-url"]')?.getAttribute('content')?.trim() || '';
  if (metaBase && /^https?:\/\//i.test(metaBase) && !isLocalUrl(metaBase) && event?.id) {
    return `${metaBase.replace(/\/+$/, '')}/event.html?id=${event.id}`;
  }
  if (pageUrl && /^https?:\/\//i.test(pageUrl) && !isLocalUrl(pageUrl)) {
    return pageUrl;
  }
  return '';
}

function formatExportDetails(event, pageUrl) {
  const sections = [];
  const desc = (event.description || '').trim();
  if (desc) sections.push(desc);
  if (event.virtual_url && /^https?:\/\//i.test(event.virtual_url)) {
    sections.push(`Online Link: ${event.virtual_url}`);
  }
  const exportUrl = resolveExportEventUrl(event, pageUrl);
  if (exportUrl) {
    sections.push(`Event link: ${exportUrl}`);
  }
  const combined = sections.join('\n\n');
  if (combined.length <= 1500) return combined;
  return `${combined.slice(0, 1497).trimEnd()}...`;
}

function buildGoogleCalendarUrl(event, pageUrl) {
  const url = new URL('https://calendar.google.com/calendar/render');
  url.searchParams.set('action', 'TEMPLATE');
  url.searchParams.set('text', event.title || 'Community Event');
  const dates = window.CalendarDates.formatGoogleCalendarDates(event.start_time, event.end_time);
  if (dates) url.searchParams.set('dates', dates);
  url.searchParams.set('ctz', event.timezone || 'America/Regina');
  const details = formatExportDetails(event, pageUrl);
  if (details) url.searchParams.set('details', details);
  const location = formatExportLocation(event);
  if (location) url.searchParams.set('location', location);
  if (event.rrule) {
    const cleanRule = String(event.rrule).trim().replace(/^RRULE:/i, '');
    if (cleanRule) url.searchParams.set('recur', `RRULE:${cleanRule}`);
  }
  return url.toString();
}

function buildOutlookCalendarUrl(event, pageUrl) {
  const url = new URL('https://outlook.live.com/calendar/0/deeplink/compose');
  const { startDate, endDate } = window.CalendarDates.getExportTimeRange(event.start_time, event.end_time);
  url.searchParams.set('path', '/calendar/action/compose');
  url.searchParams.set('rru', 'addevent');
  url.searchParams.set('subject', event.title || 'Community Event');
  if (startDate) url.searchParams.set('startdt', window.CalendarDates.formatOutlookIsoUtc(startDate));
  if (endDate) url.searchParams.set('enddt', window.CalendarDates.formatOutlookIsoUtc(endDate));
  const body = formatExportDetails(event, pageUrl);
  if (body) url.searchParams.set('body', body);
  const location = formatExportLocation(event);
  if (location) url.searchParams.set('location', location);
  return url.toString();
}

function syncClientJsonLd(e) {
  if (document.querySelector('script[type="application/ld+json"]')) return;

  const statusMap = {
    scheduled: 'https://schema.org/EventScheduled',
    cancelled: 'https://schema.org/EventCancelled',
    postponed: 'https://schema.org/EventPostponed',
    rescheduled: 'https://schema.org/EventRescheduled',
  };
  const modeMap = {
    offline: 'https://schema.org/OfflineEventAttendanceMode',
    online: 'https://schema.org/OnlineEventAttendanceMode',
    mixed: 'https://schema.org/MixedEventAttendanceMode',
  };
  const place = {
    '@type': 'Place',
    name: e.location || e.municipality || 'Southeast Saskatchewan Venue',
    address: {
      '@type': 'PostalAddress',
      ...(e.address ? { streetAddress: e.address } : {}),
      ...(e.municipality ? { addressLocality: e.municipality } : {}),
      addressRegion: e.province_code || 'SK',
      addressCountry: 'CA',
    },
  };
  const hasVirtual = Boolean(e.virtual_url && /^https?:\/\//i.test(e.virtual_url));
  const virtualLoc = {
    '@type': 'VirtualLocation',
    url: hasVirtual ? e.virtual_url : window.location.href,
  };

  let location = place;
  if (e.attendance_mode === 'online') location = virtualLoc;
  else if (e.attendance_mode === 'mixed' || hasVirtual) location = [place, virtualLoc];

  const payload = {
    '@context': 'https://schema.org',
    '@type': 'Event',
    name: e.title,
    startDate: toReginaIso(e.start_time),
    ...(e.end_time ? { endDate: toReginaIso(e.end_time) } : {}),
    eventStatus: statusMap[e.event_status] || statusMap.scheduled,
    eventAttendanceMode: modeMap[e.attendance_mode] || modeMap.offline,
    location,
    ...(e.description ? { description: e.description } : {}),
    url: window.location.href,
  };

  const script = document.createElement('script');
  script.id = 'event-jsonld-client';
  script.type = 'application/ld+json';
  script.textContent = JSON.stringify(payload);
  document.head.appendChild(script);
}

async function load() {
  const returnUrl = resolveReturnUrl();
  applyBackNavigation(returnUrl);

  if (!id || !/^\d+$/.test(id)) {
    box.textContent = 'Event not found.';
    return;
  }

  const res = await fetch('/api/events/' + encodeURIComponent(id), { cache: 'no-cache' });
  if (!res.ok) {
    box.textContent = 'Event not found.';
    return;
  }
  const e = await res.json();

  document.title = `${e.title} — Community Calendar`;
  syncClientJsonLd(e);

  const tile = window.CalendarDates.getDateTileParts(e.start_time);
  const fullDateLabel = window.CalendarDates.formatFullDate(e.start_time);
  const timeRangeLabel = window.CalendarDates.formatTimeRange(e.start_time, e.end_time);
  const fullDateTimeRange = window.CalendarDates.formatDateTimeRange(e.start_time, e.end_time);
  const isExternalLink = /^https?:\/\//i.test(e.source_url || '');
  const isVirtualLink = /^https?:\/\//i.test(e.virtual_url || '');
  const formattedPhone = e.contact_phone ? formatPhone(e.contact_phone) : '';
  const category = ALLOWED_CATEGORIES.includes(e.category) ? e.category : 'Community';
  const catSlug = category.toLowerCase();
  const isCancelled = e.event_status === 'cancelled';
  const placePillLabel = formatPlacePillLabel(e);
  const venueQuery = getVenueFilterQuery(e);
  const statusLabel = e.event_status && e.event_status !== 'scheduled'
    ? e.event_status.charAt(0).toUpperCase() + e.event_status.slice(1)
    : '';

  const shareUrl = encodeURIComponent(window.location.href);
  const shareText = encodeURIComponent(`${e.title} — ${fullDateTimeRange}`);
  const googleCalUrl = buildGoogleCalendarUrl(e, window.location.href);
  const outlookCalUrl = buildOutlookCalendarUrl(e, window.location.href);

  box.innerHTML = `
    ${e.photo_url ? `
      <img src="${esc(e.photo_url)}" alt="${esc(e.title)}" class="event-detail-poster" />
    ` : ''}

    <h2 class="event-detail-title${isCancelled ? ' is-cancelled' : ''}">${esc(e.title)}</h2>

    <div class="badge-row event-detail-badges">
      <a class="cat-badge cat-${catSlug} pill-interactive" href="/?category=${encodeURIComponent(category)}" aria-label="Browse ${esc(category)} events">
        ${iconMarkup(CATEGORY_ICONS[category] || CATEGORY_ICONS.Community)}
        <span>${esc(category)}</span>
      </a>

      ${placePillLabel && venueQuery ? `
        <a class="place-pill pill-interactive" href="/?q=${encodeURIComponent(venueQuery)}" aria-label="Browse events at ${esc(venueQuery)}">
          ${iconMarkup('<path d="M8 14s4.5-4 4.5-7.5a4.5 4.5 0 1 0-9 0C3.5 10 8 14 8 14Z" /><circle cx="8" cy="6.5" r="1.5" />')}
          <span>${esc(placePillLabel)}</span>
        </a>
      ` : ''}

      ${statusLabel ? `
        <a class="status-badge status-${esc(e.event_status)} pill-interactive" href="/?status=${encodeURIComponent(statusLabel)}" aria-label="Browse ${esc(statusLabel)} events">
          ${esc(statusLabel)}
        </a>
      ` : ''}

      ${e.rrule ? `
        <span class="recurrence-badge">
          ${iconMarkup('<path d="M12.5 5A5 5 0 0 0 4 4.5M3.5 2v3h3M3.5 11A5 5 0 0 0 12 11.5M12.5 14v-3h-3" />')}
          <span>${esc(e.recurrence_summary || 'Recurring series')}</span>
        </span>
      ` : ''}
    </div>

    <div class="event-detail-schedule">
      <div class="date-tile" aria-hidden="true">
        <span class="date-tile-month">${esc(tile.month)}</span>
        <span class="date-tile-day">${esc(tile.day)}</span>
        <span class="date-tile-weekday">${esc(tile.weekday)}</span>
      </div>
      <div class="event-detail-schedule-text">
        <p class="event-detail-date">${esc(fullDateLabel)}</p>
        <p class="event-detail-time">${esc(timeRangeLabel)} <span class="event-detail-tz">(Saskatchewan time)</span></p>
      </div>
    </div>

    <p class="meta"><strong>Where:</strong> ${esc(formatPlace(e))}</p>
    <p class="meta"><strong>Attendance:</strong> ${esc(formatAttendanceLabel(e.attendance_mode))}</p>

    ${isVirtualLink ? `
      <p class="meta">
        <strong>Online Link:</strong>
        <a class="virtual-join-link" href="${esc(e.virtual_url)}" target="_blank" rel="noopener noreferrer">${esc(e.virtual_url)}</a>
      </p>
    ` : ''}

    <p class="event-detail-description">${esc(e.description || 'No description provided.')}</p>

    ${(e.contact_name || e.contact_phone || e.contact_email) ? `
      <div class="event-detail-contact">
        <h3>Organizer Contact</h3>
        <div class="event-detail-contact-list">
          ${e.contact_name ? `
            <div class="contact-pill">Name: ${esc(e.contact_name)}</div>
          ` : ''}
          ${formattedPhone ? `
            <div class="contact-pill">Phone: <a href="tel:${esc(e.contact_phone)}">${esc(formattedPhone)}</a></div>
          ` : ''}
          ${e.contact_email ? `
            <div class="contact-pill">Email: <a href="mailto:${esc(e.contact_email)}">${esc(e.contact_email)}</a></div>
          ` : ''}
        </div>
      </div>
    ` : ''}

    ${isExternalLink ? `
      <p class="event-detail-source">
        <a href="${esc(e.source_url)}" target="_blank" rel="noopener noreferrer">View original source (${esc(e.source_name)})</a>
      </p>
    ` : ''}

    <div class="event-detail-actions">
      <div class="add-to-calendar" role="group" aria-labelledby="add-to-calendar-heading">
        <span id="add-to-calendar-heading" class="add-to-calendar-label">Add to Calendar</span>
        <div class="add-to-calendar-links">
          <a id="event-google-cal-link" class="cal-export-btn" href="${esc(googleCalUrl)}" target="_blank" rel="noopener noreferrer">
            ${iconMarkup('<rect x="2" y="3" width="12" height="11" rx="2" /><path d="M5 1.5v3M11 1.5v3M2 6.5h12" />')}
            <span>Google Calendar</span>
          </a>

          <a id="event-ics-link" class="cal-export-btn" href="/events/${esc(e.id)}.ics" download="event-${esc(e.id)}.ics">
            ${iconMarkup('<rect x="2" y="3" width="12" height="11" rx="2" /><path d="M5 1.5v3M11 1.5v3M2 6.5h12M8 8.5v3.5M6.5 10.5 8 12l1.5-1.5" />')}
            <span>Apple Calendar (.ics)</span>
          </a>

          <a id="event-outlook-cal-link" class="cal-export-btn" href="${esc(outlookCalUrl)}" target="_blank" rel="noopener noreferrer">
            ${iconMarkup('<rect x="2" y="3" width="12" height="11" rx="2" /><path d="M5 1.5v3M11 1.5v3M2 6.5h12" />')}
            <span>Outlook</span>
          </a>
        </div>
      </div>

      <div class="event-detail-share" role="group" aria-label="Share event">
        ${navigator.share ? `
          <button type="button" id="native-share-btn" class="btn-secondary">Share Event</button>
        ` : ''}

        <a class="share-btn share-btn-facebook"
           href="https://www.facebook.com/sharer/sharer.php?u=${shareUrl}" target="_blank" rel="noopener noreferrer" aria-label="Share on Facebook">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M22 12c0-5.52-4.48-10-10-10S2 6.48 2 12c0 4.84 3.44 8.87 8 9.8V15H8v-3h2V9.5C10 7.57 11.57 6 13.5 6H16v3h-2c-.55 0-1 .45-1 1v2h3v3h-3v6.95c5.05-.5 9-4.76 9-9.95z"/>
          </svg>
          <span>Share</span>
        </a>

        <a class="share-btn share-btn-x"
           href="https://twitter.com/intent/tweet?url=${shareUrl}&text=${shareText}" target="_blank" rel="noopener noreferrer" aria-label="Post on X">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/>
          </svg>
          <span>Post</span>
        </a>

        <button type="button" id="copy-link-btn" class="btn-secondary">Copy Link</button>
      </div>
    </div>
  `;

  const nativeBtn = document.getElementById('native-share-btn');
  if (nativeBtn) {
    nativeBtn.addEventListener('click', async () => {
      try {
        await navigator.share({
          title: e.title,
          text: `${e.title} — ${fullDateTimeRange}`,
          url: window.location.href,
        });
      } catch {}
    });
  }

  document.getElementById('copy-link-btn').addEventListener('click', async (btnEvent) => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      btnEvent.target.textContent = 'Link Copied!';
      setTimeout(() => { btnEvent.target.textContent = 'Copy Link'; }, 2000);
    } catch {
      btnEvent.target.textContent = 'Copy Failed';
    }
  });

  void populateAdjacentEvents(e.id, returnUrl);
}

load();
