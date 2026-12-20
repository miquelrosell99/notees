import '../../core/constants/system.dart';
import '../../data/repositories/node_repository.dart';
import 'display_template.dart';
import 'source_service.dart';

class SourceMatrixField {
  const SourceMatrixField(this.schemaId, this.name);

  final String schemaId;
  final String name;
}

class SourceMatrixRow {
  const SourceMatrixRow(this.id, this.title, this.cells);

  final String id;
  final String title;
  final Map<String, String> cells;
}

class SourceMatrixData {
  const SourceMatrixData(this.fields, this.rows);

  final List<SourceMatrixField> fields;
  final List<SourceMatrixRow> rows;
}

String comparisonTitleFor(Iterable<String> titles) {
  final all = titles.toList();
  if (all.isEmpty) return 'Comparison';
  final names = all.where((title) => title.trim().isNotEmpty).toList();
  if (names.isEmpty) return 'Comparison — ${all.length} sources';
  if (names.length == 1) return 'Comparison — ${names.first}';
  final base = 'Comparison — ${names[0]} vs ${names[1]}';
  return names.length > 2 ? '$base (+${names.length - 2} more)' : base;
}

String matrixCsv(List<SourceMatrixField> fields, List<SourceMatrixRow> rows) {
  String cell(String value) {
    final escaped = value.replaceAll('"', '""');
    return RegExp(r'[",\r\n]').hasMatch(escaped) ? '"$escaped"' : escaped;
  }

  final lines = [
    ['Title', ...fields.map((field) => field.name)],
    for (final row in rows)
      [row.title, ...fields.map((field) => row.cells[field.schemaId] ?? '')],
  ];
  return '﻿${lines.map((line) => line.map(cell).join(',')).join('\r\n')}\r\n';
}

class SourceMatrixService {
  SourceMatrixService(this._repo)
    : _display = DisplayTemplateResolver(
        NodeRepositoryDisplayTemplateBackend(_repo),
      );

  final NodeRepository _repo;
  final DisplayTemplateResolver _display;

  Future<SourceMatrixData> load(List<String> ids) async {
    final schemaIds = <String>{};
    final familyClassIds = [
      SystemClassUuids.source,
      ...sourceTypeClassUuids.values,
    ];
    for (final classId in familyClassIds) {
      final bindings = await _repo.fetchClassBindingDefinitions(classId);
      for (final binding in bindings.direct) {
        if (binding.active) schemaIds.add(binding.propertyUuid);
      }
    }
    for (final id in ids) {
      if (await _repo.getCachedNode(id) == null) continue;
      for (final row in await _repo.fetchEffectiveProperties(id)) {
        if (row.source == 'authored' && !_empty(row.value)) {
          schemaIds.add(row.propertySchemaId);
        }
      }
    }
    final schemas = await _repo.syncService!.cache.getPropertySchemas();
    final names = {for (final schema in schemas) schema.uuid: schema.name};
    const fallbacks = <String, String>{
      SystemPropertyUuids.authors: 'Authors',
      SystemPropertyUuids.editors: 'Editors',
      SystemPropertyUuids.linkedAuthors: 'Linked authors',
      SystemPropertyUuids.publicationTitle: 'Publication title',
      SystemPropertyUuids.bookTitle: 'Book title',
      SystemPropertyUuids.proceedingsTitle: 'Proceedings title',
      SystemPropertyUuids.websiteTitle: 'Website title',
      SystemPropertyUuids.publicationDate: 'Publication date',
      SystemPropertyUuids.doi: 'DOI',
      SystemPropertyUuids.isbn: 'ISBN',
      SystemPropertyUuids.citekey: 'Citekey',
      SystemPropertyUuids.attachments: 'Attachments',
    };
    final fields = [
      for (final schemaId in schemaIds)
        SourceMatrixField(
          schemaId,
          names[schemaId] ?? fallbacks[schemaId] ?? schemaId,
        ),
    ]..sort((a, b) => a.name.compareTo(b.name));

    final rows = <SourceMatrixRow>[];
    for (final id in ids) {
      final node = await _repo.getCachedNode(id);
      if (node == null || node.isClass) continue;
      final cells = <String, String>{};
      for (final row in await _repo.fetchEffectiveProperties(id)) {
        if (row.source != 'authored') continue;
        final text = await _display.displayPropertyValue(row);
        if (text.isEmpty) continue;
        cells[row.propertySchemaId] = cells[row.propertySchemaId] == null
            ? text
            : '${cells[row.propertySchemaId]}; $text';
      }
      rows.add(
        SourceMatrixRow(
          id,
          node.displayName.isEmpty ? 'Untitled' : node.displayName,
          cells,
        ),
      );
    }
    return SourceMatrixData(fields, rows);
  }

  bool _empty(dynamic value) =>
      value == null || (value is String && value.trim().isEmpty);
}
