// ignore_for_file: depend_on_referenced_packages, experimental_member_use

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crypto/crypto.dart' show sha256;
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/sync_metrics.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common/sqflite_logger.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _ws = '10000000-0000-4000-8000-00000000b001';
const _actor = '30000000-0000-4000-8000-00000000b001';
const _device = '40000000-0000-4000-8000-00000000b001';
const _classId = '30000000-0000-4000-8000-00000000b002';
const _propId = '30000000-0000-4000-8000-00000000b003';

String _oid(int n) =>
    '20000000-0000-4000-8000-${n.toString().padLeft(12, '0')}';
String _eid(int n) =>
    '50000000-0000-4000-8000-${n.toString().padLeft(12, '0')}';

class _LagMeter {
  Timer? _timer;
  DateTime _expected = DateTime.now();
  int maxLagMs = 0;
  int stallsOver100Ms = 0;

  void start() {
    maxLagMs = 0;
    stallsOver100Ms = 0;
    _expected = DateTime.now().add(const Duration(milliseconds: 4));
    _timer = Timer.periodic(const Duration(milliseconds: 4), (_) {
      final now = DateTime.now();
      final lag = now.difference(_expected).inMilliseconds;
      _expected = now.add(const Duration(milliseconds: 4));
      if (lag > maxLagMs) maxLagMs = lag;
      if (lag > 100) stallsOver100Ms++;
    });
  }

  void stop() {
    _timer?.cancel();
    _timer = null;
  }
}

class _SqlCounter {
  int statements = 0;
  int execMicros = 0;
  bool counting = false;
  final Map<String, int> countByKey = {};
  final Map<String, int> microsByKey = {};

  void reset() {
    statements = 0;
    execMicros = 0;
    countByKey.clear();
    microsByKey.clear();
  }

  static String _norm(String sql) {
    var k = sql.replaceAll(RegExp(r'\s+'), ' ').trim();
    if (k.length > 80) k = k.substring(0, 80);
    return k;
  }

  void handle(SqfliteLoggerEvent event) {
    if (!counting) return;
    final us = event.sw?.elapsedMicroseconds ?? 0;
    execMicros += us;
    if (event is SqfliteLoggerSqlEvent) {
      statements += 1;
      final k = _norm(event.sql);
      countByKey[k] = (countByKey[k] ?? 0) + 1;
      microsByKey[k] = (microsByKey[k] ?? 0) + us;
    } else if (event is SqfliteLoggerBatchEvent) {
      statements += event.operations.length;
      final bKey = 'batch(${event.operations.length} ops)';
      countByKey[bKey] = (countByKey[bKey] ?? 0) + 1;
      microsByKey[bKey] = (microsByKey[bKey] ?? 0) + us;
    }
  }

  List<Map<String, Object?>> topSummary() {
    final keys = microsByKey.keys.toList()
      ..sort((a, b) => (microsByKey[b] ?? 0).compareTo(microsByKey[a] ?? 0));
    return [
      for (final k in keys.take(8))
        {
          'sql': k,
          'count': countByKey[k],
          'ms': ((microsByKey[k] ?? 0) / 1000.0).round(),
        },
    ];
  }
}

class _ProbeRelayState {
  final List<Map<String, dynamic>> wireLog = [];
  final List<int> seqs = [];
  Uint8List? snapshotBytes;
  String snapshotSealedPath = '';
  int snapshotUpToSeq = 0;
  int latestSeq = 0;
  bool hasSnapshot = false;
  int putCount = 0;
  int commitCount = 0;
  int partCount = 0;
  final List<List<String>> pushedBatches = [];
  List<Map<String, dynamic>> rules = const [];

  Future<Map<String, dynamic>> catchUpBody(int afterSeq, int limit) async {
    final out = <Map<String, dynamic>>[];
    final seqMap = <String, int>{};
    var maxSeq = afterSeq;
    for (var i = 0; i < seqs.length; i++) {
      if (seqs[i] > afterSeq) seqMap['#count#'] = (seqMap['#count#'] ?? 0) + 1;
    }
    final totalAfter = seqMap.remove('#count#') ?? 0;
    for (var i = 0; i < seqs.length && out.length < limit; i++) {
      if (seqs[i] <= afterSeq) continue;
      out.add(wireLog[i]);
      seqMap[wireLog[i]['id'] as String] = seqs[i];
      if (seqs[i] > maxSeq) maxSeq = seqs[i];
    }
    var moreAfter = 0;
    for (final s in seqs) {
      if (s > maxSeq) moreAfter++;
    }
    return {
      'envelopes': out,
      'seqs': seqMap,
      'nextAfterSeq': out.isEmpty ? null : maxSeq,
      'hasMore': moreAfter > 0,
      'restoreEpoch': 0,
      'totalRemaining': totalAfter,
    };
  }

  Map<String, dynamic> snapshotMeta() => {
    'snapshotId': hasSnapshot ? 'probe-snap' : '',
    'hasSnapshot': hasSnapshot,
    'restoreEpoch': 0,
    'upToSeq': hasSnapshot ? snapshotUpToSeq : null,
    'keyEpoch': 0,
    'sealed': hasSnapshot,
    'storeSchemaVersion': hasSnapshot ? 1 : null,
    'oldestSeq': seqs.isEmpty ? null : seqs.first,
    'prunedEnvelopeCount': 0,
    'legacyEnvelopeCount': 0,
    'legacyMaxSeq': 0,
    'latestSeq': latestSeq,
  };

  Dio buildDio() {
    final dio = Dio(BaseOptions(baseUrl: 'https://probe.invalid/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) async {
          final path = options.path;
          if (path == '/relay/v2/snapshot' && options.method == 'GET') {
            handler.resolve(
              Response(requestOptions: options, data: snapshotMeta()),
            );
            return;
          }
          if (path == '/relay/v2/snapshot/data' && options.method == 'GET') {
            final bytes = snapshotSealedPath.isNotEmpty
                ? await File(snapshotSealedPath).readAsBytes()
                : snapshotBytes;
            handler.resolve(
              Response(
                requestOptions: options,
                statusCode: bytes == null ? 404 : 200,
                data: bytes,
              ),
            );
            return;
          }
          if (path == '/relay/v2/catch-up' && options.method == 'POST') {
            final body = (options.data as Map).cast<String, dynamic>();
            handler.resolve(
              Response(
                requestOptions: options,
                data: await catchUpBody(
                  (body['afterSeq'] as num?)?.toInt() ?? 0,
                  (body['limit'] as num?)?.toInt() ?? 1000,
                ),
              ),
            );
            return;
          }
          if (path == '/relay/v2/batch' && options.method == 'POST') {
            final body = (options.data as Map).cast<String, dynamic>();
            final rows = (body['envelopes'] as List)
                .map((e) => (e as Map).cast<String, dynamic>())
                .toList();
            final ids = <String>[];
            final seqsOut = <String, int>{};
            for (final row in rows) {
              final id = row['id'] as String;
              latestSeq += 1;
              ids.add(id);
              seqsOut[id] = latestSeq;
            }
            pushedBatches.add(ids);
            handler.resolve(
              Response(
                requestOptions: options,
                data: {
                  'savedCount': ids.length,
                  'savedIds': ids,
                  'seqs': seqsOut,
                },
              ),
            );
            return;
          }
          if (path == '/relay/v2/snapshot/data' && options.method == 'PUT') {
            putCount += 1;
            final chunks = <int>[];
            if (options.data is Stream) {
              await for (final c in (options.data as Stream<List<int>>)) {
                chunks.addAll(c);
              }
            } else if (options.data is List<int>) {
              chunks.addAll(options.data as List<int>);
            }
            snapshotBytes = Uint8List.fromList(chunks);
            snapshotSealedPath = '';
            hasSnapshot = true;
            snapshotUpToSeq =
                int.tryParse('${options.queryParameters['upToSeq']}') ?? 0;
            handler.resolve(
              Response(
                requestOptions: options,
                statusCode: 201,
                data: {
                  'snapshotId': 'probe-up-$putCount',
                  'workspaceId': _ws,
                  'upToSeq': snapshotUpToSeq,
                },
              ),
            );
            return;
          }
          if (path == '/relay/v2/snapshot/data/part' &&
              options.method == 'PUT') {
            partCount += 1;
            handler.resolve(
              Response(
                requestOptions: options,
                statusCode: 201,
                data: {'ok': true},
              ),
            );
            return;
          }
          if (path == '/relay/v2/snapshot/data/commit' &&
              options.method == 'POST') {
            commitCount += 1;
            hasSnapshot = true;
            snapshotUpToSeq =
                int.tryParse('${options.queryParameters['upToSeq']}') ?? 0;
            snapshotBytes = Uint8List.fromList(List<int>.filled(64, 7));
            snapshotSealedPath = '';
            handler.resolve(
              Response(
                requestOptions: options,
                statusCode: 201,
                data: {'snapshotId': 'probe-commit-$commitCount'},
              ),
            );
            return;
          }
          if (path == '/workflows' && options.method == 'GET') {
            handler.resolve(
              Response(requestOptions: options, data: {'rules': rules}),
            );
            return;
          }
          if (path.startsWith('/workflows/') && options.method == 'POST') {
            handler.resolve(
              Response(requestOptions: options, data: {'ok': true, 'count': 1}),
            );
            return;
          }
          handler.reject(
            DioException(
              requestOptions: options,
              type: DioExceptionType.connectionError,
              error: 'unhandled $path',
            ),
          );
        },
      ),
    );
    return dio;
  }
}

Future<void> _seedMetadata(AppDatabase db) async {
  final cache = NodeCacheRepository(db);
  await cache.upsertClass(uuid: _classId, name: 'Paper');
  await cache.upsertPropertySchema(
    PropertySchemaRow(uuid: _propId, workspaceId: _ws, name: 'note'),
  );
  await cache.rebuildClassHierarchy();
}

Future<AppDatabase> _openDb(DatabaseFactory factory, String path) async {
  final raw = await factory.openDatabase(
    path,
    options: OpenDatabaseOptions(singleInstance: false),
  );
  await raw.execute('PRAGMA user_version = 55');
  final db = AppDatabase.fromDatabase(raw);
  await db.initializeSchema();
  await _seedMetadata(db);
  return db;
}

void main() {
  final binding = IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('AOT sync performance matrix', (tester) async {
    await tester.runAsync(() async {
      final results = <String, dynamic>{};
      final tempDir = await Directory.systemTemp.createTemp('notees_aot_probe');
      final sqlCounter = _SqlCounter();
      final factory = SqfliteDatabaseFactoryLogger(
        databaseFactoryFfi,
        options: SqfliteLoggerOptions(log: sqlCounter.handle),
      );
      NodeCacheRepository.snapshotDbOpener = (path) => factory.openDatabase(
        path,
        options: OpenDatabaseOptions(singleInstance: false),
      );

      final wsKey = generateWorkspaceKey();

      Future<void> report(String name, Map<String, Object?> entry) async {
        results[name] = entry;
        stdout.writeln('SYNC-PERF-RESULT $name ${jsonEncode(entry)}');
      }

      OperationEnvelope createEnv(
        String envId,
        String objectId,
        String text,
        int physical, {
        List<String> classIds = const [],
      }) => OperationEnvelope(
        id: envId,
        workspaceId: _ws,
        actorId: _actor,
        deviceId: _device,
        hlc: Hlc(physical: physical, logical: 0),
        affectedNodeIds: [objectId],
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: objectId,
          isEmbedded: false,
          classIds: classIds,
          contentAst: [
            {'type': 'text', 'text': text},
          ],
        ),
        timestamp: '2026-12-28T13:00:00.000Z',
      );

      Future<void> coldReplay(
        int count, {
        required String name,
        bool uploadCheckpoint = false,
      }) async {
        final relay = _ProbeRelayState();
        final sealedWires = <Map<String, dynamic>>[];
        for (var i = 0; i < count; i++) {
          final w = await encryptEnvelope(
            wsKey,
            createEnv(
              _eid(i + 1),
              _oid(i + 1),
              'Cold root note number $i with body text',
              i + 1,
            ),
          );
          sealedWires.add(w.toJson());
          relay.seqs.add(i + 1);
        }
        relay.wireLog.addAll(sealedWires);
        relay.latestSeq = count;
        final db = await _openDb(factory, '${tempDir.path}/$name.db');
        final service = SyncV2Service(
          database: db,
          dio: relay.buildDio(),
          clientId: _device,
          snapshotUploadEnabled: uploadCheckpoint,
        )..workspaceKey = wsKey;
        await service.setWorkspaceId(_ws);

        SyncMetrics.instance.reset();
        sqlCounter.reset();
        sqlCounter.counting = true;
        final lag = _LagMeter()..start();
        final sw = Stopwatch()..start();
        await service.pull();
        sw.stop();
        lag.stop();
        sqlCounter.counting = false;
        final pullSql = sqlCounter.statements;
        final pullSqlExecMs = sqlCounter.execMicros / 1000.0;
        final topSql = sqlCounter.topSummary();

        final countAfter = await service.cache.getAll().then((l) => l.length);
        final stageSnap = SyncMetrics.instance.snapshot();

        double? checkpointMs;
        if (uploadCheckpoint) {
          final csw = Stopwatch()..start();
          await service.settleCheckpointUploads();
          checkpointMs = csw.elapsedMicroseconds / 1000.0;
        }

        await service.stopRealtime();
        await db.close();
        await report(name, {
          'count': count,
          'wallMs': sw.elapsedMicroseconds / 1000.0,
          'maxEventLoopLagMs': lag.maxLagMs,
          'stallsOver100Ms': lag.stallsOver100Ms,
          'sqlStatements': pullSql,
          'sqlExecMs': pullSqlExecMs,
          'nodesRestored': countAfter,
          'checkpointMs': checkpointMs,
          'checkpointUploads': relay.putCount,
          'topSql': topSql,
          'metrics': stageSnap,
        });
      }

      await coldReplay(1000, name: 'cold-1000-no-checkpoint');
      if (!const bool.fromEnvironment('PROBE_ONLY_COLD', defaultValue: false)) {
        await coldReplay(
          1000,
          name: 'cold-1000-with-checkpoint',
          uploadCheckpoint: true,
        );
      }
      final largeCount = const int.fromEnvironment(
        'PROBE_LARGE_COUNT',
        defaultValue: 0,
      );
      if (largeCount > 0) {
        await coldReplay(largeCount, name: 'cold-$largeCount-no-checkpoint');
      }

      if (!const bool.fromEnvironment('PROBE_ONLY_COLD', defaultValue: false)) {
        // Snapshot restore + tail.
        {
          final sourceDb = await _openDb(
            factory,
            '${tempDir.path}/snap_source.db',
          );
          final sourceCache = NodeCacheRepository(sourceDb);
          await sourceCache.upsertMany([
            for (var i = 0; i < 1000; i++)
              Node(
                id: 0,
                uuid: _oid(i + 1),
                name: jsonEncode([
                  {'type': 'text', 'text': 'Snapshot node $i'},
                ]),
                displayName: 'Snapshot node $i',
                isPage: true,
                isTask: false,
                isDaily: false,
                isMonthly: false,
                isYearly: false,
                isTable: false,
                isAsset: false,
                isComment: false,
                isDeleted: false,
                classesUuid: const [],
              ),
          ]);
          final plainPath = await sourceCache.buildV2SnapshotFile(_ws);
          await sourceDb.close();
          final sealedPath = '${tempDir.path}/restore_snapshot.sealed';
          await encryptBytesToFile(wsKey, plainPath!, sealedPath);
          final sealedLength = await File(sealedPath).length();

          final relay = _ProbeRelayState()
            ..hasSnapshot = true
            ..snapshotSealedPath = sealedPath
            ..snapshotUpToSeq = 1000
            ..latestSeq = 1050;
          for (var i = 1001; i <= 1050; i++) {
            final w = await encryptEnvelope(
              wsKey,
              createEnv(_eid(i), _oid(i), 'Tail note $i', i),
            );
            relay.wireLog.add(w.toJson());
            relay.seqs.add(i);
          }

          final db = await _openDb(
            factory,
            '${tempDir.path}/restore_target.db',
          );
          final service = SyncV2Service(
            database: db,
            dio: relay.buildDio(),
            clientId: _device,
            snapshotUploadEnabled: false,
          )..workspaceKey = wsKey;
          await service.setWorkspaceId(_ws);
          SyncMetrics.instance.reset();
          final lag = _LagMeter()..start();
          final sw = Stopwatch()..start();
          await service.pull();
          sw.stop();
          lag.stop();
          final restored = await service.cache.getAll().then((l) => l.length);
          final cursor = await service.currentCursorSeq();
          final stageSnap = SyncMetrics.instance.snapshot();
          await db.close();
          await report('snapshot-restore-1000-plus-50-tail', {
            'wallMs': sw.elapsedMicroseconds / 1000.0,
            'maxEventLoopLagMs': lag.maxLagMs,
            'sealedBytes': sealedLength,
            'nodesRestored': restored,
            'cursorSeq': cursor,
            'metrics': stageSnap,
          });
        }

        // 64 MiB off-isolate decrypt event-loop lag check.
        {
          final plainPath = '${tempDir.path}/probe_64mib.db';
          final sealedPath = '${tempDir.path}/probe_64mib.sealed';
          final outPath = '${tempDir.path}/probe_64mib.opened.db';
          const size = 64 * 1024 * 1024;
          final pattern = Uint8List.fromList(
            List<int>.generate(65536, (i) => (i * 31) % 256),
          );
          final plain = Uint8List(size);
          var offset = 0;
          while (offset < size) {
            final n = (size - offset) < pattern.length
                ? (size - offset)
                : pattern.length;
            plain.setRange(offset, offset + n, pattern, 0);
            offset += n;
          }
          await File(plainPath).writeAsBytes(plain, flush: true);
          final swSeal = Stopwatch()..start();
          await encryptBytesToFile(wsKey, plainPath, sealedPath);
          swSeal.stop();

          final rssBefore = ProcessInfo.currentRss;
          final lag = _LagMeter()..start();
          final sw = Stopwatch()..start();
          await decryptBytesToFile(wsKey, sealedPath, outPath);
          sw.stop();
          lag.stop();
          final rssAfter = ProcessInfo.currentRss;
          final outLen = await File(outPath).length();
          final inHash = sha256.convert(plain).toString();
          final outHash = sha256
              .convert(await File(outPath).readAsBytes())
              .toString();
          await report('decrypt-64mib-off-isolate', {
            'decryptWallMs': sw.elapsedMicroseconds / 1000.0,
            'sealWallMs': swSeal.elapsedMicroseconds / 1000.0,
            'maxEventLoopLagMs': lag.maxLagMs,
            'stallsOver100Ms': lag.stallsOver100Ms,
            'roundTripOk': outLen == size && outHash == inHash,
            'rssBeforeMb': rssBefore / 1048576.0,
            'rssAfterMb': rssAfter / 1048576.0,
            'processMaxRssMb': ProcessInfo.maxRss / 1048576.0,
            'note': 'sha256 computed after lag timer stopped',
          });
          await File(plainPath).delete();
          await File(sealedPath).delete();
          await File(outPath).delete();
        }

        // Dependency-heavy 50 vs 100 (interleaved parks + delayed targets).
        {
          Future<Map<String, Object?>> depCase(int pairs) async {
            final orderedEnvs = <OperationEnvelope>[];
            final seqs = <String, int>{};
            for (var i = 1; i <= pairs; i++) {
              final child = OperationEnvelope(
                id: _eid(10000 + pairs * 100 + i),
                workspaceId: _ws,
                actorId: _actor,
                deviceId: _device,
                hlc: Hlc(physical: i * 10, logical: 0),
                affectedNodeIds: const [],
                opType: 'object.update',
                payload: OperationPayloads.objectUpdate(
                  objectId: _oid(50000 + pairs * 100 + i),
                  contentAst: const [
                    {'type': 'text', 'text': 'child'},
                  ],
                ),
                timestamp: '2026-12-28T13:00:00.000Z',
              );
              final r1 = createEnv(
                _eid(20000 + pairs * 100 + i),
                _oid(30000 + pairs * 100 + i),
                'root $i a',
                i * 10 + 1,
              );
              final r2 = createEnv(
                _eid(40000 + pairs * 100 + i),
                _oid(60000 + pairs * 100 + i),
                'root $i b',
                i * 10 + 2,
              );
              orderedEnvs.addAll([child, r1, r2]);
              seqs[child.id] = i * 3 - 2;
              seqs[r1.id] = i * 3 - 1;
              seqs[r2.id] = i * 3;
            }
            for (var i = 1; i <= pairs; i++) {
              final target = createEnv(
                _eid(70000 + pairs * 100 + i),
                _oid(50000 + pairs * 100 + i),
                'target $i',
                pairs * 10 + i,
              );
              orderedEnvs.add(target);
              seqs[target.id] = pairs * 3 + i;
            }
            final wires = <Map<String, dynamic>>[];
            for (final e in orderedEnvs) {
              wires.add((await encryptEnvelope(wsKey, e)).toJson());
            }
            final sortedSeqs = seqs.values.toList()..sort();
            final dio = Dio(BaseOptions(baseUrl: 'https://probe.invalid/api'));
            dio.interceptors.add(
              InterceptorsWrapper(
                onRequest: (options, handler) {
                  if (options.path == '/relay/v2/snapshot') {
                    handler.resolve(
                      Response(
                        requestOptions: options,
                        data: {
                          'snapshotId': '',
                          'hasSnapshot': false,
                          'restoreEpoch': 0,
                          'upToSeq': null,
                          'keyEpoch': 0,
                          'sealed': false,
                          'storeSchemaVersion': null,
                          'latestSeq': sortedSeqs.length,
                          'prunedEnvelopeCount': 0,
                          'oldestSeq': sortedSeqs.first,
                          'legacyEnvelopeCount': 0,
                          'legacyMaxSeq': 0,
                        },
                      ),
                    );
                  } else if (options.path == '/relay/v2/catch-up') {
                    handler.resolve(
                      Response(
                        requestOptions: options,
                        data: {
                          'envelopes': wires,
                          'seqs': seqs,
                          'nextAfterSeq': sortedSeqs.last,
                          'hasMore': false,
                          'restoreEpoch': 0,
                          'totalRemaining': wires.length,
                        },
                      ),
                    );
                  } else {
                    handler.reject(
                      DioException(
                        requestOptions: options,
                        type: DioExceptionType.connectionError,
                      ),
                    );
                  }
                },
              ),
            );
            final db = await _openDb(factory, '${tempDir.path}/dep_$pairs.db');
            final service = SyncV2Service(
              database: db,
              dio: dio,
              clientId: _device,
              snapshotUploadEnabled: false,
            )..workspaceKey = wsKey;
            await service.setWorkspaceId(_ws);
            SyncMetrics.instance.reset();
            final sw = Stopwatch()..start();
            await service.pull();
            sw.stop();
            final attempts =
                SyncMetrics.instance.counters['drain.attempts'] ?? 0;
            final nodes = await service.cache.getAll().then((l) => l.length);
            await db.close();
            return {
              'wallMs': sw.elapsedMicroseconds / 1000.0,
              'drainAttempts': attempts,
              'nodesApplied': nodes,
            };
          }

          final d50 = await depCase(50);
          final d100 = await depCase(100);
          final a50 = d50['drainAttempts'] as int;
          final a100 = d100['drainAttempts'] as int;
          await report('dependency-heavy', {
            'case50': d50,
            'case100': d100,
            'attemptsRatio100to50': a50 > 0 ? a100 / a50 : 1.0,
          });
        }

        // Workflow-enabled bootstrap + live.
        {
          final relay = _ProbeRelayState();
          relay.rules = [
            {
              'id': 'probe-rule',
              'workspaceId': _ws,
              'name': 'Tag paper',
              'enabled': true,
              'trigger': {'opType': 'object.create'},
              'criteria': {
                'version': 2,
                'scope': {'type': 'entire_workspace'},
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
                        'ids': [_classId],
                      },
                    },
                  ],
                },
              },
              'actions': [
                {
                  'type': 'property.set',
                  'propertySchemaId': _propId,
                  'value': 'x',
                  'idx': 0,
                },
              ],
              'createdAt': 0,
              'updatedAt': 0,
            },
          ];
          for (var i = 1; i <= 200; i++) {
            final w = await encryptEnvelope(
              wsKey,
              createEnv(
                _eid(i),
                _oid(i),
                'Paper $i',
                i,
                classIds: const [_classId],
              ),
            );
            relay.wireLog.add(w.toJson());
            relay.seqs.add(i);
          }
          relay.latestSeq = 200;
          final dio = relay.buildDio();
          final db = await _openDb(factory, '${tempDir.path}/workflow.db');
          final service = SyncV2Service(
            database: db,
            dio: dio,
            clientId: _device,
            snapshotUploadEnabled: false,
          )..workspaceKey = wsKey;
          await service.setWorkspaceId(_ws);
          SyncMetrics.instance.reset();
          final sw = Stopwatch()..start();
          await service.pull();
          await service.settleWorkflowEvaluations();
          await Future<void>.delayed(const Duration(milliseconds: 100));
          sw.stop();
          final histBatches = relay.pushedBatches.length;
          final wfCallsHist = SyncMetrics.instance.callsOf('workflow.evaluate');

          for (var i = 201; i <= 210; i++) {
            final w = await encryptEnvelope(
              wsKey,
              createEnv(
                _eid(i),
                _oid(i),
                'Live paper $i',
                i,
                classIds: const [_classId],
              ),
            );
            relay.wireLog.add(w.toJson());
            relay.seqs.add(i);
          }
          relay.latestSeq = 210;
          final swLive = Stopwatch()..start();
          await service.pull();
          await service.settleWorkflowEvaluations();
          await Future<void>.delayed(const Duration(milliseconds: 200));
          swLive.stop();
          final liveBatches = relay.pushedBatches.length - histBatches;
          await db.close();
          await report('workflow-enabled', {
            'bootstrapWallMs': sw.elapsedMicroseconds / 1000.0,
            'historicalRuleBatchPushes': histBatches,
            'historicalWorkflowEvalCalls': wfCallsHist,
            'livePullAndEvalWallMs': swLive.elapsedMicroseconds / 1000.0,
            'liveRuleBatchPushes': liveBatches,
          });
        }

        // Outbox-heavy flush.
        {
          final relay = _ProbeRelayState();
          final db = await _openDb(factory, '${tempDir.path}/outbox.db');
          final service = SyncV2Service(
            database: db,
            dio: relay.buildDio(),
            clientId: _device,
            snapshotUploadEnabled: false,
          )..workspaceKey = wsKey;
          await service.setWorkspaceId(_ws);
          for (var i = 1; i <= 300; i++) {
            await service.emitLocal(
              opType: 'object.create',
              payload: OperationPayloads.objectCreate(
                objectId: _oid(i),
                isEmbedded: false,
                classIds: const [],
                contentAst: [
                  {'type': 'text', 'text': 'outbox $i'},
                ],
              ),
              affectedNodeIds: [_oid(i)],
            );
          }
          SyncMetrics.instance.reset();
          final sw = Stopwatch()..start();
          final reportFlush = await service.flushDetailed();
          sw.stop();
          final pendingCount = await service.pendingOutboxCount();
          final reapplied = SyncMetrics.instance.counters['derived.apply'] ?? 0;
          await db.close();
          await report('outbox-heavy-300', {
            'flushWallMs': sw.elapsedMicroseconds / 1000.0,
            'acknowledged': reportFlush.acknowledgedIds.length,
            'pendingAfter': pendingCount,
            'postAckDerivedReapplies': reapplied,
            'ackSkippedCounter':
                SyncMetrics.instance.counters['outbox.ack_skipped_reapply'] ??
                0,
          });
        }

        // Steady-state edit cycles with checkpoint throttle.
        {
          final relay = _ProbeRelayState();
          for (var i = 1; i <= 200; i++) {
            final w = await encryptEnvelope(
              wsKey,
              createEnv(_eid(i), _oid(i), 'Seed $i', i),
            );
            relay.wireLog.add(w.toJson());
            relay.seqs.add(i);
          }
          relay.latestSeq = 200;
          final db = await _openDb(factory, '${tempDir.path}/steady.db');
          final service = SyncV2Service(
            database: db,
            dio: relay.buildDio(),
            clientId: _device,
            snapshotUploadEnabled: true,
          )..workspaceKey = wsKey;
          await service.setWorkspaceId(_ws);
          await service.pull();
          await service.settleCheckpointUploads();
          final putsAfterFirst = relay.putCount;
          final lag = _LagMeter()..start();
          final sw = Stopwatch()..start();
          for (var i = 0; i < 20; i++) {
            await service.emitLocal(
              opType: 'object.update',
              payload: OperationPayloads.objectUpdate(
                objectId: _oid(1),
                contentAst: [
                  {'type': 'text', 'text': 'edit $i'},
                ],
              ),
              affectedNodeIds: [_oid(1)],
            );
            await service.flushDetailed();
            await service.pull();
          }
          sw.stop();
          lag.stop();
          await service.settleCheckpointUploads();
          final putsEnd = relay.putCount;
          await db.close();
          await report('steady-state-20-edits-checkpoint-throttle', {
            'totalWallMs': sw.elapsedMicroseconds / 1000.0,
            'avgCycleMs': sw.elapsedMicroseconds / 20.0 / 1000.0,
            'maxEventLoopLagMs': lag.maxLagMs,
            'firstCheckpointPuts': putsAfterFirst,
            'putsAfter20Edits': putsEnd,
          });
        }
      }

      binding.reportData = results;
      await tempDir.delete(recursive: true);
    });
  }, timeout: const Timeout(Duration(minutes: 15)));
}
