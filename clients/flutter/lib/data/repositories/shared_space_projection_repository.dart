import 'dart:convert';

import '../../domain/services/shared_space_bootstrap.dart';
import '../local/app_database.dart';
import '../models/node.dart';

class SharedSpaceAssetInfo {
  const SharedSpaceAssetInfo({
    required this.assetId,
    required this.hash,
    required this.mimeType,
    required this.size,
    required this.originalName,
  });

  final String assetId;
  final String hash;
  final String mimeType;
  final int size;
  final String originalName;

  Map<String, dynamic> toJson() => {
    'assetId': assetId,
    'hash': hash,
    'mimeType': mimeType,
    'size': size,
    'originalName': originalName,
  };

  factory SharedSpaceAssetInfo.fromJson(Map<String, dynamic> json) =>
      SharedSpaceAssetInfo(
        assetId: json['assetId'] as String,
        hash: json['hash'] as String,
        mimeType: json['mimeType'] as String,
        size: (json['size'] as num).toInt(),
        originalName: json['originalName'] as String,
      );
}

class SharedSpaceAuthoredProjection extends SharedSpaceBootstrapProjection {
  const SharedSpaceAuthoredProjection({
    required super.nodes,
    super.propertySchemas,
    super.classes,
    super.collections,
    required this.sourceNodeIds,
    required this.assets,
    required this.propertyValueTypes,
  });

  final List<String> sourceNodeIds;
  final Map<String, SharedSpaceAssetInfo> assets;
  final Map<String, String> propertyValueTypes;

  @override
  Map<String, dynamic> toJson() => {
    ...super.toJson(),
    'sourceNodeIds': sourceNodeIds,
    'assets': {
      for (final entry in assets.entries) entry.key: entry.value.toJson(),
    },
    'propertyValueTypes': propertyValueTypes,
  };

  factory SharedSpaceAuthoredProjection.fromJson(Map<String, dynamic> json) {
    final base = SharedSpaceBootstrapProjection.fromJson(json);
    return SharedSpaceAuthoredProjection(
      nodes: base.nodes,
      propertySchemas: base.propertySchemas,
      classes: base.classes,
      collections: base.collections,
      sourceNodeIds: [for (final id in json['sourceNodeIds'] as List) '$id'],
      assets: {
        for (final entry in (json['assets'] as Map).entries)
          entry.key as String: SharedSpaceAssetInfo.fromJson(
            Map<String, dynamic>.from(entry.value as Map),
          ),
      },
      propertyValueTypes: Map<String, String>.from(
        json['propertyValueTypes'] as Map,
      ),
    );
  }
}

class SharedSpaceProjectionRepository {
  SharedSpaceProjectionRepository(this._database);

  final AppDatabase _database;

  Future<SharedSpaceAuthoredProjection> authoredProjection(
    String workspaceId,
    String rootNodeId,
  ) async {
    final db = await _database.database;
    final rows = await db.rawQuery(
      'WITH RECURSIVE subtree(uuid) AS ('
      'SELECT ? UNION '
      'SELECT n.uuid FROM node_cache n JOIN subtree s ON n.parent_uuid = s.uuid'
      ') SELECT * FROM node_cache WHERE uuid IN (SELECT uuid FROM subtree) '
      'AND is_deleted = 0 AND is_archived = 0',
      [rootNodeId],
    );
    if (!rows.any((row) => row['uuid'] == rootNodeId)) {
      throw StateError(
        'shared-space root is missing, deleted, or outside this workspace',
      );
    }
    final nodes = <SharedSpaceBootstrapNode>[];
    for (final row in _orderSubtree(rootNodeId, rows)) {
      nodes.add(await _withAuthoredOperations(_authoredNode(row)));
    }
    for (var index = 1; index < nodes.length; index++) {
      final node = nodes[index];
      if (node.create['parentId'] == null ||
          node.create['objectId'] == rootNodeId) {
        continue;
      }
      final previous = nodes[index - 1];
      if (previous.create['parentId'] == node.create['parentId']) {
        node.create['afterId'] = previous.create['objectId'];
      }
    }
    final subtreeIds = {
      for (final node in nodes) node.create['objectId'] as String,
    };
    final classIds = <String>{};
    final schemaIds = <String>{};
    final assets = <String, SharedSpaceAssetInfo>{};
    for (final node in nodes) {
      classIds.addAll((node.create['classIds'] as List).cast<String>());
      classIds.addAll((node.create['tagIds'] as List).cast<String>());
      for (final operation in node.operations) {
        if (operation.opType == 'property.set' ||
            operation.opType == 'property.assign') {
          schemaIds.add(operation.payload['propertySchemaId'] as String);
        }
        if (operation.opType == 'asset.attach') {
          assets[operation.payload['assetId'] as String] = _assetInfo(
            operation.payload,
          );
        }
      }
    }
    for (final classId in classIds.toList()) {
      await _addExtendsAncestors(classId, classIds);
    }
    final classes = <SharedSpaceBootstrapClass>[];
    for (final classId in classIds.toList()..sort()) {
      final supportClass = await _authoredClass(classId);
      classes.add(supportClass);
      for (final binding in supportClass.bindings) {
        schemaIds.add(binding['propertySchemaId'] as String);
      }
    }
    final schemaRows = await db.query(
      'property_schema',
      where: 'workspace_id = ?',
      whereArgs: [workspaceId],
      orderBy: 'uuid',
    );
    final schemas = [
      for (final row in schemaRows)
        if (schemaIds.contains(row['uuid'])) _propertySchemaPayload(row),
    ];
    final propertyValueTypes = {
      for (final schema in schemas)
        schema['propertySchemaId']
            as String: schema['type'] == 'node' || schema['type'] == 'asset'
            ? schema['type'] as String
            : 'scalar',
    };
    for (final node in nodes) {
      await _collectReferencedAssets(node.create, assets);
      for (final operation in node.operations) {
        await _collectReferencedAssets(operation.payload, assets);
      }
    }
    for (final node in nodes) {
      for (final operation in node.operations) {
        if (operation.opType != 'property.set') continue;
        final schema = schemaRows.firstWhere(
          (row) => row['uuid'] == operation.payload['propertySchemaId'],
          orElse: () => const {},
        );
        if (schema['type'] == 'asset') {
          await _collectAssetNodeValues(operation.payload['value'], assets);
        }
      }
    }
    final collectionRows = await db.rawQuery(
      'SELECT DISTINCT collection_id FROM collection_member '
      'WHERE present = 1 AND object_id IN (SELECT value FROM json_each(?)) '
      'ORDER BY collection_id',
      [jsonEncode(subtreeIds.toList())],
    );
    final collections = <SharedSpaceBootstrapCollection>[];
    for (final row in collectionRows) {
      final collectionId = row['collection_id'] as String;
      final collectionNode = await _nodeById(collectionId);
      if (collectionNode == null) {
        throw StateError('shared-space collection $collectionId is missing');
      }
      final memberRows = await db.query(
        'collection_member',
        columns: ['object_id'],
        where: 'collection_id = ? AND present = 1',
        whereArgs: [collectionId],
        orderBy: 'object_id',
      );
      final authored = await _withAuthoredOperations(
        _authoredNode(collectionNode),
      );
      collections.add(
        SharedSpaceBootstrapCollection(
          create: authored.create,
          operations: authored.operations,
          memberIds: [
            for (final member in memberRows)
              if (subtreeIds.contains(member['object_id']))
                member['object_id'] as String,
          ],
        ),
      );
    }
    final attached = <String>{};
    for (final node in [...nodes, ...collections]) {
      for (final operation in node.operations) {
        if (operation.opType == 'asset.attach') {
          attached.add(operation.payload['assetId'] as String);
        }
      }
    }
    for (final entry in assets.entries) {
      if (!attached.contains(entry.key)) {
        nodes.first.operations.add(
          SharedSpaceBootstrapNodeOperation(
            'asset.attach',
            _assetAttachPayload(entry.value),
          ),
        );
      }
    }
    final sourceRows = await db.query(
      'node_cache',
      columns: ['uuid'],
      orderBy: 'uuid',
    );
    return SharedSpaceAuthoredProjection(
      nodes: nodes,
      propertySchemas: schemas,
      classes: classes,
      collections: collections,
      sourceNodeIds: [for (final row in sourceRows) row['uuid'] as String],
      assets: assets,
      propertyValueTypes: propertyValueTypes,
    );
  }

  List<Map<String, dynamic>> _orderSubtree(
    String rootNodeId,
    List<Map<String, dynamic>> rows,
  ) {
    final byId = {for (final row in rows) row['uuid'] as String: row};
    final byParent = <String?, List<Map<String, dynamic>>>{};
    for (final row in rows) {
      (byParent[row['parent_uuid'] as String?] ??= []).add(row);
    }
    for (final siblings in byParent.values) {
      siblings.sort((left, right) {
        final position = (left['position'] as String? ?? '').compareTo(
          right['position'] as String? ?? '',
        );
        return position != 0
            ? position
            : (left['uuid'] as String).compareTo(right['uuid'] as String);
      });
    }
    final ordered = <Map<String, dynamic>>[];
    void visit(String id) {
      final row = byId[id];
      if (row == null) return;
      ordered.add(row);
      for (final child in byParent[id] ?? const []) {
        visit(child['uuid'] as String);
      }
    }

    visit(rootNodeId);
    return ordered;
  }

  SharedSpaceBootstrapNode _authoredNode(Map<String, dynamic> row) {
    final node = _node(row);
    final operations = <SharedSpaceBootstrapNodeOperation>[];
    final update = <String, dynamic>{};
    for (final entry in {
      'icon': node.icon,
      'color': node.color,
      'coverAssetId': node.coverAssetId,
      'bannerAssetId': node.bannerAssetId,
      'aliasedNodeId': node.aliasedNodeId,
      'description': node.description,
      'listStyle': node.listStyle,
    }.entries) {
      if (entry.value != null) update[entry.key] = entry.value;
    }
    if (update.isNotEmpty) {
      operations.add(
        SharedSpaceBootstrapNodeOperation('object.update', update),
      );
    }
    return SharedSpaceBootstrapNode(
      create: {
        'objectId': node.uuid,
        'parentId': node.parentUuid,
        'isEmbedded': node.isEmbedded ?? true,
        'classIds': node.classesUuid,
        'tagIds': node.tagsUuid,
        'contentAst': jsonDecode(node.name) as List,
        if (node.title != null) 'name': node.title,
      },
      operations: operations,
    );
  }

  Future<SharedSpaceBootstrapNode> _withAuthoredOperations(
    SharedSpaceBootstrapNode node,
  ) async {
    final db = await _database.database;
    final objectId = node.create['objectId'] as String;
    final assignments = await db.query(
      'node_property',
      where: 'node_uuid = ?',
      whereArgs: [objectId],
      orderBy: 'property_schema_id',
    );
    for (final row in assignments) {
      node.operations.add(
        SharedSpaceBootstrapNodeOperation('property.assign', {
          'propertySchemaId': row['property_schema_id'],
        }),
      );
    }
    final values = await db.query(
      'property_value',
      where: 'node_uuid = ?',
      whereArgs: [objectId],
      orderBy: 'idx, id',
    );
    for (final row in values) {
      final id = row['id'] as String;
      node.operations.add(
        SharedSpaceBootstrapNodeOperation('property.set', {
          'propertySchemaId': row['property_schema_id'],
          if (_uuidPattern.hasMatch(id)) 'elementId': id,
          'value': jsonDecode(row['value'] as String),
          'idx': row['idx'],
          if (row['metadata'] != null)
            'metadata': jsonDecode(row['metadata'] as String),
        }),
      );
    }
    final attachments = await db.query(
      'node_asset',
      where: 'node_id = ?',
      whereArgs: [objectId],
      orderBy: 'uploaded_at, asset_id',
    );
    for (final row in attachments) {
      node.operations.add(
        SharedSpaceBootstrapNodeOperation(
          'asset.attach',
          _assetAttachPayload(_assetInfo(row)),
        ),
      );
    }
    return node;
  }

  Future<SharedSpaceBootstrapClass> _authoredClass(String classId) async {
    final db = await _database.database;
    final node = await _nodeById(classId);
    if (node == null) {
      throw StateError('shared-space support class $classId is missing');
    }
    final registryRows = await db.query(
      'class_cache',
      where: 'uuid = ?',
      whereArgs: [classId],
      limit: 1,
    );
    final registry = registryRows.isEmpty ? const {} : registryRows.first;
    final bindings = await db.query(
      'class_property',
      where: 'class_id = ?',
      whereArgs: [classId],
      orderBy: 'property_schema_id',
    );
    final parents = await db.query(
      'class_extends',
      where: 'class_id = ?',
      whereArgs: [classId],
      orderBy: 'parent_class_id',
    );
    return SharedSpaceBootstrapClass(
      create: {
        'classId': classId,
        'contentAst': jsonDecode(node['name'] as String? ?? '[]') as List,
        if (registry['icon'] != null) 'icon': registry['icon'],
        if (registry['color'] != null) 'color': registry['color'],
        if (registry['description'] != null)
          'description': registry['description'],
        if (registry['parentless_role'] != null)
          'parentlessRole': registry['parentless_role'],
        if (registry['display_template'] != null)
          'displayTemplate': registry['display_template'],
      },
      parentClassIds: [
        for (final row in parents) row['parent_class_id'] as String,
      ],
      bindings: [
        for (final row in bindings)
          {
            'propertySchemaId': row['property_schema_id'],
            'active': row['active'] == 1,
            'pinned': row['pinned'] == 1,
            'showInNodeRows': row['show_in_node_rows'] == 1,
          },
      ],
    );
  }

  Future<void> _addExtendsAncestors(String classId, Set<String> into) async {
    final db = await _database.database;
    final parents = await db.query(
      'class_extends',
      where: 'class_id = ?',
      whereArgs: [classId],
    );
    for (final row in parents) {
      final parent = row['parent_class_id'] as String;
      if (into.add(parent)) await _addExtendsAncestors(parent, into);
    }
  }

  Map<String, dynamic> _propertySchemaPayload(Map<String, dynamic> row) => {
    'propertySchemaId': row['uuid'],
    'name': row['name'],
    'type': row['type'],
    'multi': row['multi'] == 1,
    if (row['icon'] != null) 'icon': row['icon'],
    if (_json(row['scope_class_ids']) is List)
      'scopeClassIds': _json(row['scope_class_ids']),
    if (_json(row['options']) != null) 'options': _json(row['options']),
    if (_json(row['class_filter_uuids']) is List)
      'targetClassFilter': _json(row['class_filter_uuids']),
    if (row['date_precision'] != null) 'datePrecision': row['date_precision'],
    if (row['date_qualified'] != null)
      'dateQualified': row['date_qualified'] == 1,
    if (row['number_pad'] != null) 'numberPad': row['number_pad'],
    if (row['number_decimals'] != null)
      'numberDecimals': row['number_decimals'],
    if (row['number_rounding'] != null)
      'numberRounding': row['number_rounding'],
    if (row['display'] != null) 'display': row['display'],
    if (row['hide_when_empty'] == 1) 'hideWhenEmpty': true,
    if (_json(row['default_value']) != null)
      'defaultValue': _json(row['default_value']),
    if (_json(row['validation_rules']) != null)
      'validationRules': _json(row['validation_rules']),
  };

  Future<Map<String, dynamic>?> _nodeById(String id) async {
    final db = await _database.database;
    final rows = await db.query(
      'node_cache',
      where: 'uuid = ?',
      whereArgs: [id],
      limit: 1,
    );
    return rows.isEmpty ? null : rows.first;
  }

  Node _node(Map<String, dynamic> row) => Node.fromJson(
    jsonDecode(row['payload'] as String) as Map<String, dynamic>,
  );

  Future<SharedSpaceAssetInfo?> _getAssetInfo(String id) async {
    final db = await _database.database;
    final rows = await db.query(
      'node_asset',
      where: 'node_id = ? OR asset_id = ?',
      whereArgs: [id, id],
      orderBy: 'uploaded_at DESC',
      limit: 1,
    );
    return rows.isEmpty ? null : _assetInfo(rows.first);
  }

  Future<void> _collectReferencedAssets(
    dynamic value,
    Map<String, SharedSpaceAssetInfo> assets,
  ) async {
    if (value is List) {
      for (final entry in value) {
        await _collectReferencedAssets(entry, assets);
      }
      return;
    }
    if (value is! Map) return;
    for (final entry in value.entries) {
      if ((entry.key == 'assetId' ||
              entry.key == 'coverAssetId' ||
              entry.key == 'bannerAssetId') &&
          entry.value is String) {
        final info = await _getAssetInfo(entry.value as String);
        if (info == null) {
          throw StateError(
            'shared-space referenced asset ${entry.value} is missing metadata',
          );
        }
        assets[info.assetId] = info;
      } else {
        await _collectReferencedAssets(entry.value, assets);
      }
    }
  }

  Future<void> _collectAssetNodeValues(
    dynamic value,
    Map<String, SharedSpaceAssetInfo> assets,
  ) async {
    if (value is List) {
      for (final entry in value) {
        await _collectAssetNodeValues(entry, assets);
      }
      return;
    }
    if (value is! Map || value['nodeId'] is! String) return;
    final info = await _getAssetInfo(value['nodeId'] as String);
    if (info == null) {
      throw StateError(
        'shared-space asset property references missing asset ${value['nodeId']}',
      );
    }
    assets[info.assetId] = info;
  }
}

final _uuidPattern = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  caseSensitive: false,
);

dynamic _json(dynamic value) {
  if (value == null || value is! String) return value;
  try {
    return jsonDecode(value);
  } catch (_) {
    return null;
  }
}

SharedSpaceAssetInfo _assetInfo(Map<String, dynamic> row) =>
    SharedSpaceAssetInfo(
      assetId: (row['assetId'] ?? row['asset_id']) as String,
      hash: row['hash'] as String,
      mimeType:
          (row['mimeType'] ?? row['mime_type'] ?? 'application/octet-stream')
              as String,
      size: (row['size'] as num).toInt(),
      originalName:
          (row['originalName'] ?? row['original_name'] ?? 'asset') as String,
    );

Map<String, dynamic> _assetAttachPayload(SharedSpaceAssetInfo info) => {
  'assetId': info.assetId,
  'hash': info.hash,
  'mimeType': info.mimeType,
  'size': info.size,
  'originalName': info.originalName,
};
