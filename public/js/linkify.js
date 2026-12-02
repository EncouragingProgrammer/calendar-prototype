// Shared safe URL linkifier for review diff cells and inline event text.
(() => {
  const URL_MATCH_RE = /https?:\/\/[^\s<>"']+/gi;
  const TRAILING_PUNCT_RE = /[.,;:!?]$/;

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[char]));
  }

  function trimTrailingUrlPunctuation(rawCandidate) {
    let candidate = rawCandidate;
    let suffix = '';
    while (candidate.length > 0) {
      const last = candidate[candidate.length - 1];
      if (TRAILING_PUNCT_RE.test(last)) {
        candidate = candidate.slice(0, -1);
        suffix = last + suffix;
        continue;
      }
      if (last === ')') {
        const opens = (candidate.match(/\(/g) || []).length;
        const closes = (candidate.match(/\)/g) || []).length;
        if (closes > opens) {
          candidate = candidate.slice(0, -1);
          suffix = last + suffix;
          continue;
        }
      }
      if (last === ']') {
        const opens = (candidate.match(/\[/g) || []).length;
        const closes = (candidate.match(/\]/g) || []).length;
        if (closes > opens) {
          candidate = candidate.slice(0, -1);
          suffix = last + suffix;
          continue;
        }
      }
      break;
    }
    return { candidate, suffix };
  }

  function renderLinkedText(value, { linkClass = 'diff-cell-link' } = {}) {
    if (value === null || value === undefined || value === '') return '';
    const text = String(value);
    const out = [];
    let lastIndex = 0;
    URL_MATCH_RE.lastIndex = 0;

    let match;
    while ((match = URL_MATCH_RE.exec(text)) !== null) {
      const rawMatch = match[0];
      if (match.index > lastIndex) {
        out.push(esc(text.slice(lastIndex, match.index)));
      }
      const { candidate, suffix } = trimTrailingUrlPunctuation(rawMatch);
      let validatedHref = '';
      if (candidate) {
        try {
          const parsed = new URL(candidate);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            validatedHref = parsed.href;
          }
        } catch {
          validatedHref = '';
        }
      }
      if (validatedHref) {
        const clsAttr = linkClass ? ` class="${esc(linkClass)}"` : '';
        out.push(
          `<a${clsAttr} href="${esc(validatedHref)}" target="_blank" rel="noopener noreferrer">${esc(candidate)}</a>`,
        );
        if (suffix) out.push(esc(suffix));
      } else {
        out.push(esc(rawMatch));
      }
      lastIndex = match.index + rawMatch.length;
    }

    if (lastIndex < text.length) {
      out.push(esc(text.slice(lastIndex)));
    }
    return out.join('');
  }

  globalThis.CalendarLinks = {
    renderLinkedText,
  };
})();
