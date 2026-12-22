import '../../core/utils/uuid7.dart';
import '../../data/models/node.dart';
import '../../data/models/property.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../../data/repositories/node_repository.dart';
import '../models/relay/operation_payloads.dart';
import 'markdown_ast.dart';
import 'sync_v2_service.dart';
import 'undo_journal.dart';

class ImportedMarkdownNode {
  const ImportedMarkdownNode({required this.id, required this.title});

  final String id;
  final String title;
}

class MarkdownFileReport {
  const MarkdownFileReport({
    required this.created,
    required this.existing,
    required this.warnings,
  });

  final List<ImportedMarkdownNode> created;
  final List<ImportedMarkdownNode> existing;
  final List<String> warnings;
}

class MarkdownImportService {
  MarkdownImportService(this._sync, this._cache);

  final SyncV2Service _sync;
  final NodeCacheRepository _cache;

  Future<MarkdownFileReport> importFile(
    String content, {
    String uuidConflictMode = 'block',
  }) async {
    final frontmatter = parseMarkdownFrontmatter(content);
    final metadata = frontmatter.metadata;
    final title = extractMarkdownTitle(metadata, frontmatter.body);
    final requestedId = metadata['uuid']?.toString();
    if (requestedId != null) {
      final existing = await _cache.getByUuid(requestedId);
      if (existing != null) {
        if (uuidConflictMode == 'block') {
          throw StateError('Node with UUID $requestedId already exists');
        }
        return MarkdownFileReport(
          created: const [],
          existing: [
            ImportedMarkdownNode(
              id: requestedId,
              title: existing.displayName.isEmpty
                  ? 'Untitled'
                  : existing.displayName,
            ),
          ],
          warnings: const [],
        );
      }
    }

    final classes = await _cache.getClasses();
    final classIds = <String>[];
    for (final entry in _metadataEntries(metadata['classes'])) {
      final value = _nameUuid(entry);
      final classNode = _classByValue(classes, value);
      if (classNode == null) {
        throw StateError('Unknown class: ${value.name ?? value.uuid ?? entry}');
      }
      classIds.add(classNode.uuid);
    }

    final ops = <UndoOpSpec>[];
    void op(String type, Map<String, dynamic> payload, List<String> affected) {
      ops.add(
        UndoOpSpec(opType: type, payload: payload, affectedNodeIds: affected),
      );
    }

    final tagIds = <String>[];
    for (final entry in _metadataEntries(metadata['tags'])) {
      final value = _nameUuid(entry);
      Node? tag;
      if (value.uuid != null) tag = await _cache.getByUuid(value.uuid!);
      tag ??= await _nodeByName(value.name);
      if (value.name != null && tag == null) {
        final id = Uuid7.generate();
        op(
          'object.create',
          OperationPayloads.objectCreate(
            objectId: id,
            name: value.name,
            isEmbedded: false,
          ),
          [id],
        );
        tagIds.add(id);
      } else if (tag != null) {
        tagIds.add(tag.uuid);
      } else {
        throw StateError('Tag could not be resolved: $entry');
      }
    }

    final nodeId = requestedId ?? Uuid7.generate();
    final isPage = metadata['is_page'] == null
        ? true
        : _truthy(metadata['is_page']);
    op(
      'object.create',
      OperationPayloads.objectCreate(
        objectId: nodeId,
        name: title,
        classIds: classIds,
        tagIds: tagIds,
        isEmbedded: !isPage,
      ),
      [nodeId, ...classIds, ...tagIds],
    );

    final icon = metadata['icon']?.toString();
    final color = metadata['color']?.toString();
    if (icon != null && color != null) {
      op(
        'object.update',
        OperationPayloads.objectUpdate(
          objectId: nodeId,
          icon: icon,
          color: color,
        ),
        [nodeId],
      );
    } else if (icon != null) {
      op(
        'object.update',
        OperationPayloads.objectUpdate(objectId: nodeId, icon: icon),
        [nodeId],
      );
    } else if (color != null) {
      op(
        'object.update',
        OperationPayloads.objectUpdate(objectId: nodeId, color: color),
        [nodeId],
      );
    }

    final warnings = <String>[];
    final properties = metadata['properties'];
    if (properties is Map) {
      final schemas = await _cache.getPropertySchemas();
      for (final entry in properties.entries) {
        final rawName = '${entry.key}';
        final schema = _schemaByName(schemas, rawName);
        if (schema == null) {
          warnings.add('No property named "$rawName" — value skipped');
          continue;
        }
        final coerced = await _coerceValue(schema, entry.value);
        if (coerced.error != null) {
          warnings.add('Property "$rawName": ${coerced.error} — value skipped');
          continue;
        }
        _composePropertyOps(nodeId, schema, coerced.value, op);
      }
    }

    final bodyAst = markdownBlockAst(frontmatter.body);
    if (bodyAst.isNotEmpty) {
      final bodyId = Uuid7.generate();
      op(
        'object.create',
        OperationPayloads.objectCreate(
          objectId: bodyId,
          parentId: nodeId,
          contentAst: bodyAst,
        ),
        [bodyId, nodeId],
      );
    }

    await _sync.emitLocalBatch(verb: 'import', ops: ops);
    return MarkdownFileReport(
      created: [ImportedMarkdownNode(id: nodeId, title: title)],
      existing: const [],
      warnings: warnings,
    );
  }

  List<Object?> _metadataEntries(Object? value) =>
      value is List ? value : const [];

  ({String? name, String? uuid}) _nameUuid(Object? entry) {
    if (entry is String) return (name: entry, uuid: null);
    if (entry is Map) {
      return (
        name: entry['name'] is String ? entry['name'] as String : null,
        uuid: entry['uuid'] is String ? entry['uuid'] as String : null,
      );
    }
    return (name: null, uuid: null);
  }

  Node? _classByValue(
    List<Node> classes,
    ({String? name, String? uuid}) value,
  ) {
    for (final node in classes) {
      if (value.uuid != null && node.uuid == value.uuid) return node;
      if (value.name != null &&
          node.displayName.trim().toLowerCase() ==
              value.name!.trim().toLowerCase()) {
        return node;
      }
    }
    return null;
  }

  Future<Node?> _nodeByName(String? name) async {
    if (name == null) return null;
    final matches = await _cache.searchNodes(name, limit: 50);
    for (final node in matches) {
      if (node.displayName.trim().toLowerCase() == name.trim().toLowerCase()) {
        return node;
      }
    }
    return null;
  }

  Property? _schemaByName(List<Property> schemas, String name) {
    for (final schema in schemas) {
      if (schema.name.trim().toLowerCase() == name.trim().toLowerCase()) {
        return schema;
      }
    }
    return null;
  }

  bool _truthy(Object? value) =>
      !(value == null || value == false || value == 0 || value == '');

  Future<({Object? value, String? error})> _coerceValue(
    Property schema,
    Object? raw,
  ) async {
    if (raw is List) {
      final values = <Object?>[];
      for (final part in raw) {
        final coerced = await _coerceValue(schema, part);
        if (coerced.error != null) return coerced;
        values.add(coerced.value);
      }
      return (value: values, error: null);
    }
    final scalar = await _coerceScalar(schema, raw);
    if (scalar.error != null || schema.type != 'datetime') return scalar;
    final chain = await NodeRepository(
      dio: _sync.dio,
      syncService: _sync,
    ).ensureDateChain(DateTime.parse(scalar.value as String));
    return (value: {'nodeId': chain.day}, error: null);
  }

  Future<({Object? value, String? error})> _coerceScalar(
    Property schema,
    Object? raw,
  ) async {
    switch (schema.type) {
      case 'boolean':
        if (raw is bool) return (value: raw, error: null);
        final key = '$raw'.trim().toLowerCase();
        if (key == 'true' || key == 'yes' || key == '1') {
          return (value: true, error: null);
        }
        if (key == 'false' || key == 'no' || key == '0') {
          return (value: false, error: null);
        }
        return (value: null, error: 'not a boolean ($raw)');
      case 'number':
        if (raw is num && raw.isFinite) return (value: raw, error: null);
        final value = num.tryParse('$raw'.trim());
        if ('$raw'.trim().isNotEmpty && value != null && value.isFinite) {
          return (value: value, error: null);
        }
        return (value: null, error: 'not a number ($raw)');
      case 'integer':
        if (raw is int) return (value: raw, error: null);
        final value = num.tryParse('$raw'.trim());
        if ('$raw'.trim().isNotEmpty &&
            value != null &&
            value.isFinite &&
            value == value.roundToDouble()) {
          return (value: value.toInt(), error: null);
        }
        return (value: null, error: 'not an integer ($raw)');
      case 'select':
      case 'multi_select':
        if (schema.options.isEmpty) {
          return (value: null, error: 'the schema has no options');
        }
        for (final option in schema.options) {
          if (option.name == '$raw') return (value: option.uuid, error: null);
        }
        for (final option in schema.options) {
          if (option.name.trim().toLowerCase() == '$raw'.trim().toLowerCase()) {
            return (value: option.uuid, error: null);
          }
        }
        return (value: null, error: 'no option named "$raw"');
      case 'datetime':
        final text = '$raw'.trim();
        if (raw is String && RegExp(r'^\d{4}-\d{2}-\d{2}$').hasMatch(text)) {
          return (value: text, error: null);
        }
        return (value: null, error: 'not an ISO date (YYYY-MM-DD): $raw');
      case 'object':
      case 'asset':
      case 'image':
        if (raw is Map && raw.containsKey('nodeId')) {
          return (value: raw, error: null);
        }
        final text = '$raw'.trim();
        if (RegExp(
          r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
          caseSensitive: false,
        ).hasMatch(text)) {
          final node = await _cache.getByUuid(text);
          return node == null
              ? (value: null, error: 'no node named or identified by "$text"')
              : (value: {'nodeId': text}, error: null);
        }
        final node = await _nodeByName(text);
        return node == null
            ? (value: null, error: 'no node named or identified by "$text"')
            : (value: {'nodeId': node.uuid}, error: null);
      case 'text':
      case 'email':
        if (raw is String || raw is num || raw is bool) {
          return (value: '$raw', error: null);
        }
        return (value: null, error: 'not a string ($raw)');
      default:
        return (
          value: null,
          error: 'import for "${schema.type}" properties is not supported',
        );
    }
  }

  void _composePropertyOps(
    String nodeId,
    Property schema,
    Object? value,
    void Function(String, Map<String, dynamic>, List<String>) op,
  ) {
    if (schema.type == 'text') {
      final values = value is List ? value : [value];
      final refs = <Map<String, String>>[];
      for (final part in values) {
        final carrierId = Uuid7.generate();
        op(
          'object.create',
          OperationPayloads.objectCreate(
            objectId: carrierId,
            parentId: nodeId,
            contentAst: [
              {'type': 'text', 'text': '$part'},
            ],
          ),
          [carrierId, nodeId],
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
}
