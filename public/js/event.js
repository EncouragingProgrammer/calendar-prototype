// Event details page. Reads ?id= from the URL and asks the API for that event.

const id = new URLSearchParams(window.location.search).get('id');
const box = document.getElementById('event');

// Escape text before putting it in HTML, because scraped text can contain anything
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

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

function safeHttpUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

async function load() {
  const res = await fetch('/api/events/' + id);
  if (!res.ok) { box.textContent = 'Event not found.'; return; }
  const e = await res.json();
  const sourceName = e.source_name || 'Local community source';
  const sourceUrl = safeHttpUrl(e.source_url);
  const practicalTags = getPracticalTags(e)
    .map((tag) => `<span class="event-tag event-tag-practical">${esc(practicalTagLabels[tag])}</span>`)
    .join('');
  const sourceAttribution = sourceUrl
    ? `Source: <a href="${esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">${esc(sourceName)}</a>`
    : `Submitted by verified organizer: ${esc(sourceName)}`;
  box.innerHTML = `
    <div class="event-card-tags">
      <span class="event-tag event-tag-reviewed">Reviewer approved</span>
      ${practicalTags}
    </div>
    <h2>${esc(e.title)}</h2>
    <p class="meta">${esc(new Date(e.start_time).toLocaleString())} at ${esc(e.location || 'Location TBA')}</p>
    <p class="meta">Category: ${esc(e.category || 'Other')}</p>
    <p>${esc(e.description || 'No description provided.')}</p>
    <p class="event-card-source">${sourceAttribution}</p>
    <a class="button-link" href="/events/${encodeURIComponent(e.id)}.ics" download>${e.recurrence_frequency ? 'Add series to calendar' : 'Add to calendar (.ics)'}</a>
  `;
}

load();
