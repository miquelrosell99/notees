"""Shared add-source input classification and resolver response normalization."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from notees_gtk.core.api import NoteesClient

__all__ = ["ClassifiedSourceInput", "ResolvedSource", "classify_source_input", "normalize_resolved_source", "resolve_source_input"]

_ARXIV_INPUT = re.compile(r"(?:^arxiv:|arxiv\.org/(?:abs|pdf)/)([a-z.-]*/?\d{4}[\d.]*|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$", re.I)
_DOI_INPUT = re.compile(r"^(?:https?://(?:dx\.)?doi\.org/)?(10\.\d{4,9}/\S+)$", re.I)
_PMID_PREFIXED = re.compile(r"^(?:pmid|pubmed)[:\s]+(\d{1,8})$", re.I)
_PMID_URL = re.compile(r"(?:pubmed\.ncbi\.nlm\.nih\.gov/|ncbi\.nlm\.nih\.gov/pubmed/)(\d{1,8})", re.I)
_ADS_URL = re.compile(r"(?:ui\.)?adsabs\.harvard\.edu/(?:abs|link_gateway)/([^\s/?#]+)", re.I)
_ADS_BIBCODE = re.compile(r"^\d{4}[A-Za-z&.]{5}[\w.]{4}[\w.]{5}[\w.]$")
_URL_INPUT = re.compile(r"^https?://\S+$", re.I)


@dataclass(frozen=True)
class ClassifiedSourceInput:
    kind: str
    value: str


@dataclass(frozen=True)
class ResolvedSource:
    class_key: str
    title: str
    authors: tuple[str, ...]
    editors: tuple[str, ...]
    fields: dict[str, str] = field(default_factory=dict)
    doi: str | None = None
    isbn: str | None = None
    pmid: str | None = None
    pmcid: str | None = None
    url: str | None = None
    year: int | None = None
    publisher: str | None = None
    pdf_url: str | None = None


def classify_source_input(raw: str) -> ClassifiedSourceInput | None:
    """Classify the same identifier and URL grammar as ``source-input.ts``."""
    text = raw.strip()
    if not text:
        return None
    match = _ARXIV_INPUT.search(text)
    if match is not None:
        return ClassifiedSourceInput("arxiv", match.group(1))
    match = _DOI_INPUT.match(text)
    if match is not None:
        return ClassifiedSourceInput("doi", re.sub(r"[.,;)\]}]+$", "", match.group(1)))
    match = _PMID_PREFIXED.match(text)
    if match is not None:
        return ClassifiedSourceInput("pmid", match.group(1))
    match = _PMID_URL.search(text)
    if match is not None:
        return ClassifiedSourceInput("pmid", match.group(1))
    match = _ADS_URL.search(text)
    if match is not None:
        return ClassifiedSourceInput("ads", match.group(1))
    if _ADS_BIBCODE.match(text):
        return ClassifiedSourceInput("ads", text)
    if re.match(r"^\d{1,8}$", text):
        return ClassifiedSourceInput("pmid", text)
    isbn = text.replace("-", "").replace(" ", "")
    if re.match(r"^(\d{9}[\dX]|\d{13})$", isbn, re.I):
        return ClassifiedSourceInput("isbn", text)
    if _URL_INPUT.match(text):
        return ClassifiedSourceInput("url", text)
    return None


def _strings(value: Any) -> tuple[str, ...]:
    return tuple(item for item in value if isinstance(item, str)) if isinstance(value, list) else ()


def _optional_string(body: dict[str, Any], key: str) -> str | None:
    value = body.get(key)
    return value if isinstance(value, str) else None


def normalize_resolved_source(body: Any) -> ResolvedSource:
    """Validate the unified resolver body without partially accepting it."""
    if not isinstance(body, dict):
        raise ValueError("the resolver answered an unexpected shape")
    if not isinstance(body.get("classKey"), str) or not isinstance(body.get("title"), str):
        raise ValueError("the resolver answered an unexpected shape")
    if not isinstance(body.get("authors"), list) or not isinstance(body.get("editors"), list) or not isinstance(body.get("fields"), dict):
        raise ValueError("the resolver answered an unexpected shape")
    year = body.get("year")
    pdf = body.get("pdf")
    return ResolvedSource(
        class_key=body["classKey"],
        title=body["title"],
        authors=_strings(body["authors"]),
        editors=_strings(body["editors"]),
        fields={key: value for key, value in body["fields"].items() if isinstance(key, str) and isinstance(value, str)},
        doi=_optional_string(body, "doi"),
        isbn=_optional_string(body, "isbn"),
        pmid=_optional_string(body, "pmid"),
        pmcid=_optional_string(body, "pmcid"),
        url=_optional_string(body, "url"),
        year=year if isinstance(year, int) and not isinstance(year, bool) else None,
        publisher=_optional_string(body, "publisher"),
        pdf_url=pdf.get("url") if isinstance(pdf, dict) and isinstance(pdf.get("url"), str) else None,
    )


def resolve_source_input(client: NoteesClient, raw: str) -> ResolvedSource:
    """Classify, resolve, and validate one pasted source identifier or URL."""
    classified = classify_source_input(raw)
    if classified is None:
        raise ValueError("Paste a DOI, ISBN, PMID, ADS bibcode, arXiv id, or URL")
    return normalize_resolved_source(client.resolve_source(classified.kind, classified.value))
