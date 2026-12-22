import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/repositories/share_repository.dart';
import 'package:notees/domain/services/confidential_share.dart';

void main() {
  test(
    'node links use the unified digest-only API and one-time mint URL',
    () async {
      final requests = <RequestOptions>[];
      final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            requests.add(options);
            handler.resolve(
              Response(
                requestOptions: options,
                data: switch ((options.method, options.path)) {
                  ('GET', '/sharing/shares') => {
                    'shares': [
                      {
                        'id': 'share-1',
                        'nodeId': 'node-1',
                        'workspaceId': 'workspace-1',
                        'createdAt': 1000,
                        'expiresAt': null,
                        'revokedAt': null,
                        'hasArtifact': true,
                        'sealedAt': 900,
                        'mode': 'snapshot',
                        'accessCount': 2,
                      },
                    ],
                  },
                  ('POST', '/shares') => {
                    'share': {
                      'id': 'share-2',
                      'nodeId': 'node-1',
                      'workspaceId': 'workspace-1',
                      'createdAt': 1100,
                      'expiresAt': 2000,
                      'revokedAt': null,
                      'token': 'opaque-token',
                      'urlPath': '/s/opaque-token',
                    },
                  },
                  _ => throw StateError(
                    'Unexpected ${options.method} ${options.path}',
                  ),
                },
              ),
            );
          },
        ),
      );
      final repository = ShareRepository(dio: dio);

      final existing = await repository.fetchNodeShares('node-1');
      final minted = await repository.createSealedSnapshot(
        nodeId: 'node-1',
        artifact: 'sealed-artifact',
        sourceRevision: 42,
        sealedAt: 1001,
        expiresAt: 2000,
        maxAccesses: 3,
      );

      expect(requests[0].queryParameters, {'kind': 'link', 'nodeId': 'node-1'});
      expect(existing.single.id, 'share-1');
      expect(existing.single.hasArtifact, isTrue);
      expect(existing.single.accessCount, 2);
      expect(requests[1].data, {
        'nodeId': 'node-1',
        'artifact': 'sealed-artifact',
        'sourceRevision': 42,
        'sealedAt': 1001,
        'expiresAt': 2000,
        'maxAccesses': 3,
      });
      expect(
        repository.fullShareUrl(minted, 'fragment-key'),
        'https://notees.example.com/s/opaque-token#fragment-key',
      );
    },
  );

  test(
    'confidential API carries ciphertext only and opens recipient artifacts',
    () async {
      final requests = <RequestOptions>[];
      final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            requests.add(options);
            handler.resolve(
              Response(
                requestOptions: options,
                data: switch ((options.method, options.path)) {
                  ('POST', '/confidential-shares') => {
                    'share': {
                      'id': 'sealed-1',
                      'nodeId': 'node-1',
                      'createdAt': 1100,
                    },
                  },
                  ('GET', '/confidential-shares/inbox') => {
                    'shares': [
                      {
                        'id': 'sealed-1',
                        'nodeId': 'node-1',
                        'workspaceId': 'workspace-1',
                        'displayName': 'Private page',
                        'grantedByEmail': 'owner@example.com',
                        'createdAt': 1100,
                        'accessCount': 1,
                        'maxAccesses': 3,
                      },
                    ],
                  },
                  ('GET', '/confidential-shares/sealed-1/artifact') => {
                    'artifact': 'ciphertext-only',
                    'salt': 'salt-record',
                    'kdf': {'algorithm': 'scrypt', 'N': 131072, 'r': 8, 'p': 1},
                  },
                  _ => throw StateError(
                    'Unexpected ${options.method} ${options.path}',
                  ),
                },
              ),
            );
          },
        ),
      );
      final repository = ShareRepository(dio: dio);

      final id = await repository.createConfidentialShare(
        nodeId: 'node-1',
        recipientEmail: 'reader@example.com',
        displayName: 'Private page',
        artifact: 'ciphertext-only',
        salt: 'salt-record',
        kdf: confidentialKdf,
        sourceRevision: 42,
        sealedAt: 1001,
        expiresAt: 2000,
        maxAccesses: 3,
      );
      final inbox = await repository.fetchConfidentialInbox();
      final artifact = await repository.fetchConfidentialArtifact(id);

      expect(id, 'sealed-1');
      expect(inbox.single.displayName, 'Private page');
      expect(inbox.single.accessCount, 1);
      expect(artifact.artifact, 'ciphertext-only');
      expect(artifact.kdf.n, 131072);
      final mint = requests.first.data as Map<String, dynamic>;
      expect(mint['recipientEmail'], 'reader@example.com');
      expect(mint['artifact'], 'ciphertext-only');
      expect(mint.containsKey('password'), isFalse);
      expect(mint.toString(), isNot(contains('correct horse')));
      expect(requests[1].path, '/confidential-shares/inbox');
      expect(requests[2].path, '/confidential-shares/sealed-1/artifact');
    },
  );

  test('revocation addresses the unified share id', () async {
    String? path;
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          path = options.path;
          handler.resolve(Response(requestOptions: options));
        },
      ),
    );

    await ShareRepository(dio: dio).revokeShare('share-1');

    expect(path, '/sharing/shares/share-1');
  });

  test(
    'unified hub reads all kinds, the aggregated inbox, audit, and purge',
    () async {
      final paths = <String>[];
      final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            paths.add(options.path);
            handler.resolve(
              Response(
                requestOptions: options,
                data: switch ((options.method, options.path)) {
                  ('GET', '/sharing/shares') => {
                    'shares': [
                      {
                        'id': 'link-1',
                        'kind': 'link',
                        'nodeId': 'node-1',
                        'workspaceId': 'workspace-1',
                        'capability': 'read',
                        'createdAt': 1000,
                        'hasArtifact': true,
                        'sealedAt': 900,
                        'sourceRevision': 42,
                        'accessCount': 2,
                        'maxAccesses': 5,
                        'mode': 'snapshot',
                      },
                      {
                        'id': 'grant-1',
                        'kind': 'grant',
                        'nodeId': 'node-2',
                        'workspaceId': 'workspace-1',
                        'capability': 'edit',
                        'subjectEmail': 'editor@example.com',
                        'createdAt': 1001,
                        'revokedAt': 1002,
                      },
                      {
                        'id': 'sealed-1',
                        'kind': 'sealed',
                        'nodeId': 'node-3',
                        'workspaceId': 'workspace-1',
                        'capability': 'read',
                        'displayName': 'Private page',
                        'createdAt': 1003,
                      },
                    ],
                  },
                  ('GET', '/sharing/inbox') => {
                    'grants': [
                      {
                        'id': 'incoming-1',
                        'nodeId': 'node-4',
                        'workspaceId': 'workspace-2',
                        'role': 'edit',
                        'createdBy': 'owner-1',
                        'createdAt': 1004,
                        'grantedByEmail': 'owner@example.com',
                        'workspaceRole': 'member',
                      },
                    ],
                    'confidential': [
                      {
                        'id': 'confidential-1',
                        'nodeId': 'node-5',
                        'workspaceId': 'workspace-2',
                        'displayName': 'Incoming private',
                        'createdAt': 1005,
                      },
                    ],
                  },
                  ('GET', '/sharing/audit') => {
                    'events': [
                      {
                        'id': 'event-1',
                        'shareId': 'link-1',
                        'kind': 'link',
                        'event': 'view',
                        'actorId': null,
                        'at': 1006,
                        'outcome': 'ok',
                      },
                    ],
                  },
                  _ => <String, dynamic>{},
                },
              ),
            );
          },
        ),
      );
      final repository = ShareRepository(dio: dio);

      final shares = await repository.fetchUnifiedShares();
      final inbox = await repository.fetchUnifiedInbox();
      final audit = await repository.fetchShareAudit();
      await repository.purgeShareArtifact('link-1');

      expect(shares.map((share) => share.kind), ['link', 'grant', 'sealed']);
      expect(shares.first.sourceRevision, 42);
      expect(shares.first.accessCount, 2);
      expect(shares[1].active, isFalse);
      expect(inbox.grants.single.role, 'edit');
      expect(inbox.grants.single.workspaceRole, 'member');
      expect(inbox.confidential.single.displayName, 'Incoming private');
      expect(audit.single.outcome, 'ok');
      expect(paths, contains('/sharing/shares/link-1/artifact'));
    },
  );
}
