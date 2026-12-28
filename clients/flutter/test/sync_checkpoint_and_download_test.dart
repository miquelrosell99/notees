import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/data/repositories/relay_client.dart';
import 'package:notees/data/repositories/sync_watermark_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _ws = '10000000-0000-4000-8000-0000000000c1';
const _actor = '30000000-0000-4000-8000-0000000000c1';
const _device = '40000000-0000-4000-8000-0000000000c1';

final _wsKey = importWorkspaceKey(b64uEncode(List<int>.generate(32, (i) => i + 7)));

class _FakeCheckpointRelay {
  final List<Uint8List> envelopes = [];
  final List<int> seqs = [];
  Uint8List? snapshotBlob;
  int snapshotUpToSeq = 0;
  int putCount = 0;
  int partCount = 0;
  int commitCount = 0;
  int latestSeq = 0;
  Completer<void>? blockPut;
  void Function()? onPutStarted;

  void addCreate(String id, String text, {int? seq}) {
    final s = seq ?? (++latestSeq);
    if (s > latestSeq) latestSeq = s;
    final env = OperationEnvelope(
      id: id,
      workspaceId: _ws,
      actorId: _actor,
      deviceId: _device,
      hlc: Hlc(physical: s * 100, logical: 0),
      affectedNodeIds: [id],
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: id,
        isEmbedded: false,
        classIds: const [],
        contentAst: [
          {'type': 'text', 'text': text},
        ],
      ),
      timestamp: '2026-12-28T10:00:00.000Z',
    );
    envelopes.add(Uint8List.fromList(utf8.encode(jsonEncode(env.toJson()))));
    seqs.add(s);
  }

  Future<Map<String, dynamic>> catchUp(int afterSeq) async {
    final out = <Map<String, dynamic>>[];
    final seqMap = <String, int>{};
    var remaining = 0;
    var maxSeq = afterSeq;
    for (var i = 0; i < seqs.length; i++) {
      if (seqs[i] <= afterSeq) continue;
      remaining++;
    }
    for (var i = 0; i < seqs.length; i++) {
      final s = seqs[i];
      if (s <= afterSeq) continue;
      final plain = jsonDecode(utf8.decode(envelopes[i])) as Map<String, dynamic>;
      final wire = await encryptEnvelope(_wsKey, OperationEnvelope.fromJson(plain));
      out.add(wire.toJson());
      seqMap[wire.id] = s;
      if (s > maxSeq) maxSeq = s;
    }
    return {
      'envelopes': out,
      'seqs': seqMap,
      'nextAfterSeq': out.isEmpty ? null : maxSeq,
      'hasMore': false,
      'restoreEpoch': 0,
      'totalRemaining': remaining,
    };
  }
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
    tempDir = await Directory.systemTemp.createTemp('notees_ckpt_test');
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
    await cache.upsertClass(uuid: 'class-1', name: 'Class');
    await cache.upsertPropertySchema(
      PropertySchemaRow(uuid: 'schema-1', workspaceId: _ws, name: 'P'),
    );
  });

  tearDown(() async {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
      const MethodChannel('plugins.flutter.io/path_provider'),
      null,
    );
    await db.close();
    AppDatabase.reset();
    if (await tempDir.exists()) await tempDir.delete(recursive: true);
  });

  Future<SyncV2Service> buildService(
    _FakeCheckpointRelay relay, {
    bool snapshotUploadEnabled = true,
    FutureOr<bool> Function()? autoUploadGate,
    int? snapshotUploadMinIntervalMs,
    int? snapshotUploadBehindOps,
    int Function()? now,
  }) async {
    final dio = Dio(BaseOptions(baseUrl: 'https://fake.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) async {
          if (options.path == '/relay/v2/snapshot' && options.method == 'GET') {
            handler.resolve(Response(
              requestOptions: options,
              data: {
                'snapshotId': relay.snapshotBlob != null ? 'snap-1' : '',
                'hasSnapshot': relay.snapshotBlob != null,
                'restoreEpoch': 0,
                'upToSeq': relay.snapshotBlob != null ? relay.snapshotUpToSeq : null,
                'keyEpoch': 0,
                'sealed': relay.snapshotBlob != null,
                'storeSchemaVersion': relay.snapshotBlob != null ? 1 : null,
                'prunedEnvelopeCount': 0,
                'oldestSeq': relay.seqs.isEmpty ? null : relay.seqs.first,
                'latestSeq': relay.latestSeq,
                'legacyEnvelopeCount': 0,
                'legacyMaxSeq': 0,
              },
            ));
            return;
          }
          if (options.path == '/relay/v2/catch-up' && options.method == 'POST') {
            final body = (options.data as Map).cast<String, dynamic>();
            handler.resolve(Response(
              requestOptions: options,
              data: await relay.catchUp((body['afterSeq'] as num?)?.toInt() ?? 0),
            ));
            return;
          }
          if (options.path == '/relay/v2/snapshot/data' && options.method == 'GET') {
            handler.resolve(Response(
              requestOptions: options,
              statusCode: relay.snapshotBlob == null ? 404 : 200,
              data: relay.snapshotBlob ?? const <int>[],
            ));
            return;
          }
          if (options.path == '/relay/v2/snapshot/data' && options.method == 'PUT') {
            relay.putCount += 1;
            relay.onPutStarted?.call();
            final chunks = <int>[];
            if (options.data is Stream) {
              await for (final chunk in (options.data as Stream<List<int>>)) {
                chunks.addAll(chunk);
              }
            } else if (options.data is List<int>) {
              chunks.addAll(options.data as List<int>);
            }
            if (relay.blockPut != null) {
              await relay.blockPut!.future;
            }
            relay.snapshotBlob = Uint8List.fromList(chunks);
            relay.snapshotUpToSeq =
                (int.tryParse('${options.queryParameters['upToSeq']}') ?? 0);
            handler.resolve(Response(
              requestOptions: options,
              statusCode: 201,
              data: {'snapshotId': 'snap-new', 'workspaceId': _ws, 'upToSeq': relay.snapshotUpToSeq},
            ));
            return;
          }
          if (options.path == '/relay/v2/snapshot/data/part') {
            relay.partCount += 1;
            handler.resolve(Response(requestOptions: options, statusCode: 201, data: {}));
            return;
          }
          if (options.path == '/relay/v2/snapshot/data/commit') {
            relay.commitCount += 1;
            handler.resolve(Response(requestOptions: options, statusCode: 201, data: {}));
            return;
          }
          handler.reject(DioException(
            requestOptions: options,
            type: DioExceptionType.connectionError,
            error: 'unexpected ${options.method} ${options.path}',
          ));
        },
      ),
    );
    final service = SyncV2Service(
      database: db,
      dio: dio,
      clientId: _device,
      snapshotUploadEnabled: snapshotUploadEnabled,
      autoUploadGate: autoUploadGate,
      snapshotUploadMinIntervalMs: snapshotUploadMinIntervalMs,
      snapshotUploadBehindOps: snapshotUploadBehindOps,
      now: now,
    );
    await service.setWorkspaceId(_ws);
    service.workspaceKey = _wsKey;
    return service;
  }

  String idFor(int n) => '20000000-0000-4000-8000-${n.toString().padLeft(12, '0')}';

  test('constants match the reference 6h interval and 50,000-op escape', () {
    expect(SyncV2Service.snapshotUploadMinIntervalMsDefault, 6 * 60 * 60 * 1000);
    expect(SyncV2Service.snapshotUploadBehindOpsDefault, 50000);
  });

  test('min-interval throttle suppresses re-upload inside 6h, escape arms and interval expiry upload', () async {
    var clockMs = 1000000000;
    final relay = _FakeCheckpointRelay()..addCreate(idFor(1), 'one');
    final service = await buildService(
      relay,
      snapshotUploadBehindOps: 5,
      now: () => clockMs,
    );

    await service.pull();
    await service.settleCheckpointUploads();
    expect(relay.putCount, 1);
    final firstAt = await SyncWatermarkRepository(db).getLastSnapshotUploadAt(_ws);
    expect(firstAt, clockMs);

    // New head inside interval with server checkpoint trailing by < escape ops:
    // force past uploaded watermark to isolate the interval policy.
    relay.addCreate(idFor(2), 'two');
    await (await db.database).rawUpdate('UPDATE sync_watermark SET uploaded_snapshot_seq = NULL');
    await service.pull();
    await service.settleCheckpointUploads();
    expect(relay.putCount, 1, reason: 'inside interval and behind < 5 must skip');

    // Behind-ops escape: server checkpoint still at 1, add 6 ops -> behind >= 5.
    for (var i = 3; i <= 8; i++) {
      relay.addCreate(idFor(i), 'op $i');
    }
    await (await db.database).rawUpdate('UPDATE sync_watermark SET uploaded_snapshot_seq = NULL');
    await service.pull();
    await service.settleCheckpointUploads();
    expect(relay.putCount, 2, reason: '50k/escape arm publishes despite interval');

    // Inside interval but relay has NO checkpoint at all -> immediate escape.
    relay.snapshotBlob = null;
    relay.addCreate(idFor(9), 'op 9');
    await service.pull();
    await service.settleCheckpointUploads();
    expect(relay.putCount, 3, reason: 'no usable server checkpoint uploads immediately');

    // Advance clock past the 6h interval -> new head uploads again.
    clockMs += const Duration(hours: 6, minutes: 1).inMilliseconds;
    relay.addCreate(idFor(10), 'op 10');
    await service.pull();
    await service.settleCheckpointUploads();
    expect(relay.putCount, 4);
  });

  test('interactive pull completes before checkpoint publication finishes and coalesces', () async {
    final relay = _FakeCheckpointRelay()..addCreate(idFor(1), 'content');
    final service = await buildService(relay);
    final putStarted = Completer<void>();
    final blockPut = Completer<void>();
    relay.blockPut = blockPut;

    relay.onPutStarted = () {
      if (!putStarted.isCompleted) putStarted.complete();
    };

    final sw = Stopwatch()..start();
    await service.pull();
    sw.stop();
    expect(sw.elapsedMilliseconds, lessThan(1500));
    await putStarted.future.timeout(const Duration(seconds: 3));
    expect(relay.putCount, 1);
    // PUT handler is blocked, yet pull already completed.
    expect(relay.snapshotBlob, isNull);

    blockPut.complete();
    await service.settleCheckpointUploads();
    expect(relay.snapshotBlob, isNotNull);
  });

  test('async metered gate suppresses checkpoint auto-upload', () async {
    final relay = _FakeCheckpointRelay()..addCreate(idFor(1), 'gated');
    final service = await buildService(relay, autoUploadGate: () async => false);
    await service.pull();
    await service.settleCheckpointUploads();
    expect(relay.putCount, 0);
  });

  test('download idle watchdog retries once after a stall and writes exact bytes', () async {
    final body = Uint8List.fromList(List<int>.generate(4096, (i) => i % 251));
    var requests = 0;
    final dio = Dio(BaseOptions(baseUrl: 'http://localhost/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          requests += 1;
          late final StreamController<Uint8List> controller;
          controller = StreamController<Uint8List>(
            onListen: () {
              if (requests == 1) {
                // First attempt: send a prefix then hang without closing.
                controller.add(body.sublist(0, 100));
              } else {
                controller.add(body);
                unawaited(controller.close());
              }
            },
          );
          handler.resolve(Response(
            requestOptions: options,
            statusCode: 200,
            data: ResponseBody(controller.stream, 200, headers: {'content-length': ['${body.length}']})),
          );
        },
      ),
    );

    final dest = '${tempDir.path}/stall_retry.sealed';
    await RelayClient(dio: dio).downloadSnapshotData(
      workspaceId: _ws,
      destinationPath: dest,
      idleTimeout: const Duration(milliseconds: 150),
      maxStallRetries: 2,
    );
    expect(requests, 2);
    expect(await File(dest).readAsBytes(), body);
  });

  test('download idle watchdog gives up after bounded retries and removes partial file', () async {
    var requests = 0;
    final dio = Dio(BaseOptions(baseUrl: 'http://localhost/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          requests += 1;
          final controller = StreamController<Uint8List>(onListen: () {});
          controller.add(Uint8List.fromList([1, 2, 3, 4]));
          handler.resolve(Response(
            requestOptions: options,
            statusCode: 200,
            data: ResponseBody(controller.stream, 200),
          ));
        },
      ),
    );

    final dest = '${tempDir.path}/stall_permanent.sealed';
    final sw = Stopwatch()..start();
    await expectLater(
      RelayClient(dio: dio).downloadSnapshotData(
        workspaceId: _ws,
        destinationPath: dest,
        idleTimeout: const Duration(milliseconds: 120),
        maxStallRetries: 1,
      ),
      throwsA(isA<SnapshotDownloadStalledException>()),
    );
    sw.stop();
    expect(requests, 2);
    expect(sw.elapsedMilliseconds, lessThan(3000));
    expect(await File(dest).exists(), isFalse);
  });

  test('slow trickle stream with gaps below idle timeout succeeds (no total deadline)', () async {
    final dio = Dio(BaseOptions(baseUrl: 'http://localhost/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          final controller = StreamController<Uint8List>();
          unawaited(() async {
            for (var i = 0; i < 6; i++) {
              await Future<void>.delayed(const Duration(milliseconds: 30));
              controller.add(Uint8List.fromList([i]));
            }
            await controller.close();
          }());
          handler.resolve(Response(
            requestOptions: options,
            statusCode: 200,
            data: ResponseBody(controller.stream, 200),
          ));
        },
      ),
    );

    final dest = '${tempDir.path}/trickle.sealed';
    await RelayClient(dio: dio).downloadSnapshotData(
      workspaceId: _ws,
      destinationPath: dest,
      idleTimeout: const Duration(milliseconds: 250),
    );
    expect(await File(dest).readAsBytes(), [0, 1, 2, 3, 4, 5]);
  });
}
