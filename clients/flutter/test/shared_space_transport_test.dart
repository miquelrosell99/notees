import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/shared_space_asset_copier.dart';
import 'package:notees/data/repositories/shared_space_projection_repository.dart';
import 'package:notees/data/repositories/shared_space_repository.dart';
import 'package:notees/domain/models/relay/asset_crypto.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/keyring_crypto.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const sourceWorkspace = '10000000-0000-4000-8000-000000000001';
const targetWorkspace = '10000000-0000-4000-8000-000000000002';
const rootNode = '20000000-0000-4000-8000-000000000001';
const actor = '30000000-0000-4000-8000-000000000001';
const sharedSpace = '40000000-0000-4000-8000-000000000001';
const sourceAsset = '50000000-0000-4000-8000-000000000001';
const targetAsset = '50000000-0000-4000-8000-000000000002';

OperationEnvelope envelope() => OperationEnvelope(
  id: '60000000-0000-4000-8000-000000000001',
  workspaceId: sourceWorkspace,
  actorId: actor,
  deviceId: 'test-device',
  client: 'test',
  hlc: const Hlc(physical: 1, logical: 0),
  affectedNodeIds: [rootNode],
  opType: 'object.create',
  timestamp: '2026-12-21T12:00:00.000Z',
  payload: {
    'objectId': rootNode,
    'classIds': <String>[],
    'tagIds': <String>[],
    'contentAst': [
      {'type': 'text', 'text': 'Mirrored root'},
    ],
  },
);

Map<String, dynamic> recordJson() => {
  'id': sharedSpace,
  'sourceWorkspaceId': sourceWorkspace,
  'rootNodeId': rootNode,
  'sharedWorkspaceId': targetWorkspace,
  'ownerUserId': actor,
  'createdAt': 10,
  'revokedAt': null,
};

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  test('shared-space API carries lifecycle and leader requests', () async {
    final requests = <String>[];
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          requests.add('${options.method} ${options.path}');
          final data = switch (options.path) {
            '/shared-spaces' when options.method == 'GET' => {
              'sharedSpaces': [recordJson()],
            },
            '/shared-spaces' => {'sharedSpace': recordJson()},
            '/shared-spaces/$sharedSpace' => {
              'sharedSpace': {...recordJson(), 'revokedAt': 20},
            },
            _ => {
              'lease': {
                'leaderId': 'device-1',
                'acquiredAt': 30,
                'expiresAt': 60,
              },
            },
          };
          handler.resolve(Response(requestOptions: options, data: data));
        },
      ),
    );
    final repository = SharedSpaceRepository(dio: dio);
    expect((await repository.list(sourceWorkspace)).single.id, sharedSpace);
    expect(
      (await repository.create(
        sourceWorkspaceId: sourceWorkspace,
        rootNodeId: rootNode,
        sharedWorkspaceId: targetWorkspace,
      )).sharedWorkspaceId,
      targetWorkspace,
    );
    expect((await repository.revoke(sharedSpace)).revokedAt, 20);
    expect(
      (await repository.acquireLeader(sharedSpace, 'device-1')).expiresAt,
      60,
    );
    expect(
      (await repository.renewLeader(sharedSpace, 'device-1')).leaderId,
      'device-1',
    );
    expect(requests, [
      'GET /shared-spaces',
      'POST /shared-spaces',
      'DELETE /shared-spaces/$sharedSpace',
      'POST /shared-spaces/$sharedSpace/leader/acquire',
      'POST /shared-spaces/$sharedSpace/leader/renew',
    ]);
  });

  test(
    'opened catch-up decrypts and direct submission seals before apply',
    () async {
      final ffiDb = await databaseFactoryFfi.openDatabase(
        ':memory:',
        options: OpenDatabaseOptions(singleInstance: false),
      );
      final database = AppDatabase.fromDatabase(ffiDb);
      addTearDown(database.close);
      await database.initializeSchema();
      final key = importWorkspaceKey(
        b64uEncode(List.generate(32, (index) => 1)),
      );
      final wire = await encryptEnvelope(key, envelope());
      final batches = <Map<String, dynamic>>[];
      final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            if (options.path == '/relay/v2/catch-up') {
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {
                    'envelopes': [wire.toJson()],
                    'nextAfterSeq': 7,
                    'hasMore': false,
                    'restoreEpoch': 0,
                  },
                ),
              );
              return;
            }
            if (options.path == '/relay/v2/batch') {
              batches.add(Map<String, dynamic>.from(options.data as Map));
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {
                    'savedCount': 1,
                    'savedIds': [envelope().id],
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
      final sync = SyncV2Service(
        database: database,
        dio: dio,
        clientId: '70000000-0000-4000-8000-000000000001',
      );
      await sync.setWorkspaceId(sourceWorkspace);
      sync.workspaceKey = key;
      final page = await sync.catchUpOpenedForMirror(0);
      expect(page.nextCursor, 7);
      expect(page.envelopes.single.payload['contentAst'], [
        {'type': 'text', 'text': 'Mirrored root'},
      ]);
      expect(await sync.getCachedNode(rootNode), isNull);
      await sync.submitOpenedEnvelopeForMirror(envelope());
      expect(
        (await sync.getCachedNode(rootNode))?.displayName,
        'Mirrored root',
      );
      final sent = batches.single['envelopes'].single as Map<String, dynamic>;
      expect(sent['payload'], contains(r'$e'));
      expect(sent['payload'], isNot(contains('contentAst')));
    },
  );

  test(
    'asset copy re-encrypts source bytes for the target workspace',
    () async {
      final sourceKey = SecretKey(List.generate(32, (index) => 2));
      final targetKey = SecretKey(List.generate(32, (index) => 3));
      final plaintext = Uint8List.fromList(
        'private attachment bytes'.codeUnits,
      );
      final sourceSealed = await encryptAssetBytes(sourceKey, plaintext);
      Uint8List? uploadedBytes;
      String? uploadedIv;
      final headers = <String, String?>{};
      final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) async {
            if (options.path == '/assets/$sourceAsset/info') {
              headers['info'] = options.headers['X-Workspace-Id'] as String?;
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {
                    'assetId': sourceAsset,
                    'hash': 'a' * 64,
                    'originalName': 'private.txt',
                    'mimeType': 'text/plain',
                    'size': sourceSealed.blob.length,
                    'iv': b64uEncode(sourceSealed.iv),
                    'keyEpoch': 0,
                  },
                ),
              );
              return;
            }
            if (options.path == '/assets/$sourceAsset') {
              headers['download'] =
                  options.headers['X-Workspace-Id'] as String?;
              handler.resolve(
                Response(requestOptions: options, data: sourceSealed.blob),
              );
              return;
            }
            if (options.path == '/assets') {
              headers['upload'] = options.headers['X-Workspace-Id'] as String?;
              final form = options.data as FormData;
              final bytes = <int>[];
              await for (final chunk in form.files.single.value.finalize()) {
                bytes.addAll(chunk);
              }
              uploadedBytes = Uint8List.fromList(bytes);
              uploadedIv = form.fields
                  .singleWhere((field) => field.key == 'iv')
                  .value;
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {
                    'assetId': targetAsset,
                    'hash': (await Sha256().hash(uploadedBytes!)).toString(),
                    'originalName': 'private.txt',
                    'mimeType': 'text/plain',
                    'size': uploadedBytes!.length,
                    'iv': uploadedIv,
                    'keyEpoch': 0,
                  },
                ),
              );
              return;
            }
            handler.reject(
              DioException(
                requestOptions: options,
                error: 'unexpected request',
              ),
            );
          },
        ),
      );
      final copied = await SharedSpaceAssetCopier(dio: dio).copy(
        sourceWorkspaceId: sourceWorkspace,
        targetWorkspaceId: targetWorkspace,
        sourceAssetId: sourceAsset,
        info: const SharedSpaceAssetInfo(
          assetId: sourceAsset,
          hash: 'source-hash',
          mimeType: 'text/plain',
          size: 1,
          originalName: 'private.txt',
        ),
        sourceKeyring: WorkspaceKeyring(
          activeEpoch: 0,
          epochKeys: {0: sourceKey},
        ),
        targetKeyring: WorkspaceKeyring(
          activeEpoch: 0,
          epochKeys: {0: targetKey},
        ),
      );
      expect(copied.asset.assetId, targetAsset);
      expect(copied.uploaded, isTrue);
      expect(headers, {
        'info': sourceWorkspace,
        'download': sourceWorkspace,
        'upload': targetWorkspace,
      });
      expect(uploadedBytes, isNot(equals(sourceSealed.blob)));
      expect(
        await decryptAssetBytes(
          targetKey,
          Uint8List.fromList(b64uDecode(uploadedIv!)),
          uploadedBytes!,
        ),
        plaintext,
      );
    },
  );
}
