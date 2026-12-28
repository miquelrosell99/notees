import 'dart:async';
import 'dart:io';

import 'package:cryptography/cryptography.dart';
import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/crypto/crypto_custody.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/workflow_rule.dart';
import 'package:notees/data/repositories/asset_repository.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/data/repositories/relay_outbox_repository.dart';
import 'package:notees/data/repositories/sync_lease_repository.dart';
import 'package:notees/domain/models/relay/asset_crypto.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/offline_queue.dart';
import 'package:notees/domain/services/pending_asset_service.dart';
import 'package:notees/domain/services/relay_appliers.dart';
import 'package:notees/domain/services/workflow_evaluator.dart';
import 'package:notees/domain/services/sync_metrics.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/native/background_sync.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _ws = '10000000-0000-4000-8000-0000000000e1';
const _actor = '30000000-0000-4000-8000-0000000000e1';
const _device = '40000000-0000-4000-8000-0000000000e1';
const _classId = '30000000-0000-4000-8000-0000000000e2';

final _wsKey = importWorkspaceKey(b64uEncode(List<int>.generate(32, (i) => (i * 3) % 256)));

String _oid(int n) => '20000000-0000-4000-8000-${n.toString().padLeft(12, '0')}';
String _eid(int n) => '50000000-0000-4000-8000-${n.toString().padLeft(12, '0')}';

OperationEnvelope _plainEnv(
  String id,
  String opType,
  Map<String, dynamic> payload, {
  List<String>? affected,
  int physical = 1,
}) => OperationEnvelope(
  id: id,
  workspaceId: _ws,
  actorId: _actor,
  deviceId: _device,
  hlc: Hlc(physical: physical, logical: 0),
  affectedNodeIds: affected ?? [payload['objectId'] as String? ?? _oid(0)],
  opType: opType,
  payload: payload,
  timestamp: '2026-12-28T12:00:00.000Z',
);

Node _testNode(String uuid) => Node(
  id: 0, uuid: uuid, name: '[{"type":"text","text":"base"}]', displayName: 'base',
  isPage: true, isTask: false, isDaily: false, isMonthly: false, isYearly: false,
  isTable: false, isAsset: false, isComment: false, isDeleted: false, classesUuid: const [],
);

class _MemKeyStore implements MasterKeyStore {
  Uint8List? bytes;
  @override
  Future<void> write(Uint8List keyBytes) async => bytes = Uint8List.fromList(keyBytes);
  @override
  Future<Uint8List?> read() async => bytes == null ? null : Uint8List.fromList(bytes!);
  @override
  Future<void> delete() async => bytes = null;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory tempDir;
  late AppDatabase db;

  setUpAll(() {
    NodeCacheRepository.snapshotDbOpener = (path) =>
        databaseFactoryFfi.openDatabase(
          path,
          options: OpenDatabaseOptions(singleInstance: false),
        );
  });

  setUp(() async {
    SyncMetrics.instance.reset();
    tempDir = await Directory.systemTemp.createTemp('notees_lean_test');
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
      const MethodChannel('plugins.flutter.io/path_provider'),
      (call) async => tempDir.path,
    );
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    db = AppDatabase.fromDatabase(ffiDb);
    await db.initializeSchema();
    final cache = NodeCacheRepository(db);
    await cache.upsertClass(uuid: _classId, name: 'Paper');
    await cache.upsertPropertySchema(
      PropertySchemaRow(uuid: 'schema-1', workspaceId: _ws, name: 'P'),
    );
  });

  tearDown(() async {
    clearCryptoCustody();
    resetInMemoryCustodyForTests();
    setMasterKeyStoreForTests(null, reset: true);
    SyncMetrics.instance.reset();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
      const MethodChannel('plugins.flutter.io/path_provider'),
      null,
    );
    await db.close();
    AppDatabase.reset();
    if (await tempDir.exists()) await tempDir.delete(recursive: true);
  });

  test('acknowledged local writes skip derived reapply; legacy missing echo repairs once; SQL outbox count', () async {
    final pushed = <String>[];
    final dio = Dio(BaseOptions(baseUrl: 'https://fake.example.com/api'));
    dio.interceptors.add(InterceptorsWrapper(onRequest: (options, handler) {
      if (options.path == '/relay/v2/batch' && options.method == 'POST') {
        final body = (options.data as Map).cast<String, dynamic>();
        final ids = [
          for (final row in body['envelopes'] as List)
            WireEnvelope.fromJson((row as Map).cast<String, dynamic>()).id,
        ];
        pushed.addAll(ids);
        handler.resolve(Response(requestOptions: options, data: {
          'savedCount': ids.length, 'savedIds': ids,
        }));
        return;
      }
      handler.reject(DioException(requestOptions: options, type: DioExceptionType.connectionError));
    }));

    final service = SyncV2Service(
      database: db,
      dio: dio,
      clientId: _device,
      snapshotUploadEnabled: false,
    )..workspaceKey = _wsKey;
    await service.setWorkspaceId(_ws);

    SyncMetrics.instance.reset();
    await service.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: _oid(1), isEmbedded: false, classIds: const [],
        contentAst: const [{'type': 'text', 'text': 'echo once'}],
      ),
      affectedNodeIds: [_oid(1)],
    );
    expect(SyncMetrics.instance.counters['derived.apply'], 1, reason: 'applied once at enqueue');

    await service.flushDetailed();
    expect(SyncMetrics.instance.counters['derived.apply'], 1, reason: 'post-ack never reapplies known local echo');
    expect(SyncMetrics.instance.counters['outbox.ack_skipped_reapply'], 1);
    expect(await service.pendingOutboxCount(), 0);

    // Legacy row in outbox WITHOUT a local echo in relay_operations/cache:
    final legacyEnv = _plainEnv(
      _eid(42), 'object.create',
      OperationPayloads.objectCreate(
        objectId: _oid(42), isEmbedded: false, classIds: const [],
        contentAst: const [{'type': 'text', 'text': 'legacy unechoed'}],
      ),
      affected: [_oid(42)],
      physical: 99,
    );
    await RelayOutboxRepository(db).enqueue(legacyEnv);
    SyncMetrics.instance.reset();
    await service.flushDetailed();
    expect(SyncMetrics.instance.counters['derived.apply'], 1, reason: 'legacy missing echo repaired via apply');
    expect(await service.cache.getByUuid(_oid(42)), isNotNull);
    expect(pushed.length, 2);

    // SQL count matches due filter without decoding JSON bodies.
    final handle = await db.database;
    await handle.delete('relay_outbox');
    final nowMs = DateTime.now().millisecondsSinceEpoch;
    Future<void> insertRow(String id, String state, int? nextRetry) => handle.insert('relay_outbox', {
          'envelope_id': id, 'envelope_json': '{}', 'state': state,
          'attempt_count': 0, 'next_retry_at': nextRetry, 'created_at': nowMs,
        });
    await insertRow(_eid(101), 'pending', null);
    await insertRow(_eid(102), 'failed', nowMs - 1000);
    await insertRow(_eid(103), 'failed', nowMs + 60000);
    await insertRow(_eid(104), 'in_flight', null);
    await insertRow(_eid(105), 'quarantined', null);
    final sqlCount = await service.pendingOutboxCount();
    expect(sqlCount, 2, reason: 'counts due pending/failed without touching retry-future, in_flight, quarantined');
  });

  test('workflow candidate matching batches candidates into one IN query', () async {
    final nodeIds = [_oid(11), _oid(12), _oid(13), _oid(14)];
    for (var i = 0; i < nodeIds.length; i++) {
      await RelayAppliers(NodeCacheRepository(db)).apply(_plainEnv(
        _eid(300 + i), 'object.create',
        OperationPayloads.objectCreate(
          objectId: nodeIds[i], classIds: const [_classId],
          contentAst: [{'type': 'text', 'text': 'paper $i'}],
        ),
        physical: i + 1,
      ));
    }

    final written = <OperationEnvelope>[];
    var envCounter = 900;
    final evaluator = WorkflowEvaluator(
      database: db,
      workspaceId: _ws,
      rules: () async => [
        WorkflowRule(
          id: 'rule-1',
          workspaceId: _ws,
          name: 'Tag papers',
          enabled: true,
          triggerOpType: 'object.create',
          criteria: {
            'version': 2,
            'scope': {'type': 'entire_workspace'},
            'root': {
              'type': 'group', 'logic': 'and',
              'children': [
                {
                  'type': 'member', 'family': 'class', 'op': 'in',
                  'target': {'mode': 'ids', 'ids': [_classId]},
                },
              ],
            },
          },
          actions: [
            const WorkflowAction({
              'type': 'property.set', 'propertySchemaId': 'schema-1', 'value': 'yes', 'idx': 0,
            }),
          ],
          createdAt: 0,
          updatedAt: 0,
        ),
      ],
      writeActions: (envelopes) async {
        written.addAll(envelopes);
        return envelopes.map((e) => e.id).toSet();
      },
      makeEnvelope: ({
        required opType,
        required payload,
        required affectedNodeIds,
      }) async {
        envCounter += 1;
        return _plainEnv(_eid(envCounter), opType, payload, affected: affectedNodeIds);
      },
      recordRun: (_) {},
    );

    await NodeCacheRepository(db).rebuildClassHierarchy();
    SyncMetrics.instance.reset();
    await evaluator.evaluate([
      _plainEnv(_eid(500), 'object.create', {'objectId': nodeIds.first, 'classIds': [_classId]},
          affected: nodeIds),
    ]);

    expect(written, hasLength(1), reason: 'loop guard still stops same rule re-firing on one causal batch chain');
    expect(evaluator.runLog.where((r) => r.outcome == 'actions_written'), hasLength(1));
    expect(evaluator.runLog.where((r) => r.outcome == 'skipped_loop'), hasLength(3));
    expect(SyncMetrics.instance.counters['workflow.match_queries'], 1, reason: 'all 4 candidates probed in one IN query instead of 4 SQL probes');
  });

  test('snapshot-tail initial bootstrap authors zero historical rule actions, then live tail applies once', () async {
    // Build a source canonical snapshot at 1 node (seq 5) with class.
    final srcFfi = await databaseFactoryFfi.openDatabase(':memory:',
        options: OpenDatabaseOptions(singleInstance: false));
    final srcDb = AppDatabase.fromDatabase(srcFfi);
    await srcDb.initializeSchema();
    final srcCache = NodeCacheRepository(srcDb);
    await srcCache.upsertClass(uuid: _classId, name: 'Paper');
    await srcCache.upsertPropertySchema(
      PropertySchemaRow(uuid: '30000000-0000-4000-8000-0000000000f1', workspaceId: _ws, name: 'review'),
    );
    await srcCache.upsert(
      // minimal source node row for single-workspace canonical preflight
      _testNode(_oid(1)),
    );
    final snapPath = await srcCache.buildV2SnapshotFile(_ws);
    expect(snapPath, isNotNull);
    final plainBytes = await File(snapPath!).readAsBytes();
    final sealedSnap = await encryptBytes(_wsKey, plainBytes);
    await srcDb.close();

    final historical = [
      for (var i = 6; i <= 8; i++)
        await encryptEnvelope(
          _wsKey,
          _plainEnv(_eid(i), 'object.create', OperationPayloads.objectCreate(
            objectId: _oid(i), classIds: const [_classId],
            contentAst: [{'type': 'text', 'text': 'hist $i'}],
          ), physical: i),
        ),
    ];
    final liveWire = await encryptEnvelope(
      _wsKey,
      _plainEnv(_eid(9), 'object.create', OperationPayloads.objectCreate(
        objectId: _oid(9), classIds: const [_classId],
        contentAst: const [{'type': 'text', 'text': 'live'}],
      ), physical: 9),
    );

    final pushedWires = <Map<String, dynamic>>[];
    final postedRuns = <dynamic>[];
    var liveAvailable = false;
    final dio = Dio(BaseOptions(baseUrl: 'https://fake.example.com/api'));
    dio.interceptors.add(InterceptorsWrapper(onRequest: (options, handler) async {
      if (options.path == '/relay/v2/snapshot' && options.method == 'GET') {
        handler.resolve(Response(requestOptions: options, data: {
          'snapshotId': 'snap-tail', 'hasSnapshot': true, 'restoreEpoch': 0,
          'upToSeq': 5, 'keyEpoch': 0, 'sealed': true, 'storeSchemaVersion': 1,
          'latestSeq': liveAvailable ? 9 : 8, 'prunedEnvelopeCount': 0,
          'oldestSeq': 1, 'legacyEnvelopeCount': 0, 'legacyMaxSeq': 0,
        }));
        return;
      }
      if (options.path == '/relay/v2/snapshot/data' && options.method == 'GET') {
        handler.resolve(Response(requestOptions: options, data: sealedSnap));
        return;
      }
      if (options.path == '/relay/v2/catch-up') {
        final after = ((options.data as Map)['afterSeq'] as num).toInt();
        final rows = [...historical, if (liveAvailable) liveWire]
            .where((w) {
              final seq = w.id == historical.first.id ? 6 : w.id == historical[1].id ? 7 : w.id == historical[2].id ? 8 : 9;
              return seq > after;
            })
            .toList();
        handler.resolve(Response(requestOptions: options, data: {
          'envelopes': rows.map((w) => w.toJson()).toList(),
          'seqs': {
            for (final w in rows)
              w.id: w.id == historical.first.id ? 6 : w.id == historical[1].id ? 7 : w.id == historical[2].id ? 8 : 9,
          },
          'nextAfterSeq': rows.isEmpty ? null : (rows.last == liveWire ? 9 : 8),
          'hasMore': false, 'restoreEpoch': 0, 'totalRemaining': rows.length,
        }));
        return;
      }
      if (options.path == '/workflows' && options.method == 'GET') {
        handler.resolve(Response(requestOptions: options, data: {
          'rules': [
            {
              'id': 'rule-tail', 'workspaceId': _ws, 'name': 'r', 'enabled': true,
              'trigger': {'opType': 'object.create'},
              'criteria': {
                'version': 2, 'scope': {'type': 'entire_workspace'},
                'root': {
                  'type': 'group', 'logic': 'and',
                  'children': [
                    {'type': 'member', 'family': 'class', 'op': 'in', 'target': {'mode': 'ids', 'ids': [_classId]}},
                  ],
                },
              },
              'actions': [
                {'type': 'property.set', 'propertySchemaId': '30000000-0000-4000-8000-0000000000f1', 'value': 'x', 'idx': 0},
              ],
              'createdAt': 0, 'updatedAt': 0,
            },
          ],
        }));
        return;
      }
      if (options.path == '/relay/v2/batch' && options.method == 'POST') {
        final body = (options.data as Map).cast<String, dynamic>();
        final envs = (body['envelopes'] as List).map((e) => e as Map<String, dynamic>).toList();
        pushedWires.addAll(envs);
        handler.resolve(Response(requestOptions: options, data: {
          'savedCount': envs.length, 'savedIds': envs.map((e) => e['id']).toList(),
        }));
        return;
      }
      if (options.path.startsWith('/workflows/') && options.method == 'POST') {
        postedRuns.add((options.data as Map)['runs']);
        handler.resolve(Response(requestOptions: options, data: {'ok': true, 'count': 1}));
        return;
      }
      handler.reject(DioException(requestOptions: options, type: DioExceptionType.connectionError, error: '${options.method} ${options.path}'));
    }));

    final service = SyncV2Service(
      database: db, dio: dio, clientId: _device, snapshotUploadEnabled: false,
    )..workspaceKey = _wsKey;
    await service.setWorkspaceId(_ws);

    await service.pull();
    await service.settleWorkflowEvaluations();
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(pushedWires, isEmpty, reason: 'snapshot restore + historical tail authors zero rule actions');
    expect(await service.cache.getByUuid(_oid(7)), isNotNull);

    liveAvailable = true;
    await service.pull();
    await service.settleWorkflowEvaluations();
    await Future<void>.delayed(const Duration(milliseconds: 100));
    expect(pushedWires, hasLength(1), reason: 'live post-bootstrap matching envelope fires once');
  });

  test('background custody resolves persisted master key and decrypts remote pull in periodic sync', () async {
    final masterKey = generateMasterKey();
    final store = _MemKeyStore()..bytes = Uint8List.fromList(await masterKey.extractBytes());
    setMasterKeyStoreForTests(store);
    final wsSecret = await exportWorkspaceKey(_wsKey);
    final wrappedWsKey = await wrapWorkspaceKey(masterKey, SecretKey(wsSecret));

    final remotePlain = _plainEnv(_eid(800), 'object.create', OperationPayloads.objectCreate(
      objectId: _oid(800), isEmbedded: false, classIds: const [],
      contentAst: const [{'type': 'text', 'text': 'background decrypted'}],
    ));
    final remoteWire = await encryptEnvelope(_wsKey, remotePlain);

    final dio = Dio(BaseOptions(baseUrl: 'https://fake.example.com/api'));
    dio.interceptors.add(InterceptorsWrapper(onRequest: (options, handler) {
      if (options.path == '/auth/me/keys') {
        handler.reject(DioException(
          requestOptions: options,
          response: Response(requestOptions: options, statusCode: 404),
          type: DioExceptionType.badResponse,
        ));
        return;
      }
      if (options.path == '/workspaces/$_ws/keys') {
        handler.reject(DioException(
          requestOptions: options,
          response: Response(requestOptions: options, statusCode: 404),
          type: DioExceptionType.badResponse,
        ));
        return;
      }
      if (options.path == '/workspaces/$_ws/key') {
        handler.resolve(Response(requestOptions: options, data: {'wrappedKey': wrappedWsKey}));
        return;
      }
      if (options.path == '/relay/v2/snapshot' && options.method == 'GET') {
        handler.resolve(Response(requestOptions: options, data: {
          'snapshotId': '', 'hasSnapshot': false, 'restoreEpoch': 0,
          'upToSeq': null, 'keyEpoch': 0, 'sealed': false, 'storeSchemaVersion': null,
          'latestSeq': 1, 'prunedEnvelopeCount': 0, 'oldestSeq': 1,
          'legacyEnvelopeCount': 0, 'legacyMaxSeq': 0,
        }));
        return;
      }
      if (options.path == '/relay/v2/catch-up') {
        handler.resolve(Response(requestOptions: options, data: {
          'envelopes': [remoteWire.toJson()], 'seqs': {remoteWire.id: 1},
          'nextAfterSeq': 1, 'hasMore': false, 'restoreEpoch': 0, 'totalRemaining': 1,
        }));
        return;
      }
      if (options.path == '/relay/v2/batch' && options.method == 'POST') {
        final body = (options.data as Map).cast<String, dynamic>();
        final ids = [for (final e in body['envelopes'] as List) (e as Map)['id']];
        handler.resolve(Response(requestOptions: options, data: {
          'savedCount': ids.length, 'savedIds': ids,
        }));
        return;
      }
      handler.reject(DioException(requestOptions: options, type: DioExceptionType.connectionError));
    }));

    resetInMemoryCustodyForTests();
    expect(hasMasterKey, isFalse);
    expect(activeWorkspaceKey, isNull);

    final sync = SyncV2Service(database: db, dio: dio, clientId: _device, snapshotUploadEnabled: false);
    await sync.setWorkspaceId(_ws);
    // No key installed yet — exactly the Workmanager isolate starting state.
    expect(sync.keyringCrypto, isNull);

    await runPeriodicSync(
      queue: OfflineQueue(database: db, syncService: sync),
      syncService: sync,
      pendingAssets: PendingAssetService(database: db, dio: dio, syncService: sync),
      leases: SyncLeaseRepository(db),
      ensureCustody: () async {
        final resolution = await resolveBackgroundWorkspaceCustody(dio, _ws);
        if (resolution.locked) return false;
        sync.workspaceKey = resolution.key;
        sync.keyringCrypto = resolution.keyring;
        return resolution.key != null || sync.keyringCrypto != null;
      },
    );

    expect(await sync.cache.getByUuid(_oid(800)), isNotNull, reason: 'background run decrypted and applied remote envelope');
    expect(activeWorkspaceKey, isNotNull, reason: 'module asset key holder also populated');

    // Refused custody skips all work and releases lease.
    final beforeCursor = await sync.currentCursorSeq();
    await runPeriodicSync(
      queue: OfflineQueue(database: db, syncService: sync),
      syncService: sync,
      pendingAssets: PendingAssetService(database: db, dio: dio, syncService: sync),
      leases: SyncLeaseRepository(db),
      ensureCustody: () async => false,
    );
    expect(await sync.currentCursorSeq(), beforeCursor);
    expect(await SyncLeaseRepository(db).acquireBackground(), isNotNull);
  });

  test('runCoordinatedCycle coalesces concurrent callers and never overlaps bodies', () async {
    final db2 = db;
    final sync = SyncV2Service(database: db2, dio: Dio(), clientId: _device, serverless: true);
    var active = 0;
    var maxActive = 0;
    var runs = 0;
    Future<int> body() async {
      runs++;
      active++;
      if (active > maxActive) maxActive = active;
      await Future<void>.delayed(const Duration(milliseconds: 20));
      active--;
      return runs;
    }
    final results = await Future.wait([
      sync.runCoordinatedCycle(body, refreshLease: false),
      sync.runCoordinatedCycle(body, refreshLease: false),
      sync.runCoordinatedCycle(body, refreshLease: false),
    ]);
    expect(maxActive, 1);
    expect(runs, 1);
    expect(results, everyElement(1));
  });

  test('streamed asset upload seals tag||ct off isolate, uploads from file, and cleans temp', () async {
    final original = Uint8List.fromList(List<int>.generate(3 * 1024 * 1024 + 13, (i) => (i * 7) % 256));
    final file = File('${tempDir.path}/big_asset.bin')..writeAsBytesSync(original);

    Uint8List? uploadedBlob;
    Map<String, String>? fields;
    final dio = Dio(BaseOptions(baseUrl: 'https://fake.example.com/api'));
    dio.interceptors.add(InterceptorsWrapper(onRequest: (options, handler) async {
      if (options.path == '/assets' && options.method == 'POST') {
        final form = options.data as FormData;
        fields = Map.fromEntries(form.fields);
        for (final entry in form.files) {
          final chunks = await entry.value.finalize().toList();
          uploadedBlob = Uint8List.fromList(chunks.expand((c) => c).toList());
        }
        handler.resolve(Response(requestOptions: options, statusCode: 201, data: {
          'assetId': _oid(901), 'hash': 'ab' * 32, 'mimeType': 'application/octet-stream',
          'size': uploadedBlob!.length, 'originalName': 'big_asset.bin', 'iv': fields!['iv'],
        }));
        return;
      }
      handler.reject(DioException(requestOptions: options, type: DioExceptionType.connectionError));
    }));

    final asset = await AssetRepository(dio: dio).uploadPath(
      file.path, sealKey: _wsKey, mimeType: 'application/octet-stream',
    );
    expect(uploadedBlob, isNotNull);
    expect(uploadedBlob!.length, original.length + 16, reason: 'tag(16) + ciphertext');
    final iv = Uint8List.fromList(b64uDecode(fields!['iv']!));
    expect(await decryptAssetBytes(_wsKey, iv, uploadedBlob!), original);
    expect(asset.iv, isNotNull);

    final leftovers = tempDir.listSync().where((e) => e.path.contains('notees_asset_seal_')).toList();
    expect(leftovers, isEmpty);
  });

  test('async scrypt matches sync bytes and large file decrypt leaves caller timer running', () async {
    final salt = List<int>.generate(16, (i) => i);
    final syncDerived = deriveScryptKeyBytes('password123', salt, n: 1 << 14);
    final asyncDerived = await deriveScryptKeyBytesAsync('password123', salt, n: 1 << 14);
    expect(asyncDerived, syncDerived);

    final key = generateWorkspaceKey();
    final plain = Uint8List.fromList(List<int>.generate(16 * 1024 * 1024 + 5, (i) => (i * 13) % 256));
    final plainPath = '${tempDir.path}/big_plain.db';
    final sealedPath = '${tempDir.path}/big_sealed.bin';
    final openedPath = '${tempDir.path}/big_opened.db';
    await File(plainPath).writeAsBytes(plain, flush: true);
    await encryptBytesToFile(key, plainPath, sealedPath);

    var ticks = 0;
    final timer = Timer.periodic(const Duration(milliseconds: 2), (_) => ticks++);
    await decryptBytesToFile(key, sealedPath, openedPath);
    timer.cancel();
    expect(ticks, greaterThan(5), reason: 'caller isolate event loop kept running timers during decrypt');
    expect(await File(openedPath).readAsBytes(), plain);
  });
}
