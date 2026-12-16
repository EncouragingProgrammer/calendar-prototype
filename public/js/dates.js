// Shared spelled-out date and time formatting utilities anchored to America/Regina (UTC-06:00, no DST).
(() => {
  const TIME_ZONE = 'America/Regina';

  const FULL_DATE_FORMATTER = new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: TIME_ZONE,
  });

  const TIME_FORMATTER = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: TIME_ZONE,
  });

  const SHORT_MONTH_FORMATTER = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    timeZone: TIME_ZONE,
  });

  const DAY_NUMBER_FORMATTER = new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    timeZone: TIME_ZONE,
  });

  const WEEKDAY_FORMATTER = new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    timeZone: TIME_ZONE,
  });

  const DATE_KEY_PARTS_FORMATTER = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: TIME_ZONE,
  });

  const COMPACT_DATETIME_PARTS_FORMATTER = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZone: TIME_ZONE,
  });

  function parseEventDate(input) {
    if (input instanceof Date) {
      return Number.isNaN(input.getTime()) ? null : input;
    }
    if (input === null || input === undefined) return null;
    const raw = String(input).trim();
    if (!raw) return null;

    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      const parsed = new Date(`${raw}T12:00:00-06:00`);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    let normalized = raw;
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(:\d{2})?/.test(normalized)) {
      normalized = normalized.replace(/\s+/, 'T');
    }
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(normalized)) {
      normalized = `${normalized}:00-06:00`;
    } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(normalized)) {
      normalized = `${normalized}-06:00`;
    } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(normalized)) {
      normalized = `${normalized}-06:00`;
    }

    const parsed = new Date(normalized);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  function getReginaDateKey(input) {
    const date = parseEventDate(input);
    if (!date) return String(input ?? '').slice(0, 10);
    const parts = DATE_KEY_PARTS_FORMATTER.formatToParts(date);
    const map = {};
    for (const part of parts) {
      if (part.type !== 'literal') map[part.type] = part.value;
    }
    return `${map.year}-${map.month}-${map.day}`;
  }

  function formatFullDate(input) {
    const date = parseEventDate(input);
    if (!date) return String(input ?? '');
    return FULL_DATE_FORMATTER.format(date);
  }

  function formatTime(input) {
    const date = parseEventDate(input);
    if (!date) return String(input ?? '');
    return TIME_FORMATTER.format(date);
  }

  function formatTimeRange(startInput, endInput) {
    const startDate = parseEventDate(startInput);
    if (!startDate) return String(startInput ?? '');
    const startTimeLabel = TIME_FORMATTER.format(startDate);
    if (!endInput) return startTimeLabel;

    const endDate = parseEventDate(endInput);
    if (!endDate) return startTimeLabel;

    if (getReginaDateKey(startDate) === getReginaDateKey(endDate)) {
      return `${startTimeLabel} \u2013 ${TIME_FORMATTER.format(endDate)}`;
    }
    return `${startTimeLabel} \u2013 ${FULL_DATE_FORMATTER.format(endDate)}, ${TIME_FORMATTER.format(endDate)}`;
  }

  function formatDateTimeRange(startInput, endInput) {
    const startDate = parseEventDate(startInput);
    if (!startDate) return String(startInput ?? '');
    const startFull = FULL_DATE_FORMATTER.format(startDate);
    const startTimeLabel = TIME_FORMATTER.format(startDate);
    if (!endInput) return `${startFull} \u00b7 ${startTimeLabel}`;

    const endDate = parseEventDate(endInput);
    if (!endDate) return `${startFull} \u00b7 ${startTimeLabel}`;

    if (getReginaDateKey(startDate) === getReginaDateKey(endDate)) {
      return `${startFull} \u00b7 ${startTimeLabel} \u2013 ${TIME_FORMATTER.format(endDate)}`;
    }
    return `${startFull} \u00b7 ${startTimeLabel} \u2013 ${FULL_DATE_FORMATTER.format(endDate)} \u00b7 ${TIME_FORMATTER.format(endDate)}`;
  }

  function getDateTileParts(input) {
    const date = parseEventDate(input);
    if (!date) {
      return {
        month: '',
        day: '',
        weekday: '',
        fullDate: String(input ?? ''),
      };
    }
    return {
      month: SHORT_MONTH_FORMATTER.format(date).replace(/\.$/, '').toUpperCase(),
      day: DAY_NUMBER_FORMATTER.format(date),
      weekday: WEEKDAY_FORMATTER.format(date),
      fullDate: FULL_DATE_FORMATTER.format(date),
    };
  }

  function addMinutesToDate(date, minutes) {
    return new Date(date.getTime() + minutes * 60000);
  }

  function getExportTimeRange(startInput, endInput) {
    const startDate = parseEventDate(startInput);
    if (!startDate) return { startDate: null, endDate: null };
    const parsedEnd = parseEventDate(endInput);
    const endDate = parsedEnd && parsedEnd > startDate
      ? parsedEnd
      : addMinutesToDate(startDate, 60);
    return { startDate, endDate };
  }

  function formatReginaCompactDateTime(input) {
    const date = parseEventDate(input);
    if (!date) return '';
    const parts = COMPACT_DATETIME_PARTS_FORMATTER.formatToParts(date);
    const map = {};
    for (const part of parts) {
      if (part.type !== 'literal') map[part.type] = part.value;
    }
    const hour = map.hour === '24' ? '00' : map.hour;
    return `${map.year}${map.month}${map.day}T${hour}${map.minute}${map.second}`;
  }

  function formatGoogleCalendarDates(startInput, endInput) {
    const { startDate, endDate } = getExportTimeRange(startInput, endInput);
    if (!startDate || !endDate) return '';
    return `${formatReginaCompactDateTime(startDate)}/${formatReginaCompactDateTime(endDate)}`;
  }

  function formatOutlookIsoUtc(input) {
    const date = parseEventDate(input);
    if (!date) return '';
    return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  window.CalendarDates = {
    TIME_ZONE,
    parseEventDate,
    getReginaDateKey,
    formatFullDate,
    formatTime,
    formatTimeRange,
    formatDateTimeRange,
    getDateTileParts,
    addMinutesToDate,
    getExportTimeRange,
    formatReginaCompactDateTime,
    formatGoogleCalendarDates,
    formatOutlookIsoUtc,
  };
})();
