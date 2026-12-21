import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/crypto/crypto_custody.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/keyring_crypto.dart';
import 'package:notees/domain/services/live_share_publisher.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

import 'test_wire.dart';

const _workspaceId = '10000000-0000-4000-8000-000000000001';
const _rootId = '10000000-0000-4000-8000-000000000010';
const _childId = '10000000-0000-4000-8000-000000000011';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late SyncV2Service sync;
  late List<Map<String, dynamic>> mints;
  late Map<String, dynamic>? subtreeRow;
  late String? accountPublic;
  late int subtreePuts;
  late int accountPuts;
  late List<String> unexpected;

  setUp(() async {
    resetInMemoryCustodyForTests();
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    mints = [];
    subtreeRow = null;
    accountPublic = null;
    subtreePuts = 0;
    accountPuts = 0;
    unexpected = [];
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          Map<String, dynamic>? data;
          if (options.path == '/auth/me/keys' && options.method == 'GET') {
            data = null;
          } else if (options.path == '/auth/me/keys' &&
              options.method == 'PUT') {
            accountPuts++;
            accountPublic = (options.data as Map)['publicKey'] as String;
            data = <String, dynamic>{};
          } else if (options.path == '/workspaces/$_workspaceId/subtree-keys') {
            data = {
              'keys': [?subtreeRow],
            };
          } else if (options.path == '/workspaces/$_workspaceId/members') {
            data = {
              'members': [
                {
                  'userId': 'user-1',
                  'email': 'owner@example.com',
                  'keyPublic': accountPublic,
                },
              ],
            };
          } else if (options.method == 'PUT' &&
              options.path.startsWith(
                '/workspaces/$_workspaceId/subtree-keys/',
              )) {
            subtreePuts++;
            final body = options.data as Map<String, dynamic>;
            final wraps = body['wraps'] as List;
            subtreeRow = {
              'keyId': options.path.split('/').last,
              'rootNodeId': body['rootNodeId'],
              'wrappedKey': (wraps.first as Map)['wrappedKey'],
              'canWrite': true,
            };
            data = {'ok': true, 'keyId': options.path.split('/').last};
          } else if (options.path == '/shares' && options.method == 'POST') {
            final body = Map<String, dynamic>.from(options.data as Map);
            mints.add(body);
            final id = 'live-${mints.length}';
            data = {
              'share': {
                'id': id,
                'nodeId': body['nodeId'],
                'workspaceId': _workspaceId,
                'createdAt': 1000 + mints.length,
                'token': 'opaque-$id',
                'urlPath': '/s/$id',
                'mode': 'live',
                'keyId': body['keyId'],
              },
            };
          } else {
            unexpected.add('${options.method} ${options.path}');
            data = <String, dynamic>{};
          }
          handler.resolve(Response(requestOptions: options, data: data));
        },
      ),
    );
    sync = SyncV2Service(
      database: database,
      dio: dio,
      clientId: '40000000-0000-4000-8000-000000000001',
      serverless: true,
    );
    await sync.setWorkspaceId(_workspaceId);
    final record = await createKdfRecord(testWireKey, 'audit-password');
    await deriveMasterKey('audit-password', record.toJson());
    installWorkspaceKeyForTests(_workspaceId, testWireKey);
    sync.keyringCrypto = KeyringCrypto(activeWorkspaceKeyring!);
    await LocalWorkspaceSeed(sync).ensureLocalWorkspace();
    await sync.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: _rootId,
        isEmbedded: false,
        name: 'Live page',
        classIds: const [],
      ),
      affectedNodeIds: const [_rootId],
    );
    await sync.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: _childId,
        parentId: _rootId,
        contentAst: AstBuilder.parseInline('**Live** body'),
        classIds: const [],
      ),
      affectedNodeIds: const [_rootId, _childId],
    );
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
    resetInMemoryCustodyForTests();
  });

  test(
    'publishes a decryptable live bundle and reuses its subtree key',
    () async {
      final repository = NodeRepository(dio: sync.dio, syncService: sync);
      final first = await publishLiveShare(
        sync: sync,
        repository: repository,
        nodeUuid: _rootId,
        expiresAt: 2000,
        maxAccesses: 3,
      );
      expect(first.share.mode, 'live');
      expect(first.url, startsWith('https://notees.example.com/s/live-1#'));
      expect(mints.single['mode'], 'live');
      expect(mints.single['expiresAt'], 2000);
      expect(mints.single['maxAccesses'], 3);
      expect(mints.single['artifact'], isNot(contains('Live body')));
      expect(subtreePuts, 1);
      expect(accountPuts, 1);

      final keyId = first.share.keyId!;
      final key = SecretKey(b64uDecode(Uri.parse(first.url).fragment));
      final opened = await decryptBytes(
        key,
        Uint8List.fromList(b64uDecode(mints.single['artifact'] as String)),
      );
      final bundle = jsonDecode(utf8.decode(opened)) as Map<String, dynamic>;
      expect(bundle['v'], 1);
      expect(bundle['rootNodeId'], _rootId);
      expect(bundle['html'], contains('Live page'));
      expect(bundle['nodes'], hasLength(2));
      final child = bundle['nodes'][1] as Map<String, dynamic>;
      expect(
        jsonEncode(child['contentAst']),
        contains('"text":"Live","marks":["bold"]'),
      );
      expect(jsonEncode(child['contentAst']), contains('"text":" body"'));
      expect(sync.keyringCrypto!.keyring.subtreeKeys[keyId], isNotNull);
      expect(sync.keyringCrypto!.keyring.writeCapabilities[keyId], isNotEmpty);

      final second = await publishLiveShare(
        sync: sync,
        repository: repository,
        nodeUuid: _rootId,
      );
      expect(second.share.keyId, keyId);
      expect(subtreePuts, 1);
      expect(accountPuts, 1);
      expect(mints, hasLength(2));
      expect(unexpected, isEmpty);

      final operations = await (await database.database).query(
        'relay_operations',
        where: 'op_type = ?',
        whereArgs: ['workspace.capability.set'],
      );
      expect(operations, hasLength(2));
    },
  );
}
