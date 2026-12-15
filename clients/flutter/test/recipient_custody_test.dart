import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/crypto/recipient_custody.dart';
import 'package:notees/data/repositories/recipient_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/models/relay/recipient_crypto.dart' as crypto;

void main() {
  const userId = '30000000-0000-4000-8000-000000000001';
  const workspaceId = '10000000-0000-4000-8000-000000000001';

  setUp(clearRecipientCustody);
  tearDown(clearRecipientCustody);

  test('account identity publishes lazily once and reads back under the master',
      () async {
    final master = generateMasterKey();
    Map<String, dynamic>? published;
    var getCount = 0;
    final dio = Dio();
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          if (options.path == '/auth/keys') {
            if (options.method == 'GET') {
              getCount++;
              if (published == null) {
                handler.reject(DioException(
                  requestOptions: options,
                  response: Response(
                    requestOptions: options,
                    statusCode: 404,
                  ),
                  type: DioExceptionType.badResponse,
                ));
              } else {
                handler.resolve(Response(
                  requestOptions: options,
                  data: published,
                ));
              }
            } else {
              published = Map<String, dynamic>.from(
                options.data as Map<String, dynamic>,
              );
              handler.resolve(Response(
                requestOptions: options,
                statusCode: 201,
                data: published,
              ));
            }
            return;
          }
          handler.reject(DioException(
            requestOptions: options,
            error: 'unexpected ${options.path}',
          ));
        },
      ),
    );

    final created = await ensureAccountIdentity(master, dio, userId: userId);
    final read = await ensureAccountIdentity(master, dio, userId: userId);

    expect(identical(created, read), isTrue);
    expect(getCount, 1);
    expect(published, isNotNull);
    expect(
      created.fingerprint,
      await crypto.accountAgreementPublicKeyFingerprint(created.publicJwk),
    );
    final reopened = await crypto.unwrapAccountAgreementPrivateKey(
      master,
      published!['wrappedPrivateJwk'] as String,
    );
    expect(reopened.jwk.toJson(), created.privateKey.jwk.toJson());
  });

  test('caller wraps open by epoch and merge the legacy singleton as epoch zero',
      () async {
    final master = generateMasterKey();
    final pair = crypto.generateAccountAgreementKeyPair();
    final publicJwk = crypto.exportAccountAgreementPublicKey(pair.publicKey);
    final fingerprint =
        await crypto.accountAgreementPublicKeyFingerprint(publicJwk);
    final legacyKey = generateWorkspaceKey();
    final currentKey = generateWorkspaceKey();
    var wrappedPrivate = 'unused';
    final wrap = await crypto.wrapWorkspaceKeyForRecipient(
      pair.publicKey,
      currentKey,
      const crypto.RecipientKeyContext(
        workspaceId: workspaceId,
        recipientId: userId,
        keyEpoch: 1,
      ),
    );
    final dio = Dio();
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          if (options.path == '/auth/keys') {
            handler.resolve(Response(
              requestOptions: options,
              data: {
                'publicJwk': publicJwk.toJson(),
                'wrappedPrivateJwk': wrappedPrivate,
                'fingerprint': fingerprint,
              },
            ));
            return;
          }
          if (options.path == '/workspaces/$workspaceId/keys') {
            handler.resolve(Response(
              requestOptions: options,
              data: {
                'workspaceId': workspaceId,
                'currentEpoch': 1,
                'wraps': [wrap.toJson()],
                'legacyWrappedKey': {
                  'keyEpoch': 0,
                  'wrappedKey': 'unused',
                },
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
    Future<WorkspaceKeyring> resolve() => ensureWorkspaceKeyring(
          master,
          dio,
          workspaceId,
          userId: userId,
        );
    Future<WorkspaceKeyring> resolveWithLegacy() async {
      final wrapped = await wrapWorkspaceKey(master, legacyKey);
      dio.interceptors.clear();
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            if (options.path == '/auth/keys') {
              handler.resolve(Response(
                requestOptions: options,
                data: {
                  'publicJwk': publicJwk.toJson(),
                  'wrappedPrivateJwk': wrappedPrivate,
                  'fingerprint': fingerprint,
                },
              ));
              return;
            }
            if (options.path == '/workspaces/$workspaceId/keys') {
              handler.resolve(Response(
                requestOptions: options,
                data: {
                  'workspaceId': workspaceId,
                  'currentEpoch': 1,
                  'wraps': [wrap.toJson()],
                  'legacyWrappedKey': {
                    'keyEpoch': 0,
                    'wrappedKey': wrapped,
                  },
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
      wrappedPrivate = await crypto.wrapAccountAgreementPrivateKey(
        master,
        pair.privateKey,
      );
      return resolve();
    }

    final keyring = await resolveWithLegacy();
    expect(keyring.currentEpoch, 1);
    expect(await keyring.keys[0]!.extractBytes(), await legacyKey.extractBytes());
    expect(await keyring.keys[1]!.extractBytes(), await currentKey.extractBytes());
  });

  test('invitation wrapping covers every keyring epoch and requires the current key',
      () async {
    final pair = crypto.generateAccountAgreementKeyPair();
    final publicJwk = crypto.exportAccountAgreementPublicKey(pair.publicKey);
    final fingerprint =
        await crypto.accountAgreementPublicKeyFingerprint(publicJwk);
    final oldKey = generateWorkspaceKey();
    final currentKey = generateWorkspaceKey();
    final keyring = WorkspaceKeyring(
      keys: {0: oldKey, 1: currentKey},
      currentEpoch: 1,
    );
    final dio = Dio();
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          if (options.path == '/users/$userId/key') {
            handler.resolve(Response(
              requestOptions: options,
              data: {
                'userId': userId,
                'publicJwk': publicJwk.toJson(),
                'fingerprint': fingerprint,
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

    final wraps = await wrapWorkspaceKeyringForUser(
      dio,
      workspaceId,
      keyring,
      userId,
    );
    expect(wraps.map((wrap) => wrap.keyEpoch), [0, 1]);
    for (final wrap in wraps) {
      final opened = await crypto.openWorkspaceKeyForRecipient(
        pair.privateKey,
        wrap,
        crypto.RecipientKeyContext(
          workspaceId: workspaceId,
          recipientId: userId,
          keyEpoch: wrap.keyEpoch,
        ),
      );
      expect(
        await opened.extractBytes(),
        await keyring.keys[wrap.keyEpoch]!.extractBytes(),
      );
    }
    await expectLater(
      wrapWorkspaceKeyringForUser(
        dio,
        workspaceId,
        WorkspaceKeyring(keys: {0: oldKey}, currentEpoch: 1),
        userId,
      ),
      throwsA(isA<WorkspaceRecipientKeyError>()),
    );
  });

  test('accept validates the handoff before posting and pending stays closed',
      () async {
    final master = generateMasterKey();
    final pair = crypto.generateAccountAgreementKeyPair();
    final publicJwk = crypto.exportAccountAgreementPublicKey(pair.publicKey);
    final fingerprint =
        await crypto.accountAgreementPublicKeyFingerprint(publicJwk);
    final workspaceKey = generateWorkspaceKey();
    final wrap = await crypto.wrapWorkspaceKeyForRecipient(
      pair.publicKey,
      workspaceKey,
      const crypto.RecipientKeyContext(
        workspaceId: workspaceId,
        recipientId: userId,
        keyEpoch: 0,
      ),
    );
    final invitation = WorkspaceInvitation(
      id: 'invite-1',
      workspaceId: workspaceId,
      email: 'reader@example.com',
      recipientUserId: userId,
      role: 'editor',
      status: 'pending',
      createdBy: 'owner-id',
      createdAt: 0,
      updatedAt: 0,
      wraps: [wrap],
    );
    var acceptCalls = 0;
    var wrappedPrivate = 'unused';
    final dio = Dio();
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          if (options.path == '/auth/me') {
            handler.resolve(Response(
              requestOptions: options,
              data: const {'id': userId},
            ));
            return;
          }
          if (options.path == '/auth/keys') {
            handler.resolve(Response(
              requestOptions: options,
              data: {
                'publicJwk': publicJwk.toJson(),
                'wrappedPrivateJwk': wrappedPrivate,
                'fingerprint': fingerprint,
              },
            ));
            return;
          }
          if (options.path == '/invitations/invite-1/accept') {
            acceptCalls++;
            handler.resolve(Response(
              requestOptions: options,
              data: {'invitation': _invitationJson(invitation)},
            ));
            return;
          }
          if (options.path == '/workspaces/$workspaceId/keys') {
            handler.resolve(Response(
              requestOptions: options,
              data: {
                'workspaceId': workspaceId,
                'currentEpoch': 0,
                'wraps': [wrap.toJson()],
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
    Future<void> installPrivate() async {
      wrappedPrivate = await crypto.wrapAccountAgreementPrivateKey(
        master,
        pair.privateKey,
      );
    }

    await installPrivate();
    await acceptWorkspaceInvitation(master, dio, invitation);
    expect(acceptCalls, 1);
    expect(
      await cachedWorkspaceKeyring(workspaceId)!
          .keys[0]!
          .extractBytes(),
      await workspaceKey.extractBytes(),
    );

    final pending = WorkspaceInvitation(
      id: 'invite-pending',
      workspaceId: workspaceId,
      email: 'reader@example.com',
      recipientUserId: userId,
      role: 'editor',
      status: 'awaiting-key',
      createdBy: 'owner-id',
      createdAt: 0,
      updatedAt: 0,
    );
    await expectLater(
      acceptWorkspaceInvitation(master, dio, pending),
      throwsA(isA<WorkspaceHandoffRequiredError>()),
    );
    expect(acceptCalls, 1);
  });

  test('a removed member cannot refresh for new writes but can read history',
      () async {
    final master = generateMasterKey();
    final pair = crypto.generateAccountAgreementKeyPair();
    final publicJwk = crypto.exportAccountAgreementPublicKey(pair.publicKey);
    final fingerprint =
        await crypto.accountAgreementPublicKeyFingerprint(publicJwk);
    final workspaceKey = generateWorkspaceKey();
    final wrap = await crypto.wrapWorkspaceKeyForRecipient(
      pair.publicKey,
      workspaceKey,
      const crypto.RecipientKeyContext(
        workspaceId: workspaceId,
        recipientId: userId,
        keyEpoch: 0,
      ),
    );
    var removed = false;
    var wrappedPrivate = 'unused';
    final dio = Dio();
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          if (options.path == '/auth/keys') {
            handler.resolve(Response(
              requestOptions: options,
              data: {
                'publicJwk': publicJwk.toJson(),
                'wrappedPrivateJwk': wrappedPrivate,
                'fingerprint': fingerprint,
              },
            ));
            return;
          }
          if (options.path == '/workspaces/$workspaceId/keys' ||
              options.path == '/workspaces/$workspaceId/key') {
            if (removed) {
              handler.reject(DioException(
                requestOptions: options,
                response: Response(
                  requestOptions: options,
                  statusCode: 404,
                ),
                type: DioExceptionType.badResponse,
              ));
            } else if (options.path.endsWith('/keys')) {
              handler.resolve(Response(
                requestOptions: options,
                data: {
                  'workspaceId': workspaceId,
                  'currentEpoch': 0,
                  'wraps': [wrap.toJson()],
                },
              ));
            }
            return;
          }
          handler.reject(DioException(
            requestOptions: options,
            error: 'unexpected ${options.path}',
          ));
        },
      ),
    );
    wrappedPrivate = await crypto.wrapAccountAgreementPrivateKey(
      master,
      pair.privateKey,
    );
    final initial = await ensureWorkspaceKeyring(
      master,
      dio,
      workspaceId,
      userId: userId,
    );
    removed = true;
    await expectLater(
      ensureWorkspaceKeyring(
        master,
        dio,
        workspaceId,
        refresh: true,
        userId: userId,
      ),
      throwsA(isA<WorkspaceHandoffRequiredError>()),
    );

    final provider = RefreshingKeyringCryptoProvider(
      initial,
      () => ensureWorkspaceKeyring(
        master,
        dio,
        workspaceId,
        refresh: true,
        userId: userId,
      ),
    );
    final plain = OperationEnvelope(
      id: '10000000-0000-4000-8000-0000000000a1',
      workspaceId: workspaceId,
      actorId: userId,
      deviceId: 'recipient-test',
      hlc: const Hlc(physical: 1, logical: 0),
      affectedNodeIds: const [],
      opType: 'object.create',
      payload: const {
        'objectId': '10000000-0000-4000-8000-0000000000a2',
        'classIds': <String>[],
      },
      timestamp: '2026-12-14T00:00:00.000Z',
    );
    final sealed = await encryptEnvelope(workspaceKey, plain);
    await expectLater(provider.refresh(), throwsA(isA<WorkspaceHandoffRequiredError>()));
    expect((await provider.decryptEnvelope(sealed)).payload, plain.payload);
  });
}

Map<String, dynamic> _invitationJson(WorkspaceInvitation invitation) => {
      'id': invitation.id,
      'workspaceId': invitation.workspaceId,
      'email': invitation.email,
      'recipientUserId': invitation.recipientUserId,
      'role': invitation.role,
      'status': invitation.status,
      'createdBy': invitation.createdBy,
      'createdAt': invitation.createdAt,
      'updatedAt': invitation.updatedAt,
      'wraps': [for (final wrap in invitation.wraps) wrap.toJson()],
    };
