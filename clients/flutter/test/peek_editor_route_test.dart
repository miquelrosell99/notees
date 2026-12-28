import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:notees/core/routing/router.dart';
import 'package:notees/core/secure/secure_storage.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/server_profile.dart';
import 'package:notees/data/repositories/server_repository.dart';
import 'package:notees/domain/models/sync_v2.dart';
import 'package:notees/domain/services/query_service.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/auth/providers/auth_provider.dart';
import 'package:notees/features/editor/screens/node_editor_screen.dart';
import 'package:notees/features/peek/services/peek_stack_controller.dart';
import 'package:notees/features/peek/widgets/peek_wide_rail_frame.dart';
import 'package:notees/features/record/recording_backend.dart';
import 'package:notees/features/record/recording_controller.dart';
import 'package:notees/features/settings/providers/settings_provider.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _workspaceUuid = '10000000-0000-4000-8000-000000000001';
const pageA = '30000000-0000-4000-8000-0000000000a1';
const pageB = '30000000-0000-4000-8000-0000000000b2';
const blockA = '40000000-0000-4000-8000-0000000000a1';
const blockB = '40000000-0000-4000-8000-0000000000b2';

String tokens(String text) => jsonEncode([
  {'type': 'text', 'text': text},
]);

class RecordingSyncService extends SyncV2Service {
  RecordingSyncService({required super.database})
    : super(
        dio: Dio(BaseOptions(baseUrl: 'https://notees.example.com/api')),
        clientId: '40000000-0000-4000-8000-000000000099',
      );

  final List<OperationIntent> recorded = [];

  @override
  Future<OperationIntent> enqueue({
    required String type,
    required String nodeUuid,
    String? parentUuid,
    String? afterUuid,
    String? beforeUuid,
    int? newIndex,
    List<Map<String, dynamic>>? contentAst,
    String? name,
    String? classUuid,
    String? tagUuid,
    List<String>? classUuids,
    List<String>? tagUuids,
    bool? isDeleted,
    Map<String, dynamic>? properties,
    String? propertyUuid,
    dynamic propertyValue,
    String? completionId,
    String? completionStatus,
    String? completedAt,
    String? scheduledDate,
    String? deadlineDate,
    bool isPage = false,
    bool isTask = false,
    bool isDaily = false,
    bool isMonthly = false,
    bool isYearly = false,
    List<String>? favoriteNodeUuids,
  }) async {
    final intent = OperationIntent(
      type: type,
      clientId: 'test-client',
      seq: recorded.length + 1,
      nodeUuid: nodeUuid,
      parentUuid: parentUuid,
      afterUuid: afterUuid,
      beforeUuid: beforeUuid,
      newIndex: newIndex,
      contentAst: contentAst,
      name: name,
      classUuid: classUuid,
      tagUuid: tagUuid,
      classUuids: classUuids,
      tagUuids: tagUuids,
      isDeleted: isDeleted,
      properties: properties,
      propertyUuid: propertyUuid,
      propertyValue: propertyValue,
      completionId: completionId,
      completionStatus: completionStatus,
      completedAt: completedAt,
      scheduledDate: scheduledDate,
      deadlineDate: deadlineDate,
      isPage: isPage,
      isTask: isTask,
      isDaily: isDaily,
      isMonthly: isMonthly,
      isYearly: isYearly,
      favoriteNodeUuids: favoriteNodeUuids,
    );
    recorded.add(intent);
    return intent;
  }

  @override
  Future<List<String>> flush() async => const [];

  @override
  Future<void> pull({bool ignoreSnapshot = false}) async {}

  @override
  Future<String?> getWorkspaceId() async => _workspaceUuid;
}

class EditorTestAuth extends AuthProvider {
  EditorTestAuth({
    required super.serverRepository,
    required super.secureStorage,
    required super.prefs,
    required this.service,
    required this.fakeDio,
  });

  final RecordingSyncService service;
  final Dio fakeDio;

  @override
  SyncV2Service? get syncService => service;

  @override
  Dio? get dio => fakeDio;

  @override
  bool get loading => false;

  @override
  bool get isAuthenticated => true;

  @override
  String? get activeWorkspaceId => _workspaceUuid;

  @override
  bool get isLocalMode => false;

  @override
  ServerProfile? get activeServer => ServerProfile(
    id: 'server-1',
    url: 'https://notees.example.com',
    nickname: 'Test',
  );

  @override
  bool get onboardingCompleted => true;
}

class _FakeAudioBackend implements AudioRecorderBackend {
  @override
  Future<bool> hasPermission() async => true;
  @override
  Future<void> start({required String path}) async {}
  @override
  Future<void> pause() async {}
  @override
  Future<void> resume() async {}
  @override
  Future<String?> stop() async => null;
  @override
  Future<double> amplitude() async => 0;
  @override
  void dispose() {}
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late Directory tempDir;
  late AppDatabase database;
  late RecordingSyncService service;
  late SharedPreferences prefs;
  late PeekStackController peekController;

  setUpAll(() async {
    tempDir = await Directory.systemTemp.createTemp('peek_editor_route');
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('plugins.flutter.io/path_provider'),
          (call) async => tempDir.path,
        );
  });

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    prefs = await SharedPreferences.getInstance();
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    service = RecordingSyncService(database: database);
    await service.cache.upsert(
      Node(
        id: 1,
        uuid: pageA,
        name: tokens('Alpha page'),
        displayName: 'Alpha page',
        isPage: true,
      ),
    );
    await service.cache.upsert(
      Node(
        id: 2,
        uuid: blockA,
        name: tokens('Alpha body block'),
        displayName: 'Alpha body block',
        parentUuid: pageA,
        position: 'a0',
        sequence: 1,
      ),
    );
    await service.cache.upsert(
      Node(
        id: 3,
        uuid: pageB,
        name: tokens('Bravo page'),
        displayName: 'Bravo page',
        isPage: true,
      ),
    );
    await service.cache.upsert(
      Node(
        id: 4,
        uuid: blockB,
        name: tokens('Bravo body block'),
        displayName: 'Bravo body block',
        parentUuid: pageB,
        position: 'a0',
        sequence: 1,
      ),
    );
  });

  tearDown(() async {
    AppDatabase.reset();
  });

  Future<void> waitForFinder(WidgetTester tester, Finder finder) async {
    for (var i = 0; i < 80; i++) {
      if (finder.evaluate().isNotEmpty) return;
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 40)),
      );
      await tester.pump(const Duration(milliseconds: 40));
    }
    fail('Timed out waiting for $finder');
  }

  Finder richTextContaining(String text) => find.descendant(
    of: find.byType(NodeEditorScreen),
    matching: find.byWidgetPredicate(
      (w) =>
          (w is RichText && w.text.toPlainText().contains(text)) ||
          (w is EditableText && w.controller.text.contains(text)),
    ),
  );

  Future<void> pumpEditor(
    WidgetTester tester,
    GoRouter router,
    PeekStackController peek,
  ) async {
    addTearDown(() async {
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 800)),
      );
      await tester.pump(const Duration(seconds: 11));
      await tester.runAsync(() => database.close());
    });
    final auth = EditorTestAuth(
      serverRepository: ServerRepository(prefs: prefs),
      secureStorage: const SecureStorage(),
      prefs: prefs,
      service: service,
      fakeDio: Dio(BaseOptions(baseUrl: 'https://notees.example.com/api')),
    );
    addTearDown(auth.dispose);

    await tester.pumpWidget(
      MultiProvider(
        providers: [
          ChangeNotifierProvider<AuthProvider>.value(value: auth),
          ChangeNotifierProvider<SettingsProvider>(
            create: (_) => SettingsProvider(prefs),
          ),
          Provider<SharedPreferences>.value(value: prefs),
          ChangeNotifierProvider<RecordingController>(
            create: (_) => RecordingController(backend: _FakeAudioBackend()),
          ),
          Provider<QueryService>(
            create: (_) => QueryService(),
            dispose: (_, q) => q.dispose(),
          ),
          ChangeNotifierProvider<PeekStackController>.value(value: peek),
        ],
        child: MaterialApp.router(routerConfig: router),
      ),
    );
  }

  Future<void> dirtyBlockA(WidgetTester tester) async {
    final blockText = richTextContaining('Alpha body block');
    await waitForFinder(tester, blockText);
    final editable = find.byWidgetPredicate(
      (w) =>
          w is EditableText && w.controller.text.contains('Alpha body block'),
    );
    if (editable.evaluate().isEmpty) {
      final gd = find
          .ancestor(of: blockText.first, matching: find.byType(GestureDetector))
          .first;
      tester.widget<GestureDetector>(gd).onTap!();
      await tester.pump();
    }
    await waitForFinder(tester, editable);
    await tester.enterText(editable.first, 'Alpha body block EDITED');
    await tester.pump();
  }

  testWidgets(
    'go between editor uuids flushes dirty A to A and never writes A blocks into B',
    (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);

      peekController = PeekStackController(
        prefs: prefs,
        cacheProvider: () => service.cache,
        dateFormatProvider: () => 'YYYY/MM/DD',
      )..setWorkspace(_workspaceUuid);
      addTearDown(peekController.dispose);

      final router = GoRouter(
        initialLocation: '${Routes.editor}/$pageA',
        routes: [
          GoRoute(
            path: '${Routes.editor}/:nodeUuid',
            pageBuilder: (context, state) => CustomTransitionPage<void>(
              key: state.pageKey,
              transitionsBuilder:
                  (context, animation, secondaryAnimation, child) => child,
              child: PeekWideRailFrame(
                contentMaxWidth: 760,
                child: NodeEditorScreen(
                  nodeUuid: state.pathParameters['nodeUuid']!,
                ),
              ),
            ),
          ),
        ],
      );
      addTearDown(router.dispose);

      await pumpEditor(tester, router, peekController);
      await dirtyBlockA(tester);

      router.go('${Routes.editor}/$pageB');
      await tester.pump();
      await waitForFinder(tester, richTextContaining('Bravo body block'));
      await tester.pump(const Duration(milliseconds: 1000));
      await tester.pump(const Duration(milliseconds: 200));

      expect(
        router.routeInformationProvider.value.uri.path,
        '${Routes.editor}/$pageB',
      );
      expect(richTextContaining('Bravo body block'), findsWidgets);

      final blockAWrites = service.recorded
          .where((op) => op.nodeUuid == blockA)
          .toList();
      expect(blockAWrites, isNotEmpty);
      expect(
        blockAWrites.any(
          (op) => jsonEncode(op.contentAst).contains('Alpha body block EDITED'),
        ),
        isTrue,
      );

      final corruptedBWrites = service.recorded.where(
        (op) =>
            op.nodeUuid == blockB &&
            op.contentAst != null &&
            jsonEncode(op.contentAst).contains('Alpha body block'),
      );
      expect(corruptedBWrites, isEmpty);

      final childCreatesOnB = service.recorded.where(
        (op) =>
            op.type == 'create' &&
            (op.parentUuid == pageB) &&
            jsonEncode(op.contentAst).contains('Alpha body block'),
      );
      expect(childCreatesOnB, isEmpty);

      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'declarative go away from a dirty editor flushes the draft on dispose',
    (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);

      peekController = PeekStackController(
        prefs: prefs,
        cacheProvider: () => service.cache,
        dateFormatProvider: () => 'YYYY/MM/DD',
      )..setWorkspace(_workspaceUuid);
      addTearDown(peekController.dispose);

      final router = GoRouter(
        initialLocation: '${Routes.editor}/$pageA',
        routes: [
          GoRoute(
            path: '${Routes.editor}/:nodeUuid',
            pageBuilder: (context, state) => CustomTransitionPage<void>(
              key: state.pageKey,
              transitionsBuilder:
                  (context, animation, secondaryAnimation, child) => child,
              child: NodeEditorScreen(
                key: ValueKey('editor-${state.pathParameters['nodeUuid']}'),
                nodeUuid: state.pathParameters['nodeUuid']!,
              ),
            ),
          ),
          GoRoute(
            path: Routes.dashboard,
            builder: (context, state) =>
                const Scaffold(body: Text('Dashboard screen')),
          ),
        ],
      );
      addTearDown(router.dispose);

      await pumpEditor(tester, router, peekController);
      await dirtyBlockA(tester);

      router.go(Routes.dashboard);
      await tester.pump();
      expect(find.text('Dashboard screen'), findsOneWidget);

      for (var i = 0; i < 60; i++) {
        final flushed = service.recorded.any(
          (op) =>
              op.type == 'update_content' &&
              op.nodeUuid == blockA &&
              jsonEncode(op.contentAst).contains('Alpha body block EDITED'),
        );
        if (flushed) return;
        await tester.pump(const Duration(milliseconds: 50));
      }
      fail('Dirty editor draft was not flushed on dispose route exit');
    },
  );
}
