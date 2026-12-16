import { Router } from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as events from '../services/eventService.js';
import { buildCalendarFeed, buildSingleEventIcs, isLocalUrl } from '../services/ical.js';
import { buildEventJsonLd, serializeJsonLdForScript } from '../services/jsonld.js';
import { text, eventId } from '../services/validation.js';

export const PUBLIC_CACHE_CONTROL = 'public, max-age=30, s-maxage=120, stale-while-revalidate=600';

const eventHtmlPath = fileURLToPath(new URL('../public/event.html', import.meta.url));
let cachedEventHtml = null;

function readEventHtmlTemplate() {
  if (process.env.NODE_ENV === 'production' && cachedEventHtml !== null) {
    return cachedEventHtml;
  }
  const html = readFileSync(eventHtmlPath, 'utf8');
  if (process.env.NODE_ENV === 'production') {
    cachedEventHtml = html;
  }
  return html;
}

function escapeHtmlText(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function getConfiguredPublicBaseUrl() {
  const configured = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured && /^https?:\/\//i.test(configured) && !isLocalUrl(configured)) {
    return configured;
  }
  return '';
}

function getBaseUrl(req) {
  const configured = getConfiguredPublicBaseUrl();
  if (configured) return configured;
  const host = req.get('host');
  return host ? `${req.protocol}://${host}` : '';
}

function getPublicBaseUrl(req) {
  const configured = getConfiguredPublicBaseUrl();
  if (configured) return configured;
  const host = req.get('host');
  if (!host) return '';
  const candidate = `${req.protocol}://${host}`;
  return isLocalUrl(candidate) ? '' : candidate;
}

export function createFeedRoutes() {
  const router = Router();

  router.get('/events.ics', (req, res) => {
    const category = text(req.query.category, 'category', 300) || '';
    const town = text(req.query.town, 'town', 120) || '';
    const q = text(req.query.q, 'search', 300) || '';
    const approvedEvents = events.listEvents({
      status: 'approved',
      category,
      town,
      q,
      expand: false,
    }, false);

    const parts = [];
    if (category) parts.push(category);
    if (town) parts.push(town);
    const calendarName = parts.length
      ? `Southeast Saskatchewan Community Calendar (${parts.join(' · ')})`
      : 'Southeast Saskatchewan Community Calendar';

    const icsBody = buildCalendarFeed(approvedEvents, {
      baseUrl: getPublicBaseUrl(req),
      calendarName,
    });

    res.set({
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="southeast-sk-events.ics"',
      'Cache-Control': PUBLIC_CACHE_CONTROL,
    });
    res.send(icsBody);
  });

  router.get('/events/:id.ics', (req, res) => {
    const id = eventId(req.params.id);
    const event = events.getEvent(id, false);
    const icsBody = buildSingleEventIcs(event, { baseUrl: getPublicBaseUrl(req) });

    res.set({
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `attachment; filename="event-${id}.ics"`,
      'Cache-Control': PUBLIC_CACHE_CONTROL,
    });
    res.send(icsBody);
  });

  router.get('/event.html', (req, res) => {
    let html = readEventHtmlTemplate();
    const rawId = typeof req.query.id === 'string' ? req.query.id.trim() : '';

    const publicBase = getConfiguredPublicBaseUrl();
    if (publicBase) {
      const metaTag = `<meta name="public-base-url" content="${escapeHtmlText(publicBase)}">`;
      html = html.replace('</head>', `  ${metaTag}\n</head>`);
    }

    if (/^\d+$/.test(rawId)) {
      try {
        const event = events.getEvent(eventId(rawId), false);
        const jsonLd = buildEventJsonLd(event, getBaseUrl(req));
        const scriptTag = `<script id="event-jsonld" type="application/ld+json">${serializeJsonLdForScript(jsonLd)}</script>`;
        html = html.replace(
          '<title>Event details</title>',
          `<title>${escapeHtmlText(event.title)} — Community Calendar</title>`,
        );
        html = html.replace('</head>', `  ${scriptTag}\n</head>`);
      } catch {
        // Missing or unapproved events fall back to client-side not-found handling cleanly.
      }
    }

    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': PUBLIC_CACHE_CONTROL,
    });
    res.send(html);
  });

  return router;
}
