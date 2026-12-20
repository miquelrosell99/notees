import '../../data/models/node.dart';

class SourceEntry {
  const SourceEntry({
    required this.node,
    required this.classKey,
    required this.typeLabel,
    required this.typeKeys,
    this.authors = const [],
    this.year,
    this.venue = '',
    this.citekey = '',
    this.doi = '',
    this.isbn = '',
    this.pmid = '',
    this.readingState,
    this.attachmentCount = 0,
    this.fields = const {},
    this.fieldNames = const {},
  });

  final Node node;
  final String classKey;
  final String typeLabel;
  final Set<String> typeKeys;
  final List<String> authors;
  final int? year;
  final String venue;
  final String citekey;
  final String doi;
  final String isbn;
  final String pmid;
  final String? readingState;
  final int attachmentCount;
  final Map<String, List<String>> fields;
  final Map<String, List<String>> fieldNames;

  String get id => node.uuid;
  String get title => node.displayName.isEmpty ? 'Untitled' : node.displayName;
  String get authorsText => authors.join('; ');

  SourceEntry copyWith({String? citekey}) => SourceEntry(
    node: node,
    classKey: classKey,
    typeLabel: typeLabel,
    typeKeys: typeKeys,
    authors: authors,
    year: year,
    venue: venue,
    citekey: citekey ?? this.citekey,
    doi: doi,
    isbn: isbn,
    pmid: pmid,
    readingState: readingState,
    attachmentCount: attachmentCount,
    fields: fields,
    fieldNames: fieldNames,
  );

  bool matches(String query, String? type) {
    if (type != null && !typeKeys.contains(type)) return false;
    final needle = query.trim().toLowerCase();
    if (needle.isEmpty) return true;
    return title.toLowerCase().contains(needle) ||
        authorsText.toLowerCase().contains(needle) ||
        citekey.toLowerCase().contains(needle);
  }
}

class SourceFacet {
  const SourceFacet({
    required this.classKey,
    required this.label,
    required this.count,
    required this.archived,
  });

  final String classKey;
  final String label;
  final int count;
  final bool archived;
}

class SourceLibrary {
  const SourceLibrary({required this.entries, required this.facets});

  final List<SourceEntry> entries;
  final List<SourceFacet> facets;
}

enum SourceSortField { title, authors, year, venue, citekey }

enum SourceSortDirection { asc, desc }

class SourceSort {
  const SourceSort(this.field, this.direction);

  final SourceSortField field;
  final SourceSortDirection direction;

  String get queryValue => '${field.name}:${direction.name}';

  static SourceSort? parse(String? value) {
    if (value == null || value.isEmpty) return null;
    final match = RegExp(r'^([a-z][a-z0-9_]*):(asc|desc)$').firstMatch(value);
    if (match == null) return null;
    final field = SourceSortField.values
        .where((candidate) => candidate.name == match.group(1))
        .firstOrNull;
    if (field == null) return null;
    return SourceSort(
      field,
      match.group(2) == 'desc'
          ? SourceSortDirection.desc
          : SourceSortDirection.asc,
    );
  }
}

List<SourceEntry> sortSourceEntries(
  Iterable<SourceEntry> source,
  SourceSort? sort,
) {
  final field = sort?.field ?? SourceSortField.title;
  final sign = sort?.direction == SourceSortDirection.desc ? -1 : 1;
  final entries = source.toList();
  entries.sort((a, b) {
    var result = 0;
    if (field == SourceSortField.year) {
      if (a.year == null && b.year != null) return 1;
      if (a.year != null && b.year == null) return -1;
      if (a.year != null && b.year != null) {
        result = a.year!.compareTo(b.year!) * sign;
      }
    } else {
      final av = switch (field) {
        SourceSortField.title => a.title,
        SourceSortField.authors => a.authorsText,
        SourceSortField.venue => a.venue,
        SourceSortField.citekey => a.citekey,
        SourceSortField.year => '',
      };
      final bv = switch (field) {
        SourceSortField.title => b.title,
        SourceSortField.authors => b.authorsText,
        SourceSortField.venue => b.venue,
        SourceSortField.citekey => b.citekey,
        SourceSortField.year => '',
      };
      if (av.isEmpty && bv.isNotEmpty) return 1;
      if (av.isNotEmpty && bv.isEmpty) return -1;
      if (av.isNotEmpty && bv.isNotEmpty) {
        result = av.toLowerCase().compareTo(bv.toLowerCase()) * sign;
      }
    }
    return result != 0 ? result : a.id.compareTo(b.id);
  });
  return entries;
}
