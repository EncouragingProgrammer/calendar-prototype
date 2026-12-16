const EVENT_STATUS_MAP = {
  scheduled: 'https://schema.org/EventScheduled',
  cancelled: 'https://schema.org/EventCancelled',
  postponed: 'https://schema.org/EventPostponed',
  rescheduled: 'https://schema.org/EventRescheduled',
};

const ATTENDANCE_MODE_MAP = {
  offline: 'https://schema.org/OfflineEventAttendanceMode',
  online: 'https://schema.org/OnlineEventAttendanceMode',
  mixed: 'https://schema.org/MixedEventAttendanceMode',
};

function toReginaIsoDateTime(localIso) {
  if (!localIso) return undefined;
  const trimmed = String(localIso).trim();
  if (!trimmed) return undefined;
  if (/(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) return trimmed;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) return `${trimmed}:00-06:00`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)) return `${trimmed}-06:00`;
  return trimmed;
}

function resolveAbsoluteUrl(rawUrl, baseUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || /^data:/i.test(trimmed)) return undefined;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/') && baseUrl) {
    return `${baseUrl.replace(/\/+$/, '')}${trimmed}`;
  }
  return undefined;
}

function buildPlace(event) {
  const place = {
    '@type': 'Place',
    name: event.location || event.municipality || 'Southeast Saskatchewan Venue',
  };
  const address = {
    '@type': 'PostalAddress',
    addressRegion: event.province_code || 'SK',
    addressCountry: 'CA',
  };
  if (event.address) address.streetAddress = event.address;
  if (event.municipality) address.addressLocality = event.municipality;
  place.address = address;
  return place;
}

function buildLocation(event, eventUrl) {
  const mode = event.attendance_mode || 'offline';
  const hasVirtualUrl = Boolean(event.virtual_url && /^https?:\/\//i.test(event.virtual_url));
  const virtualLocation = {
    '@type': 'VirtualLocation',
    url: hasVirtualUrl ? event.virtual_url : eventUrl || event.source_url,
  };

  if (mode === 'online') {
    return virtualLocation;
  }
  const place = buildPlace(event);
  if (mode === 'mixed' || hasVirtualUrl) {
    return [place, virtualLocation];
  }
  return place;
}

export function buildEventJsonLd(event, baseUrl = '') {
  const cleanBase = (baseUrl || '').replace(/\/+$/, '');
  const eventUrl = cleanBase ? `${cleanBase}/event.html?id=${event.id}` : undefined;
  const imageUrl = resolveAbsoluteUrl(event.photo_url, cleanBase);

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Event',
    name: event.title,
    startDate: toReginaIsoDateTime(event.start_time),
    eventStatus: EVENT_STATUS_MAP[event.event_status] || EVENT_STATUS_MAP.scheduled,
    eventAttendanceMode: ATTENDANCE_MODE_MAP[event.attendance_mode] || ATTENDANCE_MODE_MAP.offline,
    location: buildLocation(event, eventUrl),
  };

  if (event.end_time) {
    jsonLd.endDate = toReginaIsoDateTime(event.end_time);
  }
  if (event.description) {
    jsonLd.description = event.description;
  }
  if (imageUrl) {
    jsonLd.image = [imageUrl];
  }
  if (eventUrl) {
    jsonLd.url = eventUrl;
  }
  if (event.contact_name) {
    jsonLd.organizer = {
      '@type': 'Organization',
      name: event.contact_name,
    };
  }

  return jsonLd;
}

export function serializeJsonLdForScript(jsonLd) {
  return JSON.stringify(jsonLd)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}
