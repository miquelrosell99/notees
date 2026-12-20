import 'dart:convert';

import 'source_bibliography.dart';

class SourceImportSpec {
  const SourceImportSpec({
    required this.classKey,
    required this.citekey,
    required this.title,
    this.authors = const [],
    this.editors = const [],
    this.year,
    this.doi,
    this.isbn,
    this.url,
    this.publisher,
    this.containerTitle,
    this.volume,
    this.issue,
    this.pages,
    this.issn,
  });

  final String classKey;
  final String citekey;
  final String title;
  final List<String> authors;
  final List<String> editors;
  final int? year;
  final String? doi;
  final String? isbn;
  final String? url;
  final String? publisher;
  final String? containerTitle;
  final String? volume;
  final String? issue;
  final String? pages;
  final String? issn;
}

class _BibEntry {
  const _BibEntry(this.type, this.key, this.fields);
  final String type;
  final String key;
  final Map<String, String> fields;
}

final _bibTypes = <String, String>{
  for (final entry in sourceBibliographyTypes.entries)
    if (entry.value.bib != 'misc' && entry.value.bib != 'series')
      entry.value.bib: entry.key,
  'inproceedings': 'conference',
  'song': 'song',
  'series': 'tv_series',
  'incollection': 'book_section',
  'conference': 'conference',
  'proceedings': 'conference',
  'mastersthesis': 'thesis',
  'video': 'film',
  'tv': 'tv_series',
};
final _cslTypes = <String, String>{
  for (final entry in sourceBibliographyTypes.entries) entry.value.csl: entry.key,
  'article': 'journal_article',
  'broadcast': 'tv_series',
  'song': 'song',
  'personal_communication': 'letter',
  'paper-conference': 'conference',
  'legal_case': 'document',
};

int? _yearOf(dynamic value) {
  final match = RegExp(r'(\d{4})').firstMatch('$value');
  return match == null ? null : int.tryParse(match.group(1)!);
}

String _nameOf(Map<dynamic, dynamic> raw) {
  final family = (raw['family'] as String? ?? '').trim();
  final given = (raw['given'] as String? ?? '').trim();
  if (family.isNotEmpty && given.isNotEmpty) return '$family, $given';
  if (family.isNotEmpty) return family;
  if (given.isNotEmpty) return given;
  return (raw['literal'] as String? ?? '').trim();
}

List<String> _names(dynamic raw) => raw is List
    ? [
        for (final value in raw)
          if (value is Map && _nameOf(value).isNotEmpty) _nameOf(value),
      ]
    : const [];

SourceImportSpec _cslSpec(Map<dynamic, dynamic> raw) {
  final id = (raw['id'] as String).trim();
  final title = (raw['title'] as String? ?? '').trim();
  final type = raw['type'] is String && (raw['type'] as String).isNotEmpty
      ? raw['type'] as String
      : 'article';
  String? text(String key) {
    final value = raw[key];
    return value is String && value.trim().isNotEmpty ? value : null;
  }

  return SourceImportSpec(
    classKey: _cslTypes[type] ?? 'document',
    citekey: id,
    title: title.isEmpty ? id : title,
    authors: _names(raw['author']),
    editors: _names(raw['editor']),
    year: raw['issued'] is Map ? _yearOf((raw['issued'] as Map)['date-parts']) : null,
    doi: text('DOI'),
    isbn: text('ISBN'),
    url: text('URL'),
    publisher: text('publisher'),
    containerTitle: text('container-title'),
    volume: text('volume'),
    issue: text('issue'),
    pages: text('page'),
    issn: text('ISSN'),
  );
}

List<SourceImportSpec> parseCslJsonSources(String text) {
  final decoded = jsonDecode(text);
  final items = decoded is List
      ? decoded
      : decoded is Map && decoded['items'] is List
      ? decoded['items'] as List
      : throw const FormatException(
          'Expected a top-level array or an object with an items array.',
        );
  return [
    for (final raw in items)
      if (raw is Map &&
          raw['id'] is String &&
          (raw['id'] as String).trim().isNotEmpty)
        _cslSpec(raw),
  ];
}

const _accentMarks = {
  "'": '́',
  '"': '̈',
  '`': '̀',
  '^': '̂',
  '~': '̃',
  '=': '̄',
  '.': '̇',
  'u': '̆',
  'v': '̌',
  'H': '̋',
  'c': '̧',
  'k': '̨',
  'r': '̊',
  'b': '̱',
  'd': '̣',
};
const _symbols = {
  'ss': 'ß',
  'ae': 'æ',
  'AE': 'Æ',
  'oe': 'œ',
  'OE': 'Œ',
  'aa': 'å',
  'AA': 'Å',
  'o': 'ø',
  'O': 'Ø',
  'l': 'ł',
  'L': 'Ł',
  'i': 'i',
  'j': 'j',
};
const _precomposed = {
  'á': 'á', 'é': 'é', 'í': 'í', 'ó': 'ó', 'ú': 'ú', 'ý': 'ý',
  'Á': 'Á', 'É': 'É', 'Í': 'Í', 'Ó': 'Ó', 'Ú': 'Ú', 'Ý': 'Ý',
  'ä': 'ä', 'ë': 'ë', 'ï': 'ï', 'ö': 'ö', 'ü': 'ü', 'ÿ': 'ÿ',
  'Ä': 'Ä', 'Ë': 'Ë', 'Ï': 'Ï', 'Ö': 'Ö', 'Ü': 'Ü',
  'à': 'à', 'è': 'è', 'ì': 'ì', 'ò': 'ò', 'ù': 'ù',
  'À': 'À', 'È': 'È', 'Ì': 'Ì', 'Ò': 'Ò', 'Ù': 'Ù',
  'â': 'â', 'ê': 'ê', 'î': 'î', 'ô': 'ô', 'û': 'û',
  'Â': 'Â', 'Ê': 'Ê', 'Î': 'Î', 'Ô': 'Ô', 'Û': 'Û',
  'ã': 'ã', 'ñ': 'ñ', 'õ': 'õ', 'Ã': 'Ã', 'Ñ': 'Ñ', 'Õ': 'Õ',
  'ā': 'ā', 'ē': 'ē', 'ī': 'ī', 'ō': 'ō', 'ū': 'ū',
  'Ā': 'Ā', 'Ē': 'Ē', 'Ī': 'Ī', 'Ō': 'Ō', 'Ū': 'Ū',
  'ç': 'ç', 'Ç': 'Ç', 'ş': 'ş', 'Ş': 'Ş',
  'š': 'š', 'Š': 'Š', 'ž': 'ž', 'Ž': 'Ž', 'ř': 'ř', 'Ř': 'Ř',
  'č': 'č', 'Č': 'Č', 'ě': 'ě', 'Ě': 'Ě', 'ň': 'ň', 'Ň': 'Ň',
  'å': 'å', 'Å': 'Å', 'ů': 'ů', 'Ů': 'Ů',
};
const _controlWords = [
  'url', 'href', 'cite', 'citet', 'citep', 'nocite', 'emph', 'textbf',
  'textit', 'texttt', 'textsf', 'textrm', 'textsc', 'textnormal', 'footnote',
  'thanks', 'caption', 'copyright', 'vspace', 'hspace', 'vskip', 'hfill',
  'vfill', 'newline', 'linebreak', 'pagebreak', 'noindent', 'indent', 'quad',
  'qquad', 'label', 'ref', 'eqref', 'pageref', 'include', 'input',
  'bibliography', 'bibliographystyle', 'begin', 'end', 'item', 'section',
  'subsection', 'subsubsection', 'chapter', 'paragraph', 'title', 'author',
  'date', 'maketitle', 'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta',
  'eta', 'theta', 'iota', 'kappa', 'lambda', 'mu', 'nu', 'xi', 'pi', 'rho',
  'sigma', 'tau', 'upsilon', 'phi', 'chi', 'psi', 'omega', 'Gamma', 'Delta',
  'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma', 'Upsilon', 'Phi', 'Chi', 'Psi',
  'Omega', 'leq', 'geq', 'neq', 'pm', 'mp', 'times', 'cdot', 'ast', 'div',
  'infty', 'sum', 'prod', 'int', 'iint', 'frac', 'dfrac', 'sqrt', 'vec', 'bar',
  'dot', 'hat', 'tilde', 'overline', 'underline', 'left', 'right', 'big',
];

String decodeLatexText(String text) {
  final protectedWords = <String>[];
  var out = text.replaceAllMapped(RegExp(r'\\[A-Za-z]{3,}'), (match) {
    final raw = match.group(0)!;
    final word = raw.substring(1);
    if (!_controlWords.any(word.startsWith)) return raw;
    protectedWords.add(raw);
    return '\u0000${protectedWords.length - 1}\u0001';
  });
  out = out.replaceAllMapped(RegExp(r'\\([A-Za-z]+)'), (match) {
    final raw = match.group(0)!;
    return _symbols[match.group(1)] ?? raw;
  });
  out = out.replaceAllMapped(
    RegExp(r"""\{?\\(['"`^~=.uvHckrbd])\s*\{?([A-Za-z])\}?"""),
    (match) {
      final raw = match.group(0)!;
      final mark = _accentMarks[match.group(1)];
      if (mark == null) return raw;
      final pair = '${match.group(2)}$mark';
      return _precomposed[pair] ?? pair;
    },
  );
  for (var index = 0; index < protectedWords.length; index++) {
    out = out.replaceAll('\u0000$index\u0001', protectedWords[index]);
  }
  return out;
}

bool _nameStart(String ch) => RegExp(r'[A-Za-z]').hasMatch(ch);
bool _nameChar(String ch) => RegExp(r'[A-Za-z0-9_\-]').hasMatch(ch);
bool _space(String ch) => RegExp(r'\s').hasMatch(ch);

int _skipNoise(String text, int index) {
  var i = index;
  for (;;) {
    while (i < text.length && _space(text[i])) {
      i++;
    }
    if (i < text.length && text[i] == '%') {
      while (i < text.length && text[i] != '\n') {
        i++;
      }
      continue;
    }
    return i;
  }
}

(String, int) _readName(String text, int index) {
  var i = index;
  while (i < text.length && _nameChar(text[i])) {
    i++;
  }
  return (text.substring(index, i), i);
}

(String, int) _readValue(String text, int index) {
  var i = _skipNoise(text, index);
  if (i >= text.length) return ('', i);
  if (text[i] == '{') {
    i++;
    var depth = 1;
    final out = StringBuffer();
    while (i < text.length) {
      final ch = text[i];
      if (ch == '{') {
        depth++;
      } else if (ch == '}') {
        depth--;
        if (depth == 0) return (out.toString(), i + 1);
      } else if (depth >= 1) {
        out.write(ch);
      }
      i++;
    }
    return (out.toString(), i);
  }
  if (text[i] == '"') {
    i++;
    final out = StringBuffer();
    while (i < text.length) {
      final ch = text[i];
      if (ch == '"') return (out.toString(), i + 1);
      out.write(ch);
      i++;
    }
    return (out.toString(), i);
  }
  final start = i;
  var depth = 0;
  while (i < text.length) {
    final ch = text[i];
    if (ch == '{') {
      depth++;
    } else if (ch == '}') {
      if (depth == 0) break;
      depth--;
    } else if (ch == ',' && depth == 0) {
      break;
    }
    i++;
  }
  return (text.substring(start, i).trim(), i);
}

List<SourceImportSpec> parseBibtexSources(String text) {
  final specs = <SourceImportSpec>[];
  var i = 0;
  const skipTypes = {'comment', 'string', 'preamble', 'i', 'include'};
  while (i < text.length) {
    i = _skipNoise(text, i);
    if (i >= text.length) break;
    if (text[i] != '@') {
      final next = text.indexOf('@', i);
      i = next < 0 ? text.length : next;
      continue;
    }
    i++;
    final typeRead = _readName(text, i);
    if (typeRead.$1.isEmpty) {
      i++;
      continue;
    }
    i = _skipNoise(text, typeRead.$2);
    final type = typeRead.$1.toLowerCase();
    if (skipTypes.contains(type)) {
      if (i < text.length && text[i] == '{') {
        var depth = 0;
        while (i < text.length) {
          final ch = text[i];
          if (ch == '{') depth++;
          if (ch == '}') {
            depth--;
            if (depth == 0) {
              i++;
              break;
            }
          }
          i++;
        }
      } else {
        while (i < text.length && text[i] != '\n') {
        i++;
      }
      }
      continue;
    }
    if (i >= text.length || text[i] != '{') continue;
    i++;
    i = _skipNoise(text, i);
    final keyRead = _readName(text, i);
    final key = keyRead.$1;
    i = _skipNoise(text, keyRead.$2);
    final fields = <String, String>{};
    if (i < text.length && text[i] == ',') i++;
    for (;;) {
      i = _skipNoise(text, i);
      if (i >= text.length) break;
      if (text[i] == '}') {
        i++;
        break;
      }
      if (!_nameStart(text[i])) {
        i++;
        continue;
      }
      final fieldRead = _readName(text, i);
      i = _skipNoise(text, fieldRead.$2);
      if (i >= text.length || text[i] != '=') {
        while (i < text.length && text[i] != ',' && text[i] != '}') {
          i++;
        }
        if (i < text.length && text[i] == ',') i++;
        continue;
      }
      i++;
      final valueRead = _readValue(text, i);
      i = _skipNoise(text, valueRead.$2);
      fields[fieldRead.$1.toLowerCase()] = valueRead.$1;
      if (i < text.length && text[i] == ',') {
        i++;
      } else if (i < text.length && text[i] == '}') {
        i++;
        break;
      }
    }
    if (key.isEmpty) continue;
    final entry = _BibEntry(type, key, fields);
    String? raw(String name) => entry.fields[name];
    String? decoded(String name) {
      final value = raw(name);
      return value == null || value.isEmpty ? null : decodeLatexText(value);
    }

    specs.add(
      SourceImportSpec(
        classKey: _bibTypes[type] ?? 'document',
        citekey: key,
        title: decoded('title') ?? key,
        authors: [
          for (final name in (decoded('author') ?? '').split(RegExp(r'\s+and\s+', caseSensitive: false)))
            if (name.trim().isNotEmpty) name.trim(),
        ],
        editors: [
          for (final name in (decoded('editor') ?? '').split(RegExp(r'\s+and\s+', caseSensitive: false)))
            if (name.trim().isNotEmpty) name.trim(),
        ],
        year: _yearOf(raw('year') ?? raw('date')),
        doi: raw('doi'),
        isbn: raw('isbn'),
        url: raw('url'),
        publisher: decoded('publisher') ?? decoded('school') ?? decoded('institution'),
        containerTitle: decoded('journal') ?? decoded('booktitle'),
        volume: raw('volume'),
        issue: raw('number'),
        pages: raw('pages'),
        issn: raw('issn'),
      ),
    );
  }
  return specs;
}
