import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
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
import 'package:notees/features/editor/widgets/block_tree_editor.dart';
import 'package:notees/features/peek/services/peek_stack_controller.dart';
import 'package:notees/features/peek/widgets/peek_wide_rail_frame.dart';
import 'package:notees/features/record/recording_backend.dart';
import 'package:notees/features/record/recording_controller.dart';
import 'package:notees/features/settings/providers/settings_provider.dart';
import 'package:notees/features/home/providers/sync_status_provider.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

String _tokens(String text) => jsonEncode([
  {'type': 'text', 'text': text},
]);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  group('BlockTreeEditor web edit thread and exit chrome', () {
    late BlockNode parent;
    late BlockNode child;
    late BlockNode grandchild;

    setUp(() {
      parent = BlockNode(
        node: Node(
          id: 1,
          uuid: 'b-1',
          name: _tokens('Parent'),
          displayName: '',
        ),
        controller: TextEditingController(text: 'Parent'),
      );
      child = BlockNode(
        node: Node(id: 2, uuid: 'b-2', name: _tokens('Child'), displayName: ''),
        controller: TextEditingController(text: 'Child'),
      );
      grandchild = BlockNode(
        node: Node(
          id: 3,
          uuid: 'b-3',
          name: _tokens('Grandchild'),
          displayName: '',
        ),
        controller: TextEditingController(text: 'Grandchild'),
      );
      parent.children.add(child);
      child.parent = parent;
      child.children.add(grandchild);
      grandchild.parent = child;
    });

    Widget host({
      required BlockNode? focused,
      required ValueChanged<BlockNode?> onFocus,
    }) {
      return MaterialApp(
        home: Scaffold(
          body: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              TextButton(onPressed: () {}, child: const Text('Outside area')),
              Expanded(
                child: SingleChildScrollView(
                  child: BlockTreeEditor(
                    roots: [parent],
                    classNames: const {},
                    dio: Dio(),
                    focusedNode: focused,
                    onFocus: onFocus,
                    onDelete: (_) {},
                    onMove: (_, _, _) {},
                    onAddSibling: () {},
                    onAddChild: (_) {},
                    onIndent: (_) {},
                    onOutdent: (_) {},
                    onToggleCollapse: (_) {},
                  ),
                ),
              ),
            ],
          ),
        ),
      );
    }

    Finder richTextWith(String text) => find.byWidgetPredicate(
      (w) => w is RichText && w.text.toPlainText().contains(text),
    );

    EditThreadPainter threadPainter(WidgetTester tester) {
      final paints = tester
          .widgetList<CustomPaint>(find.byType(CustomPaint))
          .where((w) => w.painter is EditThreadPainter);
      expect(paints, isNotEmpty);
      return paints.first.painter! as EditThreadPainter;
    }

    testWidgets(
      'editing a nested block draws the parent-path thread with primary bullets and no fill box',
      (tester) async {
        tester.view.physicalSize = const Size(390, 844);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.reset);

        BlockNode? focused;
        await tester.pumpWidget(
          StatefulBuilder(
            builder: (context, setState) => host(
              focused: focused,
              onFocus: (node) => setState(() => focused = node),
            ),
          ),
        );
        await tester.tap(richTextWith('Grandchild'));
        await tester.pump();
        await tester.pump();

        expect(focused, same(grandchild));
        final painter = threadPainter(tester);
        expect(painter.points.length, 3);
        expect(
          painter.color,
          Theme.of(
            tester.element(find.byType(BlockTreeEditor)),
          ).colorScheme.primary,
        );
        expect(painter.points[1].dx, greaterThan(painter.points[0].dx));
        expect(painter.points[2].dx, greaterThan(painter.points[1].dx));
        expect(painter.points[2].dy, greaterThan(painter.points[1].dy));

        // No background wash box on the active row: only text fields with
        // transparent fill exist.
        final tf = tester.widget<TextField>(find.byType(TextField));
        expect(tf.decoration?.border, InputBorder.none);

        // Tapping an outside button on Android touch exits edit mode.
        await tester.tap(find.text('Outside area'));
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 10));
        await tester.pump();
        expect(focused, isNull);
        expect(find.byType(TextField), findsNothing);
        expect(richTextWith('Grandchild'), findsOneWidget);
      },
    );

    testWidgets('top-level edit draws no thread (no ancestor bullet)', (
      tester,
    ) async {
      BlockNode? focused;
      await tester.pumpWidget(
        StatefulBuilder(
          builder: (context, setState) => host(
            focused: focused,
            onFocus: (node) => setState(() => focused = node),
          ),
        ),
      );
      await tester.tap(richTextWith('Parent'));
      await tester.pump();
      await tester.pump();
      expect(focused, same(parent));
      expect(threadPainter(tester).points, isEmpty);
    });

    testWidgets('Escape exits block editing', (tester) async {
      BlockNode? focused;
      await tester.pumpWidget(
        StatefulBuilder(
          builder: (context, setState) => host(
            focused: focused,
            onFocus: (node) => setState(() => focused = node),
          ),
        ),
      );
      await tester.tap(richTextWith('Child'));
      await tester.pump();
      expect(focused, same(child));

      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pump();
      expect(focused, isNull);
    });
  });

  group('SyncStatusProvider background failure chrome', () {
    test(
      'background failures set attention without showing the top banner',
      () {
        final status = SyncStatusProvider();
        addTearDown(status.dispose);

        status.syncStarted();
        status.syncFailed(
          'SocketException: connection refused',
          background: true,
        );

        expect(status.phase, SyncPhase.attention);
        expect(status.rawError, isNotNull);
        expect(status.showErrorBanner, isFalse);
        expect(status.headline, 'Sync needs attention');

        status.syncStarted();
        expect(status.rawError, isNull);
        expect(status.phase, SyncPhase.syncing);

        status.syncFailed('foreground failure');
        expect(status.showErrorBanner, isTrue);
      },
    );
  });

  group('NodeEditorScreen Android Back exits block edit before popping', () {
    const workspaceUuid = '10000000-0000-4000-8000-000000000001';
    const pageId = '30000000-0000-4000-8000-0000000000a1';
    const blockId = '40000000-0000-4000-8000-0000000000a1';

    testWidgets('first Back exits block edit, second Back leaves the page', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      late final SharedPreferences prefs;
      late final Directory tempDir;
      late final AppDatabase database;
      late final _ExitTestSyncService syncService;
      await tester.runAsync(() async {
        SharedPreferences.setMockInitialValues({});
        prefs = await SharedPreferences.getInstance();
        tempDir = await Directory.systemTemp.createTemp('editor_back_exit');
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(
              const MethodChannel('plugins.flutter.io/path_provider'),
              (call) async => tempDir.path,
            );
        final ffiDb = await databaseFactoryFfi.openDatabase(
          ':memory:',
          options: OpenDatabaseOptions(singleInstance: false),
        );
        database = AppDatabase.fromDatabase(ffiDb);
        await database.initializeSchema();
        syncService = _ExitTestSyncService(database: database);
        await syncService.cache.upsert(
          Node(
            id: 1,
            uuid: pageId,
            name: _tokens('Page title'),
            displayName: 'Page title',
            isPage: true,
          ),
        );
        await syncService.cache.upsert(
          Node(
            id: 2,
            uuid: blockId,
            name: _tokens('Editable block body'),
            displayName: 'Editable block body',
            parentUuid: pageId,
            position: 'a0',
            sequence: 1,
          ),
        );
      });

      final auth = _ExitTestAuth(
        serverRepository: ServerRepository(prefs: prefs),
        secureStorage: const SecureStorage(),
        prefs: prefs,
        service: syncService,
        fakeDio: Dio(BaseOptions(baseUrl: 'https://notees.example.com/api')),
      );
      final peek = PeekStackController(
        prefs: prefs,
        cacheProvider: () => syncService.cache,
        dateFormatProvider: () => 'YYYY/MM/DD',
      )..setWorkspace(workspaceUuid);
      final router = GoRouter(
        initialLocation: '/',
        routes: [
          GoRoute(
            path: '/',
            builder: (_, _) => const Scaffold(body: Text('Home marker')),
          ),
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

      addTearDown(() async {
        await tester.pumpWidget(const SizedBox.shrink());
        await tester.pump();
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 800)),
        );
        await tester.pump(const Duration(seconds: 11));
        router.dispose();
        auth.dispose();
        peek.dispose();
        AppDatabase.reset();
        await tester.runAsync(() => database.close());
        await tester.runAsync(() => tempDir.delete(recursive: true));
      });

      await tester.pumpWidget(
        MultiProvider(
          providers: [
            ChangeNotifierProvider<AuthProvider>.value(value: auth),
            ChangeNotifierProvider<SettingsProvider>(
              create: (_) => SettingsProvider(prefs),
            ),
            Provider<SharedPreferences>.value(value: prefs),
            ChangeNotifierProvider<RecordingController>(
              create: (_) => RecordingController(backend: _FakeAudio()),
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

      unawaited(router.push('${Routes.editor}/$pageId'));
      for (var i = 0; i < 80; i++) {
        final found = find.byWidgetPredicate(
          (w) =>
              w is RichText &&
              w.text.toPlainText().contains('Editable block body'),
        );
        if (found.evaluate().isNotEmpty) break;
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 40)),
        );
        await tester.pump(const Duration(milliseconds: 40));
      }

      final blockText = find.byWidgetPredicate(
        (w) =>
            w is RichText &&
            w.text.toPlainText().contains('Editable block body'),
      );
      expect(blockText, findsWidgets);
      await tester.tap(blockText.first);
      await tester.pump();

      final blockEditor = find.byWidgetPredicate(
        (w) =>
            w is EditableText &&
            w.controller.text.contains('Editable block body'),
      );
      expect(blockEditor, findsOneWidget);

      // First Android Back: must exit block edit mode, keep the page open.
      await tester.binding.handlePopRoute();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(blockEditor, findsNothing);
      expect(find.byType(NodeEditorScreen), findsOneWidget);

      // Second Android Back: leaves the editor route.
      await tester.binding.handlePopRoute();
      for (var i = 0; i < 40; i++) {
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 30)),
        );
        await tester.pump(const Duration(milliseconds: 30));
        if (find.byType(NodeEditorScreen).evaluate().isEmpty) break;
      }
      expect(find.byType(NodeEditorScreen), findsNothing);
      expect(find.text('Home marker'), findsOneWidget);
    });
  });
}

class _ExitTestSyncService extends SyncV2Service {
  _ExitTestSyncService({required super.database})
    : super(
        dio: Dio(BaseOptions(baseUrl: 'https://notees.example.com/api')),
        clientId: '40000000-0000-4000-8000-000000000099',
      );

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
    return OperationIntent(
      type: type,
      clientId: 'test-client',
      seq: 1,
      nodeUuid: nodeUuid,
      contentAst: contentAst,
      name: name,
    );
  }

  @override
  Future<List<String>> flush() async => const [];

  @override
  Future<void> pull({bool ignoreSnapshot = false}) async {}

  @override
  Future<String?> getWorkspaceId() async =>
      '10000000-0000-4000-8000-000000000001';
}

class _ExitTestAuth extends AuthProvider {
  _ExitTestAuth({
    required super.serverRepository,
    required super.secureStorage,
    required super.prefs,
    required this.service,
    required this.fakeDio,
  });

  final SyncV2Service service;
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
  String? get activeWorkspaceId => '10000000-0000-4000-8000-000000000001';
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

class _FakeAudio implements AudioRecorderBackend {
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
