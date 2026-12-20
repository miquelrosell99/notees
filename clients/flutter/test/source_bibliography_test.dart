import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/domain/models/source_entry.dart';
import 'package:notees/domain/services/source_bibliography.dart';

SourceEntry _source({
  String classKey = 'journal_article',
  String title = 'The Test Article',
}) => SourceEntry(
  node: Node(id: 0, uuid: 'source-1', name: title, displayName: title),
  classKey: classKey,
  typeLabel: classKey,
  typeKeys: {classKey},
  authors: const ['Curie, Marie', 'Ada Lovelace'],
  year: 2023,
  venue: 'Journal of Testing',
  citekey: 'curie2023test',
  doi: '10.5555/test',
  isbn: '9780134685991',
  fields: const {
    SystemPropertyUuids.editors: ['Doe, Jane'],
    SystemPropertyUuids.publicationTitle: ['Journal of Testing'],
    SystemPropertyUuids.publisher: ['Test Press'],
    SystemPropertyUuids.volume: ['7'],
    SystemPropertyUuids.issue: ['2'],
    SystemPropertyUuids.pages: ['10--20'],
    SystemPropertyUuids.issn: ['1234-5678'],
    SystemPropertyUuids.url: ['https://example.test/article'],
  },
);

void main() {
  test('all 39 source types use the canonical BibTeX and CSL mapping', () {
    const expected = {
      'artwork': ('misc', 'graphic'),
      'audio_recording': ('song', 'song'),
      'bill': ('misc', 'bill'),
      'blog_post': ('misc', 'post-weblog'),
      'book': ('book', 'book'),
      'book_section': ('inbook', 'chapter'),
      'computer_program': ('misc', 'software'),
      'conference': ('inproceedings', 'paper-conference'),
      'conference_paper': ('inproceedings', 'paper-conference'),
      'dataset': ('misc', 'dataset'),
      'dictionary_entry': ('inbook', 'entry-dictionary'),
      'document': ('misc', 'document'),
      'email': ('misc', 'personal_communication'),
      'encyclopedia_article': ('inbook', 'entry-encyclopedia'),
      'film': ('movie', 'motion_picture'),
      'forum_post': ('misc', 'post'),
      'hearing': ('misc', 'hearing'),
      'instant_message': ('misc', 'personal_communication'),
      'interview': ('misc', 'interview'),
      'journal_article': ('article', 'article-journal'),
      'letter': ('misc', 'personal_communication'),
      'magazine_article': ('article', 'article-magazine'),
      'manuscript': ('unpublished', 'manuscript'),
      'map': ('misc', 'map'),
      'newspaper_article': ('article', 'article-newspaper'),
      'patent': ('misc', 'patent'),
      'podcast': ('misc', 'broadcast'),
      'preprint': ('misc', 'article'),
      'presentation': ('misc', 'speech'),
      'radio_broadcast': ('misc', 'broadcast'),
      'report': ('techreport', 'report'),
      'song': ('song', 'song'),
      'standard': ('misc', 'standard'),
      'statute': ('misc', 'legislation'),
      'thesis': ('phdthesis', 'thesis'),
      'tv_broadcast': ('series', 'broadcast'),
      'tv_series': ('series', 'broadcast'),
      'video_recording': ('movie', 'motion_picture'),
      'web_page': ('misc', 'webpage'),
    };
    expect(sourceBibliographyTypes, hasLength(39));
    for (final entry in expected.entries) {
      expect(
        sourceBibliographyTypes[entry.key],
        (bib: entry.value.$1, csl: entry.value.$2),
        reason: entry.key,
      );
    }
  });

  test('CSL projection carries names, dates, fields, and identifiers', () {
    final item = sourceToCsl(_source());
    expect(item, {
      'id': 'curie2023test',
      'type': 'article-journal',
      'title': 'The Test Article',
      'author': [
        {'family': 'Curie', 'given': 'Marie'},
        {'given': 'Ada', 'family': 'Lovelace'},
      ],
      'editor': [
        {'family': 'Doe', 'given': 'Jane'},
      ],
      'issued': {
        'date-parts': [
          [2023],
        ],
      },
      'container-title': 'Journal of Testing',
      'publisher': 'Test Press',
      'volume': '7',
      'issue': '2',
      'page': '10--20',
      'DOI': '10.5555/test',
      'ISBN': '9780134685991',
      'ISSN': '1234-5678',
      'URL': 'https://example.test/article',
    });
    expect(jsonDecode(sourcesToCslJson([_source()])), [item]);
  });

  test('BibTeX uses stable field order, names, and escaped values', () {
    final text = sourcesToBibtex([
      _source(title: 'The {Brace} Test\nNewline'),
    ]);
    expect(text, '''@article{curie2023test,
  author = {Curie, Marie and Ada Lovelace},
  editor = {Doe, Jane},
  title = {The \\{Brace\\} Test Newline},
  journal = {Journal of Testing},
  publisher = {Test Press},
  year = {2023},
  volume = {7},
  number = {2},
  pages = {10--20},
  doi = {10.5555/test},
  isbn = {9780134685991},
  issn = {1234-5678},
  url = {https://example.test/article}
}
''');
    expect(sourcesToBibtex([_source(classKey: 'book')]), startsWith('@book{'));
    final book = sourceToCsl(_source(classKey: 'book'));
    expect(book['issue'], isNull);
    expect(book['page'], isNull);
    expect(book['container-title'], isNull);
    expect(sourcesToBibtex(const []), isEmpty);
  });
}
