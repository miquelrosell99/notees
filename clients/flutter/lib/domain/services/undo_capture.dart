import 'dart:convert';

import '../../core/utils/ast_stringifier.dart';
import '../../core/utils/date_uuid.dart';
import '../../data/models/node.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../models/relay/operation_envelope.dart';
import '../models/relay/operation_payloads.dart';
import '../models/relay/workspace_features.dart';
import 'undo_journal.dart';

UndoOpSpec _spec(
  String opType,
  Map<String, dynamic> payload, [
  List<String>? affected,
]) => UndoOpSpec(
  opType: opType,
  payload: payload,
  affectedNodeIds: affected ?? [payload['objectId'] as String],
);

String _stableJson(Object? value) {
  if (value is Map) {
    final keys = value.keys.map((key) => key.toString()).toList()..sort();
    return '{${keys.map((key) => '${jsonEncode(key)}:${_stableJson(value[key])}').join(',')}}';
  }
  if (value is List) return '[${value.map(_stableJson).join(',')}]';
  return jsonEncode(value);
}

Map<String, dynamic> _featureRestorePayload(
  String feature,
  ({bool enabled, Map<String, dynamic>? settings})? prior,
) => OperationPayloads.workspaceFeatureSet(
  feature: feature,
  enabled: prior?.enabled ?? true,
  settings: prior?.settings,
);

Map<String, dynamic> _schemaCreateRestore(PropertySchemaRow prior) =>
    OperationPayloads.propertySchemaCreate(
      propertySchemaId: prior.uuid,
      name: prior.name,
      type: prior.type,
      multi: prior.multi,
      icon: prior.icon,
      scopeClassIds: prior.scopeClassIds,
      options: prior.options,
      targetClassFilter: prior.classFilterUuids,
      datePrecision: prior.datePrecision,
      dateQualified: prior.dateQualified,
      numberPad: prior.numberPad,
      numberDecimals: prior.numberDecimals,
      numberRounding: prior.numberRounding,
      display: prior.display,
      hideWhenEmpty: prior.hideWhenEmpty,
      defaultValue: prior.defaultValue,
    );

Map<String, dynamic> _schemaUpdateRestore(
  PropertySchemaRow prior,
  Map<String, dynamic> payload,
) {
  final restore = <String, dynamic>{'propertySchemaId': prior.uuid};
  for (final field in payload.keys) {
    switch (field) {
      case 'name':
        restore['name'] = prior.name;
      case 'icon':
        restore['icon'] = prior.icon;
      case 'scopeClassIds':
        restore['scopeClassIds'] = prior.scopeClassIds;
      case 'targetClassFilter':
        restore['targetClassFilter'] = prior.classFilterUuids;
      case 'multi':
        restore['multi'] = prior.multi;
      case 'validationRules':
        restore['validationRules'] = prior.validationRules;
      case 'options':
        restore['options'] = prior.options;
      case 'datePrecision':
        restore['datePrecision'] = prior.datePrecision ?? 'day';
      case 'dateQualified':
        restore['dateQualified'] = prior.dateQualified ?? false;
      case 'numberPad':
        restore['numberPad'] = prior.numberPad;
      case 'numberDecimals':
        restore['numberDecimals'] = prior.numberDecimals;
      case 'numberRounding':
        restore['numberRounding'] = prior.numberRounding;
      case 'display':
        restore['display'] = prior.display;
      case 'hideWhenEmpty':
        restore['hideWhenEmpty'] = prior.hideWhenEmpty;
      case 'defaultValue':
        restore['defaultValue'] = prior.defaultValue;
    }
  }
  if (restore.length > 1) {
    OperationPayloads.validatePayload('propertySchema.update', restore);
  }
  return restore;
}

Future<UndoEntry?> invertEnvelope(
  OperationEnvelope envelope,
  NodeCacheRepository cache,
) async {
  final payload = envelope.payload;
  final objectId =
      ((payload['objectId'] ?? payload['classId'] ?? payload['propertySchemaId'])
              as String?) ??
      '';
  if (objectId.isEmpty &&
      !const {
        'workspace.feature.set',
        'external_ref.set',
        'external_ref.delete',
      }.contains(envelope.opType)) {
    return null;
  }
  final node = objectId.isEmpty ? null : await cache.getByUuid(objectId);
  final redo = _spec(envelope.opType, payload, envelope.affectedNodeIds);
  final now = DateTime.now();

  UndoEntry? entry(
    String verb,
    List<UndoOpSpec> undo, {
    String? coalesceKey,
    List<UndoOpSpec>? redoSpecs,
  }) {
    if (undo.isEmpty) return null;
    return UndoEntry(
      verb: verb,
      at: now,
      undo: undo,
      redo: redoSpecs ?? [redo],
      affectedNodeIds: envelope.affectedNodeIds,
      coalesceKey: coalesceKey,
    );
  }

  switch (envelope.opType) {
    case 'object.create':
      if (node == null) {
        if (parseDateNodeId(objectId) != null) return null;
        return entry(
          'create node',
          [
            _spec(
              'object.delete',
              OperationPayloads.objectDelete(objectId: objectId),
            ),
          ],
          redoSpecs: [
            _spec(
              'object.restore',
              OperationPayloads.objectRestore(objectId: objectId),
            ),
          ],
        );
      }
      final undo = <UndoOpSpec>[];
      for (final id
          in (payload['classIds'] as List? ?? const [])
              .whereType<String>()
              .where((id) => !node.classesUuid.contains(id))) {
        undo.add(
          _spec(
            'class.unassign',
            OperationPayloads.classUnassign(objectId: objectId, classId: id),
          ),
        );
      }
      for (final id
          in (payload['tagIds'] as List? ?? const []).whereType<String>().where(
            (id) => !node.tagsUuid.contains(id),
          )) {
        undo.add(
          _spec(
            'tag.unassign',
            OperationPayloads.tagUnassign(objectId: objectId, tagId: id),
          ),
        );
      }
      return entry('change relations', undo);

    case 'object.update':
      if (node == null) return null;
      final restore = <String, dynamic>{'objectId': objectId};
      if (payload.containsKey('contentAst')) {
        restore['contentAst'] = contentTokensFromSource(node.name);
      }
      if (payload.containsKey('icon')) {
        if (node.icon == null) return null;
        restore['icon'] = node.icon;
      }
      if (payload.containsKey('color')) restore['color'] = node.color;
      if (payload.containsKey('isEmbedded')) {
        if (node.isEmbedded == null) return null;
        restore['isEmbedded'] = node.isEmbedded;
      }
      if (payload.containsKey('listStyle')) {
        restore['listStyle'] = node.listStyle;
      }
      if (payload.containsKey('active')) {
        restore['active'] = !node.isDeleted && !node.isArchived;
      }
      if (payload.containsKey('aliasedNodeId')) {
        restore['aliasedNodeId'] = node.aliasedNodeId;
      }
      if (payload.containsKey('coverAssetId')) {
        restore['coverAssetId'] = node.coverAssetId;
      }
      if (payload.containsKey('bannerAssetId')) {
        restore['bannerAssetId'] = node.bannerAssetId;
      }
      if (payload.containsKey('description')) {
        restore['description'] = node.description;
      }
      if (restore.length == 1) return null;
      final contentOnly =
          restore.length == 2 && restore.containsKey('contentAst');
      return entry(contentOnly ? 'edit text' : 'edit node', [
        _spec('object.update', restore),
      ], coalesceKey: contentOnly ? 'text:$objectId' : null);

    case 'object.text.merge':
      if (node == null || node.isClass) return null;
      return entry('edit text', [
        _spec(
          'object.update',
          OperationPayloads.objectUpdate(
            objectId: objectId,
            contentAst: contentTokensFromSource(node.name),
          ),
          [objectId],
        ),
      ], coalesceKey: 'text:$objectId');

    case 'object.delete':
      if (payload['permanent'] == true ||
          node == null ||
          node.isDeleted ||
          node.isArchived) {
        return null;
      }
      return entry('delete node', [
        _spec(
          'object.restore',
          OperationPayloads.objectRestore(objectId: objectId),
        ),
      ]);

    case 'object.restore':
      return entry('restore node', [
        _spec(
          'object.delete',
          OperationPayloads.objectDelete(objectId: objectId),
        ),
      ]);

    case 'object.move':
      if (node == null) return null;
      final siblings = node.parentUuid == null
          ? const <Node>[]
          : await cache.getChildren(node.parentUuid!);
      final index = siblings.indexWhere((sibling) => sibling.uuid == objectId);
      return entry('move node', [
        _spec(
          'object.move',
          OperationPayloads.objectMove(
            objectId: objectId,
            parentId: node.parentUuid,
            afterId: index > 0 ? siblings[index - 1].uuid : null,
            beforeId: index >= 0 && index + 1 < siblings.length
                ? siblings[index + 1].uuid
                : null,
          ),
        ),
      ]);

    case 'class.create':
      final classId = payload['classId'] as String;
      if (node != null || isLockedSystemClassId(classId)) return null;
      final feature = featureForManagedClass(classId);
      if (feature != null) {
        final prior = await cache.workspaceFeatureRow(
          envelope.workspaceId,
          feature,
        );
        return entry(
          'create class',
          [
            _spec(
              'workspace.feature.set',
              _featureRestorePayload(feature, prior),
              const <String>[],
            ),
          ],
          redoSpecs: [
            _spec(
              'object.update',
              OperationPayloads.objectUpdate(objectId: classId, active: true),
              [classId],
            ),
          ],
        );
      }
      if (systemClassNameForId(classId) != null) {
        return entry(
          'create class',
          [
            _spec(
              'object.update',
              OperationPayloads.objectUpdate(objectId: classId, active: false),
              [classId],
            ),
          ],
          redoSpecs: [
            _spec(
              'object.update',
              OperationPayloads.objectUpdate(objectId: classId, active: true),
              [classId],
            ),
          ],
        );
      }
      return entry(
        'create class',
        [
          _spec(
            'object.delete',
            OperationPayloads.objectDelete(objectId: classId, permanent: false),
            [classId],
          ),
        ],
        redoSpecs: [
          _spec(
            'object.restore',
            OperationPayloads.objectRestore(objectId: classId),
            [classId],
          ),
        ],
      );

    case 'class.update':
      final classId = payload['classId'] as String;
      if (node == null) return null;
      final restore = <String, dynamic>{'classId': classId};
      if (payload.containsKey('name') || payload.containsKey('contentAst')) {
        restore['contentAst'] = contentTokensFromSource(node.name);
      }
      if (payload.containsKey('icon')) {
        if (node.icon == null) return null;
        restore['icon'] = node.icon;
      }
      if (payload.containsKey('color')) restore['color'] = node.color;
      if (payload.containsKey('description')) {
        final description = await cache.classDescription(classId);
        if (description == null) return null;
        restore['description'] = description;
      }
      if (payload.containsKey('parentlessRole')) {
        restore['parentlessRole'] = await cache.classParentlessRole(classId);
      }
      if (payload.containsKey('displayTemplate')) {
        restore['displayTemplate'] = await cache.classDisplayTemplate(classId);
      }
      if (restore.length == 1) return null;
      OperationPayloads.validatePayload('class.update', restore);
      return entry('update class', [
        _spec('class.update', restore, [classId]),
      ]);

    case 'collection.member.add':
      final collectionId = payload['collectionId'] as String;
      if (await cache.collectionMembership(collectionId, objectId)) return null;
      return entry('add to collection', [
        _spec(
          'collection.member.remove',
          OperationPayloads.collectionMemberRemove(
            collectionId: collectionId,
            objectId: objectId,
          ),
          [collectionId, objectId],
        ),
      ]);

    case 'collection.member.remove':
      final collectionId = payload['collectionId'] as String;
      if (!await cache.collectionMembership(collectionId, objectId)) return null;
      return entry('remove from collection', [
        _spec(
          'collection.member.add',
          OperationPayloads.collectionMemberAdd(
            collectionId: collectionId,
            objectId: objectId,
          ),
          [collectionId, objectId],
        ),
      ]);

    case 'external_ref.set':
      final ref = payload['ref'] as String;
      final nodeId = payload['nodeId'] as String;
      final prior = await cache.resolveExternalRef(envelope.workspaceId, ref);
      if (prior == nodeId) return null;
      if (prior != null) {
        return entry('set external ref', [
          _spec(
            'external_ref.set',
            OperationPayloads.externalRefSet(ref: ref, nodeId: prior),
            [prior, nodeId],
          ),
        ]);
      }
      return entry('set external ref', [
        _spec(
          'external_ref.delete',
          OperationPayloads.externalRefDelete(ref: ref),
          [nodeId],
        ),
      ]);

    case 'external_ref.delete':
      final ref = payload['ref'] as String;
      final prior = await cache.resolveExternalRef(envelope.workspaceId, ref);
      if (prior == null) return null;
      return entry('delete external ref', [
        _spec(
          'external_ref.set',
          OperationPayloads.externalRefSet(ref: ref, nodeId: prior),
          [prior],
        ),
      ]);

    case 'workspace.feature.set':
      final feature = payload['feature'] as String;
      final enabled = payload['enabled'];
      if (enabled is! bool) return null;
      final prior = await cache.workspaceFeatureRow(
        envelope.workspaceId,
        feature,
      );
      if ((prior?.enabled ?? true) == enabled &&
          _stableJson(prior?.settings) == _stableJson(payload['settings'])) {
        return null;
      }
      return entry('toggle feature', [
        _spec(
          'workspace.feature.set',
          _featureRestorePayload(feature, prior),
          const <String>[],
        ),
      ]);

    case 'class.reorder':
      if (node == null) return null;
      return entry('reorder classes', [
        _spec(
          'class.reorder',
          OperationPayloads.classReorder(
            objectId: objectId,
            classIds: node.classesUuid,
          ),
        ),
      ]);

    case 'class.setExtends':
      final classId = payload['classId'] as String;
      final prior = (await cache.classExtendsEdges())
          .where((edge) => edge.$1 == classId)
          .map((edge) => edge.$2)
          .toList();
      return entry('change inheritance', [
        _spec(
          'class.setExtends',
          OperationPayloads.classSetExtends(
            classId: classId,
            parentClassIds: prior,
          ),
          [classId, ...prior],
        ),
      ]);

    case 'class.unassign':
      return entry('remove class', [
        _spec(
          'object.create',
          OperationPayloads.objectCreate(
            objectId: objectId,
            classIds: [payload['classId'] as String],
          ),
        ),
      ]);

    case 'tag.unassign':
      return entry('remove tag', [
        _spec(
          'object.create',
          OperationPayloads.objectCreate(
            objectId: objectId,
            tagIds: [payload['tagId'] as String],
          ),
        ),
      ]);

    case 'propertySchema.create':
      final schemaId = payload['propertySchemaId'] as String;
      final prior = await cache.getPropertySchemaRow(schemaId);
      if (prior != null) return null;
      return entry('create property schema', [
        _spec(
          'propertySchema.delete',
          OperationPayloads.propertySchemaDelete(propertySchemaId: schemaId),
          [schemaId],
        ),
      ]);

    case 'propertySchema.update':
      final schemaId = payload['propertySchemaId'] as String;
      final prior = await cache.getPropertySchemaRow(schemaId);
      if (prior == null) return null;
      final restore = _schemaUpdateRestore(prior, payload);
      if (restore.length == 1) return null;
      return entry('update property schema', [
        _spec('propertySchema.update', restore, [schemaId]),
      ]);

    case 'propertySchema.delete':
      final schemaId = payload['propertySchemaId'] as String;
      final prior = await cache.getPropertySchemaRow(schemaId);
      if (prior == null) return null;
      return entry('delete property schema', [
        _spec('propertySchema.create', _schemaCreateRestore(prior), [schemaId]),
        if (prior.validationRules != null)
          _spec(
            'propertySchema.update',
            OperationPayloads.propertySchemaUpdate(
              propertySchemaId: schemaId,
              validationRules: prior.validationRules,
            ),
            [schemaId],
          ),
      ]);

    case 'class.property.set':
      final classId = payload['classId'] as String;
      final schemaId = payload['propertySchemaId'] as String;
      final prior = await cache.classPropertyBindingSnapshot(classId, schemaId);
      if (prior == null) {
        return entry('set class property', [
          _spec(
            'class.property.unset',
            OperationPayloads.classPropertyUnset(
              classId: classId,
              propertySchemaId: schemaId,
            ),
            [classId],
          ),
        ]);
      }
      if (!payload.keys.any(
        (key) => const {'active', 'pinned', 'showInNodeRows'}.contains(key),
      )) {
        return null;
      }
      return entry('set class property', [
        _spec(
          'class.property.set',
          OperationPayloads.classPropertySet(
            classId: classId,
            propertySchemaId: schemaId,
            active: payload.containsKey('active') ? prior.active : null,
            pinned: payload.containsKey('pinned') ? prior.pinned : null,
            showInNodeRows: payload.containsKey('showInNodeRows')
                ? prior.showInNodeRows
                : null,
          ),
          [classId],
        ),
      ]);

    case 'class.property.unset':
      final classId = payload['classId'] as String;
      final schemaId = payload['propertySchemaId'] as String;
      final prior = await cache.classPropertyBindingSnapshot(classId, schemaId);
      if (prior == null) return null;
      return entry('remove class property', [
        _spec(
          'class.property.set',
          OperationPayloads.classPropertySet(
            classId: classId,
            propertySchemaId: schemaId,
            active: prior.active,
            pinned: prior.pinned,
            showInNodeRows: prior.showInNodeRows,
          ),
          [classId],
        ),
      ]);

    case 'asset.attach':
      final assetId = payload['assetId'] as String;
      final prior = await cache.assetSnapshot(objectId, assetId);
      return entry('attach asset', [
        if (prior == null)
          _spec(
            'asset.detach',
            OperationPayloads.assetDetach(objectId: objectId, assetId: assetId),
            [objectId, assetId],
          )
        else
          _spec(
            'asset.attach',
            OperationPayloads.assetAttach(
              objectId: objectId,
              assetId: assetId,
              hash: prior.hash,
              mimeType: prior.mimeType,
              size: prior.size,
              originalName: prior.originalName,
            ),
            [objectId, assetId],
          ),
      ]);

    case 'asset.detach':
      final assetId = payload['assetId'] as String;
      final prior = await cache.assetSnapshot(objectId, assetId);
      if (prior == null) return null;
      return entry('detach asset', [
        _spec(
          'asset.attach',
          OperationPayloads.assetAttach(
            objectId: objectId,
            assetId: assetId,
            hash: prior.hash,
            mimeType: prior.mimeType,
            size: prior.size,
            originalName: prior.originalName,
          ),
          [objectId, assetId],
        ),
      ]);

    case 'property.assign':
      final schemaId = payload['propertySchemaId'] as String;
      final assigned =
          await cache.nodePropertyWinner(objectId, schemaId) != null;
      if (assigned) return null;
      return entry('assign property', [
        _spec(
          'property.unassign',
          OperationPayloads.propertyUnassign(
            objectId: objectId,
            propertySchemaId: schemaId,
          ),
        ),
      ]);

    case 'property.unassign':
      final schemaId = payload['propertySchemaId'] as String;
      final assigned =
          await cache.nodePropertyWinner(objectId, schemaId) != null;
      if (!assigned) return null;
      return entry('unassign property', [
        _spec(
          'property.assign',
          OperationPayloads.propertyAssign(
            objectId: objectId,
            propertySchemaId: schemaId,
          ),
        ),
      ]);

    case 'property.empty':
      final schemaId = payload['propertySchemaId'] as String;
      final prior = (await cache.propertyValuesFor(
        objectId,
      )).where((row) => row.schemaId == schemaId).toList();
      if (prior.isEmpty) return null;
      return entry('empty property', [
        for (final row in prior)
          _spec(
            'property.set',
            OperationPayloads.propertySet(
              objectId: objectId,
              propertySchemaId: schemaId,
              value: row.value,
              elementId: row.elementId == '$objectId:$schemaId:${row.idx}'
                  ? null
                  : row.elementId,
              idx: row.idx,
              metadata: row.metadata is Map<String, dynamic>
                  ? row.metadata as Map<String, dynamic>
                  : null,
            ),
          ),
      ]);

    case 'property.set':
    case 'property.unset':
      final schemaId = payload['propertySchemaId'] as String;
      final idx = (payload['idx'] as num?)?.toInt() ?? 0;
      final rows = await cache.propertyValuesFor(objectId);
      final matches = rows.where((row) {
        if (row.schemaId != schemaId) return false;
        return payload['elementId'] != null
            ? row.elementId == payload['elementId']
            : row.idx == idx;
      }).toList();
      final prior = matches.isEmpty ? null : matches.first;
      if (envelope.opType == 'property.unset') {
        if (prior == null) return null;
        return entry('unset property', [
          _spec(
            'property.set',
            OperationPayloads.propertySet(
              objectId: objectId,
              propertySchemaId: schemaId,
              value: prior.value,
              elementId: payload['elementId'] == null ? null : prior.elementId,
              idx: prior.idx,
              metadata: prior.metadata is Map<String, dynamic>
                  ? prior.metadata as Map<String, dynamic>
                  : null,
            ),
          ),
        ]);
      }
      if (prior == null) {
        return entry('set property', [
          _spec(
            'property.unset',
            OperationPayloads.propertyUnset(
              objectId: objectId,
              propertySchemaId: schemaId,
              elementId: payload['elementId'] as String?,
              idx: idx,
            ),
          ),
        ]);
      }
      return entry('set property', [
        _spec(
          'property.set',
          OperationPayloads.propertySet(
            objectId: objectId,
            propertySchemaId: schemaId,
            value: prior.value,
            elementId: payload['elementId'] == null ? null : prior.elementId,
            idx: prior.idx,
            metadata: prior.metadata is Map<String, dynamic>
                ? prior.metadata as Map<String, dynamic>
                : null,
          ),
        ),
      ]);
  }
  return null;
}
