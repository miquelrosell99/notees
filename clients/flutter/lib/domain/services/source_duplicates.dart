import 'package:diacritic/diacritic.dart';

import '../models/source_entry.dart';

class SourceDuplicateGroup {
  const SourceDuplicateGroup(this.members);

  final List<SourceEntry> members;

  ({String label, String? detail}) get basis {
    String? shared(
      String Function(SourceEntry row) read,
      String Function(String value) normalize,
    ) {
      final values = members.map((row) => normalize(read(row))).toList();
      if (values.any((value) => value.isEmpty)) return null;
      return values.toSet().length == 1 ? values.first : null;
    }

    final doi = shared((row) => row.doi, (value) => value.trim().toLowerCase());
    if (doi != null) return (label: 'Matching DOI', detail: doi);
    final isbn = shared(
      (row) => row.isbn,
      (value) => value
          .trim()
          .replaceAll(RegExp(r'[^0-9x]', caseSensitive: false), '')
          .toUpperCase(),
    );
    if (isbn != null) return (label: 'Matching ISBN', detail: isbn);
    final citekey = shared(
      (row) => row.citekey,
      (value) => value.trim().toLowerCase(),
    );
    if (citekey != null) {
      return (label: 'Matching citekey', detail: citekey);
    }
    return (label: 'Similar title', detail: null);
  }
}

String normalizeSourceTitleText(String value) =>
    removeDiacritics(value.toLowerCase())
        .replaceAll(RegExp(r'[\p{P}\p{S}]+', unicode: true), ' ')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();

String _firstAuthorToken(String authorsText) {
  final match = RegExp(r'[^,;\s]+').firstMatch(authorsText);
  return match == null ? '' : normalizeSourceTitleText(match.group(0)!);
}

List<SourceDuplicateGroup> groupSourceDuplicates(Iterable<SourceEntry> source) {
  final rows = source.toList();
  final parent = List.generate(rows.length, (index) => index);
  int find(int index) {
    var root = index;
    while (parent[root] != root) {
      root = parent[root];
    }
    while (parent[index] != root) {
      final next = parent[index];
      parent[index] = root;
      index = next;
    }
    return root;
  }

  void union(int a, int b) {
    final ra = find(a);
    final rb = find(b);
    if (ra != rb) parent[ra > rb ? ra : rb] = ra < rb ? ra : rb;
  }

  final buckets = <String, List<int>>{};
  void add(String bucket, int index) {
    buckets.putIfAbsent(bucket, () => []).add(index);
  }

  for (var index = 0; index < rows.length; index++) {
    final row = rows[index];
    final doi = row.doi.trim().toLowerCase();
    final isbn = row.isbn
        .trim()
        .replaceAll(RegExp(r'[^0-9x]', caseSensitive: false), '')
        .toUpperCase();
    final citekey = row.citekey.trim().toLowerCase();
    final title = normalizeSourceTitleText(row.title);
    final author = _firstAuthorToken(row.authorsText);
    if (doi.isNotEmpty) add('doi\u0000$doi', index);
    if (isbn.isNotEmpty) add('isbn\u0000$isbn', index);
    if (citekey.isNotEmpty) add('citekey\u0000$citekey', index);
    if (title.isNotEmpty) {
      if (row.year != null) {
        add('title-year\u0000$title\u0000${row.year}', index);
      }
      if (author.isNotEmpty) {
        add('title-author\u0000$title\u0000$author', index);
      }
    }
  }
  for (final members in buckets.values) {
    for (var index = 1; index < members.length; index++) {
      union(members.first, members[index]);
    }
  }

  final byRoot = <int, List<int>>{};
  for (var index = 0; index < rows.length; index++) {
    byRoot.putIfAbsent(find(index), () => []).add(index);
  }
  final groups = byRoot.values
      .where((members) => members.length >= 2)
      .map(
        (members) => SourceDuplicateGroup(
          [for (final index in members) rows[index]]
            ..sort((a, b) => a.id.compareTo(b.id)),
        ),
      )
      .toList();
  groups.sort((a, b) => a.members.first.id.compareTo(b.members.first.id));
  return groups;
}
