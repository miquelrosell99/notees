import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/crypto/crypto_custody.dart';
import 'package:notees/features/auth/widgets/workspace_sharing_sheet.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  setUp(() {
    clearCryptoCustody();
    SharedPreferences.setMockInitialValues({});
  });

  tearDown(clearCryptoCustody);
  Dio fakeApi({bool failMembers = false}) {
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          if (options.path == '/auth/me') {
            handler.resolve(
              Response(
                requestOptions: options,
                data: const {'id': 'user-self'},
              ),
            );
            return;
          }
          if (options.path == '/workspaces/ws/members') {
            if (failMembers) {
              handler.reject(
                DioException(requestOptions: options, error: 'offline'),
              );
            } else {
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {
                    'activeEpoch': 0,
                    'members': [
                      {
                        'userId': 'user-self',
                        'email': 'owner@example.com',
                        'displayName': 'Owner',
                        'role': 'owner',
                      },
                      {
                        'userId': 'user-other',
                        'email': 'member@example.com',
                        'displayName': 'Member',
                        'role': 'editor',
                      },
                    ],
                  },
                ),
              );
            }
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

  testWidgets('member removal requires confirmation before rotation', (
    tester,
  ) async {
    final removals = <String?>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: WorkspaceSharingSheet(
            dio: fakeApi(),
            workspaceId: 'ws',
            workspaceName: 'Research',
            rotateAction: ({removeUserId}) async {
              removals.add(removeUserId);
              return 'Member removed; rotated to epoch 1.';
            },
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('Remove & rotate'));
    await tester.pumpAndSettle();
    expect(
      find.text('Remove member@example.com and rotate keys?'),
      findsOneWidget,
    );
    expect(removals, isEmpty);

    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(removals, isEmpty);

    await tester.tap(find.text('Remove & rotate'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('workspace-remove-confirm')));
    await tester.pumpAndSettle();
    expect(removals, ['user-other']);
    expect(find.text('Member removed; rotated to epoch 1.'), findsOneWidget);
  });

  testWidgets('a failed member load leaves actions retryable', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: WorkspaceSharingSheet(
            dio: fakeApi(failMembers: true),
            workspaceId: 'ws',
            workspaceName: 'Research',
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.textContaining('offline'), findsOneWidget);
    expect(find.byType(LinearProgressIndicator), findsNothing);
    final invite = tester.widget<FilledButton>(
      find.ancestor(
        of: find.text('Invite'),
        matching: find.byType(FilledButton),
      ),
    );
    expect(invite.onPressed, isNotNull);
  });

  testWidgets('old-key retirement requires confirmation', (tester) async {
    var calls = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: WorkspaceSharingSheet(
            dio: fakeApi(),
            workspaceId: 'ws',
            workspaceName: 'Research',
            retireAction: () async {
              calls += 1;
              return {
                'snapshotId': 'checkpoint-1',
                'watermarkSeq': 42,
                'prunedCount': 4,
              };
            },
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.ensureVisible(find.text('Retire old keys'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Retire old keys'));
    await tester.pumpAndSettle();
    expect(find.text('Retire old workspace keys?'), findsOneWidget);
    expect(calls, 0);

    await tester.ensureVisible(find.text('Cancel'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(calls, 0);

    await tester.ensureVisible(find.text('Retire old keys'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Retire old keys'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(
      find.byKey(const ValueKey('workspace-retire-confirm')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('workspace-retire-confirm')));
    await tester.pumpAndSettle();
    expect(calls, 1);
    expect(find.textContaining('Retired 4 pre-checkpoint envelope(s)'), findsOneWidget);
  });

  testWidgets('padding persists before workspace custody is available', (
    tester,
  ) async {
    final prefs = await SharedPreferences.getInstance();
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: WorkspaceSharingSheet(
            dio: fakeApi(),
            workspaceId: 'ws',
            workspaceName: 'Research',
            prefs: prefs,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.byType(DropdownButtonFormField<int>));
    await tester.pumpAndSettle();
    await tester.tap(find.text('4 KiB buckets').last);
    await tester.pumpAndSettle();

    expect(prefs.getInt('paddingBucket.ws'), 4096);
    expect(
      find.text(
        'Padding preference saved — it applies when this workspace finishes unlocking.',
      ),
      findsOneWidget,
    );
  });
}
