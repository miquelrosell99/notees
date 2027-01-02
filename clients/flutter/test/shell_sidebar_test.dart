import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:notees/core/routing/router.dart';
import 'package:notees/core/secure/secure_storage.dart';
import 'package:notees/data/models/server_profile.dart';
import 'package:notees/data/repositories/server_repository.dart';
import 'package:notees/data/repositories/workspace_repository.dart';
import 'package:notees/features/auth/providers/auth_provider.dart';
import 'package:notees/features/home/providers/sync_status_provider.dart';
import 'package:notees/features/home/screens/main_shell_screen.dart';
import 'package:notees/features/search/widgets/command_palette.dart';
import 'package:notees/features/tasks/screens/tasks_screen.dart';
import 'package:notees/features/settings/providers/settings_provider.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late SharedPreferences prefs;

  setUp(() async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    prefs = await SharedPreferences.getInstance();
  });

  FakeAuth fakeAuth() => FakeAuth(
    serverRepository: ServerRepository(prefs: prefs),
    secureStorage: const SecureStorage(),
    prefs: prefs,
  );

  void wide(WidgetTester tester) {
    tester.view.physicalSize = const Size(1000, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
  }

  void narrow(WidgetTester tester, {double height = 600}) {
    tester.view.physicalSize = Size(400, height);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
  }

  Widget wrapShell(FakeAuth auth, {SyncStatusProvider? status, GoRouter? router}) {
    return MultiProvider(
      providers: [
        ChangeNotifierProvider<AuthProvider>.value(value: auth),
        ChangeNotifierProvider<SettingsProvider>(
          create: (_) => SettingsProvider(prefs),
        ),
        if (status != null)
          ChangeNotifierProvider<SyncStatusProvider>.value(value: status),
      ],
      child: router != null
          ? MaterialApp.router(routerConfig: router)
          : const MaterialApp(home: MainShellScreen()),
    );
  }

  group('wide sidebar', () {
    testWidgets('shows all sections directly and tolerates null SyncStatusProvider', (
      tester,
    ) async {
      wide(tester);
      await tester.pumpWidget(wrapShell(fakeAuth()));
      await tester.pump();

      expect(tester.takeException(), isNull);
      expect(find.byKey(const Key('app-sidebar')), findsOneWidget);
      expect(find.byType(NavigationRail), findsNothing);
      expect(find.byType(NavigationBar), findsNothing);

      for (final label in [
        'Search',
        'Home',
        'Tasks',
        'Journal',
        'Library',
        'Cards',
        'Graph',
        'Contacts',
        'Sources',
        'Assets',
        'Shares',
        'Notifications',
        'Settings',
      ]) {
        expect(
          find.descendant(
            of: find.byKey(const Key('app-sidebar')),
            matching: find.text(label),
          ),
          findsOneWidget,
          reason: 'missing $label',
        );
      }
      expect(find.text('Up to date'), findsOneWidget);
      expect(find.text('More'), findsNothing);
    });

    testWidgets('tapping Search opens the command palette, never the More sheet', (
      tester,
    ) async {
      wide(tester);
      await tester.pumpWidget(wrapShell(fakeAuth()));
      await tester.pump();

      await tester.tap(find.byKey(const Key('sidebar-search')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      expect(find.byType(CommandPalette), findsOneWidget);
      expect(find.text('Inbox'), findsNothing);
    });

    testWidgets('secondary items push their own routes explicitly', (tester) async {
      wide(tester);
      final router = GoRouter(
        routes: [
          GoRoute(
            path: '/',
            builder: (_, _) => const MainShellScreen(),
          ),
          GoRoute(
            path: Routes.cards,
            builder: (_, _) => const Scaffold(body: Text('cards pushed')),
          ),
          GoRoute(
            path: Routes.settings,
            builder: (_, _) => const Scaffold(body: Text('settings pushed')),
          ),
        ],
      );
      addTearDown(router.dispose);

      await tester.pumpWidget(wrapShell(fakeAuth(), router: router));
      await tester.pump();

      await tester.tap(find.byKey(const ValueKey('sidebar-more-Cards')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.text('cards pushed'), findsOneWidget);

      router.pop();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      await tester.tap(find.byKey(const ValueKey('sidebar-more-Settings')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.text('settings pushed'), findsOneWidget);
    });

    testWidgets('primary rows switch tabs', (tester) async {
      wide(tester);
      await tester.pumpWidget(wrapShell(fakeAuth()));
      await tester.pump();

      await tester.tap(find.byKey(const ValueKey('sidebar-tab-Tasks')));
      await tester.pump();
      expect(find.byType(TasksScreen), findsOneWidget);
    });
  });

  testWidgets('sidebar sync footer opens SyncStatusSheet when status exists', (
    tester,
  ) async {
    wide(tester);
    final status = SyncStatusProvider();
    addTearDown(status.dispose);
    await tester.pumpWidget(wrapShell(fakeAuth(), status: status));
    await tester.pump();

    await tester.tap(find.byKey(const Key('sidebar-sync-status')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(tester.takeException(), isNull);
  });

  group('phone bottom bar and More sheet', () {
    testWidgets('keeps the 5 labels and Cards hidden while closed', (tester) async {
      narrow(tester);
      await tester.pumpWidget(wrapShell(fakeAuth()));
      await tester.pump();

      for (final label in ['Home', 'Tasks', 'Journal', 'Library', 'More']) {
        expect(
          find.descendant(
            of: find.byType(NavigationBar),
            matching: find.text(label),
          ),
          findsOneWidget,
        );
      }
      expect(find.text('Cards'), findsNothing);
      expect(find.byType(NavigationRail), findsNothing);
    });

    testWidgets('More sheet scrolls on a short screen without overflow', (
      tester,
    ) async {
      narrow(tester, height: 420);
      await tester.pumpWidget(wrapShell(fakeAuth()));
      await tester.pump();

      await tester.tap(find.text('More'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      expect(tester.takeException(), isNull);
      expect(find.text('Settings'), findsWidgets);
      expect(find.text('Search'), findsWidgets);
    });
  });

  group('FAB parity', () {
    testWidgets('Home Capture and Library New page render at 56x56', (
      tester,
    ) async {
      narrow(tester);
      await tester.pumpWidget(wrapShell(fakeAuth()));
      await tester.pump();

      final captureFab = find.byType(FloatingActionButton);
      expect(captureFab, findsOneWidget);
      expect(tester.getSize(captureFab), const Size(56, 56));

      await tester.tap(find.text('Library'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));

      final newPageFab = find.byType(FloatingActionButton);
      expect(newPageFab, findsOneWidget);
      expect(tester.getSize(newPageFab), const Size(56, 56));
    });
  });

  group('Gmail-style both navigation and sidebar collapse', () {
    testWidgets('phone opens left drawer from Home menu button and closes on tap', (
      tester,
    ) async {
      narrow(tester);
      await tester.pumpWidget(wrapShell(fakeAuth()));
      await tester.pump();

      expect(find.byType(Drawer), findsNothing);
      expect(find.text('Cards'), findsNothing);

      await tester.tap(find.byTooltip('Navigation menu'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));

      expect(find.descendant(of: find.byType(Drawer), matching: find.text('Cards')), findsOneWidget);
      await tester.scrollUntilVisible(
        find.descendant(of: find.byType(Drawer), matching: find.text('Settings')),
        120,
        scrollable: find.descendant(of: find.byType(Drawer), matching: find.byType(Scrollable)).first,
      );
      expect(find.descendant(of: find.byType(Drawer), matching: find.text('Settings')), findsOneWidget);

      await tester.scrollUntilVisible(
        find.byKey(const ValueKey('sidebar-tab-Tasks')),
        -120,
        scrollable: find.descendant(of: find.byType(Drawer), matching: find.byType(Scrollable)).first,
      );
      await tester.tap(find.descendant(of: find.byType(Drawer), matching: find.byKey(const ValueKey('sidebar-tab-Tasks'))));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));
      expect(find.byType(TasksScreen), findsOneWidget);
      expect(find.text('Cards'), findsNothing);
    });

    testWidgets('wide sidebar collapse toggle shrinks to icon rail and back', (
      tester,
    ) async {
      wide(tester);
      await tester.pumpWidget(wrapShell(fakeAuth()));
      await tester.pump();

      expect(tester.getSize(find.byKey(const Key('app-sidebar'))).width, 240);
      expect(find.text('Settings'), findsOneWidget);

      await tester.tap(find.byKey(const Key('sidebar-collapse-toggle')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 250));
      expect(tester.getSize(find.byKey(const Key('app-sidebar'))).width, 76);
      expect(find.text('Settings'), findsNothing);

      await tester.tap(find.byKey(const Key('sidebar-collapse-toggle')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 250));
      expect(tester.getSize(find.byKey(const Key('app-sidebar'))).width, 240);
      expect(find.text('Settings'), findsOneWidget);
    });
  });
}

class FakeAuth extends AuthProvider {
  FakeAuth({
    required super.serverRepository,
    required super.secureStorage,
    required super.prefs,
  }) : fakeDio = rejectingDio();

  final Dio fakeDio;

  @override
  bool get loading => false;

  @override
  bool get isAuthenticated => true;

  @override
  bool get isLocalMode => false;

  @override
  ServerProfile? get activeServer => ServerProfile(
    id: 'server-1',
    url: 'https://notees.example.com',
    nickname: 'Test',
  );

  @override
  Dio? get dio => fakeDio;

  @override
  bool get onboardingCompleted => true;

  @override
  String? get activeWorkspaceId => 'ws-owner';

  @override
  List<Workspace>? get workspaces => [
    Workspace(uuid: 'ws-owner', name: 'Personal', role: 'owner'),
  ];

  @override
  bool get hasValidWorkspace => true;
}

Dio rejectingDio() {
  final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
  dio.interceptors.add(
    InterceptorsWrapper(
      onRequest: (options, handler) => handler.reject(
        DioException(requestOptions: options, error: 'unscripted ${options.path}'),
      ),
    ),
  );
  return dio;
}
