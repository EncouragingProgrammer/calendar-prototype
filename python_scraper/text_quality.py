"""Garbled PDF text detection and clean fallback helpers for Southeast SK collectors."""

import calendar
from datetime import datetime, timedelta, timezone
import re
import unicodedata
import urllib.parse

REGINA_TZ = timezone(timedelta(hours=-6), name="America/Regina")

_MONTH_NUMBERS = {
    "jan": 1, "january": 1,
    "feb": 2, "february": 2,
    "mar": 3, "march": 3,
    "apr": 4, "april": 4,
    "may": 5,
    "jun": 6, "june": 6,
    "jul": 7, "july": 7,
    "aug": 8, "august": 8,
    "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10,
    "nov": 11, "november": 11,
    "dec": 12, "december": 12,
}

_MONTH_NAMES_RE = (
    r"Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|"
    r"Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?"
)
_MONTH_YEAR_RE = re.compile(rf"\b({_MONTH_NAMES_RE})[\s._-]*(20\d{{2}})\b", re.IGNORECASE)
_ISO_YEAR_MONTH_RE = re.compile(r"\b(20\d{2})[-_](\d{2})(?:[-_]\d{2})?\b")

_ALLOWED_TITLE_PUNCT = set(".,!?:;'\"()-–—/&+•·…’‘“”#@$")
_COMMON_READABLE_PUNCT = set(".,!?:;'\"()-–—/&+•·…’‘“”")
_WEIRD_ASCII_SYMBOLS = set("!#$%^*_=`~\\|<>{}[]@?")
_VOWELS = set("aeiouyAEIOUYàáâäãåèéêëìíîïòóôöõøùúûüýÿÀÁÂÄÃÅÈÉÊËÌÍÎÏÒÓÔÖÕØÙÚÛÜÝŸ")

_MOJIBAKE_RE = re.compile(
    r"(?:Ã[\u0080-\u00ff]|Â[\u0080-\u00ff]|â(?:€|[\u0080-\u00bf])[^\s]|ðŸ|[ÎÏ][\u0080-\u00ff])"
)
_CONSEC_WEIRD_SYMBOLS_RE = re.compile(r"[!#$%^*_=`~\\|<>{}\[\]@]{3,}")
_INTERNAL_SYMBOL_SOUP_RE = re.compile(
    r"[A-Za-z0-9][!#$%^*_=`~\\|<>{}\[\]\";?][A-Za-z0-9]"
)
_PURE_DATE_TIME_RE = re.compile(
    r"^[\d\s:/\-.,–—|]+(?:a\.?m\.?|p\.?m\.?)?$",
    re.IGNORECASE,
)
_OPAQUE_HASH_RE = re.compile(
    r"(?:^[0-9a-f]{8,}$|^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$|"
    r"^(?:doc|file|pdf|download|upload|cal|calendar)[-_]?[0-9a-f]{6,}$)",
    re.IGNORECASE,
)


def _is_normal_latin_letter(ch):
    code = ord(ch)
    if (65 <= code <= 90) or (97 <= code <= 122):
        return True
    if 0x00C0 <= code <= 0x024F and unicodedata.category(ch).startswith("L"):
        return True
    return False


def _is_control_or_pua(ch):
    code = ord(ch)
    if ch in {"\n", "\r", "\t"}:
        return False
    if ch == "\ufffd" or (0xE000 <= code <= 0xF8FF):
        return True
    cat = unicodedata.category(ch)
    return cat in {"Cc", "Co", "Cn", "Cs"}


def sanitize_extracted_text(text):
    """Strip control, replacement, soft-hyphen, and PUA glyphs while preserving spacing."""
    if not text:
        return ""
    cleaned_chars = []
    for ch in str(text).replace("\u00ad", ""):
        if ch in {"\n", "\r", "\t"}:
            cleaned_chars.append(" " if ch == "\t" else ch)
            continue
        if _is_control_or_pua(ch):
            continue
        cleaned_chars.append(ch)
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in "".join(cleaned_chars).splitlines()]
    return "\n".join(line for line in lines if line).strip()


def is_garbled_text(text):
    """Return True when extracted text exhibits broken font encoding or glyph corruption."""
    raw = str(text or "")
    stripped = raw.strip()
    if not stripped:
        return False

    non_ws = [ch for ch in stripped if not ch.isspace()]
    n = len(non_ws)
    if n == 0:
        return False

    ctrl_or_pua = 0
    unusual_non_ascii = 0
    weird_symbols = 0
    letters = 0
    non_alnum = 0

    for ch in non_ws:
        code = ord(ch)
        if _is_control_or_pua(ch):
            ctrl_or_pua += 1
            weird_symbols += 1
            non_alnum += 1
            continue

        if _is_normal_latin_letter(ch):
            letters += 1
            continue

        if "0" <= ch <= "9":
            continue

        non_alnum += 1
        if code > 127:
            if ch not in _COMMON_READABLE_PUNCT:
                unusual_non_ascii += 1
                weird_symbols += 1
        elif ch in _WEIRD_ASCII_SYMBOLS or ch not in _ALLOWED_TITLE_PUNCT:
            weird_symbols += 1

    # (a) Control, replacement, or Private Use Area glyphs from broken PDF ToUnicode tables.
    if ctrl_or_pua >= 3 or (ctrl_or_pua >= 2 and n <= 30) or (ctrl_or_pua / n) >= 0.08:
        return True

    # (b) Classic UTF-8-as-Latin-1 mojibake sequences.
    if _MOJIBAKE_RE.search(stripped):
        return True

    # (c) Unusual non-ASCII symbols or non-Latin glyphs (outside French/Latin accents & common typography).
    if (unusual_non_ascii >= 2 and n <= 12) or (unusual_non_ascii / n) >= 0.20:
        return True

    # (d) High ASCII symbol/punctuation noise (e.g. shifted ASCII glyph offsets).
    if _CONSEC_WEIRD_SYMBOLS_RE.search(stripped):
        return True
    if n >= 4 and (weird_symbols / n) >= 0.25:
        return True
    if n >= 6 and (non_alnum / n) >= 0.45 and (letters / n) < 0.45:
        return True

    # (e) Broken glyph/word structure.
    tokens = stripped.split()
    internal_soup_hits = sum(1 for tok in tokens if _INTERNAL_SYMBOL_SOUP_RE.search(tok))
    if internal_soup_hits >= 2 or (
        internal_soup_hits >= 1 and len(tokens) <= 3 and (weird_symbols / n) >= 0.15
    ):
        return True

    mixed_case_tokens = []
    alpha_tokens = []
    for tok in tokens:
        alpha_only = "".join(ch for ch in tok if _is_normal_latin_letter(ch))
        if not alpha_only:
            continue
        alpha_tokens.append(alpha_only)
        if len(alpha_only) >= 4 and len(re.findall(r"[a-z][A-Z]", alpha_only)) >= 2:
            mixed_case_tokens.append(alpha_only)

    if len(mixed_case_tokens) >= 2 or any(len(tok) >= 5 for tok in mixed_case_tokens):
        return True

    # Vowel-starved gibberish words.
    consonant_only_short = 0
    vowel_free_long = False
    for alpha in alpha_tokens:
        has_vowel = any(ch in _VOWELS for ch in alpha)
        if not has_vowel:
            if len(alpha) >= 6 and (
                not alpha.isupper()
                or (len(alpha) >= 7 and not re.fullmatch(r"[IVXLCDM]+", alpha))
            ):
                vowel_free_long = True
                break
            if len(alpha) >= 3 and not alpha.isupper():
                consonant_only_short += 1

    if vowel_free_long or consonant_only_short >= 2:
        return True

    if n >= 6 and letters < 3 and not _PURE_DATE_TIME_RE.fullmatch(stripped):
        return True

    return False


def is_garbled_pdf_document(text):
    """Return True when extracted multi-line PDF document text is predominantly garbled."""
    raw = str(text or "").strip()
    if not raw:
        return False
    if is_garbled_text(raw):
        return True
    lines = [re.sub(r"\s+", " ", line).strip() for line in raw.splitlines() if len(line.strip()) >= 4]
    if not lines:
        return False
    garbled_lines = sum(1 for line in lines if is_garbled_text(line))
    return (garbled_lines / len(lines)) >= 0.60


def _clean_filename_stem(pdf_url):
    if not pdf_url:
        return None
    parsed = urllib.parse.urlparse(str(pdf_url))
    filename = urllib.parse.unquote(parsed.path.rsplit("/", 1)[-1] or "").strip()
    if not filename:
        return None
    stem = re.sub(r"\.pdf$", "", filename, flags=re.IGNORECASE).strip()
    if not stem or _OPAQUE_HASH_RE.fullmatch(stem):
        return None

    normalized = re.sub(r"[_\-]+", " ", stem)
    normalized = re.sub(r"\s+", " ", normalized).strip()
    if not normalized or len(normalized) < 4 or is_garbled_text(normalized):
        return None

    # Reject mostly numeric/hex stems like "20270512 998123".
    letters = sum(1 for ch in normalized if ch.isalpha())
    if letters < 4 or _OPAQUE_HASH_RE.fullmatch(normalized.replace(" ", "-")):
        return None

    formatted_words = []
    for word in normalized.split():
        if word.isupper() and len(word) <= 5:
            formatted_words.append(word)
        elif word[0].isupper():
            formatted_words.append(word)
        else:
            formatted_words.append(word.capitalize())
    return " ".join(formatted_words)


def build_pdf_fallback_title(
    *,
    pdf_url=None,
    venue=None,
    municipality=None,
    source_name=None,
    month_header=None,
    suffix="Program Calendar (PDF)",
):
    """Build a clean human-readable fallback event title for a PDF with unreadable text."""
    base_label = (venue or source_name or municipality or "").strip()
    stem_title = _clean_filename_stem(pdf_url)

    if stem_title:
        # Strip leading town/venue prefix if we're prepending a fuller base label that already includes it.
        stem_display = stem_title
        if base_label and municipality:
            muni_prefix = re.compile(rf"^{re.escape(municipality)}\b[\s\-–—:]*", re.IGNORECASE)
            if municipality.lower() in base_label.lower():
                trimmed = muni_prefix.sub("", stem_display).strip()
                if len(trimmed) >= 4:
                    stem_display = trimmed
        if base_label:
            if base_label.lower() in stem_display.lower():
                return stem_display
            return f"{base_label} — {stem_display}"
        return stem_display

    header_clean = sanitize_extracted_text(month_header)
    if header_clean and is_garbled_text(header_clean):
        header_clean = ""

    if base_label and header_clean:
        return f"{base_label} — {header_clean} {suffix}".strip()
    if base_label:
        return f"{base_label} {suffix}".strip()
    if header_clean:
        return f"{header_clean} {suffix}".strip()
    return "Community Event Schedule (PDF)"


def build_pdf_fallback_description(venue=None, pdf_url=None):
    """Return a clean human-readable notice explaining to open the original PDF."""
    del pdf_url
    target = f" for {venue.strip()}" if isinstance(venue, str) and venue.strip() else ""
    return (
        f"Automatic text extraction encountered unreadable font encoding in this PDF{target}. "
        "Open the original PDF link to view the full event schedule."
    )


def _extract_month_and_year(pdf_url=None, month_header=None):
    for candidate in (month_header, _clean_filename_stem(pdf_url), pdf_url):
        if not candidate:
            continue
        text = str(candidate)
        m = _MONTH_YEAR_RE.search(text)
        if m:
            month_num = _MONTH_NUMBERS.get(m.group(1).lower())
            year_num = int(m.group(2))
            if month_num:
                return year_num, month_num
        m_iso = _ISO_YEAR_MONTH_RE.search(text)
        if m_iso:
            year_num = int(m_iso.group(1))
            month_num = int(m_iso.group(2))
            if 1 <= month_num <= 12:
                return year_num, month_num
    return None, None


def infer_pdf_fallback_start_time(
    *,
    pdf_url=None,
    month_header=None,
    first_date_iso=None,
    first_clock=None,
    reference_now=None,
):
    """Infer a sensible YYYY-MM-DDTHH:MM timestamp for a garbled PDF fallback listing."""
    if first_date_iso:
        return f"{first_date_iso}T{first_clock or '09:00'}"

    now_utc = reference_now if reference_now is not None else datetime.now(timezone.utc)
    if now_utc.tzinfo is None:
        now_utc = now_utc.replace(tzinfo=timezone.utc)
    now_local = now_utc.astimezone(REGINA_TZ)
    tomorrow_local = now_local + timedelta(days=1)

    year_num, month_num = _extract_month_and_year(pdf_url=pdf_url, month_header=month_header)
    if year_num and month_num:
        if (year_num, month_num) > (now_local.year, now_local.month):
            return f"{year_num:04d}-{month_num:02d}-01T09:00"
        if (year_num, month_num) == (now_local.year, now_local.month):
            last_day = calendar.monthrange(year_num, month_num)[1]
            if now_local.day < last_day:
                return f"{year_num:04d}-{month_num:02d}-{now_local.day + 1:02d}T09:00"
            return tomorrow_local.strftime("%Y-%m-%dT09:00")
        last_day = calendar.monthrange(year_num, month_num)[1]
        return f"{year_num:04d}-{month_num:02d}-{last_day:02d}T09:00"

    return tomorrow_local.strftime("%Y-%m-%dT09:00")
