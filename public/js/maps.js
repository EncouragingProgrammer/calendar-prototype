// Shared venue/address formatting and external map URL builders.
(() => {
  const PLACEHOLDER_LOCATION_RE = /^(?:location\s+tba|tba|tbd|to\s+be\s+(?:announced|determined)|online(?:\s*\(virtual\s+event\))?|virtual|n\/a|none|unspecified|various)$/i;

  function cleanPhysicalPart(value) {
    const trimmed = String(value ?? '').trim();
    if (!trimmed || PLACEHOLDER_LOCATION_RE.test(trimmed)) return '';
    return trimmed;
  }

  function hasToken(parts, candidate) {
    const needle = String(candidate || '').trim().toLowerCase();
    if (!needle) return false;
    return parts.some(part => String(part || '').toLowerCase().includes(needle));
  }

  function buildMapQuery(event) {
    if (!event || String(event.attendance_mode || '').trim().toLowerCase() === 'online') {
      return '';
    }

    const loc = cleanPhysicalPart(event.location);
    const addr = cleanPhysicalPart(event.address);
    const muni = cleanPhysicalPart(event.municipality);
    const province = cleanPhysicalPart(event.province_code) || 'SK';

    if (!loc && !addr && !muni) {
      return '';
    }

    const parts = [];
    if (loc) parts.push(loc);
    if (addr && addr.toLowerCase() !== loc.toLowerCase()) {
      parts.push(addr);
    }
    if (muni && !hasToken(parts, muni)) {
      parts.push(muni);
    }

    const joined = parts.join(', ');
    const provinceSuffixRe = new RegExp(`(?:,|\\s)${province}$`, 'i');
    if (province && !provinceSuffixRe.test(joined)) {
      parts.push(province);
    }
    return parts.join(', ');
  }

  function buildMapUrl(event) {
    const query = buildMapQuery(event);
    if (!query) return '';
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
  }

  function formatPlace(event) {
    if (!event) return 'Location TBA';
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

  globalThis.CalendarMaps = {
    buildMapQuery,
    buildMapUrl,
    formatPlace,
  };
})();
