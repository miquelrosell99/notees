@Timeout(Duration(minutes: 4))
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:cryptography/cryptography.dart';
import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/crypto/crypto_custody.dart';
import 'package:notees/core/crypto/recipient_custody.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/asset_repository.dart';
import 'package:notees/data/repositories/recipient_repository.dart';
import 'package:notees/data/repositories/relay_client.dart';
import 'package:notees/data/repositories/workspace_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  final serverJs = File('../../apps/server/dist/server.js');
  final serverTs = File('../../apps/server/src/server.ts');
  final tsx = File('../../apps/server/node_modules/.bin/tsx');
  final available =
      (serverJs.existsSync() || (serverTs.existsSync() && tsx.existsSync())) &&
          Platform.isLinux;
  late _LiveServer server;
  final databases = <AppDatabase>[];

  setUpAll(() async {
    if (!available) return;
    HttpOverrides.global = _LiveHttpOverrides();
    setMasterKeyStoreForTests(null);
    final tempDir = Directory.systemTemp.createTempSync('notees_recipient_live');
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
      const MethodChannel('plugins.flutter.io/path_provider'),
      (call) async => tempDir.path,
    );
    server = _LiveServer(serverJs, serverTs, tsx);
    await server.start();
  });

  tearDownAll(() async {
    for (final database in databases) {
      await database.close();
    }
    if (available) await server.stop();
    HttpOverrides.global = null;
    setMasterKeyStoreForTests(null, reset: true);
  });

  test('two accounts invite, accept, rotate, sync, snapshot, and revoke',
      () async {
    final owner = await _account(server, 'owner@example.com', 'owner-password',
        first: true);
    final ownerMaster = await owner.activate();
    final ownerIdentity = await ensureAccountIdentity(
      ownerMaster,
      owner.dio,
      userId: owner.userId,
    );
    final bundle = await createWorkspaceRecipientBundle(
      ownerMaster,
      owner.dio,
      userId: owner.userId,
    );
    final workspace = await WorkspaceRepository(dio: owner.dio).createWorkspace(
      name: 'Recipient live',
      id: bundle.workspaceId,
      recipientWrap: bundle.recipientWrap.toJson(),
    );
    installWorkspaceKeyring(workspace.uuid, bundle.keyring);
    final workspaceId = workspace.uuid;

    final ownerInvites = RecipientRepository(dio: owner.dio);
    final awaiting = await ownerInvites.createInvitation(
      workspaceId,
      email: 'reader@example.com',
      role: 'editor',
    );
    expect(awaiting.status, 'awaiting-key');
    expect(awaiting.wraps, isEmpty);

    final reader = await _account(server, 'reader@example.com', 'reader-password');
    final readerMaster = await reader.activate();
    final readerIdentity = await ensureAccountIdentity(
      readerMaster,
      reader.dio,
      userId: reader.userId,
    );
    expect(readerIdentity.fingerprint, isNot(ownerIdentity.fingerprint));
    expect(
      await readerMaster.extractBytes(),
      isNot(await ownerMaster.extractBytes()),
    );

    await owner.activate();
    final ownerWraps = await wrapWorkspaceKeyringForUser(
      owner.dio,
      workspaceId,
      bundle.keyring,
      reader.userId,
    );
    final ready = await ownerInvites.handoffInvitation(
      workspaceId,
      awaiting.id,
      ownerWraps,
    );
    expect(ready.status, 'pending');

    await reader.activate();
    final incoming = await RecipientRepository(
      dio: reader.dio,
    ).incomingInvitations();
    expect(incoming.single.needsHandoff, isFalse);
    await acceptWorkspaceInvitation(readerMaster, reader.dio, incoming.single);
    final readerSync = await _syncHarness(
      reader,
      workspaceId,
      databases,
    );
    final epochZeroNode = '20000000-0000-4000-8000-000000000001';
    await readerSync.service.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: epochZeroNode,
        isEmbedded: false,
        contentAst: const [
          {'type': 'text', 'text': 'epoch zero'},
        ],
      ),
      affectedNodeIds: [epochZeroNode],
    );
    expect(await readerSync.service.flush(), isEmpty);

    await owner.activate();
    final epochOne = await rotateWorkspaceEpoch(
      currentMasterKey()!,
      owner.dio,
      workspaceId,
    );
    expect(epochOne.currentEpoch, 1);
    expect(epochOne.keys[0], isNotNull);

    await reader.activate();
    noteActiveWorkspace(workspaceId);
    await readerSync.provider.refresh();
    final epochOneNode = '20000000-0000-4000-8000-000000000002';
    await readerSync.service.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: epochOneNode,
        parentId: epochZeroNode,
        contentAst: const [
          {'type': 'text', 'text': 'epoch one'},
        ],
      ),
      affectedNodeIds: [epochOneNode, epochZeroNode],
    );
    expect(await readerSync.service.flush(), isEmpty);
    await readerSync.service.pull();
    expect(
      (await readerSync.service.cache.getByUuid(epochZeroNode))?.displayName,
      'epoch zero',
    );
    expect(
      (await readerSync.service.cache.getByUuid(epochOneNode))?.displayName,
      'epoch one',
    );

    final relay = RelayClient(dio: reader.dio);
    final log = await relay.catchUp(workspaceId: workspaceId);
    final epochs = log.envelopes.map((envelope) => envelope.keyEpoch ?? 0).toSet();
    expect(epochs, containsAll([0, 1]));

    final later = await _account(
      server,
      'later@example.com',
      'later-password',
    );
    final laterMaster = await later.activate();
    await ensureAccountIdentity(laterMaster, later.dio, userId: later.userId);
    await owner.activate();
    final laterWraps = await wrapWorkspaceKeyringForUser(
      owner.dio,
      workspaceId,
      epochOne,
      later.userId,
    );
    expect(laterWraps.map((wrap) => wrap.keyEpoch), [0, 1]);
    final laterInvitation = await ownerInvites.createInvitation(
      workspaceId,
      email: 'later@example.com',
      role: 'editor',
      wraps: laterWraps,
    );
    expect(laterInvitation.wraps, hasLength(2));

    await later.activate();
    await acceptWorkspaceInvitation(
      laterMaster,
      later.dio,
      laterInvitation,
    );
    final laterSync = await _syncHarness(later, workspaceId, databases);
    expect((await relay.latestSnapshot(workspaceId)).hasSnapshot, isFalse);
    await laterSync.service.pull();
    expect(
      (await laterSync.service.cache.getByUuid(epochZeroNode))?.displayName,
      'epoch zero',
    );
    expect(
      (await laterSync.service.cache.getByUuid(epochOneNode))?.displayName,
      'epoch one',
    );

    await reader.activate();
    noteActiveWorkspace(workspaceId);
    final snapshotSource = await _writeTemp(
      'snapshot-source.db',
      'epoch-one snapshot'.codeUnits,
    );
    final sealedSnapshotPath = await _writeTemp('sealed-snapshot.db', []);
    await readerSync.provider.refresh();
    await readerSync.provider.encryptSnapshot(
      snapshotSource.path,
      sealedSnapshotPath.path,
    );
    await relay.uploadSnapshotFile(
      workspaceId: workspaceId,
      path: sealedSnapshotPath.path,
      hlc: const Hlc(physical: 100, logical: 0),
      cursorSeq: log.nextAfterSeq ?? 0,
      sealed: true,
    );
    final snapshotMeta = await relay.latestSnapshot(workspaceId);
    expect(snapshotMeta.keyEpoch, 1);
    final sealedSnapshot = await relay.latestSnapshotData(workspaceId);
    expect(snapshotKeyEpoch(sealedSnapshot!), 1);
    final downloadedSnapshotPath = await _writeTemp(
      'downloaded-snapshot.db',
      sealedSnapshot,
    );
    final openedSnapshotPath = '${server.tempDir.path}/opened-snapshot.db';
    await readerSync.provider.decryptSnapshot(
      downloadedSnapshotPath.path,
      openedSnapshotPath,
    );
    expect(await File(openedSnapshotPath).readAsBytes(), isNotEmpty);

    final assetFile = await _writeTemp(
      'asset.txt',
      'epoch-one asset'.codeUnits,
    );
    final asset = await AssetRepository(dio: reader.dio).uploadFile(assetFile);
    expect(asset.keyEpoch, 1);
    expect(
      await AssetRepository(dio: reader.dio).downloadBytes(asset.assetId),
      'epoch-one asset'.codeUnits,
    );

    await owner.activate();
    final epochTwo = await rotateWorkspaceEpoch(
      currentMasterKey()!,
      owner.dio,
      workspaceId,
      removeUserIds: [reader.userId],
    );
    expect(epochTwo.currentEpoch, 2);

    await reader.activate();
    noteActiveWorkspace(workspaceId);
    final blockedNode = '20000000-0000-4000-8000-000000000003';
    await readerSync.service.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: blockedNode,
        contentAst: const [
          {'type': 'text', 'text': 'must not ship'},
        ],
      ),
      affectedNodeIds: [blockedNode],
    );
    expect(await readerSync.service.flush(), isNotEmpty);
    await expectLater(
      readerSync.provider.refresh(),
      throwsA(isA<WorkspaceHandoffRequiredError>()),
    );
    await expectLater(
      AssetRepository(dio: reader.dio).uploadFile(assetFile),
      throwsA(isA<WorkspaceHandoffRequiredError>()),
    );
    expect(
      (await readerSync.provider.decryptEnvelope(log.envelopes.last)).opType,
      isNotEmpty,
    );
  }, skip: !available);
}

class _LiveAccount {
  _LiveAccount(this.dio, this.userId, this.password, this.kdf);

  final Dio dio;
  final String userId;
  final String password;
  final Map<String, dynamic> kdf;

  Future<SecretKey> activate() => deriveMasterKey(password, kdf);
}

Future<_LiveAccount> _account(
  _LiveServer server,
  String email,
  String password, {
  bool first = false,
}) async {
  final dio = Dio(BaseOptions(baseUrl: '${server.url}/api'));
  final response = await dio.post<Map<String, dynamic>>(
    first ? '/setup' : '/auth/signup',
    data: {'email': email, 'password': password},
  );
  final body = response.data!;
  dio.options.headers['Authorization'] = 'Bearer ${body['token']}';
  return _LiveAccount(
    dio,
    body['user']['id'] as String,
    password,
    (body['kdf'] as Map).cast<String, dynamic>(),
  );
}

class _SyncHarness {
  _SyncHarness(this.service, this.provider);

  final SyncV2Service service;
  final RefreshingKeyringCryptoProvider provider;
}

Future<_SyncHarness> _syncHarness(
  _LiveAccount account,
  String workspaceId,
  List<AppDatabase> databases,
) async {
  final ffiDb = await databaseFactoryFfi.openDatabase(
    ':memory:',
    options: OpenDatabaseOptions(singleInstance: false),
  );
  final database = AppDatabase.fromDatabase(ffiDb);
  databases.add(database);
  await database.initializeSchema();
  final service = SyncV2Service(
    database: database,
    dio: account.dio,
    clientId: '40000000-0000-4000-8000-000000000001',
  );
  await service.setWorkspaceId(workspaceId);
  service.actorId = account.userId;
  account.dio.options.headers['X-Workspace-Id'] = workspaceId;
  noteActiveWorkspace(workspaceId);
  final keyring = await ensureWorkspaceKeyring(
    currentMasterKey()!,
    account.dio,
    workspaceId,
    refresh: true,
    userId: account.userId,
  );
  final provider = RefreshingKeyringCryptoProvider(
    keyring,
    () => ensureWorkspaceKeyring(
      currentMasterKey()!,
      account.dio,
      workspaceId,
      refresh: true,
      userId: account.userId,
    ),
  );
  service.cryptoProvider = provider;
  return _SyncHarness(service, provider);
}

Future<File> _writeTemp(String name, List<int> bytes) async {
  final file = File('${Directory.systemTemp.path}/$name');
  await file.writeAsBytes(bytes, flush: true);
  return file;
}

class _LiveServer {
  _LiveServer(this.serverJs, this.serverTs, this.tsx);

  final File serverJs;
  final File serverTs;
  final File tsx;
  late final int port;
  late final Directory tempDir;
  late final Process process;
  final output = <String>[];

  String get url => 'http://127.0.0.1:$port';

  Future<void> start() async {
    final socket = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    port = socket.port;
    await socket.close();
    tempDir = Directory.systemTemp.createTempSync('notees_recipient_server');
    final useTsx = serverTs.existsSync() && tsx.existsSync();
    process = await Process.start(
      useTsx ? tsx.absolute.path : 'node',
      [if (useTsx) serverTs.absolute.path else serverJs.absolute.path],
      environment: {
        ...Platform.environment,
        'NOTEES_DATA_DIR': tempDir.path,
        'NOTEES_PORT': '$port',
        'NOTEES_HOST': '127.0.0.1',
        'NOTEES_API_KEY': 'nk_${'k' * 32}',
        'NOTEES_SIGNUP_ENABLED': 'true',
        'NOTEES_LOG': 'false',
      },
    );
    process.stdout.transform(utf8.decoder).listen(output.add);
    process.stderr.transform(utf8.decoder).listen(output.add);
    final dio = Dio();
    Object? lastError;
    final deadline = DateTime.now().add(const Duration(seconds: 30));
    while (DateTime.now().isBefore(deadline)) {
      try {
        final response = await dio.get<void>('$url/healthz');
        if (response.statusCode == 200) return;
        lastError = response.statusCode;
      } catch (error) {
        lastError = error;
      }
      if (await Future.any([
        process.exitCode,
        Future.delayed(const Duration(milliseconds: 100)),
      ]) is int) {
        throw StateError('server exited early: ${output.join()}');
      }
    }
    throw StateError(
      'server did not become healthy at $url: $lastError; ${output.join()}',
    );
  }

  Future<void> stop() async {
    process.kill(ProcessSignal.sigterm);
    try {
      await process.exitCode.timeout(const Duration(seconds: 10));
    } on TimeoutException {
      process.kill(ProcessSignal.sigkill);
      await process.exitCode;
    }
    await tempDir.delete(recursive: true);
  }
}

class _LiveHttpOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) {
    final client = super.createHttpClient(context);
    client.connectionTimeout = const Duration(seconds: 30);
    return client;
  }
}
