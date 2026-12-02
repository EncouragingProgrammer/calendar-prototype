const form = document.getElementById('event-form');
const statusEl = document.getElementById('form-status');
const titleInput = document.getElementById('title');
const startTimeInput = document.getElementById('start_time');
const municipalitySelect = document.getElementById('municipality');
const attendanceModeSelect = document.getElementById('attendance_mode');
const locationInput = document.getElementById('location');
const virtualUrlField = document.getElementById('virtual-url-field');
const virtualUrlInput = document.getElementById('virtual_url');
const recurrencePresetSelect = document.getElementById('recurrence_preset');
const recurrenceCountField = document.getElementById('recurrence-count-field');
const recurrenceCountInput = document.getElementById('recurrence_count');
const recurrencePreview = document.getElementById('recurrence-preview');
const duplicateWarning = document.getElementById('duplicate-warning');
const duplicateList = document.getElementById('duplicate-list');
const submitAnywayBtn = document.getElementById('submit-anyway-btn');

const fileInput = document.getElementById('photo_file');
const previewImg = document.getElementById('photo-preview');
const photoModal = document.getElementById('photo-modal');
const photoModalImg = document.getElementById('photo-modal-img');
const phoneInput = document.getElementById('contact_phone');

let uploadedPhotoData = null;
let photoVersion = 0;
let processingPhoto = false;
let submitting = false;

let lastCheckedKey = '';
let lastDuplicates = [];
let confirmedDuplicateKey = '';

const BYDAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function syncVirtualUrlVisibility() {
  const mode = attendanceModeSelect.value;
  const showVirtual = mode === 'online' || mode === 'mixed';
  virtualUrlField.hidden = !showVirtual;
  if (!showVirtual) virtualUrlInput.value = '';
}

function getStartWeekday() {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(startTimeInput.value || '');
  if (!match) return null;
  const [, year, month, day] = match.map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12, 0)).getUTCDay();
}

function buildRRule() {
  const preset = recurrencePresetSelect.value;
  if (!preset || preset === 'once') return null;
  const count = Math.max(2, Math.min(52, Number(recurrenceCountInput.value) || 4));
  const weekday = getStartWeekday();
  const byday = weekday != null ? `;BYDAY=${BYDAY_CODES[weekday]}` : '';
  if (preset === 'biweekly') {
    return `FREQ=WEEKLY;INTERVAL=2${byday};COUNT=${count}`;
  }
  return `FREQ=WEEKLY${byday};COUNT=${count}`;
}

function updateRecurrenceUi() {
  const preset = recurrencePresetSelect.value;
  const repeats = preset === 'weekly' || preset === 'biweekly';
  recurrenceCountField.hidden = !repeats;
  if (!repeats) {
    recurrencePreview.textContent = '';
    return;
  }
  const count = Math.max(2, Math.min(52, Number(recurrenceCountInput.value) || 4));
  const weekday = getStartWeekday();
  const dayLabel = weekday != null ? ` on ${DAY_NAMES[weekday]}s` : '';
  const cadence = preset === 'biweekly' ? 'Every 2 weeks' : 'Every week';
  recurrencePreview.textContent = `${cadence}${dayLabel}, ${count} occurrences.`;
}

function currentCandidateKey() {
  return [
    titleInput.value.trim().toLowerCase(),
    startTimeInput.value.trim(),
    municipalitySelect.value,
    locationInput.value.trim().toLowerCase(),
  ].join('|');
}

function hideDuplicateWarning() {
  duplicateWarning.hidden = true;
  duplicateList.replaceChildren();
}

function renderDuplicateWarning(duplicates) {
  duplicateList.replaceChildren();
  if (!duplicates.length) {
    duplicateWarning.hidden = true;
    return;
  }

  for (const dup of duplicates) {
    const li = document.createElement('li');
    const titleStrong = document.createElement('strong');
    titleStrong.textContent = dup.title;
    li.appendChild(titleStrong);

    const placeParts = [dup.location, dup.municipality].filter(Boolean).join(', ');
    const formattedStart = window.CalendarDates
      ? window.CalendarDates.formatDateTimeRange(dup.start_time)
      : dup.start_time.replace('T', ' ');
    const whenPlace = ` — ${formattedStart}${placeParts ? ` (${placeParts})` : ''}`;
    li.appendChild(document.createTextNode(whenPlace + ' '));

    if (dup.status === 'approved') {
      const link = document.createElement('a');
      link.href = `/event.html?id=${dup.id}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'View existing event';
      li.appendChild(link);
    } else {
      const note = document.createElement('span');
      note.textContent = '(Already submitted — awaiting review)';
      li.appendChild(note);
    }
    duplicateList.appendChild(li);
  }
  duplicateWarning.hidden = false;
}

async function checkDuplicates() {
  const title = titleInput.value.trim();
  const startTime = startTimeInput.value.trim();
  const key = currentCandidateKey();

  if (!title || !startTime) {
    lastCheckedKey = '';
    lastDuplicates = [];
    hideDuplicateWarning();
    return [];
  }

  const rawTown = municipalitySelect.value;
  try {
    const res = await fetch('/api/events/check-duplicate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title,
        start_time: startTime,
        municipality: rawTown === 'Online' ? '' : rawTown,
        location: locationInput.value.trim(),
      }),
    });
    if (!res.ok) return [];
    const body = await res.json();
    const matches = Array.isArray(body.duplicates) ? body.duplicates : [];
    lastCheckedKey = key;
    lastDuplicates = matches;
    renderDuplicateWarning(matches);
    return matches;
  } catch {
    return [];
  }
}

attendanceModeSelect.addEventListener('change', syncVirtualUrlVisibility);
municipalitySelect.addEventListener('change', () => {
  if (municipalitySelect.value === 'Online') {
    attendanceModeSelect.value = 'online';
    syncVirtualUrlVisibility();
  }
  checkDuplicates();
});
recurrencePresetSelect.addEventListener('change', updateRecurrenceUi);
recurrenceCountInput.addEventListener('input', updateRecurrenceUi);
startTimeInput.addEventListener('change', updateRecurrenceUi);

for (const el of [titleInput, startTimeInput, locationInput]) {
  el.addEventListener('blur', () => { checkDuplicates(); });
}

submitAnywayBtn.addEventListener('click', () => {
  confirmedDuplicateKey = currentCandidateKey();
  form.requestSubmit();
});

function compressImage(file, maxWidth = 1280, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(objectUrl);

      if (img.width < 600 || img.height < 315) {
        reject(new Error(`Image too small (${img.width}×${img.height}px). Minimum required is 600×315px.`));
        return;
      }

      const scale = Math.min(1, maxWidth / img.width);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);

      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve({
        dataUrl: canvas.toDataURL('image/jpeg', quality),
        width: canvas.width,
        height: canvas.height,
      });
    };

    img.onerror = () => reject(new Error('Could not read image file.'));
    img.src = objectUrl;
  });
}

fileInput.addEventListener('change', async () => {
  const version = ++photoVersion;
  uploadedPhotoData = null;
  const file = fileInput.files?.[0];
  if (!file) {
    processingPhoto = false;
    uploadedPhotoData = null;
    previewImg.hidden = true;
    return;
  }

  statusEl.textContent = 'Checking dimensions & optimizing photo...';
  processingPhoto = true;
  try {
    const result = await compressImage(file);
    if (version !== photoVersion) return;
    uploadedPhotoData = result.dataUrl;
    previewImg.src = uploadedPhotoData;
    previewImg.hidden = false;
    statusEl.textContent = `Ready (${result.width}×${result.height}px) — click image to inspect full size.`;
  } catch (err) {
    if (version !== photoVersion) return;
    uploadedPhotoData = null;
    previewImg.hidden = true;
    fileInput.value = '';
    statusEl.textContent = err.message;
  } finally {
    if (version === photoVersion) processingPhoto = false;
  }
});

previewImg.addEventListener('click', () => {
  if (!uploadedPhotoData) return;
  photoModalImg.src = uploadedPhotoData;
  photoModal.showModal();
});

document.getElementById('close-photo-modal').addEventListener('click', () => {
  photoModal.close();
});

photoModal.addEventListener('click', (e) => {
  if (e.target === photoModal) photoModal.close();
});

phoneInput.addEventListener('input', () => {
  const digits = phoneInput.value.replace(/\D/g, '').slice(0, 10);
  if (digits.length === 0) {
    phoneInput.value = '';
  } else if (digits.length <= 3) {
    phoneInput.value = `(${digits}`;
  } else if (digits.length <= 6) {
    phoneInput.value = `(${digits.slice(0, 3)}) ${digits.slice(3)}`;
  } else {
    phoneInput.value = `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (submitting) return;
  if (processingPhoto) {
    statusEl.textContent = 'Wait for the photo to finish processing.';
    return;
  }

  const candidateKey = currentCandidateKey();
  const matches = candidateKey === lastCheckedKey ? lastDuplicates : await checkDuplicates();
  if (matches.length > 0 && confirmedDuplicateKey !== candidateKey) {
    renderDuplicateWarning(matches);
    duplicateWarning.focus();
    statusEl.textContent = 'Review the similar event(s) above, or click "Submit anyway" to continue.';
    return;
  }

  submitting = true;
  form.querySelector('[type="submit"]').disabled = true;
  statusEl.textContent = 'Submitting...';

  const data = Object.fromEntries(new FormData(form));
  delete data.recurrence_preset;
  delete data.recurrence_count;

  if (data.municipality === 'Online') {
    data.municipality = '';
    data.attendance_mode = 'online';
  }
  const rrule = buildRRule();
  if (rrule) data.rrule = rrule;
  data.photo_url = uploadedPhotoData;

  try {
    const res = await fetch('/api/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });

    if (!res.ok) {
      const text = await res.text();
      let msg = `Server error (${res.status})`;
      try { msg = JSON.parse(text).error || msg; } catch {}
      throw new Error(msg);
    }

    form.reset();
    uploadedPhotoData = null;
    previewImg.hidden = true;
    lastCheckedKey = '';
    lastDuplicates = [];
    confirmedDuplicateKey = '';
    hideDuplicateWarning();
    syncVirtualUrlVisibility();
    updateRecurrenceUi();
    statusEl.textContent = 'Event submitted! It is now waiting in the review queue.';
  } catch (err) {
    statusEl.textContent = `Error: ${err.message}`;
  } finally {
    submitting = false;
    form.querySelector('[type="submit"]').disabled = false;
  }
});

syncVirtualUrlVisibility();
updateRecurrenceUi();
