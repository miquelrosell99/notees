import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/app.dart';
import 'package:notees/core/api/error_reporter.dart';
import 'package:notees/core/secure/secure_storage.dart';
import 'package:notees/data/repositories/server_repository.dart';
import 'package:notees/features/auth/providers/auth_provider.dart';
import 'package:notees/features/capture/widgets/quick_capture_sheet.dart';
import 'package:notees/features/home/providers/connectivity_provider.dart';
import 'package:notees/features/settings/providers/settings_provider.dart';
import 'package:notees/native/intent_receiver.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.notees.notees/intents');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

  tearDown(() {
    messenger.setMockMethodCallHandler(channel, null);
    IntentReceiver.instance.debugResetForTests();
  });

  testWidgets('share waits for splash auth and onboarding redirects', (
    tester,
  ) async {
    messenger.setMockMethodCallHandler(channel, (call) async {
      if (call.method == 'getPendingShare') {
        return <String, dynamic>{
          'imagePaths': ['/tmp/one.png', '/tmp/two.png'],
        };
      }
      return null;
    });
    await IntentReceiver.instance.initialize();
    SharedPreferences.setMockInitialValues({});
    final prefs = await SharedPreferences.getInstance();
    final auth = _StartupAuthProvider(
      serverRepository: ServerRepository(prefs: prefs),
      secureStorage: const SecureStorage(),
      prefs: prefs,
    );

    final router = GoRouter(
      navigatorKey: apiErrorNavigatorKey,
      initialLocation: '/splash',
      refreshListenable: auth,
      redirect: (context, state) {
        if (auth.loading) return null;
        if (!auth.onboardingCompleted && state.matchedLocation != '/onboarding') {
          return '/onboarding';
        }
        if (state.matchedLocation == '/splash') return '/dashboard';
        return null;
      },
      routes: [
        GoRoute(
          path: '/splash',
          builder: (context, state) => const Scaffold(body: Text('Splash')),
        ),
        GoRoute(
          path: '/onboarding',
          builder: (context, state) => const Scaffold(body: Text('Onboarding')),
        ),
        GoRoute(
          path: '/dashboard',
          builder: (context, state) => const Scaffold(body: Text('Dashboard')),
        ),
      ],
    );

    final previousSize = tester.view.physicalSize;
    final previousPixelRatio = tester.view.devicePixelRatio;
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.physicalSize = previousSize;
      tester.view.devicePixelRatio = previousPixelRatio;
    });

    await tester.pumpWidget(
      MultiProvider(
        providers: [
          ChangeNotifierProvider<AuthProvider>.value(value: auth),
          ChangeNotifierProvider<ConnectivityProvider>(
            create: (_) => ConnectivityProvider(),
          ),
          ChangeNotifierProvider<SettingsProvider>(
            create: (_) => SettingsProvider(prefs),
          ),
        ],
        child: ShareListener(
          child: MaterialApp.router(routerConfig: router),
        ),
      ),
    );
    await tester.pump();

    expect(find.byType(QuickCaptureSheet), findsNothing);
    expect(IntentReceiver.instance.pendingShare, isNotNull);

    auth.completeStartup();
    await tester.pump();
    await tester.pumpAndSettle();

    expect(find.byType(QuickCaptureSheet), findsOneWidget);
    expect(IntentReceiver.instance.pendingShare, isNull);
    expect(find.text('2 photos selected'), findsOneWidget);
  }, variant: TargetPlatformVariant({TargetPlatform.android}));
}

class _StartupAuthProvider extends AuthProvider {
  _StartupAuthProvider({
    required super.serverRepository,
    required super.secureStorage,
    required super.prefs,
  });

  bool _loading = true;
  bool _onboarded = false;

  @override
  bool get loading => _loading;

  @override
  bool get isAuthenticated => true;

  @override
  bool get isLocalMode => true;

  @override
  bool get onboardingCompleted => _onboarded;

  void completeStartup() {
    _loading = false;
    _onboarded = true;
    notifyListeners();
  }
}
