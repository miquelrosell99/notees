import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/secure/secure_storage.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/server_repository.dart';
import 'package:notees/domain/services/confidential_share.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/auth/providers/auth_provider.dart';
import 'package:notees/features/shares/screens/shares_screen.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late SealedConfidentialArtifact sealed;

  setUp(() async {
    sealed = await sealConfidentialSnapshot(
      workspaceId: '10000000-0000-4000-8000-000000000001',
      nodeId: '10000000-0000-4000-8000-000000000010',
      sourceRevision: 7,
      sealedAt: 123,
      html: '<!doctype html><title>Private page</title><p>Private body</p>',
      password: 'right',
      saltBytes: List<int>.filled(16, 3),
      ivBytes: List<int>.filled(12, 4),
      kdf: const ConfidentialKdf(n: 16384),
    );
    confidentialKeyDeriverOverride =
        ({
          required String password,
          required String salt,
          required ConfidentialKdf kdf,
        }) async => deriveConfidentialKeySynchronously(
          password: password,
          salt: salt,
          kdf: kdf,
        );
    addTearDown(() => confidentialKeyDeriverOverride = null);
  });

  testWidgets('recipient uses the tap-time password through a delayed fetch', (
    tester,
  ) async {
    var artifactRequests = 0;
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          if (options.path == '/confidential-shares/sealed-1/artifact') {
            artifactRequests++;
            final response = Response(
              requestOptions: options,
              data: {
                'artifact': sealed.artifact,
                'salt': sealed.salt,
                'kdf': sealed.kdf.toJson(),
              },
            );
            if (artifactRequests == 2) {
              Future<void>.delayed(
                const Duration(milliseconds: 100),
                () => handler.resolve(response),
              );
            } else {
              handler.resolve(response);
            }
            return;
          }
          handler.resolve(
            Response(
              requestOptions: options,
              data: switch (options.path) {
                '/confidential-shares/inbox' => {
                  'shares': [
                    {
                      'id': 'sealed-1',
                      'nodeId': 'node-1',
                      'workspaceId': 'workspace-1',
                      'displayName': 'Private page',
                      'grantedByEmail': 'owner@example.com',
                      'createdAt': 1100,
                    },
                  ],
                },
                '/confidential-shares/sealed-1/artifact' => {
                  'artifact': sealed.artifact,
                  'salt': sealed.salt,
                  'kdf': sealed.kdf.toJson(),
                },
                _ => throw StateError('Unexpected ${options.path}'),
              },
            ),
          );
        },
      ),
    );
    SharedPreferences.setMockInitialValues({});
    final prefs = await SharedPreferences.getInstance();
    final auth = _ShareAuthProvider(preferences: prefs, dioOverride: dio);
    await tester.pumpWidget(
      ChangeNotifierProvider<AuthProvider>.value(
        value: auth,
        child: const MaterialApp(home: SharesScreen()),
      ),
    );
    await tester.runAsync(
      () => Future<void>.delayed(const Duration(milliseconds: 100)),
    );
    await tester.pumpAndSettle();
    Future<void> waitForRealtime(Finder finder) async {
      for (var attempt = 0; attempt < 200; attempt++) {
        await tester.pump();
        if (tester.any(finder)) return;
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 25)),
        );
      }
    }

    expect(find.text('Shared with me'), findsOneWidget);
    expect(find.text('Private page'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('confidential-share-sealed-1')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('confidential-open-password')),
      'wrong',
    );
    await tester.pump();
    expect(
      tester
          .widget<FilledButton>(find.byKey(const ValueKey('confidential-open')))
          .onPressed,
      isNotNull,
    );
    await tester.tap(find.byKey(const ValueKey('confidential-open')));
    await waitForRealtime(
      find.text('Wrong password, or the share could not be fetched.'),
    );
    await tester.pump(const Duration(milliseconds: 300));
    expect(
      find.text('Wrong password, or the share could not be fetched.'),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('confidential-document')), findsNothing);

    await tester.enterText(
      find.byKey(const ValueKey('confidential-open-password')),
      'right',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('confidential-open')));
    await tester.enterText(
      find.byKey(const ValueKey('confidential-open-password')),
      'wrong',
    );
    await tester.pump();
    await waitForRealtime(find.byKey(const ValueKey('confidential-document')));
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.byKey(const ValueKey('confidential-document')), findsOneWidget);
    expect(
      find.byWidgetPredicate(
        (widget) =>
            widget is RichText &&
            widget.text.toPlainText().contains('Private body'),
      ),
      findsWidgets,
    );
    expect(
      find.byKey(const ValueKey('confidential-open-password')),
      findsNothing,
    );
  });
}

class _ShareAuthProvider extends AuthProvider {
  _ShareAuthProvider({
    required SharedPreferences preferences,
    required this.dioOverride,
  }) : super(
         serverRepository: ServerRepository(prefs: preferences),
         secureStorage: const SecureStorage(),
         prefs: preferences,
       );

  final Dio dioOverride;

  @override
  Dio get dio => dioOverride;

  @override
  SyncV2Service get syncService => SyncV2Service(
    database: AppDatabase(),
    dio: dio,
    clientId: '40000000-0000-4000-8000-000000000001',
    serverless: true,
  );
}
