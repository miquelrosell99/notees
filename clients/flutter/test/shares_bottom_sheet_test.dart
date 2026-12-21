import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/secure/secure_storage.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/server_repository.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/auth/providers/auth_provider.dart';
import 'package:notees/features/shares/widgets/shares_bottom_sheet.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  testWidgets('share sheet renders digest-only history and publish controls', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    final prefs = await SharedPreferences.getInstance();
    final sync = _ShareSyncService();
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          handler.resolve(
            Response(
              requestOptions: options,
              data: {
                'shares': options.queryParameters['kind'] == 'sealed'
                    ? <dynamic>[]
                    : [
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
                        },
                      ],
              },
            ),
          );
        },
      ),
    );
    final auth = _ShareAuthProvider(
      preferences: prefs,
      dioOverride: dio,
      syncOverride: sync,
    );

    await tester.pumpWidget(
      ChangeNotifierProvider<AuthProvider>.value(
        value: auth,
        child: const MaterialApp(
          home: Scaffold(body: SharesBottomSheet(nodeUuid: 'node-1')),
        ),
      ),
    );
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 100)),
    );
    await tester.pumpAndSettle();

    expect(find.text('Share public snapshot'), findsOneWidget);
    expect(find.text('Create and share link'), findsOneWidget);
    expect(
      find.text('Sealed snapshot · full URL available only when minted'),
      findsOneWidget,
    );
    expect(find.text('Revoke'), findsOneWidget);
    expect(find.text('Copy'), findsNothing);
  });
}

class _ShareSyncService extends SyncV2Service {
  _ShareSyncService()
    : super(
        database: AppDatabase(),
        dio: Dio(),
        clientId: '40000000-0000-4000-8000-000000000001',
        serverless: true,
      );

  @override
  Future<String?> getWorkspaceId() async =>
      '10000000-0000-4000-8000-000000000001';

  @override
  Future<int> sourceRevision(String workspaceId) async => 42;
}

class _ShareAuthProvider extends AuthProvider {
  _ShareAuthProvider({
    required SharedPreferences preferences,
    required this.dioOverride,
    required this.syncOverride,
  }) : super(
         serverRepository: ServerRepository(prefs: preferences),
         secureStorage: const SecureStorage(),
         prefs: preferences,
       );

  final Dio dioOverride;
  final SyncV2Service syncOverride;

  @override
  Dio get dio => dioOverride;

  @override
  SyncV2Service get syncService => syncOverride;
}
