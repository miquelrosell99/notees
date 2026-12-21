import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/services/shared_space_bootstrap.dart';
import 'package:notees/domain/services/shared_space_mirror.dart';

String uuid(int n) =>
    '00000000-0000-4000-8000-${n.toRadixString(16).padLeft(12, '0')}';

final ids = {
  'sourceWorkspace': uuid(1),
  'sharedWorkspace': uuid(2),
  'actor': uuid(3),
  'root': uuid(10),
  'child': uuid(11),
  'privateParent': uuid(12),
  'outside': uuid(13),
  'descendant': uuid(14),
  'class': uuid(20),
  'tag': uuid(21),
  'schema': uuid(30),
  'collection': uuid(40),
  'sourceAsset': uuid(50),
  'sharedAsset': uuid(51),
};

SharedSpaceMirrorConfig config() {
  var allocated = 1000;
  var placeholder = 2000;
  final placeholders = <String, String>{};
  return SharedSpaceMirrorConfig(
    sourceWorkspaceId: ids['sourceWorkspace']!,
    sharedWorkspaceId: ids['sharedWorkspace']!,
    rootNodeId: ids['root']!,
    sharedNodeIds: [ids['root']!, ids['child']!],
    sourceNodeIds: [
      ids['root']!,
      ids['child']!,
      ids['privateParent']!,
      ids['outside']!,
    ],
    supportClassIds: [ids['class']!, ids['tag']!],
    supportPropertySchemaIds: [ids['schema']!],
    supportCollectionIds: [ids['collection']!],
    assetIds: {ids['sourceAsset']!: ids['sharedAsset']!},
    assetMetadata: {
      ids['sourceAsset']!: SharedSpaceAssetMetadata(hash: 'a' * 64, size: 12),
      ids['sharedAsset']!: SharedSpaceAssetMetadata(hash: 'b' * 64, size: 34),
    },
    allocateEnvelopeId: (_, _) => uuid(++allocated),
    placeholderId: (kind, sourceId) =>
        placeholders.putIfAbsent('$kind:$sourceId', () => uuid(++placeholder)),
  );
}

SharedSpaceBootstrapProjection projection() => SharedSpaceBootstrapProjection(
  propertySchemas: [
    {
      'propertySchemaId': ids['schema'],
      'name': 'Authored text',
      'type': 'text',
      'multi': false,
      'defaultValue': 'derived default must not be materialized',
    },
  ],
  classes: [
    SharedSpaceBootstrapClass(
      create: {
        'classId': ids['class'],
        'contentAst': [
          {'type': 'text', 'text': 'Shared class'},
        ],
      },
      bindings: [
        {'propertySchemaId': ids['schema'], 'active': true, 'pinned': true},
      ],
    ),
    SharedSpaceBootstrapClass(
      create: {
        'classId': ids['tag'],
        'contentAst': [
          {'type': 'text', 'text': 'Shared tag'},
        ],
      },
    ),
  ],
  collections: [
    SharedSpaceBootstrapCollection(
      create: {
        'objectId': ids['collection'],
        'parentId': null,
        'classIds': [ids['class']],
        'tagIds': <String>[],
        'contentAst': [
          {'type': 'text', 'text': 'Shared collection'},
        ],
      },
      memberIds: [ids['child']!],
    ),
  ],
  nodes: [
    SharedSpaceBootstrapNode(
      create: {
        'objectId': ids['root'],
        'parentId': ids['privateParent'],
        'afterId': ids['privateParent'],
        'classIds': <String>[],
        'tagIds': <String>[],
        'contentAst': [
          {'type': 'text', 'text': 'Detached shared root'},
        ],
      },
    ),
    SharedSpaceBootstrapNode(
      create: {
        'objectId': ids['child'],
        'parentId': ids['root'],
        'classIds': [ids['class']],
        'tagIds': [ids['tag']],
        'contentAst': [
          {'type': 'text', 'text': 'Shared child'},
        ],
      },
      operations: [
        SharedSpaceBootstrapNodeOperation('object.update', {
          'description': 'authored object state',
          'coverAssetId': ids['sourceAsset'],
        }),
        SharedSpaceBootstrapNodeOperation('property.assign', {
          'propertySchemaId': ids['schema'],
        }),
        SharedSpaceBootstrapNodeOperation('property.set', {
          'propertySchemaId': ids['schema'],
          'value': 'authored value',
          'idx': 0,
        }),
        SharedSpaceBootstrapNodeOperation('asset.attach', {
          'assetId': ids['sourceAsset'],
          'hash': 'a' * 64,
          'mimeType': 'image/png',
          'size': 12,
          'originalName': 'copied.png',
        }),
      ],
    ),
  ],
);

OperationEnvelope bootstrapEnvelope(SharedSpaceBootstrapEnvelopeInput input) {
  return OperationEnvelope(
    id: uuid(100 + input.sequence),
    workspaceId: ids['sourceWorkspace']!,
    actorId: ids['actor']!,
    deviceId: 'bootstrap-device',
    client: 'test',
    hlc: Hlc(physical: 100 + input.sequence, logical: 0),
    affectedNodeIds: input.affectedNodeIds,
    opType: input.opType,
    timestamp: DateTime.fromMillisecondsSinceEpoch(
      100 + input.sequence,
      isUtc: true,
    ).toIso8601String(),
    payload: input.payload,
  );
}

void main() {
  test('plans support and subtree state in valid order with copied assets', () {
    final plan = planSharedSpaceBootstrap(
      projection(),
      config(),
      bootstrapEnvelope,
    );
    final envelopes = plan.operations
        .map((operation) => operation.envelope)
        .toList();
    final root = envelopes.firstWhere(
      (envelope) =>
          envelope.opType == 'object.create' &&
          envelope.payload['objectId'] == ids['root'],
    );
    expect(root.workspaceId, ids['sharedWorkspace']);
    expect(root.payload, isNot(contains('parentId')));
    expect(root.payload, isNot(contains('afterId')));
    expect(root.payload, isNot(contains('beforeId')));
    expect(envelopes.map((envelope) => envelope.opType).toList(), [
      'propertySchema.create',
      'class.create',
      'class.create',
      'class.property.set',
      'object.create',
      'object.create',
      'object.create',
      'object.update',
      'property.assign',
      'property.set',
      'asset.attach',
      'collection.member.add',
    ]);
    final childCreate = envelopes.firstWhere(
      (envelope) =>
          envelope.opType == 'object.create' &&
          envelope.payload['objectId'] == ids['child'],
    );
    expect(childCreate.payload['classIds'], [ids['class']]);
    expect(childCreate.payload['tagIds'], [ids['tag']]);
    final assetAttach = envelopes.singleWhere(
      (envelope) => envelope.opType == 'asset.attach',
    );
    expect(assetAttach.payload, {
      'objectId': ids['child'],
      'assetId': ids['sharedAsset'],
      'hash': 'b' * 64,
      'mimeType': 'image/png',
      'size': 34,
      'originalName': 'copied.png',
    });
    final serialized = jsonEncode(
      envelopes.map((envelope) => envelope.toJson()).toList(),
    );
    expect(serialized, isNot(contains(ids['sourceAsset'])));
    expect(serialized, isNot(contains(ids['privateParent'])));
    expect(serialized, contains(ids['sharedAsset']));
    for (final operation in plan.operations) {
      expect(
        plan.state.operations[operation.inputId]?.envelope.id,
        operation.envelope.id,
      );
    }

    final restored = SharedSpaceBootstrapProjection.fromJson(
      projection().toJson(),
    );
    final replay = planSharedSpaceBootstrap(
      restored,
      config(),
      bootstrapEnvelope,
    );
    expect(
      replay.operations.map((operation) => operation.envelope.opType),
      envelopes.map((envelope) => envelope.opType),
    );
  });

  test('rejects duplicate, outside, missing, and misordered projections', () {
    final nodes = projection().nodes;
    expect(
      () => planSharedSpaceBootstrap(
        SharedSpaceBootstrapProjection(nodes: [nodes.first, nodes.first]),
        config(),
        bootstrapEnvelope,
      ),
      throwsStateError,
    );
    expect(
      () => planSharedSpaceBootstrap(
        SharedSpaceBootstrapProjection(nodes: [nodes.last, nodes.first]),
        config(),
        bootstrapEnvelope,
      ),
      throwsStateError,
    );
    expect(
      () => planSharedSpaceBootstrap(
        SharedSpaceBootstrapProjection(nodes: [nodes.first]),
        config(),
        bootstrapEnvelope,
      ),
      throwsStateError,
    );
    expect(
      () => planSharedSpaceBootstrap(
        SharedSpaceBootstrapProjection(
          nodes: [
            nodes.first,
            SharedSpaceBootstrapNode(
              create: {'objectId': ids['outside'], 'parentId': ids['root']},
            ),
          ],
        ),
        config(),
        bootstrapEnvelope,
      ),
      throwsStateError,
    );
    expect(
      () => planSharedSpaceBootstrap(
        SharedSpaceBootstrapProjection(nodes: const []),
        config(),
        bootstrapEnvelope,
      ),
      throwsStateError,
    );
  });

  test('maps historical content ids to converted snapshots', () {
    final plan = planSharedSpaceBootstrap(
      projection(),
      config(),
      bootstrapEnvelope,
    );
    final original = bootstrapEnvelope(
      SharedSpaceBootstrapEnvelopeInput(
        sequence: 0,
        opType: 'object.update',
        payload: {
          'objectId': uuid(11),
          'contentAst': [
            {'type': 'text', 'text': 'latest'},
          ],
          'coverAssetId': uuid(50),
        },
        affectedNodeIds: [uuid(11)],
      ),
    );
    final older = OperationEnvelope(
      id: uuid(999),
      workspaceId: original.workspaceId,
      actorId: original.actorId,
      deviceId: original.deviceId,
      client: original.client,
      hlc: const Hlc(physical: 1, logical: 0),
      affectedNodeIds: original.affectedNodeIds,
      opType: original.opType,
      timestamp: original.timestamp,
      payload: original.payload,
    );
    final mappings = historicalContentMappings(plan, [older, original]);
    expect(mappings[original.id]?.direction, 'source-to-shared');
    expect(mappings[original.id]?.envelope.opType, 'object.create');
    expect(mappings[original.id]?.envelope.payload['objectId'], uuid(11));
    expect(mappings.containsKey(older.id), isFalse);
  });
}
