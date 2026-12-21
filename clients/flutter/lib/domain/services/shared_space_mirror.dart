import '../models/relay/operation_envelope.dart';
import '../models/relay/operation_payloads.dart';
import '../query/query_ast.dart';
import 'text_crdt.dart';

const sharedSpaceMirrorSupportedOpTypes = <String>{
  'object.create',
  'object.update',
  'object.text.merge',
  'object.delete',
  'object.restore',
  'object.move',
  'class.create',
  'class.update',
  'class.unassign',
  'class.reorder',
  'tag.unassign',
  'class.setExtends',
  'class.property.set',
  'class.property.unset',
  'propertySchema.create',
  'propertySchema.update',
  'propertySchema.delete',
  'property.set',
  'property.unset',
  'property.assign',
  'property.unassign',
  'property.empty',
  'asset.attach',
  'asset.detach',
  'collection.member.add',
  'collection.member.remove',
  'trash.empty',
};

class SharedSpaceMirrorError implements Exception {
  const SharedSpaceMirrorError(
    this.code,
    this.opId,
    this.opType,
    this.message, [
    this.path,
  ]);

  final String code;
  final String opId;
  final String opType;
  final String message;
  final String? path;

  @override
  String toString() =>
      '$opType ($opId)${path == null ? '' : ' at $path'}: $message';
}

class SharedSpaceMirrorOperationRecord {
  const SharedSpaceMirrorOperationRecord(this.direction, this.envelope);

  final String direction;
  final OperationEnvelope envelope;

  Map<String, dynamic> toJson() => {
    'direction': direction,
    'envelope': envelope.toJson(),
  };
}

class SharedSpaceMirrorOriginRecord {
  const SharedSpaceMirrorOriginRecord(this.direction, this.inputId);

  final String direction;
  final String inputId;

  Map<String, dynamic> toJson() => {'direction': direction, 'inputId': inputId};
}

class SharedSpacePlaceholderRecord {
  const SharedSpacePlaceholderRecord(this.kind, this.sourceId);

  final String kind;
  final String sourceId;

  Map<String, dynamic> toJson() => {'kind': kind, 'sourceId': sourceId};
}

class SharedSpaceMirrorState {
  SharedSpaceMirrorState({
    Map<String, SharedSpaceMirrorOperationRecord>? operations,
    Map<String, SharedSpaceMirrorOriginRecord>? origins,
    Map<String, String>? referencesBySource,
    Map<String, SharedSpacePlaceholderRecord>? referencesByPlaceholder,
    List<String>? createdNodeIds,
  }) : operations = operations ?? {},
       origins = origins ?? {},
       referencesBySource = referencesBySource ?? {},
       referencesByPlaceholder = referencesByPlaceholder ?? {},
       createdNodeIds = createdNodeIds ?? [];

  final int version = 1;
  final Map<String, SharedSpaceMirrorOperationRecord> operations;
  final Map<String, SharedSpaceMirrorOriginRecord> origins;
  final Map<String, String> referencesBySource;
  final Map<String, SharedSpacePlaceholderRecord> referencesByPlaceholder;
  final List<String> createdNodeIds;

  SharedSpaceMirrorState copy() => SharedSpaceMirrorState(
    operations: Map.of(operations),
    origins: Map.of(origins),
    referencesBySource: Map.of(referencesBySource),
    referencesByPlaceholder: Map.of(referencesByPlaceholder),
    createdNodeIds: List.of(createdNodeIds),
  );

  Map<String, dynamic> toJson() => {
    'version': version,
    'operations': {
      for (final entry in operations.entries) entry.key: entry.value.toJson(),
    },
    'origins': {
      for (final entry in origins.entries) entry.key: entry.value.toJson(),
    },
    'references': {
      'bySource': referencesBySource,
      'byPlaceholder': {
        for (final entry in referencesByPlaceholder.entries)
          entry.key: entry.value.toJson(),
      },
    },
    'createdNodeIds': createdNodeIds,
  };

  factory SharedSpaceMirrorState.fromJson(Map<String, dynamic> json) {
    if (json['version'] != 1) {
      throw const FormatException('unsupported mirror state version');
    }
    final references = json['references'] as Map<String, dynamic>? ?? {};
    return SharedSpaceMirrorState(
      operations: {
        for (final entry in (json['operations'] as Map? ?? {}).entries)
          '${entry.key}': SharedSpaceMirrorOperationRecord(
            entry.value['direction'] as String,
            OperationEnvelope.fromJson(
              Map<String, dynamic>.from(entry.value['envelope'] as Map),
            ),
          ),
      },
      origins: {
        for (final entry in (json['origins'] as Map? ?? {}).entries)
          '${entry.key}': SharedSpaceMirrorOriginRecord(
            entry.value['direction'] as String,
            entry.value['inputId'] as String,
          ),
      },
      referencesBySource: {
        for (final entry in (references['bySource'] as Map? ?? {}).entries)
          '${entry.key}': '${entry.value}',
      },
      referencesByPlaceholder: {
        for (final entry in (references['byPlaceholder'] as Map? ?? {}).entries)
          '${entry.key}': SharedSpacePlaceholderRecord(
            entry.value['kind'] as String,
            entry.value['sourceId'] as String,
          ),
      },
      createdNodeIds: [
        for (final id in json['createdNodeIds'] as List? ?? const []) '$id',
      ],
    );
  }
}

class SharedSpaceAssetMetadata {
  const SharedSpaceAssetMetadata({required this.hash, required this.size});

  final String hash;
  final int size;

  Map<String, dynamic> toJson() => {'hash': hash, 'size': size};
}

class SharedSpaceMirrorConfig {
  const SharedSpaceMirrorConfig({
    required this.sourceWorkspaceId,
    required this.sharedWorkspaceId,
    required this.rootNodeId,
    required this.sharedNodeIds,
    required this.sourceNodeIds,
    required this.supportClassIds,
    required this.supportPropertySchemaIds,
    required this.supportCollectionIds,
    this.assetIds = const {},
    this.assetMetadata = const {},
    this.propertyValueTypes = const {},
    this.sourceNodeIdsResolver,
    required this.allocateEnvelopeId,
    required this.placeholderId,
  });

  final String sourceWorkspaceId;
  final String sharedWorkspaceId;
  final String rootNodeId;
  final List<String> sharedNodeIds;
  final List<String> sourceNodeIds;
  final List<String> supportClassIds;
  final List<String> supportPropertySchemaIds;
  final List<String> supportCollectionIds;
  final Map<String, String> assetIds;
  final Map<String, SharedSpaceAssetMetadata> assetMetadata;
  final Map<String, String> propertyValueTypes;
  final List<String> Function()? sourceNodeIdsResolver;
  final String Function(OperationEnvelope input, String direction)
  allocateEnvelopeId;
  final String Function(String kind, String sourceId) placeholderId;
}

class SharedSpaceMirrorPlan {
  const SharedSpaceMirrorPlan({
    required this.kind,
    required this.direction,
    required this.state,
    this.envelope,
    this.inputId,
    this.originalInputId,
  });

  final String kind;
  final String direction;
  final OperationEnvelope? envelope;
  final String? inputId;
  final String? originalInputId;
  final SharedSpaceMirrorState state;
}

class _Context {
  _Context({
    required this.input,
    required this.config,
    required this.direction,
    required this.forward,
    required this.state,
    required this.draft,
    required this.sharedNodeIds,
    required this.sourceNodeIds,
    required this.classIds,
    required this.propertySchemaIds,
    required this.collectionIds,
    required this.sourceAssetIds,
    required this.sharedAssetIds,
  });

  final OperationEnvelope input;
  final SharedSpaceMirrorConfig config;
  final String direction;
  final bool forward;
  final SharedSpaceMirrorState state;
  final SharedSpaceMirrorState draft;
  final Set<String> sharedNodeIds;
  final Set<String> sourceNodeIds;
  final Set<String> classIds;
  final Set<String> propertySchemaIds;
  final Set<String> collectionIds;
  final Map<String, String> sourceAssetIds;
  final Map<String, String> sharedAssetIds;
}

Never _fail(_Context ctx, String code, String message, [String? path]) {
  throw SharedSpaceMirrorError(
    code,
    ctx.input.id,
    ctx.input.opType,
    message,
    path,
  );
}

bool _isRecord(Object? value) => value is Map && value is! List;

bool _isUuid(Object? value) =>
    value is String &&
    RegExp(
      r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
    ).hasMatch(value);

String _referenceKey(String kind, String sourceId) => '$kind:$sourceId';

void _assetMaps(_Context ctx) {
  for (final entry in ctx.sourceAssetIds.entries) {
    if (!_isUuid(entry.key) || !_isUuid(entry.value)) {
      _fail(
        ctx,
        'INVALID_STATE',
        'asset mappings must contain UUIDs',
        'config.assetIds',
      );
    }
    final existing = ctx.sharedAssetIds[entry.value];
    if (existing != null && existing != entry.key) {
      _fail(
        ctx,
        'INVALID_STATE',
        'two source assets map to the same shared asset',
        'config.assetIds',
      );
    }
    ctx.sharedAssetIds[entry.value] = entry.key;
  }
}

bool _initiallyShared(_Context ctx, String kind, String id) {
  return switch (kind) {
    'node' =>
      ctx.sharedNodeIds.contains(id) ||
          ctx.classIds.contains(id) ||
          ctx.collectionIds.contains(id),
    'class' => ctx.classIds.contains(id),
    'propertySchema' => ctx.propertySchemaIds.contains(id),
    'collection' => ctx.collectionIds.contains(id),
    'asset' => ctx.sharedNodeIds.contains(id),
    _ => false,
  };
}

bool _placeholderCollides(_Context ctx, String placeholder) {
  return ctx.sharedNodeIds.contains(placeholder) ||
      ctx.classIds.contains(placeholder) ||
      ctx.propertySchemaIds.contains(placeholder) ||
      ctx.collectionIds.contains(placeholder) ||
      ctx.sharedAssetIds.containsKey(placeholder);
}

String _placeholderFor(_Context ctx, String kind, String sourceId) {
  final key = _referenceKey(kind, sourceId);
  final existing = ctx.draft.referencesBySource[key];
  if (existing != null) return existing;
  final placeholder = ctx.config.placeholderId(kind, sourceId);
  if (!_isUuid(placeholder) ||
      placeholder == sourceId ||
      _placeholderCollides(ctx, placeholder)) {
    _fail(
      ctx,
      'INVALID_PLACEHOLDER',
      'placeholder must be a neutral UUID outside the shared id set',
    );
  }
  final owner = ctx.draft.referencesByPlaceholder[placeholder];
  if (owner != null && (owner.kind != kind || owner.sourceId != sourceId)) {
    _fail(
      ctx,
      'PLACEHOLDER_COLLISION',
      'placeholder already belongs to another source reference',
    );
  }
  ctx.draft.referencesBySource[key] = placeholder;
  ctx.draft.referencesByPlaceholder[placeholder] = SharedSpacePlaceholderRecord(
    kind,
    sourceId,
  );
  return placeholder;
}

String _mapReference(_Context ctx, String kind, Object? id) {
  if (!_isUuid(id)) {
    _fail(ctx, 'OUT_OF_SCOPE', '$kind reference must be a UUID, got $id');
  }
  if (kind == 'node' || kind == 'asset') {
    final mapped = ctx.forward
        ? ctx.sourceAssetIds[id]
        : ctx.sharedAssetIds[id];
    if (mapped != null) return mapped;
  }
  final value = id as String;
  if (_initiallyShared(ctx, kind, value)) return value;
  if (ctx.forward) return _placeholderFor(ctx, kind, value);
  final owner = ctx.draft.referencesByPlaceholder[value];
  if (owner == null || owner.kind != kind) {
    _fail(
      ctx,
      'UNKNOWN_SHARED_REFERENCE',
      'shadow reference is neither shared nor a known placeholder',
    );
  }
  return owner.sourceId;
}

String _requireSharedSubject(
  _Context ctx,
  String id, [
  bool includeSupport = false,
]) {
  if (ctx.sharedNodeIds.contains(id) ||
      (includeSupport &&
          (ctx.classIds.contains(id) || ctx.collectionIds.contains(id)))) {
    return id;
  }
  _fail(
    ctx,
    'OUT_OF_SCOPE',
    'operation subject is outside the shared space',
    'payload',
  );
}

String _requireSharedParent(_Context ctx, Object? id, String path) {
  if (id is! String || !ctx.sharedNodeIds.contains(id)) {
    _fail(
      ctx,
      'ROOT_ESCAPE',
      'parent must be a node inside the shared root',
      path,
    );
  }
  return id;
}

String _requireSharedSibling(_Context ctx, Object? id, String path) {
  if (id is! String || !ctx.sharedNodeIds.contains(id)) {
    _fail(
      ctx,
      'OUT_OF_SCOPE',
      'sibling anchor must be inside the shared root',
      path,
    );
  }
  return id;
}

void _rejectSupportWrite(_Context ctx, String id) {
  if (!ctx.forward &&
      (ctx.classIds.contains(id) || ctx.collectionIds.contains(id))) {
    _fail(
      ctx,
      'SUPPORT_DEFINITION_WRITE',
      'support definitions are source-authoritative',
    );
  }
}

Object? _mapReferenceArray(_Context ctx, Object? value, String kind) {
  if (value is! List) return value;
  return [for (final id in value) _mapReference(ctx, kind, id)];
}

List<dynamic> _mapTextElementId(_Context ctx, Object? value, String path) {
  if (value is! List ||
      value.length != 3 ||
      value[0] is! int ||
      value[0] < 0 ||
      value[1] is! String ||
      value[2] is! int ||
      value[2] < 0) {
    _fail(ctx, 'INVALID_ENVELOPE', 'invalid RGA element id', path);
  }
  final lamport = value[0] as int;
  final replicaId = value[1] as String;
  final index = value[2] as int;
  if (replicaId == seedReplicaId) return [lamport, replicaId, index];
  final converted = ctx.state.operations[replicaId];
  if (converted != null) return [lamport, converted.envelope.id, index];
  final origin = ctx.state.origins[replicaId];
  if (origin != null) return [lamport, origin.inputId, index];
  _fail(
    ctx,
    'OUT_OF_SCOPE',
    'RGA element anchor is outside the mirrored history',
    path,
  );
}

List<dynamic> _mapTextElementIds(_Context ctx, Object? value, String path) {
  if (value is! List) {
    _fail(ctx, 'INVALID_ENVELOPE', 'expected an RGA element id list', path);
  }
  return [
    for (var index = 0; index < value.length; index++)
      _mapTextElementId(ctx, value[index], '$path[$index]'),
  ];
}

Map<String, dynamic> _mapTextAtom(_Context ctx, Object? value, String path) {
  if (!_isRecord(value) ||
      ((value as Map)['kind'] != 'text' && value['kind'] != 'token')) {
    _fail(ctx, 'INVALID_ENVELOPE', 'invalid RGA text atom', path);
  }
  final atom = Map<String, dynamic>.from(value);
  if (atom['kind'] == 'text') return atom;
  atom['token'] = _mapContentToken(ctx, atom['token']);
  return atom;
}

Map<String, dynamic> _mapTextSplice(_Context ctx, Object? value) {
  if (!_isRecord(value)) {
    _fail(
      ctx,
      'INVALID_ENVELOPE',
      'invalid object.update textSplice',
      'payload.textSplice',
    );
  }
  final splice = Map<String, dynamic>.from(value as Map);
  if (splice['atoms'] is! List) {
    _fail(
      ctx,
      'INVALID_ENVELOPE',
      'textSplice atoms must be a list',
      'payload.textSplice.atoms',
    );
  }
  final atoms = splice['atoms'] as List;
  return {
    'prefixAnchors': _mapTextElementIds(
      ctx,
      splice['prefixAnchors'],
      'payload.textSplice.prefixAnchors',
    ),
    'delete': _mapTextElementIds(
      ctx,
      splice['delete'],
      'payload.textSplice.delete',
    ),
    'after': splice['after'] == null
        ? null
        : _mapTextElementId(ctx, splice['after'], 'payload.textSplice.after'),
    'atoms': [
      for (var index = 0; index < atoms.length; index++)
        _mapTextAtom(ctx, atoms[index], 'payload.textSplice.atoms[$index]'),
    ],
    'suffixAnchors': _mapTextElementIds(
      ctx,
      splice['suffixAnchors'],
      'payload.textSplice.suffixAnchors',
    ),
  };
}

Map<String, dynamic> _mapObjectTextMerge(
  _Context ctx,
  Map<String, dynamic> payload,
) {
  final objectId = _requireSharedSubject(
    ctx,
    payload['objectId'] as String,
    true,
  );
  _rejectSupportWrite(ctx, objectId);
  if (payload['edits'] is! List) {
    _fail(ctx, 'INVALID_ENVELOPE', 'edits must be a list', 'payload.edits');
  }
  final edits = payload['edits'] as List;
  return {
    'objectId': objectId,
    'lamport': payload['lamport'],
    'edits': [
      for (var index = 0; index < edits.length; index++)
        _mapTextEdit(ctx, edits[index], index),
    ],
  };
}

Map<String, dynamic> _mapTextEdit(_Context ctx, Object? rawEdit, int index) {
  if (!_isRecord(rawEdit)) {
    _fail(
      ctx,
      'INVALID_ENVELOPE',
      'edit must be an object',
      'payload.edits[$index]',
    );
  }
  final edit = Map<String, dynamic>.from(rawEdit as Map);
  final path = 'payload.edits[$index]';
  if (edit['type'] == 'insert') {
    final atoms = edit['atoms'];
    if (atoms is! List) {
      _fail(
        ctx,
        'INVALID_ENVELOPE',
        'insert atoms must be a list',
        '$path.atoms',
      );
    }
    return {
      'type': 'insert',
      'after': edit['after'] == null
          ? null
          : _mapTextElementId(ctx, edit['after'], '$path.after'),
      'atoms': [
        for (var atomIndex = 0; atomIndex < atoms.length; atomIndex++)
          _mapTextAtom(ctx, atoms[atomIndex], '$path.atoms[$atomIndex]'),
      ],
    };
  }
  if (edit['type'] == 'delete') {
    return {
      'type': 'delete',
      'targets': _mapTextElementIds(ctx, edit['targets'], '$path.targets'),
    };
  }
  _fail(ctx, 'INVALID_ENVELOPE', 'unknown object.text.merge edit type', path);
}

String _propertyValueType(_Context ctx, String schemaId) {
  final declared = ctx.config.propertyValueTypes[schemaId];
  if (declared != null) return declared;
  if (!ctx.forward) {
    final owner = ctx.draft.referencesByPlaceholder[schemaId];
    if (owner?.kind == 'propertySchema') {
      return ctx.config.propertyValueTypes[owner!.sourceId] ?? 'scalar';
    }
  }
  return 'scalar';
}

Object? _mapPropertyValue(
  _Context ctx,
  Object? value,
  String kind,
  bool legacyBareUuid,
) {
  if (kind == 'scalar') return value;
  if (value is String) {
    return legacyBareUuid && _isUuid(value)
        ? _mapReference(ctx, kind, value)
        : value;
  }
  if (value is List) {
    return [
      for (final entry in value)
        _mapPropertyValue(ctx, entry, kind, legacyBareUuid),
    ];
  }
  if (!_isRecord(value)) return value;
  final source = Map<String, dynamic>.from(value as Map);
  final output = <String, dynamic>{};
  for (final entry in source.entries) {
    if (entry.key == 'nodeId' && entry.value is String) {
      output[entry.key] = _mapReference(ctx, kind, entry.value);
    } else {
      final nestedLegacy =
          entry.key == 'start' ||
          entry.key == 'end' ||
          entry.key == 'startDate' ||
          entry.key == 'endDate';
      output[entry.key] = _mapPropertyValue(
        ctx,
        entry.value,
        kind,
        nestedLegacy,
      );
    }
  }
  return output;
}

Object? _mapPropertyMetadata(_Context ctx, Object? value) =>
    _mapPropertyValue(ctx, value, 'node', false);

Map<String, dynamic> _mapTarget(
  _Context ctx,
  Map<String, dynamic> target,
  String family,
) {
  if (target['mode'] == 'self') return target;
  if (target['mode'] == 'query') {
    return {'mode': 'query', 'root': _mapGroup(ctx, target['root'])};
  }
  final kind = family == 'class' || family == 'tags' ? 'class' : 'node';
  return {
    'mode': 'ids',
    'ids': [
      for (final id in target['ids'] as List) _mapReference(ctx, kind, id),
    ],
  };
}

Map<String, dynamic> _mapCondition(
  _Context ctx,
  Map<String, dynamic> condition,
) {
  switch (condition['type']) {
    case 'member':
      if (condition['target'] == null) return condition;
      return {
        ...condition,
        'target': _mapTarget(
          ctx,
          Map<String, dynamic>.from(condition['target'] as Map),
          condition['family'] as String,
        ),
      };
    case 'property':
      final schemaId = _mapReference(
        ctx,
        'propertySchema',
        condition['schemaId'],
      );
      final kind = _propertyValueType(ctx, condition['schemaId'] as String);
      return {
        ...condition,
        'schemaId': schemaId,
        if (condition.containsKey('value'))
          'value': _mapPropertyValue(ctx, condition['value'], kind, true),
        if (condition.containsKey('from'))
          'from': _mapPropertyValue(ctx, condition['from'], kind, true),
        if (condition.containsKey('to'))
          'to': _mapPropertyValue(ctx, condition['to'], kind, true),
      };
    case 'nodeField':
      if (!condition.containsKey('value') || condition['op'] == 'exists') {
        return condition;
      }
      final kind =
          condition['field'] == 'coverAsset' ||
              condition['field'] == 'bannerAsset'
          ? 'asset'
          : condition['field'] == 'aliasedNode'
          ? 'node'
          : null;
      return kind == null
          ? condition
          : {
              ...condition,
              'value': _mapReference(ctx, kind, condition['value']),
            };
    default:
      return condition;
  }
}

Map<String, dynamic> _mapGroup(_Context ctx, Object? rawGroup) {
  final group = Map<String, dynamic>.from(rawGroup as Map);
  return {
    ...group,
    'children': [
      for (final rawChild in group['children'] as List)
        _mapGroupChild(ctx, rawChild as Map),
    ],
  };
}

Map<String, dynamic> _mapGroupChild(_Context ctx, Map child) {
  if (child['type'] == 'group') return _mapGroup(ctx, child);
  if (child['type'] == 'not') {
    final nested = child['child'] as Map;
    return {
      ...Map<String, dynamic>.from(child),
      'child': nested['type'] == 'group'
          ? _mapGroup(ctx, nested)
          : _mapCondition(ctx, Map<String, dynamic>.from(nested)),
    };
  }
  return _mapCondition(ctx, Map<String, dynamic>.from(child));
}

Map<String, dynamic> _mapQueryAst(_Context ctx, Object? value) {
  final ast = QueryAst.parse(value).toJson();
  final scope = Map<String, dynamic>.from(ast['scope'] as Map);
  final mappedScope = switch (scope['type']) {
    'subtree' => {
      ...scope,
      'pageId': _mapReference(ctx, 'node', scope['pageId']),
    },
    'linkedTo' => {
      ...scope,
      'nodeId': _mapReference(ctx, 'node', scope['nodeId']),
    },
    _ => scope,
  };
  final aggregation = ast['aggregation'] as Map<String, dynamic>?;
  return {
    ...ast,
    'scope': mappedScope,
    'root': _mapGroup(ctx, ast['root']),
    if (aggregation != null)
      'aggregation': {
        'dimensions': [
          for (final rawDimension in aggregation['dimensions'] as List)
            _mapAggregationId(ctx, rawDimension as Map),
        ],
        'measures': [
          for (final rawMeasure in aggregation['measures'] as List)
            _mapAggregationId(ctx, rawMeasure as Map),
        ],
      },
  };
}

Map<String, dynamic> _mapAggregationId(_Context ctx, Map raw) {
  final value = Map<String, dynamic>.from(raw);
  if (value['kind'] == 'class') {
    value['id'] = _mapReference(ctx, 'class', value['id']);
  } else if (value['kind'] == 'property') {
    value['id'] = _mapReference(ctx, 'propertySchema', value['id']);
  }
  return value;
}

Object? _mapWhiteboardLayout(_Context ctx, Object? value) {
  if (!_isRecord(value) || (value as Map)['cards'] == null) return value;
  final layout = Map<String, dynamic>.from(value);
  if (layout['cards'] is! Map) {
    _fail(
      ctx,
      'UNSUPPORTED_OP',
      'whiteboard cards must be an object keyed by node id',
    );
  }
  final cards = <String, dynamic>{};
  for (final entry in (layout['cards'] as Map).entries) {
    cards[_mapReference(ctx, 'node', entry.key)] = entry.value;
  }
  return {...layout, 'cards': cards};
}

Object? _mapContentToken(_Context ctx, Object? token) {
  if (!_isRecord(token) || (token as Map)['type'] is! String) {
    _fail(
      ctx,
      'INVALID_ENVELOPE',
      'content token must be an object',
      'payload.contentAst',
    );
  }
  final value = Map<String, dynamic>.from(token);
  switch (value['type']) {
    case 'mention':
      return {
        ...value,
        'targetNodeId': _mapReference(ctx, 'node', value['targetNodeId']),
      };
    case 'embed_ref':
      return {...value, 'nodeId': _mapReference(ctx, 'node', value['nodeId'])};
    case 'class_link':
      return {
        ...value,
        'classId': _mapReference(ctx, 'class', value['classId']),
      };
    case 'typed_link':
      final verb = value['verb'];
      return {
        ...value,
        if (_isRecord(verb) && verb['propertySchemaId'] is String)
          'verb': {
            ...Map<String, dynamic>.from(verb as Map),
            'propertySchemaId': _mapReference(
              ctx,
              'propertySchema',
              verb['propertySchemaId'],
            ),
          },
      };
    case 'asset_ref':
      return {
        ...value,
        'assetId': _mapReference(ctx, 'asset', value['assetId']),
      };
    case 'query':
      return {...value, 'queryAst': _mapQueryAst(ctx, value['queryAst'])};
    case 'whiteboard':
      return {...value, 'layout': _mapWhiteboardLayout(ctx, value['layout'])};
    case 'quote':
    case 'heading':
      final children = value['children'];
      return {
        ...value,
        'children': children is List
            ? [for (final child in children) _mapContentToken(ctx, child)]
            : children,
      };
    case 'text':
    case 'math':
    case 'hard_break':
    case 'code_block':
    case 'hr':
      return value;
    default:
      _fail(
        ctx,
        'UNSUPPORTED_OP',
        'unsupported content token ${value['type']}',
        'payload.contentAst',
      );
  }
}

Object? _mapContentAst(_Context ctx, Object? value) {
  if (value == null) return value;
  if (value is! List) {
    _fail(ctx, 'INVALID_ENVELOPE', 'invalid contentAst', 'payload.contentAst');
  }
  return [for (final token in value) _mapContentToken(ctx, token)];
}

String _mapCopiedAsset(_Context ctx, Object? id) {
  if (id is! String || !_isUuid(id)) {
    _fail(ctx, 'ASSET_NOT_COPIED', 'asset id must be a UUID');
  }
  final mapped = ctx.forward ? ctx.sourceAssetIds[id] : ctx.sharedAssetIds[id];
  if (mapped != null) return mapped;
  if (ctx.sharedNodeIds.contains(id)) return id;
  _fail(
    ctx,
    'ASSET_NOT_COPIED',
    'asset attach/detach requires an injected copied-asset mapping',
  );
}

Map<String, dynamic> _mapAssetAttach(
  _Context ctx,
  Map<String, dynamic> payload,
) {
  final objectId = _mapOrdinaryObjectSubject(ctx, payload);
  final inputAssetId = payload['assetId'];
  final assetId = _mapCopiedAsset(ctx, inputAssetId);
  final copied = ctx.forward
      ? ctx.sourceAssetIds.containsKey(inputAssetId)
      : ctx.sharedAssetIds.containsKey(inputAssetId);
  if (!copied) return {...payload, 'objectId': objectId, 'assetId': assetId};
  final metadata = ctx.config.assetMetadata[assetId];
  if (metadata == null) {
    _fail(
      ctx,
      'INVALID_STATE',
      'copied asset attach requires destination hash and size metadata',
      'config.assetMetadata.$assetId',
    );
  }
  return {
    ...payload,
    'objectId': objectId,
    'assetId': assetId,
    'hash': metadata.hash,
    'size': metadata.size,
  };
}

Map<String, dynamic> _mapObjectCreate(
  _Context ctx,
  Map<String, dynamic> payload,
) {
  final objectId = payload['objectId'] as String;
  final isRoot = objectId == ctx.config.rootNodeId;
  final isSupport =
      ctx.classIds.contains(objectId) || ctx.collectionIds.contains(objectId);
  final known = ctx.sharedNodeIds.contains(objectId) || isSupport;
  if (!ctx.forward && !known && ctx.sourceNodeIds.contains(objectId)) {
    _fail(
      ctx,
      'OP_ID_COLLISION',
      'reverse create would capture an existing private source node',
      'payload.objectId',
    );
  }
  _rejectSupportWrite(ctx, objectId);
  if (!known && !isRoot) {
    _requireSharedParent(ctx, payload['parentId'], 'payload.parentId');
  }
  final output = <String, dynamic>{
    ...payload,
    'objectId': objectId,
    if (payload.containsKey('classIds'))
      'classIds': _mapReferenceArray(ctx, payload['classIds'], 'class'),
    if (payload.containsKey('tagIds'))
      'tagIds': _mapReferenceArray(ctx, payload['tagIds'], 'class'),
    if (payload.containsKey('contentAst'))
      'contentAst': _mapContentAst(ctx, payload['contentAst']),
  };
  if (isRoot) {
    output.remove('parentId');
    output.remove('afterId');
    output.remove('beforeId');
  } else {
    if (payload['parentId'] != null) {
      output['parentId'] = _requireSharedParent(
        ctx,
        payload['parentId'],
        'payload.parentId',
      );
    } else if (payload.containsKey('parentId') && !isSupport) {
      _fail(
        ctx,
        'ROOT_ESCAPE',
        'only the detached root may be parentless',
        'payload.parentId',
      );
    }
    if (payload.containsKey('afterId')) {
      output['afterId'] = _requireSharedSibling(
        ctx,
        payload['afterId'],
        'payload.afterId',
      );
    }
    if (payload.containsKey('beforeId')) {
      output['beforeId'] = _requireSharedSibling(
        ctx,
        payload['beforeId'],
        'payload.beforeId',
      );
    }
  }
  if (!known) {
    ctx.sharedNodeIds.add(objectId);
    if (!ctx.draft.createdNodeIds.contains(objectId)) {
      ctx.draft.createdNodeIds.add(objectId);
    }
  }
  return output;
}

Map<String, dynamic> _mapObjectUpdate(
  _Context ctx,
  Map<String, dynamic> payload,
) {
  final objectId = _requireSharedSubject(
    ctx,
    payload['objectId'] as String,
    true,
  );
  _rejectSupportWrite(ctx, objectId);
  if (payload.containsKey('contentDeltaB64')) {
    _fail(
      ctx,
      'UNSUPPORTED_OP',
      'opaque contentDeltaB64 cannot be reference-remapped',
      'payload.contentDeltaB64',
    );
  }
  return {
    ...payload,
    'objectId': objectId,
    if (payload.containsKey('contentAst'))
      'contentAst': _mapContentAst(ctx, payload['contentAst']),
    if (payload.containsKey('textSplice'))
      'textSplice': _mapTextSplice(ctx, payload['textSplice']),
    if (payload['coverAssetId'] != null)
      'coverAssetId': _mapReference(ctx, 'asset', payload['coverAssetId']),
    if (payload['bannerAssetId'] != null)
      'bannerAssetId': _mapReference(ctx, 'asset', payload['bannerAssetId']),
    if (payload['aliasedNodeId'] != null)
      'aliasedNodeId': _mapReference(ctx, 'node', payload['aliasedNodeId']),
  };
}

Map<String, dynamic> _mapObjectMove(
  _Context ctx,
  Map<String, dynamic> payload,
) {
  final objectId = _requireSharedSubject(
    ctx,
    payload['objectId'] as String,
    true,
  );
  _rejectSupportWrite(ctx, objectId);
  if (objectId == ctx.config.rootNodeId) {
    _fail(
      ctx,
      'ROOT_ESCAPE',
      'the shared root cannot be moved',
      'payload.objectId',
    );
  }
  return {
    ...payload,
    'objectId': objectId,
    'parentId': _requireSharedParent(
      ctx,
      payload['parentId'],
      'payload.parentId',
    ),
    if (payload.containsKey('afterId'))
      'afterId': _requireSharedSibling(
        ctx,
        payload['afterId'],
        'payload.afterId',
      ),
    if (payload.containsKey('beforeId'))
      'beforeId': _requireSharedSibling(
        ctx,
        payload['beforeId'],
        'payload.beforeId',
      ),
  };
}

String _mapOrdinaryObjectSubject(_Context ctx, Map<String, dynamic> payload) {
  final objectId = _requireSharedSubject(
    ctx,
    payload['objectId'] as String,
    true,
  );
  _rejectSupportWrite(ctx, objectId);
  return objectId;
}

String _mapSupportClass(_Context ctx, Map<String, dynamic> payload) {
  final classId = payload['classId'] as String;
  if (!ctx.classIds.contains(classId)) {
    _fail(
      ctx,
      'OUT_OF_SCOPE',
      'class is not an explicit support id',
      'payload.classId',
    );
  }
  return classId;
}

String _mapSupportSchema(_Context ctx, Map<String, dynamic> payload) {
  final schemaId = payload['propertySchemaId'] as String;
  if (!ctx.propertySchemaIds.contains(schemaId)) {
    _fail(
      ctx,
      'OUT_OF_SCOPE',
      'schema is not an explicit support id',
      'payload.propertySchemaId',
    );
  }
  return schemaId;
}

Object? _mapExtendsParents(_Context ctx, Object? value) {
  if (value is! List) return value;
  for (final id in value) {
    if (id is! String || !ctx.classIds.contains(id)) {
      _fail(
        ctx,
        'OUT_OF_SCOPE',
        'extends parents must be included as support class definitions',
        'payload.parentClassIds',
      );
    }
  }
  return List.of(value);
}

Map<String, dynamic> _mapPayload(_Context ctx) {
  final payload = ctx.input.payload;
  void reverseSupportWrite() {
    if (!ctx.forward) {
      _fail(
        ctx,
        'SUPPORT_DEFINITION_WRITE',
        'support definitions are source-authoritative',
      );
    }
  }

  switch (ctx.input.opType) {
    case 'object.create':
      return _mapObjectCreate(ctx, payload);
    case 'object.update':
      return _mapObjectUpdate(ctx, payload);
    case 'object.text.merge':
      return _mapObjectTextMerge(ctx, payload);
    case 'object.delete':
    case 'object.restore':
      if (!ctx.forward) {
        _fail(
          ctx,
          'SOURCE_AUTHORITATIVE_DELETE',
          payload['permanent'] == true
              ? 'permanent shadow deletion is forbidden; deletion and restore are source-authoritative'
              : 'deletion and restore are source-authoritative',
        );
      }
      return {
        ...payload,
        'objectId': _requireSharedSubject(
          ctx,
          payload['objectId'] as String,
          true,
        ),
      };
    case 'object.move':
      return _mapObjectMove(ctx, payload);
    case 'class.create':
    case 'class.update':
      reverseSupportWrite();
      return {
        ...payload,
        'classId': _mapSupportClass(ctx, payload),
        if (payload.containsKey('contentAst'))
          'contentAst': _mapContentAst(ctx, payload['contentAst']),
      };
    case 'class.unassign':
      return {
        ...payload,
        'objectId': _mapOrdinaryObjectSubject(ctx, payload),
        'classId': _mapReference(ctx, 'class', payload['classId']),
      };
    case 'class.reorder':
      return {
        ...payload,
        'objectId': _mapOrdinaryObjectSubject(ctx, payload),
        'classIds': _mapReferenceArray(ctx, payload['classIds'], 'class'),
      };
    case 'tag.unassign':
      return {
        ...payload,
        'objectId': _mapOrdinaryObjectSubject(ctx, payload),
        'tagId': _mapReference(ctx, 'class', payload['tagId']),
      };
    case 'class.setExtends':
      reverseSupportWrite();
      return {
        ...payload,
        'classId': _mapSupportClass(ctx, payload),
        'parentClassIds': _mapExtendsParents(ctx, payload['parentClassIds']),
      };
    case 'class.property.set':
    case 'class.property.unset':
      reverseSupportWrite();
      return {
        ...payload,
        'classId': _mapSupportClass(ctx, payload),
        'propertySchemaId': _mapReference(
          ctx,
          'propertySchema',
          payload['propertySchemaId'],
        ),
      };
    case 'propertySchema.create':
    case 'propertySchema.update':
      reverseSupportWrite();
      final schemaId = _mapSupportSchema(ctx, payload);
      final declaredKind = payload['type'] == 'asset'
          ? 'asset'
          : payload['type'] == 'object' || payload['type'] == 'datetime'
          ? 'node'
          : null;
      final kind = declaredKind ?? _propertyValueType(ctx, schemaId);
      return {
        ...payload,
        'propertySchemaId': schemaId,
        if (payload['scopeClassIds'] != null)
          'scopeClassIds': _mapReferenceArray(
            ctx,
            payload['scopeClassIds'],
            'class',
          ),
        if (payload['targetClassFilter'] != null)
          'targetClassFilter': _mapReferenceArray(
            ctx,
            payload['targetClassFilter'],
            'class',
          ),
        if (payload['defaultValue'] != null)
          'defaultValue': _mapPropertyValue(
            ctx,
            payload['defaultValue'],
            kind,
            true,
          ),
      };
    case 'propertySchema.delete':
      reverseSupportWrite();
      return {...payload, 'propertySchemaId': _mapSupportSchema(ctx, payload)};
    case 'property.set':
      final schemaId = _mapReference(
        ctx,
        'propertySchema',
        payload['propertySchemaId'],
      );
      final kind = _propertyValueType(
        ctx,
        payload['propertySchemaId'] as String,
      );
      return {
        ...payload,
        'objectId': _mapOrdinaryObjectSubject(ctx, payload),
        'propertySchemaId': schemaId,
        'value': _mapPropertyValue(ctx, payload['value'], kind, true),
        if (payload.containsKey('metadata'))
          'metadata': _mapPropertyMetadata(ctx, payload['metadata']),
      };
    case 'property.unset':
    case 'property.assign':
    case 'property.unassign':
    case 'property.empty':
      return {
        ...payload,
        'objectId': _mapOrdinaryObjectSubject(ctx, payload),
        'propertySchemaId': _mapReference(
          ctx,
          'propertySchema',
          payload['propertySchemaId'],
        ),
      };
    case 'asset.attach':
      return _mapAssetAttach(ctx, payload);
    case 'asset.detach':
      return {
        ...payload,
        'objectId': _mapOrdinaryObjectSubject(ctx, payload),
        'assetId': _mapCopiedAsset(ctx, payload['assetId']),
      };
    case 'collection.member.add':
    case 'collection.member.remove':
      final collectionId = payload['collectionId'] as String;
      if (!ctx.collectionIds.contains(collectionId)) {
        _fail(
          ctx,
          'OUT_OF_SCOPE',
          'collection is not an explicit support id',
          'payload.collectionId',
        );
      }
      return {
        ...payload,
        'collectionId': collectionId,
        'objectId': _mapReference(ctx, 'node', payload['objectId']),
      };
    case 'trash.empty':
      _fail(
        ctx,
        'TRASH_EMPTY_UNSUPPORTED',
        'bulk trash emptying cannot be scoped safely',
      );
    default:
      _fail(
        ctx,
        'UNSUPPORTED_OP',
        'operation type is not supported by shared-space mirroring',
      );
  }
}

String _opposite(String direction) =>
    direction == 'source-to-shared' ? 'shared-to-source' : 'source-to-shared';

SharedSpaceMirrorPlan planSharedSpaceMirror(
  String direction,
  OperationEnvelope input,
  SharedSpaceMirrorConfig config,
  SharedSpaceMirrorState state,
) {
  final forward = direction == 'source-to-shared';
  final expectedWorkspace = forward
      ? config.sourceWorkspaceId
      : config.sharedWorkspaceId;
  if (input.workspaceId != expectedWorkspace ||
      input.payload.containsKey(r'$e')) {
    throw SharedSpaceMirrorError(
      'INVALID_ENVELOPE',
      input.id,
      input.opType,
      input.payload.containsKey(r'$e')
          ? 'converter requires decrypted payloads'
          : 'input workspace does not match the conversion direction',
    );
  }
  final origin = state.origins[input.id];
  if (origin != null) {
    if (origin.direction != _opposite(direction)) {
      throw SharedSpaceMirrorError(
        'OP_ID_COLLISION',
        input.id,
        input.opType,
        'origin direction is inconsistent',
      );
    }
    return SharedSpaceMirrorPlan(
      kind: 'suppressed',
      direction: direction,
      inputId: input.id,
      originalInputId: origin.inputId,
      state: state,
    );
  }
  final previous = state.operations[input.id];
  if (previous != null) {
    if (previous.direction != direction) {
      throw SharedSpaceMirrorError(
        'OP_ID_COLLISION',
        input.id,
        input.opType,
        'input id was converted in the other direction',
      );
    }
    return SharedSpaceMirrorPlan(
      kind: 'duplicate',
      direction: direction,
      envelope: previous.envelope,
      state: state,
    );
  }
  if (!sharedSpaceMirrorSupportedOpTypes.contains(input.opType)) {
    throw SharedSpaceMirrorError(
      'UNSUPPORTED_OP',
      input.id,
      input.opType,
      'unknown operation type',
    );
  }
  try {
    OperationPayloads.validatePayload(input.opType, input.payload);
  } on FormatException {
    throw SharedSpaceMirrorError(
      'INVALID_ENVELOPE',
      input.id,
      input.opType,
      'invalid operation payload',
    );
  }
  final ctx = _Context(
    input: input,
    config: config,
    direction: direction,
    forward: forward,
    state: state,
    draft: state.copy(),
    sharedNodeIds: {
      ...config.sharedNodeIds,
      config.rootNodeId,
      ...state.createdNodeIds,
    },
    sourceNodeIds:
        config.sourceNodeIdsResolver?.call().toSet() ??
        config.sourceNodeIds.toSet(),
    classIds: config.supportClassIds.toSet(),
    propertySchemaIds: config.supportPropertySchemaIds.toSet(),
    collectionIds: config.supportCollectionIds.toSet(),
    sourceAssetIds: Map.of(config.assetIds),
    sharedAssetIds: {},
  );
  _assetMaps(ctx);
  final payload = _mapPayload(ctx);
  final affectedNodeIds = [
    for (final id in input.affectedNodeIds) _mapReference(ctx, 'node', id),
  ];
  final outputId = config.allocateEnvelopeId(input, direction);
  if (!_isUuid(outputId) || outputId == input.id) {
    _fail(ctx, 'INVALID_ALLOCATED_ID', 'allocator must return a fresh UUID');
  }
  if (state.operations.containsKey(outputId) ||
      state.origins.containsKey(outputId)) {
    _fail(
      ctx,
      'OP_ID_COLLISION',
      'allocated envelope id already has a mirror mapping',
    );
  }
  final output = OperationEnvelope(
    id: outputId,
    workspaceId: forward ? config.sharedWorkspaceId : config.sourceWorkspaceId,
    actorId: input.actorId,
    deviceId: input.deviceId,
    client: input.client,
    hlc: input.hlc,
    affectedNodeIds: affectedNodeIds,
    opType: input.opType,
    timestamp: input.timestamp,
    payload: payload,
  );
  ctx.draft.operations[input.id] = SharedSpaceMirrorOperationRecord(
    direction,
    output,
  );
  ctx.draft.origins[outputId] = SharedSpaceMirrorOriginRecord(
    direction,
    input.id,
  );
  return SharedSpaceMirrorPlan(
    kind: 'converted',
    direction: direction,
    envelope: output,
    state: ctx.draft,
  );
}

SharedSpaceMirrorPlan planSourceToSharedSpace(
  OperationEnvelope input,
  SharedSpaceMirrorConfig config,
  SharedSpaceMirrorState state,
) => planSharedSpaceMirror('source-to-shared', input, config, state);

SharedSpaceMirrorPlan planSharedSpaceToSource(
  OperationEnvelope input,
  SharedSpaceMirrorConfig config,
  SharedSpaceMirrorState state,
) => planSharedSpaceMirror('shared-to-source', input, config, state);
