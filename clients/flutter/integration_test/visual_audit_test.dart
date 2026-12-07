// Per-screen visual-audit captures of the real app running under a Linux
// desktop compositor (niri). The test drives the real [NoteesApp] exactly
// like a user (ffi SQLite stands in for the platform SQLCipher store,
// [AuthProvider.loginLocally] supplies a signed-in local session, seeded
// through the same relay-op path the app itself uses), then PAUSES at each
// step and hands a ready-file to an external capture loop, which floats and
// resizes the real window and screenshots it window-by-window.
//
// Without a capture loop (CI, flutter-tester) every pause times out after
// ~12s and the flow still runs end to end — the assertions below stay live.
// Extends the scripts/screenshots/run.sh pattern with the sync surfaces
// (catch-up overlay arms, offline banner, Settings → Sync) and wide-layout
// passes. Capture protocol: ready/<name> carries an optional "<w>x<h>" size
// spec ("" = keep); the loop writes captures and moves the file to done/.

import 'dart:async';
import 'dart:io';

import 'package:connectivity_plus_platform_interface/connectivity_plus_platform_interface.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:integration_test/integration_test.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider_platform_interface/path_provider_platform_interface.dart';
import 'package:plugin_platform_interface/plugin_platform_interface.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

import 'package:notees/app.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/core/routing/router.dart';
import 'package:notees/core/secure/secure_storage.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/core/utils/date_uuid.dart';
import 'package:notees/core/utils/uuid7.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/pending_asset_repository.dart';
import 'package:notees/data/repositories/server_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/features/auth/providers/auth_provider.dart';
import 'package:notees/features/home/providers/sync_status_provider.dart';
import 'package:notees/features/settings/widgets/pending_uploads_tile.dart';

const _auditDir = '/tmp/notees-visual-audit';
const _pauseTimeout = Duration(seconds: 12);

/// Always-online until a test says otherwise.
final _connectivity = _AuditConnectivityPlatform();

bool _seeded = false;

Future<void> main() async {
  final binding = IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  Future<void> capture(String name) async {
    try {
      final bytes = await binding.takeScreenshot(name);
      debugPrint('📸 $name (${bytes.length} bytes)');
    } catch (e) {
      debugPrint('⚠️ device screenshot "$name" skipped: $e');
    }
  }

  /// Pause until the external capture loop has screenshotted this step.
  /// [size] asks the loop to float/resize the window ("430x932"); pass null
  /// to keep the current size. Times out and continues when no loop runs.
  Future<void> pause(String name, {String? size}) async {
    final ready = File('$_auditDir/ready/$name');
    final done = File('$_auditDir/done/$name');
    ready.parent.createSync(recursive: true);
    done.parent.createSync(recursive: true);
    if (done.existsSync()) done.deleteSync();
    await ready.writeAsString(size ?? '');
    final deadline = DateTime.now().add(_pauseTimeout);
    while (!done.existsSync()) {
      if (DateTime.now().isAfter(deadline)) {
        debugPrint('⚠️ capture $name timed out; continuing without it');
        return;
      }
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
  }

  Future<void> waitUntil(
    WidgetTester tester,
    bool Function() condition,
  ) async {
    for (var i = 0; i < 40; i++) {
      await tester.pump(const Duration(milliseconds: 200));
      if (condition()) return;
    }
    throw StateError('timed out waiting for condition');
  }

  /// Boots the real app and lands in the local session's main shell,
  /// seeding the demo workspace on first boot.
  Future<AuthProvider> boot(WidgetTester tester) async {
    _connectivity.emit([ConnectivityResult.wifi]);
    final tempDir = Directory.systemTemp.createTempSync('notees_visual_audit');
    sqfliteFfiInit();
    AppDatabase.debugDatabaseFactory = databaseFactoryFfi;
    PathProviderPlatform.instance = _FakePathProviderPlatform(tempDir.path);

    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    const notificationsChannel =
        MethodChannel('dexterous.com/flutter/local_notifications');
    messenger.setMockMethodCallHandler(notificationsChannel, (call) async {
      if (call.method == 'initialize') return true;
      return null;
    });
    ConnectivityPlatform.instance = _connectivity;
    const intentsChannel = MethodChannel('com.notees.notees/intents');
    messenger.setMockMethodCallHandler(intentsChannel, (call) async {
      switch (call.method) {
        case 'getPendingQuickNoteTile':
        case 'getPendingAudioNoteTile':
          return false;
        default:
          return null;
      }
    });

    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    addTearDown(() => debugDefaultTargetPlatformOverride = null);

    SharedPreferences.setMockInitialValues(const {
      'onboarding_completed': true,
    });
    final prefs = await SharedPreferences.getInstance();
    await tester.pumpWidget(NoteesApp(
      prefs: prefs,
      serverRepository: ServerRepository(prefs: prefs),
      secureStorage: const SecureStorage(),
    ));
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump(const Duration(milliseconds: 300));

    if (tester.any(find.text('Continue offline'))) {
      await tester.tap(find.text('Continue offline'));
    }
    await waitUntil(tester, () => tester.any(find.byType(NavigationBar)));

    final ctx = tester.element(find.byType(MaterialApp));
    final auth = ctx.read<AuthProvider>();
    if (!_seeded) {
      await _seedAuditData(auth);
      _seeded = true;
      // Let the store-change bus subscribers settle on the seeded data.
      await tester.pump(const Duration(milliseconds: 400));
    }
    return auth;
  }

  BuildContext shellContext(WidgetTester tester) =>
      tester.element(find.byType(NavigationBar));

  Future<void> popTop(WidgetTester tester) async {
    GoRouter.of(shellContext(tester)).pop();
    await tester.pump(const Duration(milliseconds: 400));
  }

  testWidgets('audit: home', (tester) async {
    await boot(tester);
    await waitUntil(tester, () => tester.any(find.text(_todayLabel())));
    await pause('01-home', size: '430x932');
    await capture('01-home');
  });

  testWidgets('audit: today editor', (tester) async {
    await boot(tester);
    await waitUntil(tester, () => tester.any(find.text(_todayLabel())));
    await tester.tap(find.text(_todayLabel()));
    await waitUntil(
      tester,
      () => tester.any(_richTextContaining('Morning walk')),
    );
    await pause('02-editor-today', size: '430x932');
    await capture('02-editor-today');
    await popTop(tester);
  });

  testWidgets('audit: tasks', (tester) async {
    await boot(tester);
    await tester.tap(find.text('Tasks'));
    await waitUntil(tester, () => tester.any(find.byTooltip('Create task')));
    await pause('03-tasks', size: '430x932');
    await capture('03-tasks');
    await tester.tap(find.byTooltip('Create task'));
    await tester.pump(const Duration(milliseconds: 400));
    await pause('04-task-create-sheet', size: '430x932');
    await capture('04-task-create-sheet');
    await popTop(tester);
  });

  testWidgets('audit: journal + calendar', (tester) async {
    await boot(tester);
    await tester.tap(find.text('Journal'));
    await waitUntil(tester, () => tester.any(find.text('Recent entries')));
    await pause('05-journal', size: '430x932');
    await capture('05-journal');
    await tester.tap(find.byTooltip('Jump to date'));
    await waitUntil(tester, () => tester.any(find.text('Jump to journal')));
    await pause('06-journal-calendar', size: '430x932');
    await capture('06-journal-calendar');
    await tester.tap(find.byTooltip('Close'));
    await tester.pump(const Duration(milliseconds: 300));
  });

  testWidgets('audit: library', (tester) async {
    await boot(tester);
    await tester.tap(find.text('Library'));
    await waitUntil(tester, () => tester.any(find.text('All pages')));
    await pause('07-library', size: '430x932');
    await capture('07-library');
    await tester.tap(find.text('All classes'));
    await tester.pump(const Duration(milliseconds: 500));
    await pause('08-library-classes', size: '430x932');
    await capture('08-library-classes');
  });

  testWidgets('audit: command palette', (tester) async {
    await boot(tester);
    await tester.tap(find.text('Search'));
    await waitUntil(tester, () => tester.any(find.text('Go to inbox')));
    await pause('09-command-palette', size: '430x932');
    await capture('09-command-palette');
    await tester.enterText(find.byType(TextField).first, 'recipe');
    await tester.pump(const Duration(milliseconds: 600));
    await pause('10-command-palette-query', size: '430x932');
    await capture('10-command-palette-query');
    await popTop(tester);
  });

  testWidgets('audit: favorites page editor', (tester) async {
    await boot(tester);
    await waitUntil(tester, () => tester.any(find.text(_todayLabel())));
    await tester.scrollUntilVisible(
      find.text('Reading list'),
      300,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.tap(find.text('Reading list'));
    await waitUntil(tester, () => tester.any(find.text('Sourdough notes')));
    await pause('11-editor-page', size: '430x932');
    await capture('11-editor-page');
    await popTop(tester);
  });

  testWidgets('audit: cards', (tester) async {
    await boot(tester);
    GoRouter.of(shellContext(tester)).push(Routes.cards);
    await tester.pump(const Duration(milliseconds: 600));
    await pause('12-cards', size: '430x932');
    await capture('12-cards');
    await popTop(tester);
  });

  testWidgets('audit: graph', (tester) async {
    await boot(tester);
    GoRouter.of(shellContext(tester)).push(Routes.graph);
    await tester.pump(const Duration(milliseconds: 1200));
    await pause('13-graph', size: '430x932');
    await capture('13-graph');
    await popTop(tester);
  });

  testWidgets('audit: notifications', (tester) async {
    await boot(tester);
    GoRouter.of(shellContext(tester)).push(Routes.notifications);
    await tester.pump(const Duration(milliseconds: 600));
    await pause('14-notifications', size: '430x932');
    await capture('14-notifications');
    await popTop(tester);
  });

  testWidgets('audit: trash and archived', (tester) async {
    await boot(tester);
    GoRouter.of(shellContext(tester)).push(Routes.trash);
    await tester.pump(const Duration(milliseconds: 600));
    await pause('15-trash', size: '430x932');
    await capture('15-trash');
    await popTop(tester);
    GoRouter.of(shellContext(tester)).push(Routes.archived);
    await tester.pump(const Duration(milliseconds: 600));
    await pause('16-archived', size: '430x932');
    await capture('16-archived');
    await popTop(tester);
  });

  testWidgets('audit: quick capture sheet', (tester) async {
    await boot(tester);
    await tester.tap(find.byTooltip('Capture'));
    await tester.pump(const Duration(milliseconds: 500));
    await pause('17-quick-capture', size: '430x932');
    await capture('17-quick-capture');
    await popTop(tester);
  });

  testWidgets('audit: settings and sync section', (tester) async {
    await boot(tester);
    GoRouter.of(shellContext(tester)).push(Routes.settings);
    await waitUntil(tester, () => tester.any(find.text('Appearance')));
    await pause('18-settings-top', size: '430x932');
    await capture('18-settings-top');
    await tester.scrollUntilVisible(
      find.text('Upload workspace snapshot'),
      250,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pump(const Duration(milliseconds: 300));
    await pause('19-settings-sync', size: '430x932');
    await capture('19-settings-sync');

    // The dead-letter sheet with representative rows (pure presentation —
    // no drain side effects in local mode).
    final failed = PendingAssetRow(
      id: 'audit-failed-1',
      localPath: '/tmp/audit-recording.m4a',
      mime: 'audio/mp4',
      originalName: 'Recording — team sync.m4a',
      sizeBytes: 812_334,
      state: 'failed',
      retryCount: 6,
      lastError: 'Attach failed: target node not found (404)',
      createdAt: DateTime.now().millisecondsSinceEpoch,
    );
    await showModalBottomSheet<void>(
      context: shellContext(tester),
      showDragHandle: true,
      builder: (_) => PendingUploadsSheet(
        pendingCount: 2,
        failed: [failed],
        onRetry: (_) async {},
        onDiscard: (_) async {},
      ),
    );
    await tester.pump(const Duration(milliseconds: 400));
    await pause('20-pending-uploads-sheet', size: '430x932');
    await capture('20-pending-uploads-sheet');
    await popTop(tester);

    // Rebuild confirm sheet (cancelled — no rebuild runs).
    await tester.tap(find.text('Rebuild local data'));
    await tester.pump(const Duration(milliseconds: 400));
    await pause('21-rebuild-confirm', size: '430x932');
    await capture('21-rebuild-confirm');
    await tester.tap(find.text('Cancel'));
    await tester.pump(const Duration(milliseconds: 300));
  });

  testWidgets('audit: sync surfaces', (tester) async {
    await boot(tester);
    final ctx = shellContext(tester);
    final status = ctx.read<SyncStatusProvider>();

    status.beginCatchUp();
    status.updateProgress(42, 180);
    await tester.pump(const Duration(milliseconds: 400));
    await pause('22-sync-overlay-progress', size: '430x932');
    await capture('22-sync-overlay-progress');
    status.endCatchUp();
    await tester.pump(const Duration(milliseconds: 300));

    status.failCatchUp(
      'DioException [bad response]: null 502 Bad Gateway ... long raw dump',
    );
    await tester.pump(const Duration(milliseconds: 400));
    await pause('23-sync-overlay-error', size: '430x932');
    await capture('23-sync-overlay-error');
    status.dismissError();
    await tester.pump(const Duration(milliseconds: 300));
  });

  testWidgets('audit: offline banner', (tester) async {
    await boot(tester);
    _connectivity.emit([ConnectivityResult.none]);
    await tester.pump(const Duration(milliseconds: 700));
    await pause('24-offline-banner', size: '430x932');
    await capture('24-offline-banner');
    // Restore connectivity; pump past any transient snack bars so the next
    // test boots clean.
    _connectivity.emit([ConnectivityResult.wifi]);
    await tester.pump(const Duration(milliseconds: 500));
    await tester.pump(const Duration(seconds: 5));
  });

  testWidgets('audit: wide rail pass', (tester) async {
    await boot(tester);
    await waitUntil(tester, () => tester.any(find.text(_todayLabel())));
    await pause('30-home-wide', size: '1120x840');
    await capture('30-home-wide');
    GoRouter.of(shellContext(tester)).push(Routes.settings);
    await waitUntil(tester, () => tester.any(find.text('Appearance')));
    await pause('31-settings-wide', size: '1120x840');
    await capture('31-settings-wide');
  });
}

String _todayLabel() => DateFormat.yMMMMEEEEd().format(DateTime.now());

Finder _richTextContaining(String text) => find.byWidgetPredicate(
      (w) => w is RichText && w.text.toPlainText().contains(text),
    );

class _FakePathProviderPlatform extends PathProviderPlatform
    with MockPlatformInterfaceMixin {
  _FakePathProviderPlatform(this._tempDir);

  final String _tempDir;

  @override
  Future<String?> getApplicationDocumentsPath() async => _tempDir;
}

class _AuditConnectivityPlatform extends ConnectivityPlatform
    with MockPlatformInterfaceMixin {
  final _controller = StreamController<List<ConnectivityResult>>.broadcast();
  List<ConnectivityResult> _current = [ConnectivityResult.wifi];

  void emit(List<ConnectivityResult> value) {
    _current = value;
    if (_controller.hasListener) _controller.add(value);
  }

  @override
  Future<List<ConnectivityResult>> checkConnectivity() async => _current;

  @override
  Stream<List<ConnectivityResult>> get onConnectivityChanged =>
      _controller.stream;
}

/// Seeds the demo workspace: journal history, a rich daily note, pages,
/// tasks, inbox items, and two user classes with members — all through the
/// app's own relay-op path.
Future<void> _seedAuditData(AuthProvider auth) async {
  final sync = auth.syncService;
  if (sync == null) {
    fail('local session has no sync service; cannot seed audit data');
  }
  final workspaceId = await sync.getWorkspaceId();
  if (workspaceId == null) {
    fail('local session has no workspace; cannot seed audit data');
  }
  final today = DateTime.now();
  String dayLabel(DateTime date) =>
      '${date.year.toString().padLeft(4, '0')}-'
      '${date.month.toString().padLeft(2, '0')}-'
      '${date.day.toString().padLeft(2, '0')}';

  Future<void> create({
    required String uuid,
    required String title,
    List<String> classIds = const [],
    String? parentId,
    List<Map<String, dynamic>>? contentAst,
  }) async {
    await sync.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: uuid,
        isEmbedded: parentId == null ? false : null,
        name: contentAst == null ? title : null,
        contentAst: contentAst,
        classIds: classIds.isEmpty ? null : classIds,
        parentId: parentId,
      ),
      affectedNodeIds: [uuid],
    );
  }

  // Five journal days; bodies on the two most recent.
  for (var i = 0; i < 5; i++) {
    final day = today.subtract(Duration(days: i));
    await create(
      uuid: dateToDayUuid(day),
      title: dayLabel(day),
      classIds: [SystemClassUuids.day],
    );
  }
  final todayUuid = dateToDayUuid(today);
  await create(
    uuid: Uuid7.generate(),
    title: '',
    parentId: todayUuid,
    contentAst: AstBuilder.parseInline(
      '**Morning walk:** 5km along the river before standup',
    ),
  );
  await create(
    uuid: Uuid7.generate(),
    title: 'Ideas: screenshot harness for visual review',
    parentId: todayUuid,
  );
  await create(
    uuid: Uuid7.generate(),
    title: 'Call Sam about the Atlas backup schedule',
    parentId: todayUuid,
  );
  final yesterdayUuid = dateToDayUuid(today.subtract(const Duration(days: 1)));
  await create(
    uuid: Uuid7.generate(),
    title: 'Read 20 pages of "The Design of Everyday Things"',
    parentId: yesterdayUuid,
  );

  // Pages: favorites with children, a recipe, plain pages.
  final readingList = Uuid7.generate();
  final meetingNotes = Uuid7.generate();
  final recipe = Uuid7.generate();
  await create(uuid: readingList, title: 'Reading list');
  await create(uuid: meetingNotes, title: 'Meeting notes');
  await create(uuid: recipe, title: 'Recipe — tortilla de patatas');
  await create(uuid: Uuid7.generate(), title: 'Sourdough notes',
      parentId: readingList);
  await create(uuid: Uuid7.generate(), title: 'Deep Work — notes',
      parentId: readingList);
  await create(uuid: Uuid7.generate(), title: 'Align on Q1 roadmap',
      parentId: meetingNotes);
  await create(uuid: Uuid7.generate(), title: '3 eggs, 2 potatoes, 1 onion',
      parentId: recipe);
  await create(uuid: Uuid7.generate(), title: 'Low heat, 8 minutes per side',
      parentId: recipe);
  await create(uuid: Uuid7.generate(), title: 'Project Atlas overview');

  // Tasks.
  await create(
    uuid: Uuid7.generate(),
    title: 'Water the plants',
    classIds: [SystemClassUuids.task],
  );
  await create(
    uuid: Uuid7.generate(),
    title: 'Reply to Sam about the trip',
    classIds: [SystemClassUuids.task],
  );
  await create(
    uuid: Uuid7.generate(),
    title: 'Book dentist appointment',
    classIds: [SystemClassUuids.task],
  );
  await create(
    uuid: Uuid7.generate(),
    title: 'Renew Tailscale certs on the fleet',
    classIds: [SystemClassUuids.task],
  );

  // Inbox items.
  await create(
    uuid: Uuid7.generate(),
    title: 'Buy oat milk',
    parentId: SystemPageUuids.inbox,
  );
  await create(
    uuid: Uuid7.generate(),
    title: 'Idea: quick-capture home screen tile',
    parentId: SystemPageUuids.inbox,
  );
  await create(
    uuid: Uuid7.generate(),
    title: 'Screenshot: calendar month polish',
    parentId: SystemPageUuids.inbox,
  );
  await create(
    uuid: Uuid7.generate(),
    title: 'Link: github.com/flutter/flutter',
    parentId: SystemPageUuids.inbox,
  );

  // Two user classes with members (Library → All classes).
  final books = Uuid7.generate();
  final people = Uuid7.generate();
  await sync.emitLocal(
    opType: 'class.create',
    payload: OperationPayloads.classCreate(
      classId: books,
      name: 'Books',
      icon: 'book',
      color: 'blue',
    ),
    affectedNodeIds: [books],
  );
  await sync.emitLocal(
    opType: 'class.create',
    payload: OperationPayloads.classCreate(
      classId: people,
      name: 'People',
      icon: 'account',
    ),
    affectedNodeIds: [people],
  );
  await create(
    uuid: Uuid7.generate(),
    title: 'The Design of Everyday Things',
    classIds: [books],
  );
  await create(
    uuid: Uuid7.generate(),
    title: 'Deep Work',
    classIds: [books],
  );
  await create(
    uuid: Uuid7.generate(),
    title: 'Sam Rivera',
    classIds: [people],
  );

  // Favorites.
  final actorId = sync.hasUserActor ? sync.actorId : null;
  await sync.cache.addFavorite(workspaceId, readingList, actorId: actorId);
  await sync.cache.addFavorite(workspaceId, meetingNotes, actorId: actorId);
  await sync.cache.addFavorite(workspaceId, todayUuid, actorId: actorId);
}
