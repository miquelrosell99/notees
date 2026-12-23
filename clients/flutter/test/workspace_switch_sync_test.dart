import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/keyring_crypto.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  const oldWorkspace = '10000000-0000-4000-8000-0000000000a1';
  const newWorkspace = '10000000-0000-4000-8000-0000000000b2';

  test('workspace switch waits for the previous pull before replacing custody', () async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    final database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    addTearDown(() => database.close());
    final cache = NodeCacheRepository(database);
    await cache.upsertClass(uuid: 'class-1', name: 'Class');
    await cache.upsertPropertySchema(
      PropertySchemaRow(
        uuid: 'schema-1',
        workspaceId: oldWorkspace,
        name: 'P',
      ),
    );

    final oldKey = generateWorkspaceKey();
    final newKey = generateWorkspaceKey();
    final oldEnvelope = OperationEnvelope(
      id: '20000000-0000-4000-8000-000000000001',
      workspaceId: oldWorkspace,
      actorId: '30000000-0000-4000-8000-000000000001',
      deviceId: '40000000-0000-4000-8000-000000000001',
      hlc: const Hlc(physical: 1, logical: 0),
      affectedNodeIds: const [],
      opType: 'workspace.key.rotate',
      payload: const {'newEpoch': 1, 'reason': 'manual'},
      timestamp: '2026-12-23T00:00:00.000Z',
    );
    final sealed = await encryptEnvelope(oldKey, oldEnvelope, keyEpoch: 1);
    final catchUpStarted = Completer<void>();
    final releaseCatchUp = Completer<void>();
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) async {
          if (options.path == '/relay/v2/snapshot') {
            handler.resolve(
              Response(
                requestOptions: options,
                data: const {
                  'snapshotId': null,
                  'hasSnapshot': false,
                  'restoreEpoch': 0,
                  'upToSeq': null,
                  'sealed': true,
                  'storeSchemaVersion': 1,
                },
              ),
            );
            return;
          }
          if (options.path == '/relay/v2/catch-up') {
            if (!catchUpStarted.isCompleted) catchUpStarted.complete();
            await releaseCatchUp.future;
            handler.resolve(
              Response(
                requestOptions: options,
                data: {
                  'envelopes': [sealed.toJson()],
                  'seqs': {sealed.id: 1},
                  'nextAfterSeq': 1,
                  'hasMore': false,
                  'restoreEpoch': 0,
                  'totalRemaining': 1,
                },
              ),
            );
            return;
          }
          handler.reject(
            DioException(
              requestOptions: options,
              error: 'unexpected ${options.path}',
            ),
          );
        },
      ),
    );
    final sync = SyncV2Service(
      database: database,
      dio: dio,
      clientId: '40000000-0000-4000-8000-000000000001',
      snapshotUploadEnabled: false,
    )..keyringCrypto = KeyringCrypto(
        WorkspaceKeyring(activeEpoch: 1, epochKeys: {1: oldKey}),
      );
    await sync.setWorkspaceId(oldWorkspace);

    final pull = sync.pull();
    await catchUpStarted.future;
    var switchCompleted = false;
    final switching = sync.setWorkspaceId(newWorkspace).then((_) {
      switchCompleted = true;
    });
    await pumpEventQueue();
    expect(switchCompleted, isFalse);

    releaseCatchUp.complete();
    await switching;
    await pull;
    sync.keyringCrypto = KeyringCrypto(
      WorkspaceKeyring(activeEpoch: 0, epochKeys: {0: newKey}),
    );
    expect(await sync.getWorkspaceId(), newWorkspace);
  });
}
