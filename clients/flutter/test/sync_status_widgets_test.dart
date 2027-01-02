import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/api/error_reporter.dart';
import 'package:notees/core/secure/secure_storage.dart';
import 'package:notees/core/theme/theme_builder.dart';
import 'package:notees/data/repositories/server_repository.dart';
import 'package:notees/features/auth/providers/auth_provider.dart';
import 'package:notees/features/home/providers/sync_status_provider.dart';
import 'package:notees/shared/widgets/sync_status.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _FakeAuthProvider extends AuthProvider {
  _FakeAuthProvider({
    required super.serverRepository,
    required super.secureStorage,
    required super.prefs,
  });

  var retryCount = 0;

  /// Mirrors the real kick: a retry starts a sync, which clears the error.
  void Function()? onRetry;

  @override
  void retryWorkspacePull() {
    retryCount++;
    onRetry?.call();
  }
}

Future<_FakeAuthProvider> _buildFakeAuth() async {
  SharedPreferences.setMockInitialValues(const {});
  final prefs = await SharedPreferences.getInstance();
  return _FakeAuthProvider(
    serverRepository: ServerRepository(prefs: prefs),
    secureStorage: const SecureStorage(),
    prefs: prefs,
  );
}

Widget _wrap(
  SyncStatusProvider status,
  Widget child, {
  AuthProvider? auth,
}) {
  return ChangeNotifierProvider<SyncStatusProvider>.value(
    value: status,
    child: auth == null
        ? MaterialApp(home: child)
        : ChangeNotifierProvider<AuthProvider>.value(
            value: auth,
            child: MaterialApp(home: child),
          ),
  );
}

void main() {
  testWidgets('idle: the shell shows and no sync chrome renders',
      (WidgetTester tester) async {
    final status = SyncStatusProvider();
    addTearDown(status.dispose);

    await tester.pumpWidget(_wrap(
      status,
      const SyncStatusHost(child: Text('app shell')),
    ));

    expect(find.text('app shell'), findsOneWidget);
    expect(find.byType(LinearProgressIndicator), findsNothing);
    expect(find.text('Sync needs attention'), findsNothing);
  });

  testWidgets('syncing: the top bar is delay-gated, then indeterminate; '
      'the shell stays interactive underneath', (WidgetTester tester) async {
    final status = SyncStatusProvider(
      activityDelay: const Duration(milliseconds: 400),
    );
    addTearDown(status.dispose);
    status.syncStarted();
    var taps = 0;

    await tester.pumpWidget(_wrap(
      status,
      SyncStatusHost(
        child: Center(
          child: ElevatedButton(
            onPressed: () => taps++,
            child: const Text('tap me'),
          ),
        ),
      ),
    ));
    await tester.pump();

    // Delay gate: no bar yet.
    expect(find.byType(LinearProgressIndicator), findsNothing);
    await tester.pump(const Duration(milliseconds: 500));
    expect(find.byType(LinearProgressIndicator), findsOneWidget);
    final bar = tester.widget<LinearProgressIndicator>(
      find.byType(LinearProgressIndicator),
    );
    expect(bar.value, isNull); // indeterminate

    // Never blocking: the shell answers taps with the bar up.
    await tester.tap(find.text('tap me'));
    await tester.pump();
    expect(taps, 1);
  });

  testWidgets('a fraction drives a determinate bar',
      (WidgetTester tester) async {
    final status = SyncStatusProvider(
      activityDelay: Duration.zero,
    );
    addTearDown(status.dispose);
    status.syncStarted();
    status.syncProgress(fraction: 0.42, applied: 42, total: 180);

    await tester.pumpWidget(_wrap(
      status,
      const SyncStatusHost(child: SizedBox.expand()),
    ));
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 250));

    final barFinder = find.byType(LinearProgressIndicator);
    final bar = tester.widget<LinearProgressIndicator>(barFinder);
    expect(bar.value, 0.42);
    // M3 flat linear register: 4dp rounded track in primaryContainer.
    expect(tester.getSize(barFinder).height, 4);
    expect(
      bar.backgroundColor,
      Theme.of(tester.element(barFinder)).colorScheme.primaryContainer,
    );
    expect(bar.borderRadius, BorderRadius.circular(2));
  });

  testWidgets('a fast sync never flashes the bar',
      (WidgetTester tester) async {
    final status = SyncStatusProvider(
      activityDelay: const Duration(milliseconds: 400),
    );
    addTearDown(status.dispose);
    status.syncStarted();
    status.syncCompleted();

    await tester.pumpWidget(_wrap(
      status,
      const SyncStatusHost(child: SizedBox.expand()),
    ));
    await tester.pump(const Duration(milliseconds: 600));

    expect(find.byType(LinearProgressIndicator), findsNothing);
  });

  testWidgets('failure: the slim banner shows the humanized error, Retry '
      're-runs the pull, dismiss hides it', (WidgetTester tester) async {
    final status = SyncStatusProvider();
    addTearDown(status.dispose);
    status.syncStarted();
    status.syncFailed(
      DioException(
        requestOptions: RequestOptions(path: '/relay/v2/catch-up'),
        response: Response(
          requestOptions: RequestOptions(path: '/relay/v2/catch-up'),
          statusCode: 502,
        ),
        type: DioExceptionType.badResponse,
      ),
    );
    final auth = await _buildFakeAuth();
    addTearDown(auth.dispose);
    auth.onRetry = status.syncStarted;

    await tester.pumpWidget(_wrap(
      status,
      const SyncStatusHost(child: Text('app shell')),
      auth: auth,
    ));
    await tester.pump(const Duration(milliseconds: 300));

    expect(find.text('Sync needs attention'), findsNothing); // banner, not a lock
    expect(
      find.text(
        'The server had a problem (502) — your changes are safe on this device',
      ),
      findsOneWidget,
    );
    expect(find.text('app shell'), findsOneWidget);

    await tester.tap(find.widgetWithText(TextButton, 'Retry'));
    await tester.pump();
    expect(auth.retryCount, 1);
    // A retry starts a background sync: the banner cleared.
    expect(
      find.textContaining('The server had a problem'),
      findsNothing,
    );

    // Second failure + dismiss.
    status.syncFailed('could not resolve host');
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.text('could not resolve host'), findsOneWidget);
    await tester.tap(find.bySemanticsLabel('Dismiss'));
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.text('could not resolve host'), findsNothing);
  });

  testWidgets('the progress bar follows the selected accent — green, '
      'brown, or whatever the theme resolves', (tester) async {
    final status = SyncStatusProvider(activityDelay: Duration.zero);
    addTearDown(status.dispose);
    status.syncStarted();

    for (final accent in [
      // Advance Green (functional), a warm brown, and an arbitrary hue —
      // the bar must track colorScheme.primary, never a hardcoded color.
      const Color(0xFF2E5E46),
      const Color(0xFF8B5E3C),
      const Color(0xFF3C5A8B),
    ]) {
      final theme = buildNoteesTheme(
        brightness: Brightness.dark,
        seedOverride: accent,
      );
      await tester.pumpWidget(
        ChangeNotifierProvider<SyncStatusProvider>.value(
          value: status,
          child: MaterialApp(
            theme: theme,
            home: const SyncStatusHost(child: SizedBox.expand()),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 100));
      // MaterialApp lerps theme changes (AnimatedTheme) — settle the
      // crossfade before sampling the bar.
      await tester.pump(const Duration(milliseconds: 500));

      final bar = tester.widget<LinearProgressIndicator>(
        find.byType(LinearProgressIndicator),
      );
      expect(
        bar.color,
        theme.colorScheme.primary,
        reason: 'accent $accent must drive the bar',
      );
      expect(bar.color, accent);
    }
  });

  testWidgets('the detail sheet mirrors the web hero states',
      (WidgetTester tester) async {
    final status = SyncStatusProvider();
    addTearDown(status.dispose);
    final auth = await _buildFakeAuth();
    addTearDown(auth.dispose);

    await tester.pumpWidget(_wrap(
      status,
      Builder(
        builder: (context) => Center(
          child: ElevatedButton(
            onPressed: () => SyncStatusSheet.show(context),
            child: const Text('open sheet'),
          ),
        ),
      ),
      auth: auth,
    ));

    await tester.tap(find.text('open sheet'));
    await tester.pumpAndSettle();
    expect(find.text('Up to date'), findsOneWidget);
    expect(
      find.text('Everything is backed up on the server'),
      findsOneWidget,
    );
    // Close the sheet by tapping the scrim.
    await tester.tapAt(const Offset(20, 20));
    await tester.pumpAndSettle();

    // Reopen on a live run: percentage + processed counts update in place,
    // and completion reveals manual Sync now without reopening.
    status.syncStarted();
    status.syncProgress(fraction: 0.45, applied: 45, total: 100);
    await tester.tap(find.text('open sheet'));
    await tester.pumpAndSettle();
    expect(find.text('45%'), findsOneWidget);
    expect(find.text('Processed 45 of 100 changes'), findsOneWidget);
    status.syncCompleted();
    await tester.pumpAndSettle();
    expect(find.widgetWithText(OutlinedButton, 'Sync now'), findsOneWidget);
    await tester.tapAt(const Offset(20, 20));
    await tester.pumpAndSettle();

    // Attention state: headline + Try again.
    status.syncStarted();
    status.syncFailed('boom');
    await tester.tap(find.text('open sheet'));
    await tester.pumpAndSettle();
    expect(find.text('Sync needs attention'), findsOneWidget);
    expect(find.text('boom'), findsOneWidget);
    expect(find.widgetWithText(FilledButton, 'Try again'), findsOneWidget);
  });

  testWidgets('the two-tier bar: quiet bar first, the labeled pill after the promote gate', (WidgetTester tester) async {
    final status = SyncStatusProvider(
      activityDelay: const Duration(milliseconds: 400),
      promoteDelay: const Duration(seconds: 5),
    );
    addTearDown(status.dispose);
    status.syncStarted();
    await tester.pumpWidget(_wrap(status, const Scaffold(body: SyncProgressBar())));
    await tester.pump();

    // Anti-flash gate: no bar yet.
    expect(find.byType(LinearProgressIndicator), findsNothing);
    await tester.pump(const Duration(milliseconds: 500));
    expect(find.byType(LinearProgressIndicator), findsOneWidget);
    expect(find.text('42 of 180 changes'), findsNothing);

    status.syncProgress(fraction: 0.23, applied: 42, total: 180);
    await tester.pump(const Duration(seconds: 6));
    expect(find.text('42 of 180 changes'), findsOneWidget);
    expect(find.byType(LinearProgressIndicator), findsNothing);

    // The pill announces itself to screen readers (live region) — the
    // semantics annotation wraps the pill's subtree, so its nodes carry
    // the label.
    expect(
      tester.getSemantics(find.text('42 of 180 changes')).label,
      contains('42 of 180 changes'),
    );

    status.syncCompleted();
    await tester.pump();
    expect(find.text('42 of 180 changes'), findsNothing);
  });

  testWidgets('the top bar and promoted pill sit below the status-bar inset',
      (WidgetTester tester) async {
    final status = SyncStatusProvider(
      activityDelay: Duration.zero,
      promoteDelay: const Duration(seconds: 5),
    );
    addTearDown(status.dispose);
    status.syncStarted();

    await tester.pumpWidget(_wrap(
      status,
      MediaQuery(
        data: const MediaQueryData(padding: EdgeInsets.only(top: 48)),
        child: const SyncStatusHost(child: SizedBox.expand()),
      ),
    ));
    await tester.pump(const Duration(milliseconds: 300));

    final quietTop = tester.getTopLeft(find.byType(LinearProgressIndicator)).dy;
    expect(quietTop, greaterThanOrEqualTo(48));

    await tester.pump(const Duration(seconds: 5));
    final pillTop = tester.getTopLeft(find.text('Syncing…')).dy;
    expect(pillTop, greaterThanOrEqualTo(48));
  });

  testWidgets('tapping the bar above MaterialApp.router opens the sheet via '
      'the router navigator context', (WidgetTester tester) async {
    final status = SyncStatusProvider(
      activityDelay: const Duration(milliseconds: 400),
    );
    addTearDown(status.dispose);
    status.syncStarted();
    final auth = await _buildFakeAuth();
    addTearDown(auth.dispose);
    final router = GoRouter(
      navigatorKey: apiErrorNavigatorKey,
      routes: [
        GoRoute(path: '/', builder: (_, _) => const SizedBox.expand()),
      ],
    );
    addTearDown(router.dispose);

    await tester.pumpWidget(
      MultiProvider(
        providers: [
          ChangeNotifierProvider<SyncStatusProvider>.value(value: status),
          ChangeNotifierProvider<AuthProvider>.value(value: auth),
        ],
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: SyncStatusHost(
            child: MaterialApp.router(routerConfig: router),
          ),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 500));
    await tester.pump(const Duration(milliseconds: 300));

    await tester.tap(find.descendant(
      of: find.byType(SyncProgressBar),
      matching: find.byType(GestureDetector),
    ));
    await tester.pump(const Duration(milliseconds: 400));

    expect(tester.takeException(), isNull);
    expect(find.byType(SyncStatusSheet), findsOneWidget);
    expect(find.text('Talking to the server…'), findsOneWidget);
  });
}
