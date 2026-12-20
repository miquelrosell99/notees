import 'dart:convert';

import 'package:uuid/uuid.dart';

import '../../core/utils/ast_stringifier.dart';
import '../../data/models/node.dart';
import '../../data/repositories/node_cache_repository.dart';
import 'sync_v2_service.dart';
import 'undo_journal.dart';

class MergeGuardError implements Exception {
  const MergeGuardError(this.message);

  final String message;

  @override
  String toString() => message;
}

class MergeStalePreviewError implements Exception {
  const MergeStalePreviewError(this.message);

  final String message;

  @override
  String toString() => message;
}

class MergePlanSummary {
  MergePlanSummary({
    this.childrenMoved = 0,
    this.classesRemapped = 0,
    this.tagsRemapped = 0,
    this.propertiesCopied = 0,
    this.propertiesSkipped = 0,
    this.contentLinksRewritten = 0,
    this.propertyValuesRewritten = 0,
    this.standaloneChildrenRelocated = 0,
    this.aliasesRepointed = 0,
    this.collectionsRemapped = 0,
    this.fieldsCopied = 0,
  });

  int childrenMoved;
  int classesRemapped;
  int tagsRemapped;
  int propertiesCopied;
  int propertiesSkipped;
  int contentLinksRewritten;
  int propertyValuesRewritten;
  int standaloneChildrenRelocated;
  int aliasesRepointed;
  int collectionsRemapped;
  int fieldsCopied;

  void add(MergePlanSummary other) {
    childrenMoved += other.childrenMoved;
    classesRemapped += other.classesRemapped;
    tagsRemapped += other.tagsRemapped;
    propertiesCopied += other.propertiesCopied;
    propertiesSkipped += other.propertiesSkipped;
    contentLinksRewritten += other.contentLinksRewritten;
    propertyValuesRewritten += other.propertyValuesRewritten;
    standaloneChildrenRelocated += other.standaloneChildrenRelocated;
    aliasesRepointed += other.aliasesRepointed;
    collectionsRemapped += other.collectionsRemapped;
    fieldsCopied += other.fieldsCopied;
  }

  String get line {
    final parts = <String>[
      for (final entry in [
        (childrenMoved, 'child moved', 'children moved'),
        (classesRemapped, 'class remapped', 'classes remapped'),
        (tagsRemapped, 'tag remapped', 'tags remapped'),
        (propertiesCopied, 'property copied', 'properties copied'),
        (propertiesSkipped, 'property skipped', 'properties skipped'),
        (
          contentLinksRewritten,
          'content link rewritten',
          'content links rewritten',
        ),
        (
          propertyValuesRewritten,
          'property value rewritten',
          'property values rewritten',
        ),
        (standaloneChildrenRelocated, 'block relocated', 'blocks relocated'),
        (aliasesRepointed, 'alias repointed', 'aliases repointed'),
        (collectionsRemapped, 'collection remapped', 'collections remapped'),
        (fieldsCopied, 'field copied', 'fields copied'),
      ])
        if (entry.$1 > 0) '${entry.$1} ${entry.$1 == 1 ? entry.$2 : entry.$3}',
    ];
    return parts.isEmpty
        ? 'Nothing to move — the sources merge away as-is.'
        : parts.join(' · ');
  }
}

class MergePlanOp {
  const MergePlanOp(this.opType, this.payload, this.affectedNodeIds);

  final String opType;
  final Map<String, dynamic> payload;
  final List<String> affectedNodeIds;

  UndoOpSpec toSpec() => UndoOpSpec(
    opType: opType,
    payload: payload,
    affectedNodeIds: affectedNodeIds,
  );
}

class MergePlan {
  const MergePlan(this.sourceId, this.targetId, this.ops, this.summary);

  final String sourceId;
  final String targetId;
  final List<MergePlanOp> ops;
  final MergePlanSummary summary;

  String get fingerprint => _canonicalJson({
    'sourceId': sourceId,
    'targetId': targetId,
    'ops': [
      for (final op in ops)
        {
          'opType': op.opType,
          'payload': {
            for (final entry in op.payload.entries)
              if (entry.key != 'elementId') entry.key: entry.value,
          },
        },
    ],
  });
}

String _canonicalJson(dynamic value) {
  if (value is List) return '[${value.map(_canonicalJson).join(',')}]';
  if (value is Map) {
    final keys = value.keys.map((key) => '$key').toList()..sort();
    return '{${keys.map((key) => '${jsonEncode(key)}:${_canonicalJson(value[key])}').join(',')}}';
  }
  return jsonEncode(value);
}

dynamic _decode(dynamic raw) {
  if (raw is! String) return raw;
  try {
    return jsonDecode(raw);
  } catch (_) {
    return raw;
  }
}

dynamic _rewriteNodeRefs(dynamic value, String from, String to) {
  if (value is List) {
    return [for (final entry in value) _rewriteNodeRefs(entry, from, to)];
  }
  if (value is Map) {
    return {
      for (final entry in value.entries)
        entry.key.toString(): entry.key == 'nodeId' && entry.value == from
            ? to
            : _rewriteNodeRefs(entry.value, from, to),
    };
  }
  return value;
}

bool _referencesNode(dynamic value, String id) {
  if (value is List) return value.any((entry) => _referencesNode(entry, id));
  if (value is Map) {
    return value.entries.any(
      (entry) =>
          (entry.key == 'nodeId' && entry.value == id) ||
          _referencesNode(entry.value, id),
    );
  }
  return false;
}

(List<Map<String, dynamic>>, bool) _rewriteMentions(
  dynamic source,
  String from,
  String to,
) {
  var changed = false;
  dynamic walk(dynamic value) {
    if (value is List) return [for (final entry in value) walk(entry)];
    if (value is Map) {
      return {
        for (final entry in value.entries)
          entry.key.toString():
              entry.key == 'targetNodeId' &&
                  value['type'] == 'mention' &&
                  entry.value == from
              ? () {
                  changed = true;
                  return to;
                }()
              : walk(entry.value),
      };
    }
    return value;
  }

  final rewritten = walk(source) as List;
  return (rewritten.cast<Map<String, dynamic>>(), changed);
}

class NodeMergeService {
  const NodeMergeService(this._sync);

  final SyncV2Service _sync;
  NodeCacheRepository get _cache => _sync.cache;

  Future<MergePlan> preview(String sourceId, String targetId) =>
      _plan(sourceId, targetId);

  Future<void> apply(MergePlan preview) async {
    final fresh = await _plan(preview.sourceId, preview.targetId);
    if (fresh.fingerprint != preview.fingerprint) {
      throw const MergeStalePreviewError(
        'The library changed since the merge preview — review the merge again before applying.',
      );
    }
    await _sync.emitLocalBatch(
      verb: 'merge sources',
      ops: [for (final op in preview.ops) op.toSpec()],
    );
    await _sync.flush();
  }

  Future<MergePlan> _plan(String sourceId, String targetId) async {
    final db = await _sync.database.database;
    final source = await _mustGet(sourceId, 'source');
    final target = await _mustGet(targetId, 'target');
    if (sourceId == targetId) {
      throw const MergeGuardError('Merge source and target must differ.');
    }
    if (await _isInSubtree(sourceId, targetId)) {
      throw const MergeGuardError(
        'The merge target is inside the source subtree — trashing the source would trash the target.',
      );
    }
    final nonEmptyCollection = await db.query(
      'collection_member',
      columns: ['collection_id'],
      where: 'collection_id = ? AND present = 1',
      whereArgs: [sourceId],
      limit: 1,
    );
    if (nonEmptyCollection.isNotEmpty) {
      throw const MergeGuardError(
        'The merge source is a non-empty collection — collection merges are not supported.',
      );
    }

    final ops = <MergePlanOp>[];
    final summary = MergePlanSummary();
    void add(
      String opType,
      Map<String, dynamic> payload, {
      String? objectId,
      List<String> extra = const [],
    }) {
      ops.add(
        MergePlanOp(
          opType,
          payload,
          {sourceId, targetId, ?objectId, ...extra}.toList(),
        ),
      );
    }

    final children = await _cache.getChildren(sourceId);
    final targetIsPage = _isPage(target);
    final relocationParent = targetIsPage
        ? null
        : await _nearestPageRoleAncestor(target.parentUuid);
    final previousByParent = <String, String>{};
    for (final child in children) {
      var parentId = targetId;
      if (!targetIsPage && child.isEmbedded == false) {
        if (relocationParent == null) {
          throw MergeGuardError(
            'The target renders as a block and has no page-role ancestor for standalone child ${child.uuid}.',
          );
        }
        parentId = relocationParent;
        summary.standaloneChildrenRelocated++;
      }
      add(
        'object.move',
        {
          'objectId': child.uuid,
          'parentId': parentId,
          'afterId': ?previousByParent[parentId],
        },
        objectId: child.uuid,
        extra: [parentId],
      );
      previousByParent[parentId] = child.uuid;
    }
    summary.childrenMoved = children.length;

    for (final classId in source.classesUuid) {
      add('object.create', {
        'objectId': targetId,
        'classIds': [classId],
      }, objectId: targetId);
      add('class.unassign', {
        'objectId': sourceId,
        'classId': classId,
      }, objectId: sourceId);
    }
    for (final tagId in source.tagsUuid) {
      add('object.create', {
        'objectId': targetId,
        'tagIds': [tagId],
      }, objectId: targetId);
      add('tag.unassign', {
        'objectId': sourceId,
        'tagId': tagId,
      }, objectId: sourceId);
    }
    summary.classesRemapped = source.classesUuid.length;
    summary.tagsRemapped = source.tagsUuid.length;

    final schemas = {
      for (final row in await db.query(
        'property_schema',
        columns: ['uuid', 'multi'],
      ))
        row['uuid'] as String: (row['multi'] as num?)?.toInt() == 1,
    };
    final sourceRows = await _cache.visiblePropertyValueRows(sourceId);
    final targetRows = await _cache.visiblePropertyValueRows(targetId);
    final targetValues = <String, Set<String>>{};
    for (final row in targetRows) {
      targetValues
          .putIfAbsent(row['property_schema_id'] as String, () => {})
          .add(_canonicalJson(_decode(row['value'])));
    }
    for (final row in sourceRows) {
      final schemaId = row['property_schema_id'] as String;
      final multi = schemas[schemaId] == true;
      final existing = targetValues[schemaId];
      if (!multi && existing != null && existing.isNotEmpty) {
        summary.propertiesSkipped++;
        continue;
      }
      final value = _rewriteNodeRefs(_decode(row['value']), sourceId, targetId);
      final rawMetadata = row['metadata'];
      add('property.set', {
        'objectId': targetId,
        'propertySchemaId': schemaId,
        'value': value,
        'idx': (row['idx'] as num?)?.toInt() ?? 0,
        if (multi) 'elementId': const Uuid().v7(),
        if (rawMetadata != null)
          'metadata': _rewriteNodeRefs(
            _decode(rawMetadata),
            sourceId,
            targetId,
          ),
      }, objectId: targetId);
      targetValues.putIfAbsent(schemaId, () => {}).add(_canonicalJson(value));
      summary.propertiesCopied++;
    }

    final mentionRows = await db.query(
      'edge',
      columns: ['source_id'],
      where: 'type = ? AND target_id = ?',
      whereArgs: ['mention', sourceId],
      groupBy: 'source_id',
    );
    for (final row in mentionRows) {
      final referrerId = row['source_id'] as String;
      if (referrerId == sourceId) continue;
      final referrer = await _cache.getByUuid(referrerId);
      if (referrer == null || !_active(referrer)) continue;
      final (ast, changed) = _rewriteMentions(
        contentTokensFromSource(referrer.name),
        sourceId,
        targetId,
      );
      if (!changed) continue;
      add('object.update', {
        'objectId': referrerId,
        'contentAst': ast,
      }, objectId: referrerId);
      summary.contentLinksRewritten++;
    }

    final aliasRows = await db.query(
      'node_cache',
      columns: ['uuid'],
      where: 'aliased_node_id = ? AND is_deleted = 0 AND is_archived = 0',
      whereArgs: [sourceId],
    );
    for (final row in aliasRows) {
      final aliasId = row['uuid'] as String;
      add('object.update', {
        'objectId': aliasId,
        'aliasedNodeId': targetId,
      }, objectId: aliasId);
    }
    summary.aliasesRepointed = aliasRows.length;

    final refRows = await _cache.visiblePropertyValueRows(null);
    final carrierIds = {
      for (final row in refRows) row['node_uuid'] as String,
    }.toList();
    final carriers = {
      for (final node in await _cache.getByUuids(carrierIds)) node.uuid: node,
    };
    final uuidShape = RegExp(
      r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
      caseSensitive: false,
    );
    for (final row in refRows) {
      final carrierId = row['node_uuid'] as String;
      if (carrierId == sourceId || !_active(carriers[carrierId])) continue;
      final value = _decode(row['value']);
      final metadata = _decode(row['metadata']);
      final valueChanged = _referencesNode(value, sourceId);
      final metadataChanged = _referencesNode(metadata, sourceId);
      if (!valueChanged && !metadataChanged) continue;
      final elementId = row['id'] as String;
      add('property.set', {
        'objectId': carrierId,
        'propertySchemaId': row['property_schema_id'],
        'value': valueChanged
            ? _rewriteNodeRefs(value, sourceId, targetId)
            : value,
        'idx': (row['idx'] as num?)?.toInt() ?? 0,
        if (uuidShape.hasMatch(elementId)) 'elementId': elementId,
        if (row['metadata'] != null)
          'metadata': metadataChanged
              ? _rewriteNodeRefs(metadata, sourceId, targetId)
              : metadata,
      }, objectId: carrierId);
      summary.propertyValuesRewritten++;
    }

    final memberships = await db.query(
      'collection_member',
      columns: ['collection_id'],
      where: 'object_id = ? AND present = 1',
      whereArgs: [sourceId],
    );
    for (final row in memberships) {
      final collectionId = row['collection_id'] as String;
      add(
        'collection.member.add',
        {'collectionId': collectionId, 'objectId': targetId},
        objectId: targetId,
        extra: [collectionId],
      );
      add(
        'collection.member.remove',
        {'collectionId': collectionId, 'objectId': sourceId},
        objectId: sourceId,
        extra: [collectionId],
      );
    }
    summary.collectionsRemapped = memberships.length;

    final fields = <String, dynamic>{'objectId': targetId};
    if (target.coverAssetId == null && source.coverAssetId != null) {
      fields['coverAssetId'] = source.coverAssetId;
    }
    if (target.bannerAssetId == null && source.bannerAssetId != null) {
      fields['bannerAssetId'] = source.bannerAssetId;
    }
    if (target.description == null && source.description != null) {
      fields['description'] = source.description;
    }
    if (fields.length > 1) {
      add('object.update', fields, objectId: targetId);
      summary.fieldsCopied = fields.length - 1;
    }

    add('object.delete', {
      'objectId': sourceId,
      'permanent': false,
    }, objectId: sourceId);
    return MergePlan(sourceId, targetId, ops, summary);
  }

  Future<Node> _mustGet(String id, String role) async {
    final node = await _cache.getByUuid(id);
    if (node == null) {
      throw MergeGuardError('Merge $role node $id does not exist.');
    }
    if (!_active(node)) {
      throw MergeGuardError('Merge $role node $id is trashed.');
    }
    if (node.isClass) {
      throw MergeGuardError('Merge $role node $id is a class.');
    }
    return node;
  }

  bool _active(Node? node) =>
      node != null && !node.isDeleted && !node.isArchived;

  bool _isPage(Node node) => node.isClass || node.isPage;

  Future<bool> _isInSubtree(String ancestorId, String nodeId) async {
    var current = await _cache.getByUuid(nodeId);
    var guard = 0;
    while (current?.parentUuid != null && guard < 10000) {
      if (current!.parentUuid == ancestorId) return true;
      current = await _cache.getByUuid(current.parentUuid!);
      guard++;
    }
    return false;
  }

  Future<String?> _nearestPageRoleAncestor(String? startId) async {
    var current = startId;
    var guard = 0;
    while (current != null && guard < 10000) {
      final node = await _cache.getByUuid(current);
      if (node == null) return null;
      if (_isPage(node)) return node.uuid;
      current = node.parentUuid;
      guard++;
    }
    return null;
  }
}
