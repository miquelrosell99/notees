import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/data/repositories/relay_outbox_repository.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

import 'test_wire.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  const workspaceId = '10000000-0000-4000-8000-000000000001';
  const deviceId = '40000000-0000-4000-8000-000000000001';

  late AppDatabase database;
  late NodeCacheRepository cache;

  Future<void> seedMetadataCaches() async {
    await cache.upsertClass(uuid: 'class-1', name: 'Class');
    await cache.upsertPropertySchema(
      PropertySchemaRow(uuid: 'schema-1', workspaceId: workspaceId, name: 'P'),
    );
  }

  setUp(() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    cache = NodeCacheRepository(database);
    await seedMetadataCaches();
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  String nodeUuid(int n) =>
      '20000000-0000-4000-8000-${n.toString().padLeft(12, '0')}';

  Future<SyncV2Service> buildService(
    Dio dio, {
    double Function()? jitter,
  }) async {
    final service = SyncV2Service(
      database: database,
      dio: dio,
      clientId: deviceId,
      outboxJitter: jitter ?? () => 0.5,
    );
    service.workspaceKey = testWireKey;
    await service.setWorkspaceId(workspaceId);
    return service;
  }

  Dio scriptedDio({
    required Future<Response<dynamic>> Function(RequestOptions options) onRequest,
  }) {
    final dio = Dio();
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) async {
          try {
            final response = await onRequest(options);
            handler.resolve(response);
          } on DioException catch (e) {
            handler.reject(e);
          }
        },
      ),
    );
    return dio;
  }

  Response<dynamic> okJson(RequestOptions options, Map<String, dynamic> data) =>
      Response(requestOptions: options, data: data, statusCode: 200);

  DioException wireReject(
    RequestOptions options,
    int status,
    String code,
    String message, {
    Map<String, List<String>>? headers,
  }) =>
      DioException(
        requestOptions: options,
        type: DioExceptionType.badResponse,
        response: Response(
          requestOptions: options,
          data: {
            'error': {'code': code, 'message': message, 'status': status},
          },
          statusCode: status,
          headers: headers != null ? Headers.fromMap(headers) : null,
        ),
      );

  Map<String, dynamic> snapshotMetaJson() => const {
        'snapshotId': null,
        'hasSnapshot': false,
        'restoreEpoch': 0,
        'upToSeq': null,
        'sealed': true,
        'storeSchemaVersion': 1,
        'prunedEnvelopeCount': 0,
      };

  test('Persisted in_flight rows reset to pending on service open and count as pending', () async {
    final db = await database.database;
    await db.insert('relay_outbox', {
      'envelope_id': 'env-inflight-1',
      'envelope_json': jsonEncode({
        'id': '0192a000-0000-7000-8000-00000000aa01',
        'protocolVersion': 4,
        'workspaceId': workspaceId,
        'keyEpoch': 0,
        'actorId': deviceId,
        'deviceId': deviceId,
        'hlc': {'physical': 1000, 'logical': 0},
        'affectedNodeIds': <String>[],
        'opType': 'object.create',
        'timestamp': '2026-12-21T00:00:00.000Z',
        'payload': <String, dynamic>{},
      }),
      'state': 'in_flight',
      'attempt_count': 2,
      'created_at': 1000,
    });

    final dio = scriptedDio(onRequest: (options) async {
      return okJson(options, const {'savedCount': 0, 'savedIds': <String>[]});
    });
    final freshService = await buildService(dio);
    // pendingOutboxCount triggers service-open lease recovery before counting.
    expect(await freshService.pendingOutboxCount(), 1);
    final rows = await db.query('relay_outbox');
    expect(rows.single['state'], 'pending');
    expect(rows.single['attempt_count'], 2);
  });

  test('outbox repository markRetry never quarantines any transient class and honors ladder cap and Retry-After', () async {
    final repo = RelayOutboxRepository(database, jitter: () => 0.5);
    final service = await buildService(scriptedDio(
      onRequest: (options) async => okJson(options, {'savedCount': 1, 'savedIds': ['x']}),
    ));
    await service.enqueue(
      type: 'create',
      nodeUuid: nodeUuid(1),
      contentAst: AstBuilder.parseInline('retry target'),
      isPage: true,
    );
    final db = await database.database;
    final rowId = (await db.query('relay_outbox')).single['id'] as int;

    for (final cls in [
      OutboxErrorClasses.network,
      OutboxErrorClasses.timeout,
      OutboxErrorClasses.server5xx,
      OutboxErrorClasses.rateLimited,
      OutboxErrorClasses.auth,
      OutboxErrorClasses.custodyUnavailable,
    ]) {
      for (var attempt = 0; attempt < 15; attempt += 1) {
        await repo.markRetry(id: rowId, error: 'simulated $cls', errorClass: cls);
      }
      final row = (await db.query('relay_outbox', where: 'id = ?', whereArgs: [rowId])).single;
      expect(row['state'], 'failed', reason: cls);
      expect(row['error_class'], cls);
      expect(row['attempt_count'], greaterThan(5));
      expect(row['next_retry_at'], isNotNull);
    }

    // Ladder exact rung with jitter=0.5: reset attempt_count to 0 then one retry → 5s rung.
    await db.update('relay_outbox', {'attempt_count': 0}, where: 'id = ?', whereArgs: [rowId]);
    final before = DateTime.now().millisecondsSinceEpoch;
    await repo.markRetry(id: rowId, error: 'first', errorClass: OutboxErrorClasses.network);
    var nextAt = (await db.query('relay_outbox')).single['next_retry_at'] as int;
    expect(nextAt - before, inInclusiveRange(4800, 5200));

    // Rate limited honors retryAfter=30s without budget exhaustion.
    final before429 = DateTime.now().millisecondsSinceEpoch;
    await repo.markRetry(
      id: rowId,
      error: 'slow down',
      errorClass: OutboxErrorClasses.rateLimited,
      retryAfter: const Duration(seconds: 30),
    );
    nextAt = (await db.query('relay_outbox')).single['next_retry_at'] as int;
    expect(nextAt - before429, inInclusiveRange(29500, 30500));
  });

  test('deterministic 4xx bisects recursively in causal order, quarantines only singletons, acks valid subsets', () async {
    final poisonIds = {nodeUuid(2), nodeUuid(5)};
    final sentObjectIds = <String>[];
    final sentBatches = <List<String>>[];
    var networkCalls = 0;

    final dio = scriptedDio(onRequest: (options) async {
      if (options.path == '/relay/v2/batch') {
        final body = options.data as Map<String, dynamic>;
        final wires = (body['envelopes'] as List<dynamic>).cast<Map<String, dynamic>>();
        final opened = await Future.wait(wires.map(openTestWireEnvelope));
        final ids = opened.map((e) => e.payload['objectId'] as String).toList();
        networkCalls += 1;
        if (ids.any(poisonIds.contains)) {
          throw wireReject(options, 422, 'validation_failed', 'poison rejected');
        }
        sentObjectIds.addAll(ids);
        sentBatches.add(ids);
        return okJson(options, {'savedCount': wires.length, 'savedIds': wires.map((w) => w['id']).toList()});
      }
      return okJson(options, snapshotMetaJson());
    });

    final service = await buildService(dio);
    for (var i = 0; i < 9; i += 1) {
      await service.enqueue(
        type: 'create',
        nodeUuid: nodeUuid(i),
        contentAst: AstBuilder.parseInline('item $i'),
        isPage: true,
      );
      // Distinct created_at so pending() insertion order matches i exactly.
      final db = await database.database;
      await db.rawUpdate(
        'UPDATE relay_outbox SET created_at = ? WHERE id = (SELECT MAX(id) FROM relay_outbox)',
        [100000 + i],
      );
    }

    final report = await service.flushDetailed();
    expect(report.success, isFalse);
    expect(networkCalls, greaterThan(4)); // actual bisection recursion happened
    expect(report.acknowledgedIds, hasLength(7));
    expect(report.quarantinedIds, hasLength(2));

    final db = await database.database;
    final remaining = await db.query('relay_outbox');
    expect(remaining, hasLength(2));
    for (final row in remaining) {
      expect(row['state'], 'quarantined');
      expect(row['error_class'], 'validation');
      expect(row['next_retry_at'], isNull);
    }
    final dbRowsEnvIds = remaining.map((r) => r['envelope_id'] as String).toList();
    for (final qEnvId in report.quarantinedIds) {
      expect(dbRowsEnvIds, contains(qEnvId));
    }

    // Every sendBatch attempt preserved relative input order.
    final allOrder = [for (var i = 0; i < 9; i++) nodeUuid(i)];
    for (final batch in sentBatches) {
      final positions = batch.map((id) => allOrder.indexOf(id)).toList();
      final sorted = [...positions]..sort();
      expect(positions, sorted);
    }
    // Relay received all 7 non-poison creates exactly once in causal order.
    expect(sentObjectIds, [for (var i = 0; i < 9; i++) if (!poisonIds.contains(nodeUuid(i))) nodeUuid(i)]);
  });

  test('contiguous keyId runs and stop-on-transient preserve causal order with no stranded in_flight rows', () async {
    final sentBatches = <List<String>>[];
    final sentKeyGroups = <List<String?>>[];
    var failKeyB = true;

    final dio = scriptedDio(onRequest: (options) async {
      if (options.path == '/relay/v2/batch') {
        final body = options.data as Map<String, dynamic>;
        final wires = (body['envelopes'] as List<dynamic>).cast<Map<String, dynamic>>();
        final keyGroup = wires.map((w) => w['keyId'] as String?).toList();
        sentKeyGroups.add(keyGroup);
        final opened = await Future.wait(wires.map(openTestWireEnvelope));
        final ids = opened.map((e) => e.payload['objectId'] as String).toList();
        if (failKeyB && keyGroup.first == 'kB') {
          throw DioException(
            requestOptions: options,
            type: DioExceptionType.connectionError,
            error: 'simulated network down',
          );
        }
        sentBatches.add(ids);
        return okJson(options, {'savedCount': wires.length, 'savedIds': wires.map((w) => w['id']).toList()});
      }
      return okJson(options, snapshotMetaJson());
    });

    final service = await buildService(dio);
    for (var i = 0; i < 4; i += 1) {
      await service.enqueue(
        type: 'create',
        nodeUuid: nodeUuid(20 + i),
        contentAst: AstBuilder.parseInline('c$i'),
        isPage: true,
      );
    }

    // 1) Contiguous keyId runs: assign sequence A, A, B, B, A, A? Only 4 rows here — test runs separately below.
    sentKeyGroups.clear();

    // Set runs kA, kB, kC, kD (each its own chunk since keyId changes).
    final keys = ['kA', 'kB', 'kC', 'kD'];
    final db = await database.database;
    final rows = await db.query('relay_outbox', orderBy: 'created_at ASC, id ASC');
    for (var i = 0; i < rows.length; i += 1) {
      final json = jsonDecode(rows[i]['envelope_json'] as String) as Map<String, dynamic>;
      json['keyId'] = keys[i];
      await db.update(
        'relay_outbox',
        {'envelope_json': jsonEncode(json), 'created_at': 5000 + i},
        where: 'id = ?',
        whereArgs: [rows[i]['id']],
      );
    }

    final first = await service.flushDetailed();
    expect(first.success, isFalse);
    expect(sentBatches, hasLength(1)); // only kA acked before kB failed
    expect(sentBatches.single, [nodeUuid(20)]);
    expect(sentKeyGroups, hasLength(2)); // kA then kB attempted; kC and kD never sent

    final states = <String, String>{};
    final rowsAfter = await db.query('relay_outbox');
    for (final r in rowsAfter) {
      final envJson = jsonDecode(r['envelope_json'] as String) as Map<String, dynamic>;
      final payload = envJson['payload'] as Map<String, dynamic>;
      states[payload['objectId'] as String] = r['state'] as String;
    }
    expect(states[nodeUuid(21)], 'failed'); // kB failed network
    expect(states[nodeUuid(22)], 'pending'); // kC lease released, never sent
    expect(states[nodeUuid(23)], 'pending'); // kD untouched

    failKeyB = false;
    await db.rawUpdate('UPDATE relay_outbox SET next_retry_at = 0 WHERE state = ?', ['failed']);
    sentBatches.clear();
    final second = await service.flushDetailed();
    expect(second.success, isTrue);
    expect(sentBatches.expand((x) => x).toList(), [nodeUuid(21), nodeUuid(22), nodeUuid(23)]);
  });

  test('interleaved non-contiguous keyId values chunk as contiguous runs rather than filtered groups', () async {
    final keyRuns = <List<String?>>[];
    final dio = scriptedDio(onRequest: (options) async {
      if (options.path == '/relay/v2/batch') {
        final body = options.data as Map<String, dynamic>;
        final wires = (body['envelopes'] as List<dynamic>).cast<Map<String, dynamic>>();
        keyRuns.add(wires.map((w) => w['keyId'] as String?).toList());
        return okJson(options, {'savedCount': wires.length, 'savedIds': wires.map((w) => w['id']).toList()});
      }
      return okJson(options, snapshotMetaJson());
    });
    final service = await buildService(dio);
    for (var i = 0; i < 6; i += 1) {
      await service.enqueue(
        type: 'create',
        nodeUuid: nodeUuid(40 + i),
        contentAst: AstBuilder.parseInline('r$i'),
        isPage: true,
      );
    }
    final db = await database.database;
    final rows = await db.query('relay_outbox', orderBy: 'created_at ASC, id ASC');
    final pattern = ['kA', 'kA', 'kB', 'kB', 'kA', 'kA'];
    for (var i = 0; i < rows.length; i += 1) {
      final json = jsonDecode(rows[i]['envelope_json'] as String) as Map<String, dynamic>;
      json['keyId'] = pattern[i];
      await db.update(
        'relay_outbox',
        {'envelope_json': jsonEncode(json), 'created_at': 7000 + i},
        where: 'id = ?',
        whereArgs: [rows[i]['id']],
      );
    }
    await service.flushDetailed();
    expect(keyRuns, [
      ['kA', 'kA'],
      ['kB', 'kB'],
      ['kA', 'kA'],
    ]);
  });

  test('429 rate_limited honors Retry-After across 8 rounds without quarantining', () async {
    var attempts = 0;
    final dio = scriptedDio(onRequest: (options) async {
      if (options.path == '/relay/v2/batch') {
        attempts += 1;
        throw wireReject(
          options,
          429,
          'rate_limited',
          'slow down',
          headers: {'retry-after': ['45']},
        );
      }
      return okJson(options, snapshotMetaJson());
    });
    final service = await buildService(dio);
    await service.enqueue(
      type: 'create',
      nodeUuid: nodeUuid(50),
      contentAst: AstBuilder.parseInline('rate limited'),
      isPage: true,
    );

    for (var round = 0; round < 8; round += 1) {
      final errors = await service.flush();
      expect(errors, isNotEmpty);
      final db = await database.database;
      final row = (await db.query('relay_outbox')).single;
      expect(row['state'], 'failed');
      expect(row['error_class'], 'rate_limited');
      expect(row['next_retry_at'], isNotNull);
      // Reset backoff to due so the next round actually sends without wall-clock waiting.
      await db.rawUpdate('UPDATE relay_outbox SET next_retry_at = 0 WHERE state = ?', ['failed']);
    }
    expect(attempts, 8);
    expect(await service.pendingOutboxCount(), 1);
  });

  test('syncCycle reports independent outcomes: push-fail/pull-ok and push-ok/pull-fail both converge truthfully', () async {
    final remoteId = nodeUuid(60);
    final remoteWire = await sealTestWireEnvelope({
      'id': '0192a000-0000-7000-8000-00000000bb60',
      'protocolVersion': 4,
      'workspaceId': workspaceId,
      'keyEpoch': 0,
      'actorId': '40000000-0000-4000-8000-000000000099',
      'deviceId': '40000000-0000-4000-8000-000000000099',
      'hlc': {'physical': 999999, 'logical': 0},
      'affectedNodeIds': [remoteId],
      'opType': 'object.create',
      'timestamp': '2026-12-21T00:00:00.000Z',
      'payload': {
        'objectId': remoteId,
        'contentAst': [
          {'type': 'text', 'text': 'remote survives push failure'},
        ],
        'isEmbedded': false,
        'classIds': <String>[],
      },
    });

    // 1) Push 500, pull serves remoteWire.
    var pushFails = true;
    var pullFails = false;
    final relaySaved = <String>[];
    final dio = scriptedDio(onRequest: (options) async {
      if (options.path == '/relay/v2/batch') {
        if (pushFails) throw wireReject(options, 500, 'server_error', 'relay push 500');
        final body = options.data as Map<String, dynamic>;
        final wires = (body['envelopes'] as List<dynamic>).cast<Map<String, dynamic>>();
        for (final w in wires) {
          if (!relaySaved.contains(w['id'])) relaySaved.add(w['id'] as String);
        }
        return okJson(options, {'savedCount': wires.length, 'savedIds': wires.map((w) => w['id']).toList()});
      }
      if (options.path == '/relay/v2/snapshot') {
        if (pullFails) throw wireReject(options, 503, 'server_error', 'relay pull 503');
        return okJson(options, {...snapshotMetaJson(), 'latestSeq': relaySaved.length + 1});
      }
      if (options.path == '/relay/v2/catch-up') {
        if (pullFails) throw wireReject(options, 503, 'server_error', 'relay pull 503');
        return okJson(options, {
          'envelopes': [remoteWire],
          'nextAfterSeq': 1,
          'hasMore': false,
          'restoreEpoch': 0,
          'totalRemaining': 1,
        });
      }
      return okJson(options, snapshotMetaJson());
    });
    final service = await buildService(dio);
    await service.enqueue(
      type: 'create',
      nodeUuid: nodeUuid(61),
      contentAst: AstBuilder.parseInline('local stuck push'),
      isPage: true,
    );

    final cycle1 = await service.syncCycle();
    expect(cycle1.pullSuccess, isTrue, reason: cycle1.pullError);
    expect(cycle1.push.success, isFalse);
    expect(cycle1.push.errors, isNotEmpty);
    expect(await cache.getByUuid(remoteId), isNotNull); // pull succeeded despite push failure
    expect(await (await database.database).query('relay_outbox'), hasLength(1)); // intent kept

    // 2) Push now heals; pull fails. Push acks must not hide pull failure.
    pushFails = false;
    pullFails = true;
    // Simulate backoff elapsed so the queued failed row is due immediately.
    await (await database.database)
        .rawUpdate('UPDATE relay_outbox SET next_retry_at = 0 WHERE state = ?', ['failed']);
    final cycle2 = await service.syncCycle();
    expect(cycle2.pullSuccess, isFalse);
    expect(cycle2.pullError, isNotNull);
    expect(cycle2.push.success, isTrue);
    expect(cycle2.push.acknowledgedIds, isNotEmpty);
    expect(await (await database.database).query('relay_outbox'), isEmpty);
    expect(relaySaved, isNotEmpty);
  });

  test('remapWorkspace resets transient/custody failures and un-quarantines them while preserving deterministic 4xx quarantines', () async {
    final service = await buildService(scriptedDio(
      onRequest: (options) async => okJson(options, snapshotMetaJson()),
    ));
    const fromWs = '10000000-0000-4000-8000-0000000000aa';
    const toWs = '10000000-0000-4000-8000-0000000000bb';
    const actor = '40000000-0000-4000-8000-0000000000cc';

    final db = await database.database;
    for (final spec in [
      ('quarantined', 'validation', 'validation_failed: bad'),
      ('quarantined', 'network', 'network down'),
      ('failed', 'server_5xx', '500'),
      ('failed', 'custody_unavailable', 'no key'),
    ].indexed) {
      final (state, cls, msg) = spec.$2;
      await db.insert('relay_outbox', {
        'envelope_id': 'remap-env-${spec.$1}',
        'envelope_json': jsonEncode({
          'id': 'remap-env-${spec.$1}',
          'workspaceId': fromWs,
          'actorId': deviceId,
        }),
        'state': state,
        'attempt_count': 4,
        'last_error': msg,
        'error_class': cls,
        'next_retry_at': 123456789,
        'created_at': 1000 + spec.$1,
      });
    }

    await service.remapWorkspace(fromWs, toWs, actorId: actor);
    final rows = await db.query('relay_outbox', orderBy: 'envelope_id ASC');
    expect(rows, hasLength(4));
    final byEnvId = {for (final r in rows) r['envelope_id'] as String: r};
    expect(byEnvId['remap-env-0']!['state'], 'quarantined');
    expect(byEnvId['remap-env-0']!['error_class'], 'validation');
    for (final key in ['remap-env-1', 'remap-env-2', 'remap-env-3']) {
      final r = byEnvId[key]!;
      expect(r['state'], 'pending', reason: key);
      expect(r['next_retry_at'], isNull);
      expect(r['attempt_count'], 0);
      expect(r['error_class'], isNull);
    }
    for (final r in rows) {
      final env = jsonDecode(r['envelope_json'] as String) as Map<String, dynamic>;
      expect(env['workspaceId'], toWs);
      expect(env['actorId'], actor);
    }
  });

  test('migrateRelayOutboxV52 is idempotent and rolls back atomically on crash inside migration transaction under crash rollback', () async {
    final rawPath = ':memory:';
    final factory = databaseFactoryFfi;
    final raw = await factory.openDatabase(
      rawPath,
      options: OpenDatabaseOptions(
        version: 1,
        singleInstance: false,
        onCreate: (db, version) async {
          await db.execute('''
            CREATE TABLE relay_outbox (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              envelope_json TEXT NOT NULL,
              state TEXT NOT NULL DEFAULT 'pending',
              attempt_count INTEGER NOT NULL DEFAULT 0,
              last_error TEXT,
              next_retry_at INTEGER,
              created_at INTEGER NOT NULL
            )
          ''');
        },
      ),
    );
    for (var i = 0; i < 3; i += 1) {
      await raw.insert('relay_outbox', {
        'envelope_json': jsonEncode({'id': 'legacy-env-$i', 'opType': 'object.create'}),
        'state': 'pending',
        'created_at': 100 + i,
      });
    }

    // Crash simulation: run full migration inside a transaction and throw before commit.
    try {
      await raw.transaction((txn) async {
        await migrateRelayOutboxV52(txn);
        throw StateError('simulated crash mid-migration before commit');
      });
    } catch (_) {}

    var cols = await raw.rawQuery('PRAGMA table_info(relay_outbox)');
    expect(cols.map((c) => c['name']), isNot(contains('envelope_id')));
    expect(cols.map((c) => c['name']), isNot(contains('error_class')));
    expect(await raw.query('relay_outbox'), hasLength(3)); // source rows untouched

    // Real re-run: applies cleanly; second run is a no-op.
    await migrateRelayOutboxV52(raw);
    await migrateRelayOutboxV52(raw);
    cols = await raw.rawQuery('PRAGMA table_info(relay_outbox)');
    expect(cols.map((c) => c['name']), containsAll(['envelope_id', 'error_class']));
    final rows = await raw.query('relay_outbox', orderBy: 'id ASC');
    expect(rows, hasLength(3));
    for (var i = 0; i < 3; i += 1) {
      expect(rows[i]['envelope_id'], 'legacy-env-$i');
    }
    await raw.close();
  });
}
