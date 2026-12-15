import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/crypto/crypto_custody.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/asset_repository.dart';
import 'package:notees/domain/services/local_asset_store.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  const workspaceId = '10000000-0000-4000-8000-000000000001';
  const objectId = '20000000-0000-4000-8000-000000000001';
  const assetId = '20000000-0000-4000-8000-0000000000b1';
  const hash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  late AppDatabase database;
  late SyncV2Service sync;
  late Directory tempDir;
  late Map<String, dynamic> multipartFields;

  Dio fakeCas() {
    final dio = Dio();
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          if (options.path == '/assets' && options.method == 'POST') {
            final form = options.data as FormData;
            multipartFields = {
              for (final field in form.fields) field.key: field.value,
            };
            handler.resolve(Response(
              requestOptions: options,
              statusCode: 201,
              data: {
                'assetId': assetId,
                'hash': hash,
                'mimeType': 'image/png',
                'size': 9,
                'originalName': 'photo.png',
                'refs': <String>[],
              },
            ));
            return;
          }
          handler.reject(DioException(
            requestOptions: options,
            error: 'unexpected ${options.path}',
          ));
        },
      ),
    );
    return dio;
  }

  setUp(() async {
    clearCryptoCustody();
    tempDir = await Directory.systemTemp.createTemp('notees_asset_attach');
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    sync = SyncV2Service(
      database: database,
      dio: fakeCas(),
      clientId: '40000000-0000-4000-8000-000000000001',
      serverless: true,
    );
    await sync.setWorkspaceId(workspaceId);
    installWorkspaceKeyForTests(
      workspaceId,
      SecretKey(Uint8List.fromList(List.filled(32, 0x42))),
    );
  });

  tearDown(() async {
    clearCryptoCustody();
    await database.close();
    AppDatabase.reset();
    await tempDir.delete(recursive: true);
  });

  test('forward upload seals CAS without objectId and outboxes asset.attach',
      () async {
    final file = File('${tempDir.path}/photo.png')
      ..writeAsBytesSync(List<int>.generate(9, (index) => index));

    final uploaded = await AssetRepository(
      dio: sync.dio,
      syncService: sync,
    ).uploadFile(file, existingNodeUuid: objectId);

    expect(uploaded.assetId, assetId);
    expect(multipartFields.containsKey('objectId'), isFalse);
    expect(multipartFields['encrypted'], '1');
    expect(multipartFields['keyEpoch'], '0');
    expect(multipartFields['iv'], isNotNull);

    final db = await database.database;
    final operations = await db.query('relay_operations');
    expect(operations.single['op_type'], 'asset.attach');
    expect(jsonDecode(operations.single['payload'] as String), {
      'objectId': objectId,
      'assetId': assetId,
      'hash': hash,
      'mimeType': 'image/png',
      'size': 9,
      'originalName': 'photo.png',
    });
    expect(
      jsonDecode(operations.single['affected_node_ids'] as String),
      [objectId, assetId],
    );
    expect(await sync.pendingOutboxCount(), 1);
  });

  test('local recovery seals CAS and attaches through the durable outbox',
      () async {
    final store = LocalAssetStore(baseDirectory: tempDir);
    final bytes = Uint8List.fromList(List<int>.generate(9, (index) => index));
    final assetHash = await store.putBytes(bytes);
    await store.saveMetadata(
      LocalAssetInfo(
        nodeId: objectId,
        assetHash: assetHash,
        mimeType: 'image/png',
        sizeBytes: bytes.length,
        originalName: 'photo.png',
      ),
    );

    final errors = await LocalAssetService(
      sync,
      store: store,
    ).uploadPendingAssets(sync.dio);

    expect(errors, isEmpty);
    expect(multipartFields.containsKey('objectId'), isFalse);
    expect(multipartFields['encrypted'], '1');
    final db = await database.database;
    final operations = await db.query('relay_operations');
    expect(operations.single['op_type'], 'asset.attach');
    expect(jsonDecode(operations.single['payload'] as String), {
      'objectId': objectId,
      'assetId': assetId,
      'hash': hash,
      'mimeType': 'image/png',
      'size': 9,
      'originalName': 'photo.png',
    });
    expect(
      jsonDecode(operations.single['affected_node_ids'] as String),
      [objectId, assetId],
    );
    expect(await sync.pendingOutboxCount(), 1);
  });
}
