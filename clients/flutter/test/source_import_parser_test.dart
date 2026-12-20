import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/services/source_import_parser.dart';

void main() {
  test('BibTeX parses realistic entries and decodes LaTeX text', () {
    final specs = parseBibtexSources(r'''
% comment
@string{p = "Press"}
@book{kuhn1962structure,
  title = {The {Structure} of Scientific Revolutions},
  author = {Kuhn, Thomas S.},
  year = 1962,
  publisher = {University of Chicago Press},
  isbn = {9780226458120},
}
@article{david1962combinatorial,
  title = {Combinatorial Chance — {Notes} on dérivés},
  author = {David, F. N. and Barton, D. E.},
  journal = {Biometrika},
  year = {1962},
  volume = {50},
  number = {1/2},
  pages = {207--229},
  doi = {10.2307/2333763},
  url = "https://doi.org/10.2307/2333763"
}
@phdthesis{hagstrom1965,
  title = {Selection and {Adaptation}},
  author = "Hagstrom, Warren O.",
  school = {University of California, Berkeley},
  year = 1965,
}
''');
    expect(specs, hasLength(3));
    expect(specs[0].classKey, 'book');
    expect(specs[0].title, 'The Structure of Scientific Revolutions');
    expect(specs[0].year, 1962);
    expect(specs[1].authors, ['David, F. N.', 'Barton, D. E.']);
    expect(specs[1].containerTitle, 'Biometrika');
    expect(specs[1].issue, '1/2');
    expect(specs[1].pages, '207--229');
    expect(specs[2].classKey, 'thesis');
    expect(specs[2].publisher, 'University of California, Berkeley');
  });

  test('BibTeX accents decode while identifiers stay raw and malformed input clamps', () {
    final specs = parseBibtexSources(r'''
@article{demo2025,
  title = {Peri-implantitis \'a la Garc{\'i}a},
  author = {Garc{\'i}a, Marta and \v{S}pil\'ak, Ji\v{r}\'i and Fran\c{c}ois, Ren\'e},
  journal = {Int J Oral Maxillofac Implants},
  year = 2025,
  doi = {10.11607/jomi.11018},
}
@book{broken, title = {Unfinished''');
    expect(specs[0].title, 'Peri-implantitis á la García');
    expect(specs[0].authors, [
      'García, Marta',
      'Špilák, Jiří',
      'François, René',
    ]);
    expect(specs[0].doi, '10.11607/jomi.11018');
    expect(specs[1].title, 'Unfinished');
    expect(parseBibtexSources('no entries'), isEmpty);
  });

  test('CSL-JSON accepts arrays and Zotero items envelopes and sanitizes names', () {
    final array = parseCslJsonSources('''[
      {"id":"curie2023","type":"article-journal","title":"The Test Article",
       "author":[{"family":"Curie","given":"Marie"}],
       "editor":[{"literal":"Jane Doe"}],
       "issued":{"date-parts":[[2023]]},
       "container-title":"Journal of Testing","volume":"7","issue":"2",
       "page":"10--20","DOI":"10.5555/test","ISSN":"1234-5678"},
      {"title":"missing id"}
    ]''');
    expect(array, hasLength(1));
    expect(array.single.classKey, 'journal_article');
    expect(array.single.authors, ['Curie, Marie']);
    expect(array.single.editors, ['Jane Doe']);
    expect(array.single.year, 2023);
    expect(array.single.issn, '1234-5678');

    final envelope = parseCslJsonSources(
      '{"items":[{"id":"book1","type":"book","title":"A Book"}]}',
    );
    expect(envelope.single.classKey, 'book');
    expect(envelope.single.title, 'A Book');
  });
}
