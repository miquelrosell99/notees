import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/services/shared_space_mirror.dart';

String uuid(int n) =>
    '00000000-0000-4000-8000-${n.toRadixString(16).padLeft(12, '0')}';

final ids = {
  'sourceWorkspace': uuid(1),
  'sharedWorkspace': uuid(2),
  'actor': uuid(3),
  'root': uuid(10),
  'child': uuid(11),
  'sibling': uuid(12),
  'privateNode': uuid(20),
  'privateNodeB': uuid(21),
  'privateDate': uuid(22),
  'class': uuid(30),
  'supportClass': uuid(32),
  'privateClass': uuid(31),
  'schema': uuid(40),
  'privateSchema': uuid(41),
  'collection': uuid(50),
  'privateCollection': uuid(51),
  'sourceAsset': uuid(60),
  'sharedAsset': uuid(61),
  'privateAsset': uuid(62),
};

var inputSequence = 1000;

OperationEnvelope envelope(
  String opType,
  Map<String, dynamic> payload, {
  String workspace = 'source',
  List<String> affectedNodeIds = const [],
}) {
  inputSequence++;
  return OperationEnvelope(
    id: uuid(inputSequence),
    workspaceId: workspace == 'source'
        ? ids['sourceWorkspace']!
        : ids['sharedWorkspace']!,
    actorId: ids['actor']!,
    deviceId: 'device-a',
    client: 'test',
    hlc: const Hlc(physical: 123456, logical: 7),
    affectedNodeIds: affectedNodeIds,
    opType: opType,
    timestamp: '2026-01-02T03:04:05.000Z',
    payload: payload,
  );
}

class Harness {
  Harness({
    Map<String, String>? propertyValueTypes,
    Map<String, SharedSpaceAssetMetadata>? assetMetadata,
    String Function(OperationEnvelope, String)? allocator,
    String Function(String, String)? placeholder,
    List<String>? sharedNodeIds,
  }) {
    var envelopeSequence = 100000;
    var placeholderSequence = 200000;
    final placeholders = <String, String>{};
    config = SharedSpaceMirrorConfig(
      sourceWorkspaceId: ids['sourceWorkspace']!,
      sharedWorkspaceId: ids['sharedWorkspace']!,
      rootNodeId: ids['root']!,
      sharedNodeIds:
          sharedNodeIds ?? [ids['root']!, ids['child']!, ids['sibling']!],
      sourceNodeIds: ids.values.toList(),
      supportClassIds: [ids['class']!, ids['supportClass']!],
      supportPropertySchemaIds: [ids['schema']!],
      supportCollectionIds: [ids['collection']!],
      assetIds: {ids['sourceAsset']!: ids['sharedAsset']!},
      assetMetadata:
          assetMetadata ??
          {
            ids['sourceAsset']!: SharedSpaceAssetMetadata(
              hash: 'a' * 64,
              size: 12,
            ),
            ids['sharedAsset']!: SharedSpaceAssetMetadata(
              hash: 'b' * 64,
              size: 34,
            ),
          },
      propertyValueTypes: propertyValueTypes ?? {ids['schema']!: 'node'},
      allocateEnvelopeId:
          allocator ??
          (input, direction) {
            allocations++;
            envelopeSequence++;
            return uuid(envelopeSequence);
          },
      placeholderId:
          placeholder ??
          (kind, sourceId) {
            final key = '$kind:$sourceId';
            return placeholders.putIfAbsent(
              key,
              () => uuid(++placeholderSequence),
            );
          },
    );
  }

  late final SharedSpaceMirrorConfig config;
  var allocations = 0;
}

SharedSpaceMirrorPlan converted(SharedSpaceMirrorPlan plan) {
  expect(plan.kind, 'converted');
  return plan;
}

SharedSpaceMirrorPlan convertNewShadowEdit(
  SharedSpaceMirrorPlan sourcePlan,
  SharedSpaceMirrorConfig config,
) => converted(
  planSharedSpaceToSource(
    envelope(
      sourcePlan.envelope!.opType,
      sourcePlan.envelope!.payload,
      workspace: 'shared',
      affectedNodeIds: sourcePlan.envelope!.affectedNodeIds,
    ),
    config,
    sourcePlan.state,
  ),
);

SharedSpaceMirrorError conversionError(void Function() run) {
  try {
    run();
  } on SharedSpaceMirrorError catch (error) {
    return error;
  }
  throw StateError('expected conversion to fail');
}

void main() {
  test(
    'preserves identity and suppresses retries and reflection in durable state',
    () {
      final live = Harness();
      final input = envelope(
        'object.update',
        {
          'objectId': ids['child'],
          'contentAst': [
            {'type': 'text', 'text': 'before '},
            {
              'type': 'mention',
              'targetNodeId': ids['sibling'],
              'linkId': uuid(70),
            },
          ],
          'color': 'sky',
        },
        affectedNodeIds: [
          ids['privateNode']!,
          ids['child']!,
          ids['privateNodeB']!,
        ],
      );
      final initial = SharedSpaceMirrorState();
      final forward = converted(
        planSourceToSharedSpace(input, live.config, initial),
      );
      expect(forward.envelope!.id, isNot(input.id));
      expect(forward.envelope!.workspaceId, ids['sharedWorkspace']);
      expect(forward.envelope!.actorId, input.actorId);
      expect(forward.envelope!.deviceId, input.deviceId);
      expect(forward.envelope!.client, input.client);
      expect(forward.envelope!.hlc, input.hlc);
      expect(forward.envelope!.timestamp, input.timestamp);
      expect(forward.envelope!.affectedNodeIds, hasLength(3));
      expect(initial.operations, isEmpty);

      final durable = SharedSpaceMirrorState.fromJson(forward.state.toJson());
      final calls = live.allocations;
      final retry = planSourceToSharedSpace(input, live.config, durable);
      expect(retry.kind, 'duplicate');
      expect(retry.envelope!.toJson(), forward.envelope!.toJson());
      expect(live.allocations, calls);
      final echo = planSharedSpaceToSource(
        forward.envelope!,
        live.config,
        durable,
      );
      expect(echo.kind, 'suppressed');
      expect(echo.originalInputId, input.id);

      final reverse = convertNewShadowEdit(forward, live.config);
      expect(reverse.envelope!.workspaceId, ids['sourceWorkspace']);
      expect(reverse.envelope!.payload, input.payload);
      expect(reverse.envelope!.affectedNodeIds, input.affectedNodeIds);
      final reverseEcho = planSourceToSharedSpace(
        reverse.envelope!,
        live.config,
        reverse.state,
      );
      expect(reverseEcho.kind, 'suppressed');
    },
  );

  test(
    'detaches roots, grows descendant scope, and rejects private capture',
    () {
      final live = Harness();
      final rootCreate = envelope('object.create', {
        'objectId': ids['root'],
        'parentId': ids['privateNode'],
        'afterId': ids['privateNodeB'],
        'contentAst': [
          {'type': 'text', 'text': 'Shared root'},
        ],
        'classIds': <String>[],
        'tagIds': <String>[],
      });
      final forward = converted(
        planSourceToSharedSpace(
          rootCreate,
          live.config,
          SharedSpaceMirrorState(),
        ),
      );
      expect(forward.envelope!.payload, isNot(contains('parentId')));
      expect(forward.envelope!.payload, isNot(contains('afterId')));
      expect(forward.envelope!.payload, isNot(contains('beforeId')));

      final create = envelope('object.create', {
        'objectId': uuid(80),
        'parentId': ids['child'],
        'afterId': ids['sibling'],
        'contentAst': [
          {'type': 'text', 'text': 'new descendant'},
        ],
        'classIds': <String>[],
        'tagIds': <String>[],
      });
      final descendant = converted(
        planSourceToSharedSpace(create, live.config, forward.state),
      );
      expect(descendant.state.createdNodeIds, contains(uuid(80)));
      final grandchild = envelope('object.create', {
        'objectId': uuid(81),
        'parentId': uuid(80),
        'contentAst': [
          {'type': 'text', 'text': 'recipient child'},
        ],
      }, workspace: 'shared');
      final reverse = converted(
        planSharedSpaceToSource(grandchild, live.config, descendant.state),
      );
      expect(reverse.state.createdNodeIds, containsAll([uuid(80), uuid(81)]));
      final before = jsonEncode(reverse.state.toJson());
      final calls = live.allocations;
      final error = conversionError(
        () => planSourceToSharedSpace(
          envelope('object.update', {
            'objectId': ids['privateNode'],
            'description': 'private',
          }),
          live.config,
          reverse.state,
        ),
      );
      expect(error.code, 'OUT_OF_SCOPE');
      expect(jsonEncode(reverse.state.toJson()), before);
      expect(live.allocations, calls);

      final collision = conversionError(
        () => planSharedSpaceToSource(
          envelope('object.create', {
            'objectId': ids['privateNode'],
            'parentId': ids['root'],
            'contentAst': [
              {'type': 'text', 'text': 'capture'},
            ],
          }, workspace: 'shared'),
          live.config,
          SharedSpaceMirrorState(),
        ),
      );
      expect(collision.code, 'OP_ID_COLLISION');
      expect(collision.path, 'payload.objectId');
    },
  );

  test('redacts and restores every content and node-field reference', () {
    final live = Harness();
    final contentAst = [
      {'type': 'mention', 'targetNodeId': ids['privateNode']},
      {
        'type': 'embed_ref',
        'nodeId': ids['privateNodeB'],
        'view': 'small_card',
      },
      {'type': 'class_link', 'classId': ids['privateClass']},
      {
        'type': 'typed_link',
        'verb': {'propertySchemaId': ids['privateSchema']},
        'text': 'evidence',
      },
      {
        'type': 'quote',
        'children': [
          {'type': 'mention', 'targetNodeId': ids['privateDate']},
        ],
      },
      {'type': 'asset_ref', 'assetId': ids['sourceAsset']},
      {'type': 'asset_ref', 'assetId': ids['privateAsset']},
    ];
    final input = envelope(
      'object.update',
      {
        'objectId': ids['child'],
        'contentAst': contentAst,
        'coverAssetId': ids['sourceAsset'],
        'bannerAssetId': ids['privateAsset'],
        'aliasedNodeId': ids['privateNode'],
      },
      affectedNodeIds: [ids['privateNode']!, ids['sourceAsset']!],
    );
    final forward = converted(
      planSourceToSharedSpace(input, live.config, SharedSpaceMirrorState()),
    );
    final serialized = jsonEncode(forward.envelope!.toJson());
    for (final privateId in [
      ids['privateNode'],
      ids['privateNodeB'],
      ids['privateDate'],
      ids['privateClass'],
      ids['privateSchema'],
      ids['sourceAsset'],
      ids['privateAsset'],
    ]) {
      expect(serialized, isNot(contains(privateId)));
    }
    expect(serialized, contains(ids['sharedAsset']));
    final ast = forward.envelope!.payload['contentAst'] as List;
    expect(ast[0]['targetNodeId'], isNot(ast[1]['nodeId']));
    final reverse = convertNewShadowEdit(forward, live.config);
    expect(reverse.envelope!.payload, input.payload);
    expect(reverse.envelope!.affectedNodeIds, input.affectedNodeIds);

    final unknown = envelope('object.update', {
      'objectId': ids['child'],
      'contentAst': [
        {'type': 'mention', 'targetNodeId': uuid(999)},
      ],
    }, workspace: 'shared');
    expect(
      conversionError(
        () => planSharedSpaceToSource(unknown, live.config, forward.state),
      ).code,
      'UNKNOWN_SHARED_REFERENCE',
    );
  });

  test('preserves moves and rejects root escapes and root moves', () {
    final live = Harness();
    final outside = conversionError(
      () => planSourceToSharedSpace(
        envelope('object.move', {
          'objectId': ids['child'],
          'parentId': ids['root'],
          'afterId': ids['sibling'],
          'beforeId': uuid(82),
        }),
        live.config,
        SharedSpaceMirrorState(),
      ),
    );
    expect(outside.code, 'OUT_OF_SCOPE');
    final validMove = envelope('object.move', {
      'objectId': ids['child'],
      'parentId': ids['root'],
      'afterId': ids['sibling'],
      'beforeId': ids['root'],
    });
    final forward = converted(
      planSourceToSharedSpace(validMove, live.config, SharedSpaceMirrorState()),
    );
    expect(forward.envelope!.payload, validMove.payload);
    final reverseMove = envelope(
      'object.move',
      forward.envelope!.payload,
      workspace: 'shared',
    );
    expect(
      converted(
        planSharedSpaceToSource(reverseMove, live.config, forward.state),
      ).envelope!.payload,
      validMove.payload,
    );
    for (final payload in [
      {'objectId': ids['child'], 'parentId': null},
      {'objectId': ids['child'], 'parentId': ids['privateNode']},
      {'objectId': ids['root'], 'parentId': ids['child']},
    ]) {
      expect(
        conversionError(
          () => planSharedSpaceToSource(
            envelope('object.move', payload, workspace: 'shared'),
            live.config,
            forward.state,
          ),
        ).code,
        'ROOT_ESCAPE',
      );
    }
  });

  test('remaps property values and supports the complete lifecycle', () {
    final live = Harness();
    final propertySet = envelope('property.set', {
      'objectId': ids['child'],
      'propertySchemaId': ids['schema'],
      'elementId': uuid(90),
      'idx': 2,
      'value': {
        'start': {'nodeId': ids['privateDate']},
        'end': {'nodeId': ids['child'], 'time': '12:30'},
      },
      'metadata': {
        'startDate': {'nodeId': ids['privateDate']},
        'note': 'kept',
      },
    });
    final forward = converted(
      planSourceToSharedSpace(
        propertySet,
        live.config,
        SharedSpaceMirrorState(),
      ),
    );
    expect(forward.envelope!.payload['elementId'], uuid(90));
    expect(
      forward.envelope!.payload['value']['start']['nodeId'],
      isNot(ids['privateDate']),
    );
    expect(forward.envelope!.payload['value']['end']['nodeId'], ids['child']);
    expect(
      forward.envelope!.payload['metadata']['startDate']['nodeId'],
      forward.envelope!.payload['value']['start']['nodeId'],
    );
    final reverseInput = envelope(
      'property.set',
      forward.envelope!.payload,
      workspace: 'shared',
    );
    final reverse = converted(
      planSharedSpaceToSource(reverseInput, live.config, forward.state),
    );
    expect(reverse.envelope!.payload, propertySet.payload);

    var state = reverse.state;
    for (final entry in [
      [
        'property.unset',
        {'elementId': uuid(91), 'idx': 3},
      ],
      ['property.assign', <String, dynamic>{}],
      ['property.unassign', <String, dynamic>{}],
      ['property.empty', <String, dynamic>{}],
    ]) {
      final input = envelope(entry[0] as String, {
        'objectId': ids['child'],
        'propertySchemaId': ids['schema'],
        ...entry[1] as Map<String, dynamic>,
      });
      final plan = converted(
        planSourceToSharedSpace(input, live.config, state),
      );
      expect(plan.envelope!.payload, input.payload);
      state = plan.state;
    }

    final scalar = Harness(propertyValueTypes: {});
    final scalarProperty = envelope('property.set', {
      'objectId': ids['child'],
      'propertySchemaId': ids['schema'],
      'value': ids['privateNode'],
      'idx': 0,
    });
    final scalarForward = converted(
      planSourceToSharedSpace(
        scalarProperty,
        scalar.config,
        SharedSpaceMirrorState(),
      ),
    );
    expect(scalarForward.envelope!.payload['value'], ids['privateNode']);
  });

  test(
    'mirrors support definitions but makes shadow definitions read-only',
    () {
      final live = Harness();
      var state = SharedSpaceMirrorState();
      final definitions = [
        envelope('class.create', {
          'classId': ids['class'],
          'contentAst': [
            {'type': 'text', 'text': 'Class'},
          ],
        }),
        envelope('class.update', {
          'classId': ids['class'],
          'description': 'definition',
        }),
        envelope('class.setExtends', {
          'classId': ids['class'],
          'parentClassIds': [ids['supportClass']],
        }),
        envelope('class.property.set', {
          'classId': ids['class'],
          'propertySchemaId': ids['schema'],
          'active': true,
          'pinned': true,
        }),
        envelope('class.property.unset', {
          'classId': ids['class'],
          'propertySchemaId': ids['schema'],
        }),
        envelope('propertySchema.create', {
          'propertySchemaId': ids['schema'],
          'name': 'Relation',
          'type': 'object',
          'multi': false,
          'scopeClassIds': [ids['privateClass']],
          'targetClassFilter': [ids['class']],
        }),
        envelope('propertySchema.update', {
          'propertySchemaId': ids['schema'],
          'name': 'Renamed',
        }),
        envelope('propertySchema.delete', {'propertySchemaId': ids['schema']}),
      ];
      for (final input in definitions) {
        final plan = converted(
          planSourceToSharedSpace(input, live.config, state),
        );
        expect(
          jsonEncode(plan.envelope!.toJson()),
          isNot(contains(ids['privateClass'])),
        );
        state = plan.state;
        final shadowEdit = envelope(
          input.opType,
          input.payload,
          workspace: 'shared',
        );
        expect(
          conversionError(
            () => planSharedSpaceToSource(shadowEdit, live.config, state),
          ).code,
          'SUPPORT_DEFINITION_WRITE',
        );
      }
      for (final entry in [
        [
          'class.unassign',
          {'objectId': ids['child'], 'classId': ids['privateClass']},
        ],
        [
          'class.reorder',
          {
            'objectId': ids['child'],
            'classIds': [ids['class'], ids['privateClass']],
          },
        ],
        [
          'tag.unassign',
          {'objectId': ids['child'], 'tagId': ids['privateClass']},
        ],
      ]) {
        final input = envelope(
          entry[0] as String,
          entry[1] as Map<String, dynamic>,
        );
        final forward = converted(
          planSourceToSharedSpace(input, live.config, state),
        );
        expect(
          jsonEncode(forward.envelope!.toJson()),
          isNot(contains(ids['privateClass'])),
        );
        final reverse = converted(
          planSharedSpaceToSource(
            envelope(
              input.opType,
              forward.envelope!.payload,
              workspace: 'shared',
            ),
            live.config,
            forward.state,
          ),
        );
        expect(reverse.envelope!.payload, input.payload);
        state = reverse.state;
      }
      final extendsError = conversionError(
        () => planSourceToSharedSpace(
          envelope('class.setExtends', {
            'classId': ids['class'],
            'parentClassIds': [ids['privateClass']],
          }),
          live.config,
          SharedSpaceMirrorState(),
        ),
      );
      expect(extendsError.code, 'OUT_OF_SCOPE');
      expect(extendsError.path, 'payload.parentClassIds');
    },
  );

  test('remaps recursive QueryAST and whiteboard references', () {
    final live = Harness(propertyValueTypes: {ids['privateSchema']!: 'node'});
    final queryAst = {
      'version': 2,
      'scope': {'type': 'subtree', 'pageId': ids['privateNode']},
      'root': {
        'type': 'group',
        'logic': 'and',
        'children': [
          {
            'type': 'member',
            'family': 'class',
            'op': 'in',
            'target': {
              'mode': 'ids',
              'ids': [ids['privateClass']],
            },
          },
          {
            'type': 'member',
            'family': 'links',
            'op': 'in',
            'target': {
              'mode': 'query',
              'root': {
                'type': 'group',
                'logic': 'or',
                'children': [
                  {
                    'type': 'member',
                    'family': 'parent',
                    'op': 'in',
                    'target': {
                      'mode': 'ids',
                      'ids': [ids['privateNodeB']],
                    },
                  },
                ],
              },
            },
          },
          {
            'type': 'property',
            'schemaId': ids['privateSchema'],
            'op': 'eq',
            'value': {'nodeId': ids['privateNode']},
          },
          {
            'type': 'nodeField',
            'field': 'coverAsset',
            'op': 'eq',
            'value': ids['sourceAsset'],
          },
        ],
      },
      'aggregation': {
        'dimensions': [
          {'kind': 'class', 'id': ids['privateClass']},
          {'kind': 'property', 'id': ids['privateSchema']},
        ],
        'measures': [
          {'function': 'sum', 'kind': 'property', 'id': ids['privateSchema']},
        ],
      },
    };
    final input = envelope('object.update', {
      'objectId': ids['child'],
      'contentAst': [
        {'type': 'query', 'queryAst': queryAst},
        {
          'type': 'whiteboard',
          'layout': {
            'cards': {
              ids['child']!: {'x': 1, 'y': 2, 'w': 3, 'h': 4},
              ids['privateNode']!: {'x': 5, 'y': 6, 'w': 7, 'h': 8},
            },
            'shapes': <dynamic>[],
            'strokes': <dynamic>[],
          },
        },
      ],
    });
    final forward = converted(
      planSourceToSharedSpace(input, live.config, SharedSpaceMirrorState()),
    );
    final serialized = jsonEncode(forward.envelope!.toJson());
    for (final privateId in [
      ids['privateNode'],
      ids['privateNodeB'],
      ids['privateClass'],
      ids['privateSchema'],
      ids['sourceAsset'],
    ]) {
      expect(serialized, isNot(contains(privateId)));
    }
    expect(serialized, contains(ids['sharedAsset']));
    final reverse = convertNewShadowEdit(forward, live.config);
    expect(reverse.envelope!.payload, input.payload);
  });

  test(
    'supports collections and copied assets with destination CAS metadata',
    () {
      final live = Harness();
      final add = envelope('collection.member.add', {
        'collectionId': ids['collection'],
        'objectId': ids['privateNode'],
      });
      final forward = converted(
        planSourceToSharedSpace(add, live.config, SharedSpaceMirrorState()),
      );
      expect(forward.envelope!.payload['objectId'], isNot(ids['privateNode']));
      final reverse = converted(
        planSharedSpaceToSource(
          envelope(
            'collection.member.add',
            forward.envelope!.payload,
            workspace: 'shared',
          ),
          live.config,
          forward.state,
        ),
      );
      expect(reverse.envelope!.payload, add.payload);

      final attach = envelope('asset.attach', {
        'objectId': ids['child'],
        'assetId': ids['sourceAsset'],
        'hash': 'a' * 64,
        'mimeType': 'image/png',
        'size': 12,
        'originalName': 'image.png',
      });
      final attached = converted(
        planSourceToSharedSpace(attach, live.config, reverse.state),
      );
      expect(attached.envelope!.payload, {
        ...attach.payload,
        'assetId': ids['sharedAsset'],
        'hash': 'b' * 64,
        'size': 34,
      });
      final reverseAttached = converted(
        planSharedSpaceToSource(
          envelope(
            'asset.attach',
            attached.envelope!.payload,
            workspace: 'shared',
          ),
          live.config,
          attached.state,
        ),
      );
      expect(reverseAttached.envelope!.payload, attach.payload);
      final detached = converted(
        planSharedSpaceToSource(
          envelope('asset.detach', {
            'objectId': ids['child'],
            'assetId': ids['sharedAsset'],
          }, workspace: 'shared'),
          live.config,
          reverseAttached.state,
        ),
      );
      expect(detached.envelope!.payload['assetId'], ids['sourceAsset']);
      expect(
        conversionError(
          () => planSourceToSharedSpace(
            envelope('asset.detach', {
              'objectId': ids['child'],
              'assetId': ids['privateAsset'],
            }),
            live.config,
            detached.state,
          ),
        ).code,
        'ASSET_NOT_COPIED',
      );

      final noMetadata = Harness(assetMetadata: {});
      final error = conversionError(
        () => planSourceToSharedSpace(
          attach,
          noMetadata.config,
          SharedSpaceMirrorState(),
        ),
      );
      expect(error.code, 'INVALID_STATE');
      expect(error.path, 'config.assetMetadata.${ids['sharedAsset']}');
    },
  );

  test(
    'enforces source-authoritative deletion and rejects unsupported input',
    () {
      final live = Harness();
      var state = SharedSpaceMirrorState();
      for (final permanent in [false, true]) {
        final plan = converted(
          planSourceToSharedSpace(
            envelope('object.delete', {
              'objectId': ids['child'],
              'permanent': permanent,
            }),
            live.config,
            state,
          ),
        );
        expect(plan.envelope!.payload, {
          'objectId': ids['child'],
          'permanent': permanent,
        });
        state = plan.state;
      }
      state = converted(
        planSourceToSharedSpace(
          envelope('object.restore', {'objectId': ids['child']}),
          live.config,
          state,
        ),
      ).state;
      for (final entry in [
        [
          'object.delete',
          {'objectId': ids['child'], 'permanent': false},
        ],
        [
          'object.delete',
          {'objectId': ids['child'], 'permanent': true},
        ],
        [
          'object.restore',
          {'objectId': ids['child']},
        ],
      ]) {
        final error = conversionError(
          () => planSharedSpaceToSource(
            envelope(
              entry[0] as String,
              entry[1] as Map<String, dynamic>,
              workspace: 'shared',
            ),
            live.config,
            state,
          ),
        );
        expect(error.code, 'SOURCE_AUTHORITATIVE_DELETE');
      }
      expect(
        conversionError(
          () => planSourceToSharedSpace(
            envelope('trash.empty', {}),
            live.config,
            state,
          ),
        ).code,
        'TRASH_EMPTY_UNSUPPORTED',
      );
      final callsBeforeUnsupported = live.allocations;
      for (final input in [
        envelope('workspace.feature.set', {
          'feature': 'tasks',
          'enabled': false,
        }),
        envelope('external_ref.set', {
          'ref': 'test:item:1',
          'nodeId': ids['child'],
        }),
        envelope('external_ref.delete', {'ref': 'test:item:1'}),
        envelope('object.update', {
          'objectId': ids['child'],
          'contentDeltaB64': 'AAEC',
        }),
        envelope('future.op', {}),
      ]) {
        expect(
          conversionError(
            () => planSourceToSharedSpace(input, live.config, state),
          ).code,
          'UNSUPPORTED_OP',
        );
      }
      final encrypted = envelope('object.update', {
        r'$e': {'iv': 'iv', 'ct': 'ct'},
      });
      expect(
        conversionError(
          () => planSourceToSharedSpace(encrypted, live.config, state),
        ).code,
        'INVALID_ENVELOPE',
      );
      expect(live.allocations, callsBeforeUnsupported);

      final sameId = Harness(allocator: (input, direction) => input.id);
      expect(
        conversionError(
          () => planSourceToSharedSpace(
            envelope('object.update', {
              'objectId': ids['child'],
              'description': 'edit',
            }),
            sameId.config,
            SharedSpaceMirrorState(),
          ),
        ).code,
        'INVALID_ALLOCATED_ID',
      );
      final collision = Harness(placeholder: (kind, sourceId) => ids['child']!);
      final mention = envelope('object.update', {
        'objectId': ids['child'],
        'contentAst': [
          {'type': 'mention', 'targetNodeId': ids['privateNode']},
        ],
      });
      expect(
        conversionError(
          () => planSourceToSharedSpace(
            mention,
            collision.config,
            SharedSpaceMirrorState(),
          ),
        ).code,
        'INVALID_PLACEHOLDER',
      );
    },
  );

  test('remaps chained textSplice and object.text.merge anchors', () {
    final live = Harness();
    var state = SharedSpaceMirrorState();
    final firstInput = envelope('object.update', {
      'objectId': ids['child'],
      'contentAst': [
        {'type': 'text', 'text': 'Owner root edit'},
      ],
      'textSplice': {
        'prefixAnchors': <dynamic>[],
        'delete': [
          [0, '00000000-0000-0000-0000-000000000000', 0],
        ],
        'after': null,
        'atoms': [
          for (final char in 'Owner root edit'.split(''))
            {'kind': 'text', 'char': char},
        ],
        'suffixAnchors': <dynamic>[],
      },
    });
    final first = converted(
      planSourceToSharedSpace(firstInput, live.config, state),
    );
    state = first.state;
    final spliceLamport = 1000000000000000 + 123456 * 1000 + 7;
    final firstIds = [
      for (var index = 0; index < 15; index++)
        [spliceLamport, firstInput.id, index],
    ];
    final second = converted(
      planSourceToSharedSpace(
        envelope('object.update', {
          'objectId': ids['child'],
          'contentAst': [
            {'type': 'text', 'text': 'Offline owner edit'},
          ],
          'textSplice': {
            'prefixAnchors': [firstIds[0]],
            'delete': firstIds.sublist(1, 11),
            'after': firstIds[0],
            'atoms': [
              for (final char in 'ffline owner'.split(''))
                {'kind': 'text', 'char': char},
            ],
            'suffixAnchors': firstIds.sublist(14),
          },
        }),
        live.config,
        state,
      ),
    );
    state = second.state;
    final secondSplice = second.envelope!.payload['textSplice'];
    expect(secondSplice['prefixAnchors'], [
      [spliceLamport, first.envelope!.id, 0],
    ]);
    expect(secondSplice['delete'][0], [spliceLamport, first.envelope!.id, 1]);
    expect(secondSplice['after'], [spliceLamport, first.envelope!.id, 0]);
    expect(secondSplice['suffixAnchors'][0], [
      spliceLamport,
      first.envelope!.id,
      14,
    ]);

    final merge = converted(
      planSourceToSharedSpace(
        envelope('object.text.merge', {
          'objectId': ids['child'],
          'lamport': 1,
          'edits': [
            {
              'type': 'delete',
              'targets': [firstIds[2]],
            },
            {
              'type': 'insert',
              'after': firstIds[2],
              'atoms': [
                {
                  'kind': 'token',
                  'token': {
                    'type': 'mention',
                    'targetNodeId': ids['privateNode'],
                  },
                },
                {'kind': 'text', 'char': '!'},
              ],
            },
          ],
        }),
        live.config,
        state,
      ),
    );
    final edits = merge.envelope!.payload['edits'] as List;
    expect(edits[0]['targets'], [
      [spliceLamport, first.envelope!.id, 2],
    ]);
    expect(edits[1]['after'], [spliceLamport, first.envelope!.id, 2]);
    expect(
      edits[1]['atoms'][0]['token']['targetNodeId'],
      isNot(ids['privateNode']),
    );
    expect(
      merge
          .state
          .referencesByPlaceholder[edits[1]['atoms'][0]['token']['targetNodeId']]
          ?.sourceId,
      ids['privateNode'],
    );
    expect(
      conversionError(
        () => planSourceToSharedSpace(
          envelope('object.text.merge', {
            'objectId': ids['child'],
            'lamport': 2,
            'edits': [
              {
                'type': 'delete',
                'targets': [
                  [1, ids['privateNode'], 0],
                ],
              },
            ],
          }),
          live.config,
          merge.state,
        ),
      ).code,
      'OUT_OF_SCOPE',
    );
  });

  test(
    'preserves reserved system node identifiers during bootstrap conversion',
    () {
      const reservedDate = '00000000-0000-0000-0002-000000000002';
      final live = Harness(
        sharedNodeIds: [ids['root']!, ids['child']!, reservedDate],
      );
      final plan = converted(
        planSourceToSharedSpace(
          envelope('object.create', {
            'objectId': reservedDate,
            'parentId': ids['root'],
            'isEmbedded': false,
            'classIds': <String>[],
            'tagIds': <String>[],
            'contentAst': <Map<String, dynamic>>[],
          }),
          live.config,
          SharedSpaceMirrorState(),
        ),
      );
      expect(plan.envelope!.payload['objectId'], reservedDate);
      expect(plan.envelope!.payload['parentId'], ids['root']);
    },
  );
}
