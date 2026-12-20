import 'dart:convert';

import '../../core/constants/system.dart';
import '../models/source_entry.dart';

const Map<String, ({String bib, String csl})> sourceBibliographyTypes = {
  'artwork': (bib: 'misc', csl: 'graphic'),
  'audio_recording': (bib: 'song', csl: 'song'),
  'bill': (bib: 'misc', csl: 'bill'),
  'blog_post': (bib: 'misc', csl: 'post-weblog'),
  'book': (bib: 'book', csl: 'book'),
  'book_section': (bib: 'inbook', csl: 'chapter'),
  'computer_program': (bib: 'misc', csl: 'software'),
  'conference': (bib: 'inproceedings', csl: 'paper-conference'),
  'conference_paper': (bib: 'inproceedings', csl: 'paper-conference'),
  'dataset': (bib: 'misc', csl: 'dataset'),
  'dictionary_entry': (bib: 'inbook', csl: 'entry-dictionary'),
  'document': (bib: 'misc', csl: 'document'),
  'email': (bib: 'misc', csl: 'personal_communication'),
  'encyclopedia_article': (bib: 'inbook', csl: 'entry-encyclopedia'),
  'film': (bib: 'movie', csl: 'motion_picture'),
  'forum_post': (bib: 'misc', csl: 'post'),
  'hearing': (bib: 'misc', csl: 'hearing'),
  'instant_message': (bib: 'misc', csl: 'personal_communication'),
  'interview': (bib: 'misc', csl: 'interview'),
  'journal_article': (bib: 'article', csl: 'article-journal'),
  'letter': (bib: 'misc', csl: 'personal_communication'),
  'magazine_article': (bib: 'article', csl: 'article-magazine'),
  'manuscript': (bib: 'unpublished', csl: 'manuscript'),
  'map': (bib: 'misc', csl: 'map'),
  'newspaper_article': (bib: 'article', csl: 'article-newspaper'),
  'patent': (bib: 'misc', csl: 'patent'),
  'podcast': (bib: 'misc', csl: 'broadcast'),
  'preprint': (bib: 'misc', csl: 'article'),
  'presentation': (bib: 'misc', csl: 'speech'),
  'radio_broadcast': (bib: 'misc', csl: 'broadcast'),
  'report': (bib: 'techreport', csl: 'report'),
  'song': (bib: 'song', csl: 'song'),
  'standard': (bib: 'misc', csl: 'standard'),
  'statute': (bib: 'misc', csl: 'legislation'),
  'thesis': (bib: 'phdthesis', csl: 'thesis'),
  'tv_broadcast': (bib: 'series', csl: 'broadcast'),
  'tv_series': (bib: 'series', csl: 'broadcast'),
  'video_recording': (bib: 'movie', csl: 'motion_picture'),
  'web_page': (bib: 'misc', csl: 'webpage'),
};

const _containerFields = <String, String>{
  'audio_recording': SystemPropertyUuids.seriesTitle,
  'blog_post': SystemPropertyUuids.blogTitle,
  'book_section': SystemPropertyUuids.bookTitle,
  'computer_program': SystemPropertyUuids.seriesTitle,
  'conference': SystemPropertyUuids.proceedingsTitle,
  'conference_paper': SystemPropertyUuids.proceedingsTitle,
  'forum_post': SystemPropertyUuids.forumTitle,
  'journal_article': SystemPropertyUuids.publicationTitle,
  'magazine_article': SystemPropertyUuids.publicationTitle,
  'map': SystemPropertyUuids.seriesTitle,
  'newspaper_article': SystemPropertyUuids.publicationTitle,
  'podcast': SystemPropertyUuids.seriesTitle,
  'radio_broadcast': SystemPropertyUuids.programTitle,
  'report': SystemPropertyUuids.seriesTitle,
  'song': SystemPropertyUuids.seriesTitle,
  'tv_broadcast': SystemPropertyUuids.programTitle,
  'tv_series': SystemPropertyUuids.programTitle,
  'video_recording': SystemPropertyUuids.seriesTitle,
  'web_page': SystemPropertyUuids.websiteTitle,
};
const _volumeClasses = {
  'audio_recording',
  'book',
  'book_section',
  'conference',
  'conference_paper',
  'dictionary_entry',
  'encyclopedia_article',
  'journal_article',
  'magazine_article',
  'newspaper_article',
  'song',
  'video_recording',
};
const _issueClasses = {
  'conference',
  'conference_paper',
  'journal_article',
  'magazine_article',
  'newspaper_article',
};
const _pageClasses = {
  'book_section',
  'conference',
  'conference_paper',
  'dictionary_entry',
  'encyclopedia_article',
  'hearing',
  'journal_article',
  'magazine_article',
  'newspaper_article',
  'patent',
  'report',
  'statute',
};
const _issnClasses = {
  'blog_post',
  'book',
  'book_section',
  'conference',
  'conference_paper',
  'journal_article',
  'magazine_article',
  'newspaper_article',
  'report',
  'thesis',
};

String? sourceContainerSchemaId(String classKey) => _containerFields[classKey];

bool sourceBibliographyFieldAllowed(SourceEntry source, String schemaId) =>
    sourceBibliographyFieldAllowedForClass(source.classKey, schemaId);

bool sourceBibliographyFieldAllowedForClass(String classKey, String schemaId) {
  if (schemaId == SystemPropertyUuids.editors ||
      schemaId == SystemPropertyUuids.publisher ||
      schemaId == SystemPropertyUuids.doi ||
      schemaId == SystemPropertyUuids.isbn ||
      schemaId == SystemPropertyUuids.url) {
    return true;
  }
  if (schemaId == SystemPropertyUuids.volume) {
    return _volumeClasses.contains(classKey);
  }
  if (schemaId == SystemPropertyUuids.issue) {
    return _issueClasses.contains(classKey);
  }
  if (schemaId == SystemPropertyUuids.pages) {
    return _pageClasses.contains(classKey);
  }
  if (schemaId == SystemPropertyUuids.issn) {
    return _issnClasses.contains(classKey);
  }
  return _containerFields[classKey] == schemaId;
}

String? _field(SourceEntry source, String schemaId) {
  if (!sourceBibliographyFieldAllowed(source, schemaId)) return null;
  for (final value in source.fields[schemaId] ?? const <String>[]) {
    if (value.isNotEmpty) return value;
  }
  return null;
}

String? _namedField(SourceEntry source, Iterable<String> names) {
  for (final name in names) {
    for (final value in source.fieldNames[name] ?? const <String>[]) {
      if (value.isNotEmpty) return value;
    }
  }
  return null;
}

Map<String, String> _authorName(String literal) {
  final name = literal.trim().replaceAll(RegExp(r'\s+'), ' ');
  if (name.isEmpty) return const {'literal': ''};
  final comma = name.indexOf(',');
  if (comma >= 0) {
    final family = name.substring(0, comma).trim();
    final given = name.substring(comma + 1).trim();
    return {
      'family': family,
      if (given.isNotEmpty) 'given': given,
    };
  }
  final words = name.split(' ');
  if (words.length == 1) return {'family': words.single};
  return {
    'given': words.take(words.length - 1).join(' '),
    'family': words.last,
  };
}

List<Map<String, String>> _authorNames(Iterable<String> literals) => [
  for (final literal in literals)
    if (literal.trim().isNotEmpty) _authorName(literal),
];

Map<String, dynamic> sourceToCsl(SourceEntry source) {
  final type = sourceBibliographyTypes[source.classKey] ??
      sourceBibliographyTypes['document']!;
  final authors = _authorNames(source.authors);
  final editors = _authorNames(
    source.fields[SystemPropertyUuids.editors] ?? const [],
  );
  final container =
      _field(source, SystemPropertyUuids.publicationTitle) ??
      _field(source, SystemPropertyUuids.bookTitle) ??
      _field(source, SystemPropertyUuids.proceedingsTitle) ??
      _field(source, SystemPropertyUuids.websiteTitle) ??
      (_containerFields.containsKey(source.classKey) && source.venue.isNotEmpty
          ? source.venue
          : null) ??
      _namedField(source, const ['journal', 'booktitle']);
  final volume =
      _field(source, SystemPropertyUuids.volume) ??
      _namedField(source, const ['volume']);
  final issue =
      _field(source, SystemPropertyUuids.issue) ??
      _namedField(source, const ['issue', 'number']);
  final pages =
      _field(source, SystemPropertyUuids.pages) ??
      _namedField(source, const ['pages', 'codePages']);
  final publisher = _field(source, SystemPropertyUuids.publisher);
  final doi = _field(source, SystemPropertyUuids.doi) ??
      (source.doi.isNotEmpty ? source.doi : null);
  final isbn = _field(source, SystemPropertyUuids.isbn) ??
      (source.isbn.isNotEmpty ? source.isbn : null);
  final issn = _field(source, SystemPropertyUuids.issn);
  final url = _field(source, SystemPropertyUuids.url);
  return {
    'id': source.citekey.isNotEmpty ? source.citekey : source.id,
    'type': type.csl,
    if (source.title.trim().isNotEmpty) 'title': source.title.trim(),
    if (authors.isNotEmpty) 'author': authors,
    if (editors.isNotEmpty) 'editor': editors,
    if (source.year != null)
      'issued': {
        'date-parts': [
          [source.year],
        ],
      },
    'container-title': ?container,
    'publisher': ?publisher,
    'volume': ?volume,
    'issue': ?issue,
    'page': ?pages,
    'DOI': ?doi,
    'ISBN': ?isbn,
    'ISSN': ?issn,
    'URL': ?url,
  };
}

String sourcesToCslJson(Iterable<SourceEntry> sources) {
  final items = [for (final source in sources) sourceToCsl(source)];
  return '${const JsonEncoder.withIndent('  ').convert(items)}\n';
}

String _escapeBibValue(String value) => value
    .replaceAll(RegExp(r'\s+'), ' ')
    .trim()
    .replaceAllMapped(RegExp(r'([{}])'), (match) => '\\${match.group(1)}');

String _bibEntry(SourceEntry source) {
  final item = sourceToCsl(source);
  final type = sourceBibliographyTypes[source.classKey] ??
      sourceBibliographyTypes['document']!;
  final fields = <String, String>{
    if (source.authors.isNotEmpty) 'author': source.authors.join(' and '),
    if (item['editor'] != null)
      'editor': (source.fields[SystemPropertyUuids.editors] ?? const [])
          .join(' and '),
    if (item['title'] != null) 'title': item['title'] as String,
    if (item['container-title'] != null)
      (type.csl == 'paper-conference' ? 'booktitle' : 'journal'):
          item['container-title'] as String,
    if (item['publisher'] != null) 'publisher': item['publisher'] as String,
    if (source.year != null) 'year': '${source.year}',
    if (item['volume'] != null) 'volume': item['volume'] as String,
    if (item['issue'] != null) 'number': item['issue'] as String,
    if (item['page'] != null) 'pages': item['page'] as String,
    if (item['DOI'] != null) 'doi': item['DOI'] as String,
    if (item['ISBN'] != null) 'isbn': item['ISBN'] as String,
    if (item['ISSN'] != null) 'issn': item['ISSN'] as String,
    if (item['URL'] != null) 'url': item['URL'] as String,
  };
  final lines = ['@${type.bib}{${item['id']},'];
  for (final entry in fields.entries) {
    lines.add('  ${entry.key} = {${_escapeBibValue(entry.value)}},');
  }
  if (lines.length > 1) {
    lines[lines.length - 1] = lines.last.substring(0, lines.last.length - 1);
  }
  lines.add('}');
  return lines.join('\n');
}

String sourcesToBibtex(Iterable<SourceEntry> sources) {
  final entries = [for (final source in sources) _bibEntry(source)];
  return entries.isEmpty ? '' : '${entries.join('\n\n')}\n';
}
