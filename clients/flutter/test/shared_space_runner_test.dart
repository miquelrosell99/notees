import 'package:cryptography/cryptography.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/services/keyring_crypto.dart';
import 'package:notees/domain/services/shared_space_bootstrap.dart';
import 'package:notees/domain/services/shared_space_mirror.dart';
import 'package:notees/domain/services/shared_space_runner.dart';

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
  'class': uuid(20),
  'tag': uuid(21),
  'schema': uuid(30),
  'collection': uuid(40),
  'sourceAsset': uuid(50),
  'sharedAsset': uuid(51),
};

final sourceKey = SecretKey(List<int>.filled(32, 0x31));
final sharedKey = SecretKey(List<int>.filled(32, 0x92));

class IndependentSession implements SharedSpaceMirrorSession {
  IndependentSession(this.crypto);

  final KeyringCrypto crypto;
  final relay = <WireEnvelope>[];
  final submitted = <OperationEnvelope>[];
  final _listeners = <VoidCallback>[];
  var online = true;

  Future<void> author(OperationEnvelope envelope) async {
    relay.add(await crypto.encryptEnvelope(envelope));
    for (final listener in List<VoidCallback>.of(_listeners)) {
      listener();
    }
  }

  @override
  Future<SharedSpaceMirrorCatchUp> catchUp(int? afterCursor) async {
    if (!online) throw StateError('transport offline');
    final cursor = afterCursor ?? 0;
    return SharedSpaceMirrorCatchUp([
      for (final wire in relay.skip(cursor)) await crypto.decryptEnvelope(wire),
    ], relay.length == cursor ? cursor : relay.length);
  }

  @override
  Future<void> submit(OperationEnvelope envelope) async {
    if (!online) throw StateError('transport offline');
    submitted.add(envelope);
    relay.add(await crypto.encryptEnvelope(envelope));
  }

  @override
  Future<void> flush() async {
    if (!online) throw StateError('transport offline');
  }

  @override
  VoidCallback? subscribe(VoidCallback onChange) {
    _listeners.add(onChange);
    return () => _listeners.remove(onChange);
  }

  Future<List<OperationEnvelope>> plaintext() async => [
    for (final wire in relay) await crypto.decryptEnvelope(wire),
  ];
}

class MemoryStore implements SharedSpaceMirrorDurableStore {
  SharedSpaceMirrorPersistedState? state;
  final saves = <SharedSpaceMirrorPersistedState>[];

  @override
  Future<SharedSpaceMirrorPersistedState?> load() async => state?.copy();

  @override
  Future<void> save(SharedSpaceMirrorPersistedState state) async {
    this.state = state.copy();
    saves.add(state.copy());
  }
}

SharedSpaceMirrorConfig makeConfig() {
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

OperationEnvelope input(
  String workspaceId,
  int physical,
  String opType,
  Map<String, dynamic> payload,
) => OperationEnvelope(
  id: uuid(physical),
  workspaceId: workspaceId,
  actorId: ids['actor']!,
  deviceId: workspaceId == ids['sourceWorkspace']
      ? 'source-device'
      : 'shared-device',
  client: 'test',
  hlc: Hlc(physical: physical, logical: 0),
  affectedNodeIds: const [],
  opType: opType,
  timestamp: DateTime.fromMillisecondsSinceEpoch(
    physical,
    isUtc: true,
  ).toIso8601String(),
  payload: payload,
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

class Harness {
  Harness._(
    this.runner,
    this.source,
    this.shared,
    this.store,
    this.config,
    this.errors,
  );

  static Future<Harness> create({String? mode}) async {
    final source = IndependentSession(
      KeyringCrypto(
        WorkspaceKeyring(activeEpoch: 0, epochKeys: {0: sourceKey}),
      ),
    );
    final shared = IndependentSession(
      KeyringCrypto(
        WorkspaceKeyring(activeEpoch: 0, epochKeys: {0: sharedKey}),
      ),
    );
    final store = MemoryStore();
    final config = makeConfig();
    final errors = <Object>[];
    final runner = await SharedSpaceMirrorRunner.open(
      sourceSession: source,
      sharedSession: shared,
      config: config,
      store: store,
      mode: mode,
      onError: errors.add,
    );
    return Harness._(runner, source, shared, store, config, errors);
  }

  final SharedSpaceMirrorRunner runner;
  final IndependentSession source;
  final IndependentSession shared;
  final MemoryStore store;
  final SharedSpaceMirrorConfig config;
  final List<Object> errors;
}

void main() {
  test(
    'persists bootstrap before independently keyed submission and is idempotent',
    () async {
      final h = await Harness.create();
      await h.runner.bootstrap(projection(), bootstrapEnvelope);
      final firstConversion = h.store.saves.indexWhere(
        (state) => state.mirror.operations.isNotEmpty,
      );
      final firstOutgoing = h.store.saves.indexWhere(
        (state) => state.outgoing.isNotEmpty,
      );
      expect(firstConversion, firstOutgoing);
      expect(h.shared.relay, hasLength(12));
      expect(
        h.shared.relay.every((envelope) => envelope.payload.containsKey(r'$e')),
        isTrue,
      );
      await expectLater(
        h.source.crypto.decryptEnvelope(h.shared.relay.first),
        throwsA(anything),
      );
      expect((await h.shared.plaintext()).last.opType, 'collection.member.add');
      expect(h.store.state!.outgoing, isEmpty);
      await h.runner.bootstrap(projection(), bootstrapEnvelope);
      expect(h.shared.relay, hasLength(12));
    },
  );

  test(
    'flows both directions without reflection or duplicate retries',
    () async {
      final h = await Harness.create();
      await h.runner.bootstrap(projection(), bootstrapEnvelope);
      final bootstrapped = h.source.relay.length + h.shared.relay.length;
      final sourceEdit = input(ids['sourceWorkspace']!, 1000, 'object.update', {
        'objectId': ids['child'],
        'description': 'source edit',
      });
      await h.source.author(sourceEdit);
      await h.runner.enqueueSource(sourceEdit);
      await h.runner.enqueueSource(sourceEdit);
      await h.runner.flush();
      final sharedEdit = (await h.shared.plaintext()).firstWhere(
        (envelope) => envelope.payload['description'] == 'source edit',
      );
      expect(sharedEdit.id, isNot(sourceEdit.id));

      final remoteEdit = input(ids['sharedWorkspace']!, 2000, 'object.update', {
        'objectId': ids['child'],
        'description': 'shared edit',
      });
      await h.shared.author(remoteEdit);
      await h.runner.flush();
      expect(
        (await h.source.plaintext()).any(
          (envelope) => envelope.payload['description'] == 'shared edit',
        ),
        isTrue,
      );
      final converged = h.source.relay.length + h.shared.relay.length;
      await h.runner.flush();
      await h.runner.enqueueSource(sourceEdit);
      await h.runner.enqueueShared(sharedEdit);
      await h.runner.flush();
      expect(h.source.relay.length + h.shared.relay.length, converged);
      expect(converged, bootstrapped + 4);
    },
  );

  test(
    'keeps work for reconnect and disables only reverse conversion in read mode',
    () async {
      final h = await Harness.create();
      final sourceEdit = input(ids['sourceWorkspace']!, 1000, 'object.update', {
        'objectId': ids['child'],
        'description': 'offline edit',
      });
      await h.runner.enqueueSource(sourceEdit);
      h.shared.online = false;
      await expectLater(h.runner.flush(), throwsStateError);
      expect(h.shared.relay, isEmpty);
      expect(h.runner.getState().outgoing, hasLength(1));
      h.shared.online = true;
      await h.runner.flush();
      expect(h.shared.relay, hasLength(1));

      final read = await Harness.create(mode: 'read');
      final sharedEdit = input(ids['sharedWorkspace']!, 2000, 'object.update', {
        'objectId': ids['child'],
        'description': 'must stay in shared',
      });
      await read.shared.author(sharedEdit);
      await read.runner.flush();
      expect(read.source.relay, isEmpty);
      final readSourceEdit =
          input(ids['sourceWorkspace']!, 3000, 'object.update', {
            'objectId': ids['child'],
            'description': 'read mode still publishes source edits',
          });
      await read.runner.enqueueSource(readSourceEdit);
      await read.runner.flush();
      expect(read.shared.relay, hasLength(2));
    },
  );

  test('restores reader mode from durable state', () async {
    final h = await Harness.create(mode: 'read');
    expect(h.runner.getState().mode, 'read');
    final resumed = await SharedSpaceMirrorRunner.open(
      sourceSession: h.source,
      sharedSession: h.shared,
      config: h.config,
      store: h.store,
      onError: h.errors.add,
    );
    expect(resumed.getState().mode, 'read');
    await h.shared.author(
      input(ids['sharedWorkspace']!, 2000, 'object.update', {
        'objectId': ids['child'],
        'description': 'persisted reader mode',
      }),
    );
    await resumed.flush();
    expect(h.source.relay, isEmpty);
  });

  test('records rejected input and retries it without a busy loop', () async {
    final h = await Harness.create();
    final invalid = input(ids['sharedWorkspace']!, 2000, 'object.update', {
      'objectId': ids['outside'],
      'description': 'outside',
    });
    await h.runner.enqueueShared(invalid);
    await h.runner.flush();
    expect(h.runner.getRejectedInputs(), hasLength(1));
    expect(h.runner.getRejectedInputs().single.code, 'OUT_OF_SCOPE');
    expect(h.errors, isNotEmpty);
    await h.runner.retryRejected();
    await h.runner.flush();
    expect(h.runner.getRejectedInputs(), hasLength(1));
    expect(h.source.relay, isEmpty);
  });

  test('automatic subscriptions flush edits and stop cleanly', () async {
    final h = await Harness.create();
    h.runner.start();
    final edit = input(ids['sourceWorkspace']!, 1000, 'object.update', {
      'objectId': ids['child'],
      'description': 'automatic edit',
    });
    await h.source.author(edit);
    await Future<void>.delayed(const Duration(milliseconds: 30));
    expect(
      (await h.shared.plaintext()).any(
        (envelope) => envelope.payload['description'] == 'automatic edit',
      ),
      isTrue,
    );
    h.runner.stop();
    final count = h.shared.relay.length;
    await h.source.author(
      input(ids['sourceWorkspace']!, 1001, 'object.update', {
        'objectId': ids['child'],
        'description': 'after stop',
      }),
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(h.shared.relay.length, count);
  });
}
