import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/features/auth/widgets/workspace_sharing_sheet.dart';

void main() {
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
}
