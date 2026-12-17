"""Heuristics for deciding when embedded document text needs OCR."""

import unicodedata


def text_quality(text):
    """Return a 0..1 quality score based on printable and readable characters."""

    if not text:
        return 0.0

    visible = [character for character in text if not character.isspace()]
    if not visible:
        return 0.0

    printable = sum(character.isprintable() for character in visible) / len(visible)
    alphanumeric = sum(character.isalnum() for character in visible) / len(visible)
    alphabetic = sum(character.isalpha() for character in visible) / len(visible)
    replacement = sum(character == "\ufffd" for character in visible) / len(visible)
    controls = sum(
        unicodedata.category(character) == "Cc" for character in visible
    ) / len(visible)

    return max(0.0, min(1.0, 0.35 * printable + 0.3 * alphanumeric
                        + 0.35 * alphabetic - replacement - controls))


def needs_ocr(text, minimum_characters=40, minimum_quality=0.68):
    """Return whether text is too short or too noisy to trust without OCR."""

    meaningful = sum(character.isalnum() for character in text)
    return meaningful < minimum_characters or text_quality(text) < minimum_quality
