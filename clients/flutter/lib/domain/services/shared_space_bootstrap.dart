import '../models/relay/operation_envelope.dart';
import 'shared_space_mirror.dart';

class SharedSpaceBootstrapNodeOperation {
  const SharedSpaceBootstrapNodeOperation(this.opType, this.payload);

  final String opType;
  final Map<String, dynamic> payload;

  Map<String, dynamic> toJson() => {'opType': opType, 'payload': payload};

  factory SharedSpaceBootstrapNodeOperation.fromJson(
    Map<String, dynamic> json,
  ) => SharedSpaceBootstrapNodeOperation(
    json['opType'] as String,
    Map<String, dynamic>.from(json['payload'] as Map),
  );
}

class SharedSpaceBootstrapNode {
  const SharedSpaceBootstrapNode({
    required this.create,
    this.operations = const [],
  });

  final Map<String, dynamic> create;
  final List<SharedSpaceBootstrapNodeOperation> operations;

  Map<String, dynamic> toJson() => {
    'create': create,
    if (operations.isNotEmpty)
      'operations': [for (final operation in operations) operation.toJson()],
  };

  factory SharedSpaceBootstrapNode.fromJson(Map<String, dynamic> json) =>
      SharedSpaceBootstrapNode(
        create: Map<String, dynamic>.from(json['create'] as Map),
        operations: [
          for (final operation in json['operations'] as List? ?? const [])
            SharedSpaceBootstrapNodeOperation.fromJson(
              Map<String, dynamic>.from(operation as Map),
            ),
        ],
      );
}

class SharedSpaceBootstrapClass {
  const SharedSpaceBootstrapClass({
    required this.create,
    this.parentClassIds,
    this.bindings = const [],
  });

  final Map<String, dynamic> create;
  final List<String>? parentClassIds;
  final List<Map<String, dynamic>> bindings;

  Map<String, dynamic> toJson() => {
    'create': create,
    if (parentClassIds != null) 'parentClassIds': parentClassIds,
    if (bindings.isNotEmpty) 'bindings': bindings,
  };

  factory SharedSpaceBootstrapClass.fromJson(Map<String, dynamic> json) =>
      SharedSpaceBootstrapClass(
        create: Map<String, dynamic>.from(json['create'] as Map),
        parentClassIds: json['parentClassIds'] == null
            ? null
            : [for (final id in json['parentClassIds'] as List) '$id'],
        bindings: [
          for (final binding in json['bindings'] as List? ?? const [])
            Map<String, dynamic>.from(binding as Map),
        ],
      );
}

class SharedSpaceBootstrapCollection extends SharedSpaceBootstrapNode {
  const SharedSpaceBootstrapCollection({
    required super.create,
    super.operations,
    this.memberIds = const [],
  });

  final List<String> memberIds;

  @override
  Map<String, dynamic> toJson() => {...super.toJson(), 'memberIds': memberIds};

  factory SharedSpaceBootstrapCollection.fromJson(Map<String, dynamic> json) {
    final node = SharedSpaceBootstrapNode.fromJson(json);
    return SharedSpaceBootstrapCollection(
      create: node.create,
      operations: node.operations,
      memberIds: [
        for (final id in json['memberIds'] as List? ?? const []) '$id',
      ],
    );
  }
}

class SharedSpaceBootstrapProjection {
  const SharedSpaceBootstrapProjection({
    required this.nodes,
    this.propertySchemas = const [],
    this.classes = const [],
    this.collections = const [],
  });

  final List<SharedSpaceBootstrapNode> nodes;
  final List<Map<String, dynamic>> propertySchemas;
  final List<SharedSpaceBootstrapClass> classes;
  final List<SharedSpaceBootstrapCollection> collections;

  Map<String, dynamic> toJson() => {
    'nodes': [for (final node in nodes) node.toJson()],
    if (propertySchemas.isNotEmpty ||
        classes.isNotEmpty ||
        collections.isNotEmpty)
      'support': {
        if (propertySchemas.isNotEmpty) 'propertySchemas': propertySchemas,
        if (classes.isNotEmpty)
          'classes': [
            for (final supportClass in classes) supportClass.toJson(),
          ],
        if (collections.isNotEmpty)
          'collections': [
            for (final collection in collections) collection.toJson(),
          ],
      },
  };

  factory SharedSpaceBootstrapProjection.fromJson(Map<String, dynamic> json) {
    final support = json['support'] as Map<String, dynamic>? ?? {};
    return SharedSpaceBootstrapProjection(
      nodes: [
        for (final node in json['nodes'] as List)
          SharedSpaceBootstrapNode.fromJson(
            Map<String, dynamic>.from(node as Map),
          ),
      ],
      propertySchemas: [
        for (final schema in support['propertySchemas'] as List? ?? const [])
          Map<String, dynamic>.from(schema as Map),
      ],
      classes: [
        for (final supportClass in support['classes'] as List? ?? const [])
          SharedSpaceBootstrapClass.fromJson(
            Map<String, dynamic>.from(supportClass as Map),
          ),
      ],
      collections: [
        for (final collection in support['collections'] as List? ?? const [])
          SharedSpaceBootstrapCollection.fromJson(
            Map<String, dynamic>.from(collection as Map),
          ),
      ],
    );
  }
}

class SharedSpaceBootstrapEnvelopeInput {
  const SharedSpaceBootstrapEnvelopeInput({
    required this.sequence,
    required this.opType,
    required this.payload,
    required this.affectedNodeIds,
  });

  final int sequence;
  final String opType;
  final Map<String, dynamic> payload;
  final List<String> affectedNodeIds;
}

class SharedSpaceBootstrapOperation {
  const SharedSpaceBootstrapOperation(this.inputId, this.envelope);

  final String inputId;
  final OperationEnvelope envelope;
}

class SharedSpaceBootstrapPlan {
  const SharedSpaceBootstrapPlan(this.operations, this.state);

  final List<SharedSpaceBootstrapOperation> operations;
  final SharedSpaceMirrorState state;
}

SharedSpaceBootstrapPlan planSharedSpaceBootstrap(
  SharedSpaceBootstrapProjection projection,
  SharedSpaceMirrorConfig config,
  OperationEnvelope Function(SharedSpaceBootstrapEnvelopeInput input)
  createEnvelope, [
  SharedSpaceMirrorState? initialState,
]) {
  final expectedNodeIds = {...config.sharedNodeIds, config.rootNodeId};
  final projectedNodeIds = <String>{};
  final seenNodeIds = <String>{};
  for (final node in projection.nodes) {
    final objectId = node.create['objectId'] as String;
    if (!projectedNodeIds.add(objectId)) {
      throw StateError(
        'shared-space bootstrap contains duplicate node $objectId',
      );
    }
    if (!expectedNodeIds.contains(objectId)) {
      throw StateError(
        'shared-space bootstrap node $objectId is outside the configured subtree',
      );
    }
    final parentId = node.create['parentId'];
    if (objectId != config.rootNodeId &&
        parentId is String &&
        expectedNodeIds.contains(parentId) &&
        !seenNodeIds.contains(parentId)) {
      throw StateError(
        'shared-space bootstrap node $objectId precedes its parent $parentId',
      );
    }
    seenNodeIds.add(objectId);
  }
  final missing = expectedNodeIds.difference(projectedNodeIds);
  if (missing.isNotEmpty) {
    throw StateError(
      'shared-space bootstrap is missing configured node ${missing.first}',
    );
  }
  if (projection.nodes.isEmpty ||
      projection.nodes.first.create['objectId'] != config.rootNodeId) {
    throw StateError('shared-space bootstrap must start with the shared root');
  }

  var state = initialState ?? SharedSpaceMirrorState();
  var sequence = 0;
  final operations = <SharedSpaceBootstrapOperation>[];
  void convert(
    String opType,
    Map<String, dynamic> payload,
    List<String> affectedNodeIds,
  ) {
    final input = createEnvelope(
      SharedSpaceBootstrapEnvelopeInput(
        sequence: sequence,
        opType: opType,
        payload: payload,
        affectedNodeIds: affectedNodeIds,
      ),
    );
    sequence++;
    final plan = planSourceToSharedSpace(input, config, state);
    if (plan.kind != 'converted') {
      throw StateError(
        'shared-space bootstrap input ${input.id} was ${plan.kind}; bootstrap requires new operations',
      );
    }
    state = plan.state;
    operations.add(SharedSpaceBootstrapOperation(input.id, plan.envelope!));
  }

  void convertNodeOperations(
    String objectId,
    List<SharedSpaceBootstrapNodeOperation> nodeOperations,
  ) {
    for (final operation in nodeOperations) {
      final payload = {...operation.payload, 'objectId': objectId};
      convert(
        operation.opType,
        payload,
        operation.opType == 'asset.attach'
            ? [objectId, operation.payload['assetId'] as String]
            : [objectId],
      );
    }
  }

  for (final schema in projection.propertySchemas) {
    convert('propertySchema.create', schema, const []);
  }
  for (final supportClass in projection.classes) {
    convert('class.create', supportClass.create, [
      supportClass.create['classId'] as String,
    ]);
  }
  for (final supportClass in projection.classes) {
    final parentClassIds = supportClass.parentClassIds;
    if (parentClassIds != null) {
      convert(
        'class.setExtends',
        {
          'classId': supportClass.create['classId'],
          'parentClassIds': parentClassIds,
        },
        [supportClass.create['classId'] as String],
      );
    }
  }
  for (final supportClass in projection.classes) {
    for (final binding in supportClass.bindings) {
      convert(
        'class.property.set',
        {...binding, 'classId': supportClass.create['classId']},
        [supportClass.create['classId'] as String],
      );
    }
  }
  for (final collection in projection.collections) {
    convert('object.create', collection.create, [
      collection.create['objectId'] as String,
    ]);
    convertNodeOperations(
      collection.create['objectId'] as String,
      collection.operations,
    );
  }
  for (final node in projection.nodes) {
    convert('object.create', node.create, [node.create['objectId'] as String]);
    convertNodeOperations(node.create['objectId'] as String, node.operations);
  }
  for (final collection in projection.collections) {
    for (final objectId in collection.memberIds) {
      convert(
        'collection.member.add',
        {'collectionId': collection.create['objectId'], 'objectId': objectId},
        [collection.create['objectId'] as String, objectId],
      );
    }
  }
  return SharedSpaceBootstrapPlan(operations, state);
}

Map<String, SharedSpaceMirrorOperationRecord> historicalContentMappings(
  SharedSpaceBootstrapPlan plan,
  List<OperationEnvelope> inputs,
) {
  final latest = <String, OperationEnvelope>{};
  for (final envelope in inputs) {
    if (envelope.opType != 'object.create' &&
        envelope.opType != 'object.update') {
      continue;
    }
    final objectId = envelope.payload['objectId'];
    if (objectId is! String || envelope.payload['contentAst'] is! List) {
      continue;
    }
    final previous = latest[objectId];
    if (previous == null ||
        envelope.hlc.physical > previous.hlc.physical ||
        (envelope.hlc.physical == previous.hlc.physical &&
            (envelope.hlc.logical > previous.hlc.logical ||
                (envelope.hlc.logical == previous.hlc.logical &&
                    envelope.actorId.compareTo(previous.actorId) > 0)))) {
      latest[objectId] = envelope;
    }
  }
  final snapshots = <String, OperationEnvelope>{};
  for (final operation in plan.operations) {
    final envelope = operation.envelope;
    if (envelope.opType != 'object.create' &&
        envelope.opType != 'object.update') {
      continue;
    }
    final objectId = envelope.payload['objectId'];
    if (objectId is String && envelope.payload['contentAst'] is List) {
      snapshots[objectId] = envelope;
    }
  }
  return {
    for (final entry in latest.entries)
      if (snapshots.containsKey(entry.key))
        entry.value.id: SharedSpaceMirrorOperationRecord(
          'source-to-shared',
          snapshots[entry.key]!,
        ),
  };
}
