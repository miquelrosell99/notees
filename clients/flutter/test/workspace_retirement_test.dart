import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/services/workspace_rotation.dart';

void main() {
  const workspaceId = '10000000-0000-4000-8000-0000000000a1';

  Dio fakeApi({
    required bool hasSnapshot,
    required int snapshotEpoch,
    required int activeEpoch,
    List<RequestOptions>? requests,
  }) {
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          requests?.add(options);
          if (options.path == '/relay/v2/snapshot') {
            handler.resolve(
              Response(
                requestOptions: options,
                data: {
                  'snapshotId': hasSnapshot ? 'checkpoint-1' : null,
                  'hasSnapshot': hasSnapshot,
                  'restoreEpoch': 0,
                  'upToSeq': hasSnapshot ? 42 : null,
                  'keyEpoch': snapshotEpoch,
                  'sealed': true,
                  'storeSchemaVersion': 1,
                },
              ),
            );
            return;
          }
          if (options.path == '/workspaces/$workspaceId/members') {
            handler.resolve(
              Response(
                requestOptions: options,
                data: {'activeEpoch': activeEpoch, 'members': const []},
              ),
            );
            return;
          }
          if (options.path == '/admin/prune') {
            handler.resolve(
              Response(
                requestOptions: options,
                data: {
                  'workspaceId': workspaceId,
                  'watermarkSeq': 42,
                  'snapshotId': 'checkpoint-1',
                  'retentionDays': 0,
                  'prunedCount': 4,
                  'keptCount': 0,
                  'vacuumed': true,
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
    return dio;
  }

  test('active-epoch checkpoint allows zero-retention pruning', () async {
    final requests = <RequestOptions>[];
    final result = await retireWorkspaceOldKeys(
      dio: fakeApi(
        hasSnapshot: true,
        snapshotEpoch: 1,
        activeEpoch: 1,
        requests: requests,
      ),
      workspaceId: workspaceId,
    );

    expect(result['prunedCount'], 4);
    final prune = requests.singleWhere((request) => request.path == '/admin/prune');
    expect(prune.method, 'POST');
    expect(prune.data, {'workspaceId': workspaceId, 'retentionDays': 0});
  });

  test('stale checkpoint refuses before the prune request', () async {
    final requests = <RequestOptions>[];
    await expectLater(
      retireWorkspaceOldKeys(
        dio: fakeApi(
          hasSnapshot: true,
          snapshotEpoch: 0,
          activeEpoch: 1,
          requests: requests,
        ),
        workspaceId: workspaceId,
      ),
      throwsA(
        isA<StateError>().having(
          (error) => error.message,
          'message',
          contains('epoch 0, not epoch 1'),
        ),
      ),
    );
    expect(requests.where((request) => request.path == '/admin/prune'), isEmpty);
  });

  test('missing checkpoint refuses before the prune request', () async {
    final requests = <RequestOptions>[];
    await expectLater(
      retireWorkspaceOldKeys(
        dio: fakeApi(
          hasSnapshot: false,
          snapshotEpoch: 0,
          activeEpoch: 0,
          requests: requests,
        ),
        workspaceId: workspaceId,
      ),
      throwsA(
        isA<StateError>().having(
          (error) => error.message,
          'message',
          contains('No sealed checkpoint covers this workspace yet'),
        ),
      ),
    );
    expect(requests.where((request) => request.path == '/admin/prune'), isEmpty);
  });
}
