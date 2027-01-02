import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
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
import 'package:notees/features/editor/widgets/comments_section.dart';
import 'package:notees/features/editor/widgets/editor_inline_toolbar.dart';
import 'package:notees/features/editor/widgets/local_graph_section.dart';
import 'package:notees/features/editor/widgets/page_reference_sections.dart';
import 'package:notees/features/editor/widgets/version_history_section.dart';
import 'package:notees/features/peek/services/peek_stack_controller.dart';
import 'package:notees/features/record/recording_backend.dart';
import 'package:notees/features/record/recording_controller.dart';
import 'package:notees/features/settings/providers/settings_provider.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _workspaceUuid = '10000000-0000-4000-8000-000000000001';
const _pageId = '30000000-0000-4000-8000-0000000000a1';
const _alphaId = '40000000-0000-4000-8000-0000000000b1';
const _betaId = '40000000-0000-4000-8000-0000000000b2';
const _betaChildId = '40000000-0000-4000-8000-0000000000b3';
const _gammaId = '40000000-0000-4000-8000-0000000000b4';
const _headingId = '40000000-0000-4000-8000-0000000000b5';

String _textTokens(String text) => jsonEncode([
  {'type': 'text', 'text': text},
]);

Finder _richText(String text) => find.byWidgetPredicate(
  (w) => w is RichText && w.text.toPlainText() == text,
);

class _OfflineHttpAdapter implements HttpClientAdapter {
  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<List<int>>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    return ResponseBody.fromString(
      jsonEncode({'detail': 'offline test adapter'}),
      400,
      headers: {
        Headers.contentTypeHeader: [Headers.jsonContentType],
      },
    );
  }

  @override
  void close({bool force = false}) {}
}

class _TabsSyncService extends SyncV2Service {
  _TabsSyncService({required super.database})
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
  Future<String?> getWorkspaceId() async => _workspaceUuid;
}

class _TabsAuth extends AuthProvider {
  _TabsAuth({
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

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  Future<void> pumpEditor(WidgetTester tester, {required Size size}) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1;

    late final SharedPreferences prefs;
    late final Directory tempDir;
    late final AppDatabase database;
    late final _TabsSyncService syncService;
    await tester.runAsync(() async {
      SharedPreferences.setMockInitialValues({});
      prefs = await SharedPreferences.getInstance();
      tempDir = await Directory.systemTemp.createTemp('node_view_tabs');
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
      syncService = _TabsSyncService(database: database);

      await syncService.cache.upsert(
        Node(
          id: 1,
          uuid: _pageId,
          name: _textTokens('Page title'),
          displayName: 'Page title',
          isPage: true,
        ),
      );
      final seedBlocks = <(String, String, String, String, String)>[
        (_alphaId, 'Alpha block', _pageId, 'a0', _textTokens('Alpha block')),
        (_betaId, 'Beta block', _pageId, 'a1', _textTokens('Beta block')),
        (_betaChildId, 'Beta child', _betaId, 'a0', _textTokens('Beta child')),
        (_gammaId, 'Gamma block', _pageId, 'a2', _textTokens('Gamma block')),
        (
          _headingId,
          'Heading One',
          _pageId,
          'a3',
          jsonEncode([
            {
              'type': 'heading',
              'level': 2,
              'children': [
                {'type': 'text', 'text': 'Heading One'},
              ],
            },
          ]),
        ),
      ];
      var seq = 1.0;
      for (final (uuid, plain, parent, position, name) in seedBlocks) {
        await syncService.cache.upsert(
          Node(
            id: 10 + seq.toInt(),
            uuid: uuid,
            name: name,
            displayName: plain,
            parentUuid: parent,
            position: position,
            sequence: seq++,
          ),
        );
      }
    });

    final fakeDio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'))
      ..httpClientAdapter = _OfflineHttpAdapter();
    final auth = _TabsAuth(
      serverRepository: ServerRepository(prefs: prefs),
      secureStorage: const SecureStorage(),
      prefs: prefs,
      service: syncService,
      fakeDio: fakeDio,
    );
    final peek = PeekStackController(
      prefs: prefs,
      cacheProvider: () => syncService.cache,
      dateFormatProvider: () => 'YYYY/MM/DD',
    )..setWorkspace(_workspaceUuid);

    addTearDown(() async {
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 900)),
      );
      await tester.pump(const Duration(seconds: 11));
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
        child: MaterialApp(home: NodeEditorScreen(nodeUuid: _pageId)),
      ),
    );

    await _settleWithAsync(tester, turns: 30, stepMs: 40);
    expect(_richText('Alpha block'), findsOneWidget);
  }

  testWidgets(
    'tabs render Blocks by default, lazy-build tabs, exit edit on switch, and keep drafts at 360x640',
    (tester) async {
      addTearDown(tester.view.reset);
      await pumpEditor(tester, size: const Size(360, 640));

      expect(find.byType(TabBar), findsOneWidget);
      final tabBar = tester.widget<TabBar>(find.byType(TabBar));
      expect(tabBar.controller!.index, 0);
      expect(find.text('Blocks'), findsOneWidget);
      expect(find.text('Properties'), findsOneWidget);
      expect(find.text('Relations'), findsOneWidget);
      expect(find.byType(LocalGraphSection, skipOffstage: false), findsNothing);
      expect(tester.takeException(), isNull);

      await tester.tap(_richText('Beta block'));
      await tester.pump();
      expect(find.byType(TextField), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'Beta draft preserved');
      await tester.pump();

      await tester.tap(find.widgetWithText(Tab, 'Properties'));
      await _settleWithAsync(tester, turns: 12, stepMs: 80);

      expect(tabBar.controller!.index, 1);
      expect(find.byType(EditorInlineToolbar), findsNothing);
      expect(find.text('Properties'), findsNWidgets(2));
      expect(
        find.byType(LocalGraphSection, skipOffstage: false),
        findsNothing,
        reason: 'Relations tab must not build before first visit',
      );
      expect(tester.takeException(), isNull);

      await tester.tap(find.widgetWithText(Tab, 'Relations'));
      await _settleWithAsync(tester, turns: 12, stepMs: 80);

      expect(tabBar.controller!.index, 2);
      expect(find.text('Properties'), findsOneWidget);
      expect(find.byType(LocalGraphSection), findsOneWidget);
      expect(
        find.byType(PageReferenceSections, skipOffstage: false),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);

      await tester.scrollUntilVisible(
        find.text('Comments'),
        200,
        scrollable: find.byType(Scrollable).last,
      );
      await tester.pump();
      expect(find.byType(CommentsSection), findsOneWidget);
      expect(find.byType(VersionHistorySection), findsOneWidget);
      expect(tester.takeException(), isNull);

      await tester.tap(find.widgetWithText(Tab, 'Blocks'));
      await _settleWithAsync(tester, turns: 8, stepMs: 60);

      expect(tabBar.controller!.index, 0);
      expect(_richText('Beta draft preserved'), findsOneWidget);
      expect(find.byType(TextField), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('TOC jump from Relations tab switches back to Blocks tab', (
    tester,
  ) async {
    addTearDown(tester.view.reset);
    await pumpEditor(tester, size: const Size(800, 900));
    final tabBar = tester.widget<TabBar>(find.byType(TabBar));

    await tester.tap(find.widgetWithText(Tab, 'Relations'));
    await _settleWithAsync(tester, turns: 10, stepMs: 60);
    expect(tabBar.controller!.index, 2);

    final tocHeader = find.text('Table of content');
    await tester.scrollUntilVisible(
      tocHeader,
      150,
      scrollable: find.byType(Scrollable).last,
    );
    await tester.tap(tocHeader);
    await tester.pump();
    final tocItem = find.widgetWithText(InkWell, 'Heading One');
    expect(tocItem, findsOneWidget);
    await tester.tap(tocItem);
    await _settleWithAsync(tester, turns: 6, stepMs: 60);

    expect(tabBar.controller!.index, 0);
    expect(_richText('Heading One'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'Ctrl+tap enters selection mode, Shift+tap range selects visible blocks, Escape exits',
    (tester) async {
      addTearDown(tester.view.reset);
      await pumpEditor(tester, size: const Size(900, 1000));

      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.tap(_richText('Alpha block'));
      await tester.pump();
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pump();

      expect(find.text('1 selected'), findsOneWidget);
      expect(find.byType(EditorInlineToolbar), findsNothing);
      expect(find.byType(TextField), findsNothing);

      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.tapAt(tester.getCenter(_richText('Gamma block')));
      await tester.pump();
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      await tester.pump();

      // Visible order: Alpha, Beta, Beta child (nested), Gamma -> 4 blocks.
      expect(find.text('4 selected'), findsOneWidget);

      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await _settleWithAsync(tester, turns: 4, stepMs: 50);

      expect(find.text('4 selected'), findsNothing);
      expect(find.byTooltip('Clear selection'), findsNothing);

      // Re-enter via Ctrl+tap, then tapping the last selected row off exits.
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.tap(_richText('Alpha block'));
      await tester.pump();
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pump();
      expect(find.text('1 selected'), findsOneWidget);

      await tester.tapAt(tester.getCenter(_richText('Alpha block')));
      await tester.pump();
      expect(find.byTooltip('Clear selection'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );
}

Future<void> _settleWithAsync(
  WidgetTester tester, {
  required int turns,
  required int stepMs,
}) async {
  for (var i = 0; i < turns; i++) {
    await tester.runAsync(
      () => Future<void>.delayed(Duration(milliseconds: stepMs)),
    );
    await tester.pump(Duration(milliseconds: stepMs));
  }
}
