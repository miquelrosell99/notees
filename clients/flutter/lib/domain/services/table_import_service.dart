import '../../core/utils/uuid7.dart';
import '../../data/models/property.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../../data/repositories/node_repository.dart';
import '../models/relay/operation_payloads.dart';
import 'sync_v2_service.dart';
import 'table_csv.dart';
import 'undo_journal.dart';

class TableColumnMapping {
  const TableColumnMapping({
    required this.kind,
    required this.header,
    this.schema,
  });

  final String kind;
  final String header;
  final Property? schema;
}

class TableImportPreview {
  const TableImportPreview({
    required this.headers,
    required this.mappings,
    required this.rows,
    required this.createCount,
    required this.updateCount,
    required this.skipCount,
  });

  final List<String> headers;
  final List<TableColumnMapping> mappings;
  final List<List<String>> rows;
  final int createCount;
  final int updateCount;
  final int skipCount;

  List<String> get ignoredHeaders => [
    for (final mapping in mappings)
      if (mapping.kind == 'ignored') mapping.header,
  ];
}

class ImportCellFailure {
  const ImportCellFailure({
    required this.row,
    required this.column,
    required this.value,
    required this.error,
  });

  final int row;
  final String column;
  final String value;
  final String error;
}

class TableImportReport {
  const TableImportReport({
    required this.created,
    required this.updated,
    required this.skipped,
    required this.failures,
    required this.ignoredHeaders,
  });

  final int created;
  final int updated;
  final int skipped;
  final List<ImportCellFailure> failures;
  final List<String> ignoredHeaders;
}

class TableImportService {
  TableImportService(this._sync, this._cache);

  final SyncV2Service _sync;
  final NodeCacheRepository _cache;

  Future<TableImportPreview> planImport(String text) async {
    final matrix = parseCsvTable(text);
    if (matrix.isEmpty) {
      throw ArgumentError('the file has no rows — a header row is required');
    }
    final headers = matrix.first.map((cell) => cell.trim()).toList();
    if (headers.every((header) => header.isEmpty)) {
      throw ArgumentError('the first row is empty — a header row is required');
    }
    final schemas = await _cache.getPropertySchemas();
    final mappings = buildTableColumnMappings(headers, schemas);
    final rows = matrix.skip(1).toList();
    var creates = 0;
    var updates = 0;
    var skipped = 0;
    for (final row in rows) {
      final classification = _classifyRow(row, mappings);
      switch (classification) {
        case 'create':
          creates++;
        case 'update':
          updates++;
        default:
          skipped++;
      }
    }
    return TableImportPreview(
      headers: headers,
      mappings: mappings,
      rows: rows,
      createCount: creates,
      updateCount: updates,
      skipCount: skipped,
    );
  }

  Future<TableImportReport> applyImport(TableImportPreview preview) async {
    final failures = <ImportCellFailure>[];
    final ops = <UndoOpSpec>[];
    var created = 0;
    var updated = 0;
    var skipped = 0;
    final classes = await _cache.getClasses();
    final classIdsByName = <String, String>{
      for (final node in classes)
        node.displayName.trim().toLowerCase(): node.uuid,
    };
    final dateRepository = NodeRepository(dio: _sync.dio, syncService: _sync);

    void op(String type, Map<String, dynamic> payload, List<String> affected) {
      ops.add(
        UndoOpSpec(opType: type, payload: payload, affectedNodeIds: affected),
      );
    }

    List<String> resolveClasses(String raw, int sheetRow) {
      final ids = <String>[];
      for (final part in raw.split(',')) {
        final name = part.trim();
        if (name.isEmpty) continue;
        final id = classIdsByName[name.toLowerCase()];
        if (id == null) {
          failures.add(
            ImportCellFailure(
              row: sheetRow,
              column: 'class',
              value: name,
              error: 'no class with this name',
            ),
          );
        } else {
          ids.add(id);
        }
      }
      return ids;
    }

    for (var index = 0; index < preview.rows.length; index++) {
      final row = preview.rows[index];
      final sheetRow = index + 2;
      final uuid = _cell(row, _column(preview.mappings, 'uuid'));
      final title = _cell(row, _column(preview.mappings, 'title'));
      final classRaw = _cell(row, _column(preview.mappings, 'class'));
      final hasContent =
          title.isNotEmpty ||
          classRaw.isNotEmpty ||
          preview.mappings.asMap().entries.any(
            (entry) =>
                entry.value.kind == 'property' &&
                _cell(row, entry.key).isNotEmpty,
          );
      if (uuid.isEmpty && !hasContent) {
        skipped++;
        continue;
      }
      if (uuid.isNotEmpty) {
        final node = await _cache.getByUuid(uuid);
        if (node == null) {
          failures.add(
            ImportCellFailure(
              row: sheetRow,
              column: 'uuid',
              value: uuid,
              error: 'no node with this uuid',
            ),
          );
          continue;
        }
        if (title.isNotEmpty) {
          op(
            'object.update',
            OperationPayloads.objectUpdate(
              objectId: uuid,
              contentAst: [
                {'type': 'text', 'text': title},
              ],
            ),
            [uuid],
          );
        }
        for (final classId in resolveClasses(classRaw, sheetRow)) {
          op(
            'object.create',
            OperationPayloads.objectCreate(objectId: uuid, classIds: [classId]),
            [uuid, classId],
          );
        }
        for (final entry in preview.mappings.asMap().entries) {
          final mapping = entry.value;
          if (mapping.kind != 'property') continue;
          await _composeProperty(
            uuid,
            mapping.schema!,
            _cell(row, entry.key),
            sheetRow,
            mapping.header,
            failures,
            op,
            dateRepository,
          );
        }
        updated++;
      } else {
        final classIds = resolveClasses(classRaw, sheetRow);
        final id = Uuid7.generate();
        op(
          'object.create',
          OperationPayloads.objectCreate(
            objectId: id,
            name: title.isEmpty ? null : title,
            classIds: classIds,
          ),
          [id, ...classIds],
        );
        for (final entry in preview.mappings.asMap().entries) {
          final mapping = entry.value;
          if (mapping.kind != 'property') continue;
          await _composeProperty(
            id,
            mapping.schema!,
            _cell(row, entry.key),
            sheetRow,
            mapping.header,
            failures,
            op,
            dateRepository,
          );
        }
        created++;
      }
    }
    await _sync.emitLocalBatch(verb: 'import', ops: ops);
    return TableImportReport(
      created: created,
      updated: updated,
      skipped: skipped,
      failures: failures,
      ignoredHeaders: preview.ignoredHeaders,
    );
  }

  Future<void> _composeProperty(
    String nodeId,
    Property schema,
    String raw,
    int sheetRow,
    String header,
    List<ImportCellFailure> failures,
    void Function(String, Map<String, dynamic>, List<String>) op,
    NodeRepository dateRepository,
  ) async {
    if (raw.isEmpty) {
      final held = await _cache.getEffectiveProperties(nodeId);
      for (final row in held.where(
        (row) => row.propertySchemaId == schema.uuid,
      )) {
        op(
          'property.unset',
          OperationPayloads.propertyUnset(
            objectId: nodeId,
            propertySchemaId: schema.uuid,
            elementId: row.elementId.isEmpty ? null : row.elementId,
            idx: row.idx,
          ),
          [nodeId, schema.uuid],
        );
      }
      return;
    }
    final coerced = await _coerce(schema, raw);
    if (coerced.error != null) {
      failures.add(
        ImportCellFailure(
          row: sheetRow,
          column: header,
          value: raw,
          error: coerced.error!,
        ),
      );
      return;
    }
    final value = coerced.value;
    if (schema.type == 'datetime') {
      final values = value is List ? value : [value];
      final refs = <Map<String, String>>[];
      for (final iso in values) {
        final chain = await dateRepository.ensureDateChain(
          DateTime.parse(iso as String),
        );
        refs.add({'nodeId': chain.day});
      }
      op(
        'property.set',
        OperationPayloads.propertySet(
          objectId: nodeId,
          propertySchemaId: schema.uuid,
          value: value is List ? refs : refs.single,
        ),
        [nodeId, schema.uuid],
      );
      return;
    }
    if (schema.type == 'text') {
      final parts = value is List ? value : [value];
      final refs = <Map<String, String>>[];
      for (final part in parts) {
        final carrierId = Uuid7.generate();
        op(
          'object.create',
          OperationPayloads.objectCreate(
            objectId: carrierId,
            parentId: nodeId,
            contentAst: [
              {'type': 'text', 'text': part as String},
            ],
          ),
          [nodeId, carrierId],
        );
        refs.add({'nodeId': carrierId});
      }
      op(
        'property.set',
        OperationPayloads.propertySet(
          objectId: nodeId,
          propertySchemaId: schema.uuid,
          value: value is List ? refs : refs.single,
        ),
        [nodeId, schema.uuid],
      );
      return;
    }
    op(
      'property.set',
      OperationPayloads.propertySet(
        objectId: nodeId,
        propertySchemaId: schema.uuid,
        value: value,
      ),
      [nodeId, schema.uuid],
    );
  }

  Future<_CoerceResult> _coerce(Property schema, String raw) async {
    if (schema.multi) {
      final values = <dynamic>[];
      for (final part in raw.split(',')) {
        final text = part.trim();
        if (text.isEmpty) continue;
        final one = await _coerceSingle(schema, text);
        if (one.error != null) return one;
        values.add(one.value);
      }
      return _CoerceResult(value: values);
    }
    return _coerceSingle(schema, raw.trim());
  }

  Future<_CoerceResult> _coerceSingle(Property schema, String text) async {
    switch (schema.type) {
      case 'boolean':
        final key = text.toLowerCase();
        if (const {'true', 'yes', '1'}.contains(key)) {
          return const _CoerceResult(value: true);
        }
        if (const {'false', 'no', '0'}.contains(key)) {
          return const _CoerceResult(value: false);
        }
        return _CoerceResult(error: 'not a boolean ("$text")');
      case 'number':
        final value = num.tryParse(text);
        if (value != null && value.isFinite) {
          return _CoerceResult(value: value);
        }
        return _CoerceResult(error: 'not a number ("$text")');
      case 'integer':
        final value = num.tryParse(text);
        if (value != null && value.isFinite && value == value.round()) {
          return _CoerceResult(value: value);
        }
        return _CoerceResult(error: 'not an integer ("$text")');
      case 'select':
      case 'multi_select':
        if (schema.options.isEmpty) {
          return const _CoerceResult(error: 'the schema has no options');
        }
        for (final option in schema.options) {
          if (option.name == text) return _CoerceResult(value: option.uuid);
        }
        for (final option in schema.options) {
          if (option.name.toLowerCase() == text.toLowerCase()) {
            return _CoerceResult(value: option.uuid);
          }
        }
        return _CoerceResult(error: 'no option named "$text"');
      case 'datetime':
        if (RegExp(r'^\d{4}-\d{2}-\d{2}$').hasMatch(text)) {
          return _CoerceResult(value: text);
        }
        return _CoerceResult(error: 'not an ISO date (YYYY-MM-DD): "$text"');
      case 'object':
        final matches = await _cache.searchNodes(text, limit: 20);
        final exact = matches
            .where((node) => node.displayName.trim() == text)
            .toList();
        if (exact.length == 1) {
          return _CoerceResult(value: {'nodeId': exact.single.uuid});
        }
        final folded = matches
            .where(
              (node) =>
                  node.displayName.trim().toLowerCase() == text.toLowerCase(),
            )
            .toList();
        if (folded.length == 1) {
          return _CoerceResult(value: {'nodeId': folded.single.uuid});
        }
        return _CoerceResult(
          error: exact.length + folded.length > 1
              ? 'node name "$text" is ambiguous'
              : 'no node named "$text"',
        );
      case 'text':
      case 'email':
        return _CoerceResult(value: text);
      default:
        return _CoerceResult(
          error: 'import for "${schema.type}" properties is not supported',
        );
    }
  }
}

class _CoerceResult {
  const _CoerceResult({this.value, this.error});

  final dynamic value;
  final String? error;
}

List<TableColumnMapping> buildTableColumnMappings(
  List<String> headers,
  List<Property> schemas,
) {
  final byName = {
    for (final schema in schemas) schema.name.trim().toLowerCase(): schema,
  };
  return headers.map((header) {
    final key = header.trim().toLowerCase();
    if (key == 'uuid') {
      return TableColumnMapping(kind: 'uuid', header: header);
    }
    if (key == 'class' || key == 'classes') {
      return TableColumnMapping(kind: 'class', header: header);
    }
    if (key == 'name' || key == 'title') {
      return TableColumnMapping(kind: 'title', header: header);
    }
    final schema = byName[key];
    return schema == null
        ? TableColumnMapping(kind: 'ignored', header: header)
        : TableColumnMapping(kind: 'property', header: header, schema: schema);
  }).toList();
}

int _column(List<TableColumnMapping> mappings, String kind) =>
    mappings.indexWhere((mapping) => mapping.kind == kind);

String _cell(List<String> row, int index) =>
    index < 0 || index >= row.length ? '' : row[index].trim();

String _classifyRow(List<String> row, List<TableColumnMapping> mappings) {
  if (_cell(row, _column(mappings, 'uuid')).isNotEmpty) return 'update';
  if (_cell(row, _column(mappings, 'title')).isNotEmpty) return 'create';
  if (_cell(row, _column(mappings, 'class')).isNotEmpty) return 'create';
  for (var index = 0; index < mappings.length; index++) {
    if (mappings[index].kind == 'property' && _cell(row, index).isNotEmpty) {
      return 'create';
    }
  }
  return 'skip';
}
