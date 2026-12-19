import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/repositories/share_repository.dart';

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
}
