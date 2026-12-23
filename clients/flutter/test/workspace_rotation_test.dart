import 'package:cryptography/cryptography.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/crypto/crypto_custody.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/relay_outbox_repository.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/keyring_crypto.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/domain/services/workspace_rotation.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  const workspaceId = '10000000-0000-4000-8000-0000000000a1';
  late AppDatabase database;
  late SecretKey master;
  late SecretKey epoch0;
  late SecretKey epoch1;
  late Dio dio;

  setUp(() async {
    clearCryptoCustody();
    setMasterKeyStoreForTests(null);
    master = generateMasterKey();
    final record = await createKdfRecord(master, 'workspace-rotation-test');
    await deriveMasterKey('workspace-rotation-test', record.toJson());
    epoch0 = generateWorkspaceKey();
    epoch1 = generateWorkspaceKey();
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) async {
          if (options.path == '/auth/me/keys') {
            handler.reject(
              DioException(
                requestOptions: options,
                response: Response(requestOptions: options, statusCode: 404),
                type: DioExceptionType.badResponse,
              ),
            );
            return;
          }
          if (options.path == '/workspaces/$workspaceId/key') {
            handler.resolve(
              Response(
                requestOptions: options,
                data: {'wrappedKey': await wrapWorkspaceKey(master, epoch0)},
              ),
            );
            return;
          }
          if (options.path == '/workspaces/$workspaceId/keys') {
            handler.resolve(
              Response(
                requestOptions: options,
                data: {
                  'activeEpoch': 1,
                  'keys': [
                    {
                      'epoch': 0,
                      'wrappedKey': await wrapWorkspaceKey(master, epoch0),
                    },
                    {
                      'epoch': 1,
                      'wrappedKey': await wrapWorkspaceKey(master, epoch1),
                    },
                  ],
                },
              ),
            );
            return;
          }
          handler.reject(
            DioException(
              requestOptions: options,
              error: 'unexpected ${options.method} ${options.path}',
            ),
          );
        },
      ),
    );
    adoptWorkspaceKeyring(
      workspaceId,
      KeyringCrypto(
        WorkspaceKeyring(
          activeEpoch: 0,
          epochKeys: {0: epoch0},
          subtreeKeys: {'subtree-key': generateWorkspaceKey()},
          writeCapabilities: const {'subtree-key': 'write-token'},
          paddingBucket: 4096,
        ),
      ),
    );
  });

  tearDown(() async {
    await database.close();
    clearCryptoCustody();
    setMasterKeyStoreForTests(null, reset: true);
  });

  test('active rotation preserves custody and authors the marker', () async {
    final sync = SyncV2Service(
      database: database,
      dio: dio,
      clientId: '40000000-0000-4000-8000-000000000001',
      serverless: true,
    );
    await sync.setWorkspaceId(workspaceId);

    await adoptWorkspaceRotation(
      dio: dio,
      workspaceId: workspaceId,
      newEpoch: 1,
      reason: 'manual',
      syncService: sync,
    );

    final ring = sync.keyringCrypto!.keyring;
    expect(ring.activeEpoch, 1);
    expect(
      await ring.epochKeys[1]!.extractBytes(),
      await epoch1.extractBytes(),
    );
    expect(ring.paddingBucket, 4096);
    expect(ring.subtreeKeys, contains('subtree-key'));
    expect(ring.writeCapabilityFor('subtree-key'), 'write-token');
    final pending = await RelayOutboxRepository(database).pending();
    expect(pending.single.envelope.opType, 'workspace.key.rotate');
    expect(pending.single.envelope.payload, {
      'newEpoch': 1,
      'reason': 'manual',
    });
    final wire = await sync.keyringCrypto!.encryptEnvelope(
      pending.single.envelope,
    );
    expect(wire.keyEpoch, 1);
  });

  test('a non-active workspace never writes into the active log', () async {
    final sync = SyncV2Service(
      database: database,
      dio: dio,
      clientId: '40000000-0000-4000-8000-000000000001',
      serverless: true,
    );
    await sync.setWorkspaceId('10000000-0000-4000-8000-0000000000b2');

    await adoptWorkspaceRotation(
      dio: dio,
      workspaceId: workspaceId,
      newEpoch: 1,
      reason: 'member_removed',
      syncService: sync,
    );

    expect(sync.keyringCrypto, isNull);
    expect(await RelayOutboxRepository(database).pending(), isEmpty);
    expect(activeWorkspaceKeyring, isNull);
  });

  test('padding upgrades single-key custody into a live keyring', () async {
    await ensureWorkspaceKey(dio, workspaceId);

    final updated = setWorkspacePaddingBucket(workspaceId, 4096)!;

    expect(updated.activeEpoch, 0);
    expect(updated.keyring.paddingBucket, 4096);
    expect(updated.keyring.epochKeys[0], isNotNull);
  });

  test('padding updates preserve epoch and subtree custody', () async {
    noteActiveWorkspace(workspaceId);
    final updated = setWorkspacePaddingBucket(workspaceId, 1024)!;

    expect(updated.activeEpoch, 0);
    expect(updated.keyring.paddingBucket, 1024);
    expect(updated.keyring.subtreeKeys, contains('subtree-key'));
    expect(updated.keyring.writeCapabilityFor('subtree-key'), 'write-token');
    expect(activeWorkspaceKeyring?.paddingBucket, 1024);
    expect(
      () => setWorkspacePaddingBucket(workspaceId, 123),
      throwsArgumentError,
    );
  });

  test('workspace deletion drops every cached key', () async {
    installWorkspaceKeyForTests(workspaceId, epoch1);
    expect(activeWorkspaceKey, isNotNull);
    expect(activeWorkspaceKeyring, isNotNull);

    deleteWorkspaceCustody(workspaceId);

    expect(activeWorkspaceKey, isNull);
    expect(activeWorkspaceKeyring, isNull);
  });
}
