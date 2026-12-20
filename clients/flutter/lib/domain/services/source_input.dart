enum SourceInputKind { doi, isbn, arxiv, pmid, ads, url }

class ClassifiedSourceInput {
  const ClassifiedSourceInput(this.kind, this.value);

  final SourceInputKind kind;
  final String value;
}

final _arxivInput = RegExp(
  r'(?:^arxiv:|arxiv\.org/(?:abs|pdf)/)([a-z.-]*/?\d{4}[\d.]*|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$',
  caseSensitive: false,
);
final _doiInput = RegExp(
  r'^(?:https?://(?:dx\.)?doi\.org/)?(10\.\d{4,9}/\S+)$',
  caseSensitive: false,
);
final _pmidPrefixed = RegExp(
  r'^(?:pmid|pubmed)[:\s]+(\d{1,8})$',
  caseSensitive: false,
);
final _pmidUrl = RegExp(
  r'(?:pubmed\.ncbi\.nlm\.nih\.gov/|ncbi\.nlm\.nih\.gov/pubmed/)(\d{1,8})',
  caseSensitive: false,
);
final _adsUrl = RegExp(
  r'(?:ui\.)?adsabs\.harvard\.edu/(?:abs|link_gateway)/([^\s/?#]+)',
  caseSensitive: false,
);
final _adsBibcode = RegExp(r'^\d{4}[A-Za-z&.]{5}[\w.]{4}[\w.]{5}[\w.]$');
final _barePmid = RegExp(r'^\d{1,8}$');
final _isbn = RegExp(r'^(\d{9}[\dX]|\d{13})$', caseSensitive: false);
final _url = RegExp(r'^https?://\S+$', caseSensitive: false);

ClassifiedSourceInput? classifySourceInput(String raw) {
  final text = raw.trim();
  if (text.isEmpty) return null;
  final arxiv = _arxivInput.firstMatch(text);
  if (arxiv != null) {
    return ClassifiedSourceInput(SourceInputKind.arxiv, arxiv.group(1)!);
  }
  final doi = _doiInput.firstMatch(text);
  if (doi != null) {
    final value = doi.group(1)!.replaceAll(RegExp(r'[.,;)\]}]+$'), '');
    return ClassifiedSourceInput(SourceInputKind.doi, value);
  }
  final pmidPrefixed = _pmidPrefixed.firstMatch(text);
  if (pmidPrefixed != null) {
    return ClassifiedSourceInput(SourceInputKind.pmid, pmidPrefixed.group(1)!);
  }
  final pmidUrl = _pmidUrl.firstMatch(text);
  if (pmidUrl != null) {
    return ClassifiedSourceInput(SourceInputKind.pmid, pmidUrl.group(1)!);
  }
  final adsUrl = _adsUrl.firstMatch(text);
  if (adsUrl != null) {
    return ClassifiedSourceInput(SourceInputKind.ads, adsUrl.group(1)!);
  }
  if (_adsBibcode.hasMatch(text)) {
    return ClassifiedSourceInput(SourceInputKind.ads, text);
  }
  if (_barePmid.hasMatch(text)) {
    return ClassifiedSourceInput(SourceInputKind.pmid, text);
  }
  if (_isbn.hasMatch(text.replaceAll(RegExp('[- ]'), ''))) {
    return ClassifiedSourceInput(SourceInputKind.isbn, text);
  }
  if (_url.hasMatch(text)) {
    return ClassifiedSourceInput(SourceInputKind.url, text);
  }
  return null;
}
