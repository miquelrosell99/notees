import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/local/canonical_snapshot.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/models/relay/store_errors.dart';
import 'package:notees/domain/services/disposition_policy.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _crashMarker = 'simulated-crash-marker';

class _FakeRelayState {
  final List<Map<String, dynamic>> wireLog = <Map<String, dynamic>>[];
  final List<int> seqs = <int>[];
  int nextSeq = 0;
  Uint8List? snapshotBlob;
  int? snapshotUpToSeq;
  int? snapshotStoreSchemaVersion;
  int snapshotKeyEpoch = 0;
  int snapshotIdSeq = 1;
  int uploadsCount = 0;
  bool appendedMidPull = false;
  final Map<String, Map<int, List<int>>> parts = <String, Map<int, List<int>>>{};
}

Map<String, dynamic> _tamperWire(Map<String, dynamic> wire) {
  final copy = Map<String, dynamic>.from(wire);
  final payload = Map<String, dynamic>.from(copy['payload'] as Map);
  final slot = Map<String, dynamic>.from(payload[r'$e'] as Map);
  final ct = slot['ct'] as String;
  final flipped = ct.startsWith('A') ? 'B' : 'A';
  slot['ct'] = '$flipped${ct.substring(1)}';
  payload[r'$e'] = slot;
  copy['payload'] = payload;
  return copy;
}

Dio _buildDio(
  Map<String, dynamic> vec,
  _FakeRelayState state,
  dynamic workspaceKey, {
  required bool crashEnabled,
}) {
  final tamperIds = <String>{
    for (final id in (vec['tamperEnvelopeIds'] as List? ?? const [])) id as String,
  };
  final midAppend = vec['midPullAppend'] as Map<String, dynamic>?;
  final crashAfter = vec['crashBeforeServingBeyondSeq'] as int?;

  Future<Uint8List> drainBody(dynamic data) async {
    if (data is Stream) {
      final out = <int>[];
      await for (final chunk in data.cast<List<int>>()) {
        out.addAll(chunk);
      }
      return Uint8List.fromList(out);
    }
    if (data is List<int>) return Uint8List.fromList(data);
    if (data is List) return Uint8List.fromList(data.cast<int>());
    return Uint8List(0);
  }

  final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
  dio.interceptors.add(
    InterceptorsWrapper(
      onRequest: (options, handler) async {
        if (options.path == '/relay/v2/snapshot' && options.method == 'GET') {
          final latest = state.seqs.isEmpty ? 0 : state.seqs.reduce((a, b) => a > b ? a : b);
          handler.resolve(Response(
            requestOptions: options,
            data: {
              'snapshotId': state.snapshotBlob != null ? 'snap-${state.snapshotIdSeq}' : '',
              'hasSnapshot': state.snapshotBlob != null,
              'restoreEpoch': 0,
              'upToSeq': state.snapshotUpToSeq,
              'keyEpoch': state.snapshotKeyEpoch,
              'sealed': state.snapshotBlob != null,
              'storeSchemaVersion': state.snapshotStoreSchemaVersion,
              'prunedEnvelopeCount': 0,
              'oldestSeq': state.seqs.isEmpty ? null : 1,
              'legacyEnvelopeCount': 0,
              'legacyMaxSeq': 0,
              'latestSeq': latest,
            },
            statusCode: 200,
          ));
          return;
        }
        if (options.path == '/relay/v2/snapshot/data' && options.method == 'GET') {
          final blob = state.snapshotBlob;
          if (blob == null) {
            handler.reject(DioException(
              requestOptions: options,
              response: Response(requestOptions: options, statusCode: 404),
              type: DioExceptionType.badResponse,
            ));
            return;
          }
          handler.resolve(Response(
            requestOptions: options,
            data: blob.toList(),
            statusCode: 200,
          ));
          return;
        }
        if (options.path == '/relay/v2/snapshot/data' && options.method == 'PUT') {
          final bytes = await drainBody(options.data);
          state.uploadsCount++;
          state.snapshotBlob = bytes;
          state.snapshotUpToSeq = (options.queryParameters['upToSeq'] as num?)?.toInt();
          state.snapshotStoreSchemaVersion =
              (options.queryParameters['storeSchemaVersion'] as num?)?.toInt();
          state.snapshotKeyEpoch =
              (options.queryParameters['keyEpoch'] as num?)?.toInt() ?? 0;
          state.snapshotIdSeq++;
          handler.resolve(Response(requestOptions: options, statusCode: 204));
          return;
        }
        if (options.path == '/relay/v2/snapshot/data/part') {
          final bytes = await drainBody(options.data);
          final q = options.queryParameters;
          final uploadId = (q['uploadId'] ?? 'default').toString();
          final index = (q['index'] as num?)?.toInt() ?? 0;
          state.parts.putIfAbsent(uploadId, () => <int, List<int>>{})[index] = bytes;
          handler.resolve(Response(
            requestOptions: options,
            data: const {'ok': true},
            statusCode: 201,
          ));
          return;
        }
        if (options.path == '/relay/v2/snapshot/data/commit') {
          final body = (options.data as Map?)?.cast<String, dynamic>() ?? const {};
          final uploadId = (body['uploadId'] ?? '').toString();
          final partCount = (body['parts'] as num?)?.toInt() ??
              (body['partCount'] as num?)?.toInt() ??
              (state.parts[uploadId]?.length ?? 0);
          final out = <int>[];
          final staged = state.parts[uploadId] ?? const <int, List<int>>{};
          for (var i = 0; i < partCount; i++) {
            out.addAll(staged[i] ?? const <int>[]);
          }
          state.parts.remove(uploadId);
          state.uploadsCount++;
          state.snapshotBlob = Uint8List.fromList(out);
          state.snapshotUpToSeq = (options.queryParameters['upToSeq'] as num?)?.toInt() ??
              (body['upToSeq'] as num?)?.toInt();
          state.snapshotStoreSchemaVersion =
              (options.queryParameters['storeSchemaVersion'] as num?)?.toInt() ??
                  (body['storeSchemaVersion'] as num?)?.toInt();
          handler.resolve(Response(
            requestOptions: options,
            data: const {'snapshotId': 'committed'},
            statusCode: 201,
          ));
          return;
        }
        if (options.path == '/relay/v2/batch' && options.method == 'POST') {
          final envs = ((options.data as Map)['envelopes'] as List);
          final saved = <String>[];
          for (final e in envs) {
            final wire = Map<String, dynamic>.from(e as Map);
            final id = wire['id'] as String;
            saved.add(id);
            if (!state.wireLog.any((w) => w['id'] == id)) {
              state.nextSeq++;
              state.wireLog.add(wire);
              state.seqs.add(state.nextSeq);
            }
          }
          handler.resolve(Response(
            requestOptions: options,
            data: {'savedCount': saved.length, 'savedIds': saved},
            statusCode: 200,
          ));
          return;
        }
        if (options.path == '/relay/v2/catch-up' && options.method == 'POST') {
          final body = Map<String, dynamic>.from(options.data as Map);
          final afterSeq = (body['afterSeq'] as num?)?.toInt() ?? 0;
          final limit = (body['limit'] as num?)?.toInt() ?? 1000;

          if (crashEnabled && crashAfter != null && afterSeq >= crashAfter) {
            handler.reject(DioException(
              requestOptions: options,
              type: DioExceptionType.connectionError,
              error: _crashMarker,
            ));
            return;
          }

          final indices = <int>[
            for (var i = 0; i < state.seqs.length; i++)
              if (state.seqs[i] > afterSeq) i,
          ]..sort((a, b) => state.seqs[a].compareTo(state.seqs[b]));
          final pageIndices = indices.take(limit).toList();
          final page = [
            for (final i in pageIndices)
              tamperIds.contains(state.wireLog[i]['id'])
                  ? _tamperWire(state.wireLog[i])
                  : state.wireLog[i],
          ];
          final seqsMap = <String, int>{
            for (final i in pageIndices)
              state.wireLog[i]['id'] as String: state.seqs[i],
          };
          final nextAfterSeq =
              pageIndices.isEmpty ? null : state.seqs[pageIndices.last];
          final hasMore = indices.length > pageIndices.length;
          final totalRemaining = indices.length;

          if (midAppend != null &&
              !state.appendedMidPull &&
              nextAfterSeq != null &&
              nextAfterSeq >= (midAppend['afterSeqServedAtLeast'] as num).toInt()) {
            state.appendedMidPull = true;
            for (final raw in midAppend['envelopes'] as List) {
              final env = OperationEnvelope.fromJson(
                Map<String, dynamic>.from(raw as Map),
              );
              final wire = await encryptEnvelope(workspaceKey, env);
              state.nextSeq++;
              state.wireLog.add(wire.toJson());
              state.seqs.add(state.nextSeq);
            }
          }

          handler.resolve(Response(
            requestOptions: options,
            data: {
              'envelopes': page,
              'nextAfterSeq': nextAfterSeq,
              'hasMore': hasMore,
              'restoreEpoch': 0,
              'totalRemaining': totalRemaining,
              'seqs': seqsMap,
            },
            statusCode: 200,
          ));
          return;
        }

        handler.resolve(Response(
          requestOptions: options,
          data: const {'ok': true},
          statusCode: 200,
        ));
      },
    ),
  );
  return dio;
}

String _errorCodeOf(Object err) {
  if (err is RemotePullHaltException) return err.code;
  if (err is EnvelopeValidationError) return 'envelope_validation';
  if (err is FormatException) return 'envelope_validation';
  return 'unexpected_error';
}

String _outboxStateClass(String state) {
  if (state == 'failed') return 'retry_scheduled';
  if (state == 'quarantined') return 'quarantined';
  return 'pending';
}

class _Session {
  _Session(this.appDb, this.service, this.dio);
  final AppDatabase appDb;
  final SyncV2Service service;
  final Dio dio;
}

Future<_Session> _openSession(
  Map<String, dynamic> vec,
  _FakeRelayState state,
  dynamic key,
  String docsDir, {
  required bool crashEnabled,
}) async {
  AppDatabase.debugDatabaseFactory = databaseFactoryFfi;
  final appDb = AppDatabase.named('projection.db');
  await appDb.database;
  final dio = _buildDio(vec, state, key, crashEnabled: crashEnabled);
  final cc = (vec['clientConfig'] as Map).cast<String, dynamic>();
  final service = SyncV2Service(
    database: appDb,
    dio: dio,
    clientId: vec['actorId'] as String,
    catchUpLimit: cc['catchUpLimit'] as int,
    applySubBatchSize: cc['applySubBatchSize'] as int,
    snapshotUploadEnabled: true,
  );
  service.actorId = vec['actorId'] as String?;
  service.workspaceKey = key;
  await service.setWorkspaceId(vec['workspaceId'] as String);
  return _Session(appDb, service, dio);
}

Future<String> _projectionDigest(SyncV2Service service, String workspaceId) async {
  final bytes = await service.cache.buildV2SnapshotBytes(workspaceId);
  if (bytes == null) throw StateError('buildV2SnapshotBytes returned null');
  final path =
      '${Directory.systemTemp.path}/notees_sync_conf_export_${DateTime.now().microsecondsSinceEpoch}_${identityHashCode(service)}.db';
  final file = File(path);
  await file.writeAsBytes(bytes, flush: true);
  Database? db;
  try {
    db = await databaseFactoryFfi.openDatabase(
      path,
      options: OpenDatabaseOptions(singleInstance: false),
    );
    return await projectionSemanticDigest(db);
  } finally {
    await db?.close();
    if (file.existsSync()) await file.delete();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  final root = '${Directory.current.parent.parent.path}/packages/protocol/conformance/sync';
  final manifest = jsonDecode(File('$root/manifest.json').readAsStringSync()) as Map<String, dynamic>;
  final entries = (manifest['vectors'] as List).cast<Map<String, dynamic>>();

  var currentDocsDir = Directory.systemTemp.path;
  final mockMessenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  mockMessenger.setMockMethodCallHandler(
    const MethodChannel('plugins.flutter.io/path_provider'),
    (call) async => currentDocsDir,
  );

  setUpAll(() {
    NodeCacheRepository.snapshotDbOpener = (path) => databaseFactoryFfi.openDatabase(
          path,
          options: OpenDatabaseOptions(singleInstance: false),
        );
  });

  tearDownAll(() {
    AppDatabase.debugDatabaseFactory = null;
    mockMessenger.setMockMethodCallHandler(const MethodChannel('plugins.flutter.io/path_provider'), null);
  });

  test('manifest sha256/count and sibling expected identity hold', () {
    final diskFiles = Directory(root)
        .listSync()
        .whereType<File>()
        .map((f) => f.uri.pathSegments.last)
        .where((f) => f.endsWith('.json') && f != 'manifest.json')
        .toList();
    expect(manifest['vectorVersion'], 1);
    expect(manifest['count'], entries.length);
    expect(diskFiles.length, entries.length);

    final ids = <String>{};
    final files = <String>{};
    final groups = <String, String>{};
    for (final entry in entries) {
      expect(ids.add(entry['id'] as String), isTrue);
      expect(files.add(entry['file'] as String), isTrue);
      final bytes = File('$root/${entry['file']}').readAsBytesSync();
      expect(sha256.convert(bytes).toString(), entry['sha256']);
      final vec = jsonDecode(utf8.decode(bytes)) as Map<String, dynamic>;
      expect(vec['vectorVersion'], 1);
      expect(vec['id'], entry['id']);
      final group = vec['siblingGroup'] as String?;
      if (group != null) {
        final encoded = jsonEncode(vec['expected']);
        if (groups.containsKey(group)) expect(encoded, groups[group]);
        groups[group] = encoded;
      }
    }
    expect(diskFiles.every(files.contains), isTrue);
  });

  for (final entry in entries) {
    test('${entry['id']}', () async {
      final vec = jsonDecode(
        File('$root/${entry['file']}').readAsStringSync(),
      ) as Map<String, dynamic>;
      final vectorId = vec['id'] as String;
      final tempDir = Directory(
        '${Directory.systemTemp.path}/notees_sync_conf_${vectorId}_${DateTime.now().microsecondsSinceEpoch}',
      )..createSync(recursive: true);
      currentDocsDir = tempDir.path;

      final key = importWorkspaceKey(vec['keyB64u'] as String);
      final state = _FakeRelayState();
      for (final raw in vec['initialEnvelopes'] as List) {
        final env = OperationEnvelope.fromJson(Map<String, dynamic>.from(raw as Map));
        final wire = await encryptEnvelope(key, env);
        state.nextSeq++;
        state.wireLog.add(wire.toJson());
        state.seqs.add(state.nextSeq);
      }
      final snap = vec['snapshot'] as Map<String, dynamic>?;
      if (snap != null) {
        final rawImage = base64Decode(snap['canonicalB64'] as String);
        state.snapshotBlob = await encryptBytes(key, Uint8List.fromList(rawImage));
        state.snapshotUpToSeq = (snap['upToSeq'] as num).toInt();
        state.snapshotStoreSchemaVersion = 1;
      }

      var crashEnabled = vec['crashBeforeServingBeyondSeq'] != null;
      var session = await _openSession(
        vec,
        state,
        key,
        tempDir.path,
        crashEnabled: crashEnabled,
      );

      Object? pullError;
      var lastPullCompleted = false;
      final ignoreSnapshot = !((vec['clientConfig'] as Map)['useSnapshotOnPull'] as bool);

      Future<void> doPull() async {
        try {
          await session.service.pull(ignoreSnapshot: ignoreSnapshot);
          await session.service.settleCheckpointUploads();
          pullError = null;
          lastPullCompleted = true;
        } catch (err) {
          pullError = err;
          lastPullCompleted = false;
        }
      }

      try {
        await doPull();
        final firstErr = pullError;
        if (firstErr is DioException && firstErr.error == _crashMarker) {
          await session.appDb.close();
          crashEnabled = false;
          session = await _openSession(
            vec,
            state,
            key,
            tempDir.path,
            crashEnabled: crashEnabled,
          );
          final onReopen = vec['expectedOnReopenBeforePull'] as Map<String, dynamic>?;
          if (onReopen != null) {
            expect(await session.service.currentCursorSeq(), onReopen['cursorSeq']);
            expect(await session.service.remoteDeferredCount(), onReopen['pendingDependencyCount']);
          }
          await doPull();
        }

        if (vec['crashBeforeServingBeyondSeq'] != null && crashEnabled) {
          fail('crash vector $vectorId did not trigger simulated crash');
        }

        final afterFirst = vec['expectedAfterFirstPull'] as Map<String, dynamic>?;
        if (afterFirst != null) {
          expect(pullError, isNull);
          final relayEnd = ((vec['expected'] as Map)['relay'] as Map)['latestSeqAtEnd'] as int;
          expect(await session.service.currentCursorSeq(), afterFirst['cursorSeq']);
          expect(
            (await session.service.projectionHealth()).name,
            afterFirst['projectionHealth'],
          );
          expect(
            (await session.service.projectionHealth(targetSeq: relayEnd)).name,
            afterFirst['projectionHealthAtRelayEnd'],
          );
        }

        if (vec['followUpPull'] == true) {
          expect(pullError, isNull);
          await doPull();
        }

        final e = (vec['expected'] as Map).cast<String, dynamic>();
        final eRelay = (e['relay'] as Map).cast<String, dynamic>();

        expect(
          pullError == null ? null : {'code': _errorCodeOf(pullError!)},
          equals(e['error']),
          reason: 'error code for $vectorId',
        );
        expect(await session.service.currentCursorSeq(), e['cursorSeq']);
        expect(
          (await session.service.projectionHealth()).name,
          e['projectionHealth'],
        );
        expect(
          (await session.service.projectionHealth(targetSeq: eRelay['latestSeqAtEnd'] as int)).name,
          e['projectionHealthAtRelayEnd'],
        );

        final digest = await _projectionDigest(session.service, vec['workspaceId'] as String);
        expect(digest, e['semanticDigest']);

        final qRows = await session.service.remoteDispositionRows();
        for (final r in qRows) {
          expect(r['envelope_json'], isNotNull);
          expect(r['legacy_partial'], 0);
          expect(r['disposition_kind'], r['error_class']);
          expect(r['relay_seq'], isNotNull);
          final full = jsonDecode(r['envelope_json'] as String) as Map<String, dynamic>;
          expect(full['id'], r['id']);
          expect(full['protocolVersion'], 4);
          expect(full['deviceId'], isA<String>());
          expect(full['timestamp'], r['quarantined_at']);
        }
        final dispositions = [
          for (final r in qRows)
            {
              'id': r['id'],
              'kind': r['disposition_kind'],
              'errorClass': r['error_class'],
            },
        ]..sort((a, b) => (a['id'] as String).compareTo(b['id'] as String));
        expect(dispositions, equals(e['dispositions']));

        final pendingIds = await session.service.remotePendingDependencyIds();
        expect(pendingIds, equals(e['pendingDependencyIds']));

        final localDb = await session.appDb.database;
        final outboxRows = await localDb.rawQuery('SELECT envelope_id, envelope_json, state FROM relay_outbox');
        final outbox = [
          for (final r in outboxRows)
            {
              'id': (r['envelope_id'] as String?) ??
                  ((jsonDecode(r['envelope_json'] as String) as Map)['id'] as String),
              'stateClass': _outboxStateClass(r['state'] as String),
            },
        ]..sort((a, b) => (a['id'] as String).compareTo(b['id'] as String));
        expect(outbox, equals(e['outbox']));

        final sortedRelayIds = <String>[
          for (var i = 0; i < state.seqs.length; i++)
            '${state.seqs[i]}:${state.wireLog[i]['id']}',
        ]..sort((a, b) {
            final as = int.parse(a.split(':').first);
            final bs = int.parse(b.split(':').first);
            return as.compareTo(bs);
          });
        final expectedRelayIds = <String>[
          for (final row in sortedRelayIds) row.substring(row.indexOf(':') + 1),
        ];
        expect(expectedRelayIds, equals(eRelay['savedEnvelopeIdsInSeqOrder']));
        final latestEnd = state.seqs.isEmpty ? 0 : state.seqs.reduce((a, b) => a > b ? a : b);
        expect(latestEnd, eRelay['latestSeqAtEnd']);
        expect(0, eRelay['prunedEnvelopeCount']);

        final eu = (vec['expectedUpload'] as Map).cast<String, dynamic>();
        expect(state.uploadsCount, eu['snapshotUploadCount']);
        final verifiedSeq = await session.service.verifiedSeqValue();
        final cursorNow = await session.service.currentCursorSeq();
        final health = await session.service.projectionHealth();
        final allowed = lastPullCompleted &&
            health == ProjectionHealth.fresh &&
            verifiedSeq >= cursorNow &&
            outbox.isEmpty;
        expect(allowed, eu['snapshotUploadsAllowed']);
      } finally {
        await session.appDb.close();
        AppDatabase.debugDatabaseFactory = null;
        if (tempDir.existsSync()) {
          try {
            tempDir.deleteSync(recursive: true);
          } catch (_) {}
        }
      }
    });
  }
}
