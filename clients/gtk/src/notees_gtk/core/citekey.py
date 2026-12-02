"""The citekey contracts — the pattern language AND the generation/collision
algorithm, a 1:1 port of the monorepo's ``packages/domain/src/citekey.ts``
(SCHEMA.md "Sources — shared parity contracts"; the golden vectors at
``packages/domain/fixtures/sources/citekey-pattern.json`` +
``citekey-generate.json`` pin this suite and the TypeScript reference suite
to the same bytes).

Grammar: tokens in square brackets + literal text between them.

- ``[auth]`` — the family of the FIRST ``authors`` element (the text before
  its first comma, trimmed; an author without a comma contributes the whole
  string).
- ``[auth:lower]`` — the family, lowercased + ASCII-folded (NFD, diacritics
  stripped) so "Müller" folds to "muller".
- ``[year]`` — the entry's year; an unknown year renders EMPTY (the token is
  not an error — the caller may legitimately lack one).
- ``[title]`` — every title word, joined without separators; punctuation
  inside a word is dropped (a citekey is a citation key, not prose).
- ``[title:lower]`` — the same, lowercased + ASCII-folded.
- ``[title:lower:N]`` / ``[title:N]`` — the FIRST N words only.

Anything outside ``[...]`` passes through as a literal. An unrecognized
token name, an unknown modifier, a malformed ``:N`` (not a positive
integer), or an unbalanced bracket FAILS THE COMPILE — the pattern compiles
or it doesn't (nothing half-valid ships).

Generation renders the pattern from the entry (an absent or uncompilable
pattern falls back to the workspace default; a valid pattern rendering
EMPTY stays empty — no data for the tokens is not an error), then
disambiguates against the existing citekeys CASE-INSENSITIVELY with the
deterministic a/b/…/z/aa… suffix.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable, Sequence
from dataclasses import dataclass

__all__ = [
    "CITEKEY_SAMPLE_ENTRY",
    "DEFAULT_CITEKEY_PATTERN",
    "CitekeyEntry",
    "CompiledCitekeyPattern",
    "citekey_collision_suffix",
    "compile_citekey_pattern",
    "generate_citekey",
    "render_citekey_pattern",
]

#: The workspace default until the user writes their own (the settings seed).
DEFAULT_CITEKEY_PATTERN = "[auth:lower][year][title:lower:3]"


@dataclass(frozen=True)
class CitekeyEntry:
    """The bibliographic entry the pattern renders from.

    ``authors`` carries "Family, Given"-shaped strings (expected, not
    enforced); ``year`` is the publication year (``None`` = unknown, renders
    empty — a string year renders verbatim).
    """

    authors: tuple[str, ...]
    year: int | str | None
    title: str


#: The live-preview sample: first author "Lovelace, Ada", year 1843, title
#: "Notes on the Analytical Engine" — the default pattern renders
#: ``lovelace1843notesonthe``.
CITEKEY_SAMPLE_ENTRY = CitekeyEntry(
    authors=("Lovelace, Ada",),
    year=1843,
    title="Notes on the Analytical Engine",
)


@dataclass(frozen=True)
class CompiledCitekeyPattern:
    """The compile result: ``ok`` with a ``render`` callable, or a failure
    whose ``error`` names the offending token (the settings input's inline
    error points at it)."""

    ok: bool
    render: Callable[[CitekeyEntry], str] | None = None
    error: str | None = None


def _fold_lower(value: str) -> str:
    """Lowercase + ASCII-fold (NFD + diacritic strip) — the :lower modifier."""
    decomposed = unicodedata.normalize("NFD", value)
    stripped = "".join(ch for ch in decomposed if not "\u0300" <= ch <= "\u036f")
    return stripped.lower()


def _family_of(author: str) -> str:
    """The family of an author string: the text before the first comma."""
    comma = author.find(",")
    return (author if comma == -1 else author[:comma]).strip()


def _is_word_char(ch: str) -> bool:
    """Unicode-aware word character — the TS ``\\p{L}\\p{N}`` class."""
    return unicodedata.category(ch)[0] in ("L", "N")


def _title_words(title: str) -> list[str]:
    """Title words: split on whitespace, drop punctuation from each word (a
    citekey token is alphanumeric text)."""
    words: list[str] = []
    for word in title.split():
        cleaned = "".join(ch for ch in word if _is_word_char(ch))
        if cleaned:
            words.append(cleaned)
    return words


_TOKEN_PATTERN = re.compile(r"\[([^\]]*)\]")
_MODIFIER_DIGITS = re.compile(r"^\d+$")


def _literal_renderer(literal: str) -> Callable[[CitekeyEntry], str]:
    """A literal character's renderer (anything outside ``[...]`` passes
    through)."""

    def render(_entry: CitekeyEntry) -> str:
        return literal

    return render


def compile_citekey_pattern(pattern: str) -> CompiledCitekeyPattern:
    """Compile one pattern — ``ok`` with ``render``, or the error naming the
    offending token."""
    parts: list[Callable[[CitekeyEntry], str]] = []
    cursor = 0
    while cursor < len(pattern):
        ch = pattern[cursor]
        if ch == "[":
            match = _TOKEN_PATTERN.match(pattern, cursor)
            if match is None:
                return CompiledCitekeyPattern(ok=False, error=f'Unbalanced "[" at position {cursor + 1}')
            token = _compile_token(match.group(1))
            if not token.ok:
                return token
            assert token.render is not None
            parts.append(token.render)
            cursor = match.end()
        elif ch == "]":
            return CompiledCitekeyPattern(ok=False, error=f'Unbalanced "]" at position {cursor + 1}')
        else:
            parts.append(_literal_renderer(ch))
            cursor += 1

    def render(entry: CitekeyEntry) -> str:
        return "".join(part(entry) for part in parts)

    return CompiledCitekeyPattern(ok=True, render=render)


def _compile_token(spec: str) -> CompiledCitekeyPattern:
    """Compile the inside of one ``[...]`` token."""
    pieces = spec.split(":")
    name = pieces[0]
    modifier = pieces[1] if len(pieces) > 1 else None
    limit = pieces[2] if len(pieces) > 2 else None
    if len(pieces) > 3 or name == "":
        return CompiledCitekeyPattern(ok=False, error=f'Invalid token "[{spec}]"')
    if name not in ("auth", "year", "title"):
        return CompiledCitekeyPattern(
            ok=False, error=f'Unknown token "[{spec}]" — use [auth], [year] or [title]'
        )

    lower = False
    word_limit: int | None = None
    if modifier is not None:
        if modifier == "lower":
            lower = True
        elif _MODIFIER_DIGITS.match(modifier):
            word_limit = int(modifier)
        else:
            return CompiledCitekeyPattern(
                ok=False, error=f'Unknown modifier in "[{spec}]" — use :lower or :N'
            )
    if limit is not None:
        if modifier != "lower" or not _MODIFIER_DIGITS.match(limit):
            return CompiledCitekeyPattern(
                ok=False, error=f'Invalid modifier in "[{spec}]" — :N follows :lower'
            )
        word_limit = int(limit)
    if name != "title" and word_limit is not None:
        return CompiledCitekeyPattern(ok=False, error=f'Token "[{spec}]" does not take a word count')
    if word_limit is not None and word_limit <= 0:
        return CompiledCitekeyPattern(
            ok=False, error=f'Token "[{spec}]" needs a word count of at least 1'
        )

    if name == "year":
        if modifier is not None:
            return CompiledCitekeyPattern(ok=False, error=f'Token "[{spec}]" does not take a modifier')
        return CompiledCitekeyPattern(
            ok=True, render=lambda entry: "" if entry.year is None else str(entry.year)
        )
    if name == "auth":
        if modifier is not None and modifier != "lower":
            return CompiledCitekeyPattern(
                ok=False, error=f'Unknown modifier in "[{spec}]" — auth takes :lower only'
            )

        def render_auth(entry: CitekeyEntry) -> str:
            family = _family_of(entry.authors[0]) if entry.authors else ""
            if lower:
                return _fold_lower(family)
            return "".join(family.split())

        return CompiledCitekeyPattern(ok=True, render=render_auth)

    # title
    def render_title(entry: CitekeyEntry) -> str:
        words = _title_words(entry.title)
        if word_limit is not None:
            words = words[:word_limit]
        joined = "".join(words)
        return _fold_lower(joined) if lower else joined

    return CompiledCitekeyPattern(ok=True, render=render_title)


def render_citekey_pattern(pattern: str, entry: CitekeyEntry) -> str | None:
    """Render ``entry`` through ``pattern`` — ``None`` when the pattern does
    not compile."""
    compiled = compile_citekey_pattern(pattern)
    if not compiled.ok or compiled.render is None:
        return None
    return compiled.render(entry)


def citekey_collision_suffix(index: int) -> str:
    """The deterministic collision suffix: 0 → "a", 25 → "z", 26 → "aa", …"""
    n = index
    suffix = ""
    while True:
        suffix = chr(97 + (n % 26)) + suffix
        n = n // 26 - 1
        if n < 0:
            return suffix


def generate_citekey(
    pattern: str | None,
    entry: CitekeyEntry,
    existing: Sequence[str],
) -> str:
    """Auto-citekey generation: render the settings pattern from the entry
    (first author's family + year + title), then disambiguate against the
    live citekeys CASE-INSENSITIVELY — the first free a/b/c… suffix appends
    deterministically ("key", "keya", "keyb", …). An absent or UNCOMPILABLE
    pattern falls back to the workspace default; a valid pattern that renders
    EMPTY stays empty (the caller skips the write — no data for the tokens is
    not an error). A still-uncompilable default renders the empty string,
    never raises — the settings UI refuses invalid patterns at write time.
    """
    taken = {key.strip().lower() for key in existing if key.strip()}
    # render_citekey_pattern returns None ONLY when the pattern does not
    # compile — an empty render is a legitimate answer and must not trigger
    # the default-pattern fallback.
    stored = render_citekey_pattern(pattern, entry) if pattern is not None else None
    base = stored if stored is not None else (render_citekey_pattern(DEFAULT_CITEKEY_PATTERN, entry) or "")
    if base == "" or base.lower() not in taken:
        return base
    index = 0
    while True:
        candidate = f"{base}{citekey_collision_suffix(index)}"
        if candidate.lower() not in taken:
            return candidate
        index += 1
