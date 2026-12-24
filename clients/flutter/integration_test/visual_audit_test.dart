// Per-screen visual-audit captures of the real app running under a Linux
// desktop compositor (niri). ONE boot of the real [NoteesApp], driven exactly
// like a user; the walk pauses at each step and hands a ready-file to an
// external capture loop, which floats and resizes the real window and
// screenshots it window-by-window. Without a capture loop (CI,
// flutter-tester) every pause times out after ~12s and the flow still runs —
// the step wrappers keep going after individual failures.
//
// Two modes, selected by environment (never hardcode credentials here):
//   NOTEES_AUDIT_SERVER/USER/PASSWORD/[WORKSPACE] — real-server walk: server
//     setup → sign in → open the named workspace → first-sync overlay →
//     screens with real synced data. READ-ONLY: no capture/task/rebuild row
//     is ever confirmed; the only writes are the app's own boot behavior.
//   (absent) — local walk against ffi SQLite with seeded demo data.
//
// Capture protocol: ready/<name> carries an optional "<w>x<h>" size spec
// (empty = keep); the loop writes captures and moves the file to done/.

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:archive/archive.dart';
import 'package:connectivity_plus_platform_interface/connectivity_plus_platform_interface.dart';
import 'package:cryptography/cryptography.dart';
import 'package:dio/dio.dart';
import 'package:file_selector_platform_interface/file_selector_platform_interface.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:integration_test/integration_test.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider_platform_interface/path_provider_platform_interface.dart';
import 'package:plugin_platform_interface/plugin_platform_interface.dart';
import 'package:printing/printing.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart' as share_plus;
import 'package:share_plus_platform_interface/share_plus_platform_interface.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

import 'package:notees/app.dart';
import 'package:notees/core/api/error_reporter.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/core/crypto/crypto_custody.dart';
import 'package:notees/core/routing/router.dart';
import 'package:notees/core/secure/secure_storage.dart';
import 'package:notees/core/theme/theme_builder.dart';
import 'package:notees/core/theme/theme_provider.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/core/utils/date_uuid.dart';
import 'package:notees/core/utils/uuid7.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/data/repositories/pending_asset_repository.dart';
import 'package:notees/data/repositories/plugin_repository.dart';
import 'package:notees/data/repositories/workflow_rule_repository.dart';
import 'package:notees/data/repositories/relay_ws_client.dart';
import 'package:notees/data/repositories/server_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/models/contact_entry.dart';
import 'package:notees/domain/services/board_rank.dart';
import 'package:notees/domain/services/contact_service.dart';
import 'package:notees/domain/services/confidential_share.dart';
import 'package:notees/domain/services/recurrence_rr5.dart';
import 'package:notees/domain/services/keyring_crypto.dart';
import 'package:notees/domain/services/source_resolver_service.dart';
import 'package:notees/domain/services/shared_space_runtime_registry.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/domain/services/table_xlsx.dart';
import 'package:notees/domain/services/workflow_service.dart';
import 'package:notees/features/auth/providers/auth_provider.dart';
import 'package:notees/features/assets/screens/assets_screen.dart';
import 'package:notees/features/cards/screens/cards_screen.dart';
import 'package:notees/features/contacts/screens/contacts_screen.dart';
import 'package:notees/features/editor/screens/node_editor_screen.dart';
import 'package:notees/features/editor/widgets/block_tree_editor.dart';
import 'package:notees/features/editor/widgets/embed_ref_view.dart';
import 'package:notees/features/editor/widgets/editor_inline_toolbar.dart';
import 'package:notees/features/editor/widgets/property_value_cell.dart';
import 'package:notees/features/editor/widgets/table_grid_editor.dart';
import 'package:notees/features/editor/widgets/templates_section.dart';
import 'package:notees/features/graph/screens/graph_screen.dart';
import 'package:notees/features/search/screens/search_screen.dart';
import 'package:notees/features/graph/widgets/graph_canvas.dart';
import 'package:notees/features/home/providers/open_nodes_provider.dart';
import 'package:notees/features/home/providers/sync_status_provider.dart';
import 'package:notees/features/settings/widgets/pending_uploads_tile.dart';
import 'package:notees/features/sources/screens/sources_screen.dart';
import 'package:notees/features/shares/widgets/shares_bottom_sheet.dart';
import 'package:notees/shared/views/collection_grouped_view.dart';
import 'package:notees/shared/views/node_list_view.dart';
import 'package:notees/shared/views/node_gantt_view.dart';
import 'package:notees/shared/views/node_pivot_view.dart';
import 'package:notees/shared/views/node_table_view.dart';
import 'package:notees/shared/widgets/skeletons.dart';
import 'package:notees/shared/widgets/sync_status.dart';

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
  /// [size] asks the loop to float/resize the window ("430x932"); null keeps
  /// the current size. Times out and continues when no loop runs.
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

  Future<void> pump(
    WidgetTester tester, [
    Duration d = const Duration(milliseconds: 300),
  ]) => tester.pump(d);

  Future<void> waitUntil(
    WidgetTester tester,
    bool Function() condition, {
    Duration step = const Duration(milliseconds: 250),
    int maxSteps = 40,
    String waitingFor = '',
  }) async {
    for (var i = 0; i < maxSteps; i++) {
      await tester.pump(step);
      if (condition()) return;
    }
    throw StateError(
      'timed out waiting for ${waitingFor.isEmpty ? 'condition' : waitingFor}',
    );
  }

  var stepFailed = false;

  Future<void> step(String name, Future<void> Function() body) async {
    if (Platform.environment['NOTEES_AUDIT_EDITOR_ONLY'] == '1' &&
        name != 'connect and sign in' &&
        name != 'first sync' &&
        name != 'home' &&
        name != 'editor (today or first page)') {
      return;
    }
    try {
      await body();
      debugPrint('✅ $name');
    } catch (e, stack) {
      stepFailed = true;
      debugPrint('❌ $name failed: $e\n$stack');
    }
  }

  /// A context below the router: the navigator key the router registers
  /// (the app.dart pattern for acting from above the tree), with the
  /// MaterialApp element as fallback. Never throws for route ops.
  BuildContext shellContext(WidgetTester tester) =>
      apiErrorNavigatorKey.currentContext ??
      tester.element(find.byType(MaterialApp));

  Future<void> ensureNav(WidgetTester tester) async {
    await waitUntil(
      tester,
      () =>
          tester.any(find.byType(NavigationBar)) ||
          tester.any(find.byType(NavigationRail)),
      // Generous: after rapid push/pop sequences the shell chrome can
      // rebuild slower than the default 10s budget on the live compositor.
      maxSteps: 120,
      step: const Duration(milliseconds: 250),
      waitingFor: 'the nav chrome',
    );
  }

  Future<void> popTop(WidgetTester tester) async {
    GoRouter.of(shellContext(tester)).pop();
    await tester.pump(const Duration(milliseconds: 400));
  }

  testWidgets('visual audit walk', (tester) async {
    final env = Platform.environment;
    final serverUrl = env['NOTEES_AUDIT_SERVER'];
    final serverUser = env['NOTEES_AUDIT_USER'];
    final serverPassword = env['NOTEES_AUDIT_PASSWORD'];
    final workspaceName = env['NOTEES_AUDIT_WORKSPACE'] ?? 'notas';
    final bool serverMode =
        serverUrl != null && serverUser != null && serverPassword != null;

    // ---- one boot of the real app -------------------------------------
    _connectivity.emit([ConnectivityResult.wifi]);
    final tempDir = Directory.systemTemp.createTempSync('notees_visual_audit');
    sqfliteFfiInit();
    AppDatabase.debugDatabaseFactory = databaseFactoryFfi;
    PathProviderPlatform.instance = _FakePathProviderPlatform(tempDir.path);

    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    const notificationsChannel = MethodChannel(
      'dexterous.com/flutter/local_notifications',
    );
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

    // Pretend to run on Android so the local SQLite store is "supported"
    // and the app's plugin-gated bootstrap paths exercise their mocks.
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    addTearDown(() => debugDefaultTargetPlatformOverride = null);

    SharedPreferences.setMockInitialValues({
      'onboarding_completed': true,
      // Optional audit override: render the whole walk under a specific
      // fleet accent (NOTEES_AUDIT_ACCENT=margin) for tinted-surface
      // captures. Absent = the Monochrome default.
      if (env['NOTEES_AUDIT_ACCENT'] != null)
        'accent': env['NOTEES_AUDIT_ACCENT']!,
    });
    final prefs = await SharedPreferences.getInstance();
    // The restore pipeline opens the downloaded snapshot through the
    // platform SQLCipher channel by default — route it to ffi (no plugin
    // on the test host) so a real restore can run.
    NodeCacheRepository.snapshotDbOpener = (path) =>
        databaseFactoryFfi.openDatabase(path);
    await tester.pumpWidget(
      NoteesApp(
        prefs: prefs,
        serverRepository: ServerRepository(prefs: prefs),
        secureStorage: const SecureStorage(),
      ),
    );
    await pump(tester, const Duration(milliseconds: 400));
    await pump(tester, const Duration(milliseconds: 400));

    // ---- sign in (server) or local session ----------------------------
    await step('connect and sign in', () async {
      if (serverMode) {
        await waitUntil(
          tester,
          () => tester.any(find.text('Server URL')),
          waitingFor: 'server setup',
        );

        await pause('00a-server-setup', size: '900x720');
        await capture('00a-server-setup');

        await tester.enterText(find.byType(TextFormField).first, serverUrl);
        await tester.tap(find.widgetWithText(FilledButton, 'Connect'));
        await waitUntil(
          tester,
          () => tester.any(find.text('Sign in')),
          maxSteps: 80,
          waitingFor: 'login screen',
        );

        await pause('00b-login', size: '900x720');
        await capture('00b-login');

        await tester.enterText(find.byType(TextFormField).at(0), serverUser);
        await tester.enterText(
          find.byType(TextFormField).at(1),
          serverPassword,
        );
        await tester.tap(find.widgetWithText(FilledButton, 'Sign in'));
        // Sign-in → workspace list → (tap workspace) → shell.
        final workspaceTile = find.byWidgetPredicate(
          (w) =>
              w is Text &&
              (w.data?.toLowerCase() ?? '') == workspaceName.toLowerCase(),
        );
        await waitUntil(
          tester,
          () =>
              workspaceTile.evaluate().isNotEmpty ||
              tester.any(find.byType(NavigationBar)),
          maxSteps: 120,
          waitingFor: 'workspace list or shell',
        );
        if (tester.any(find.text('Two-factor authentication'))) {
          fail('two-factor challenge surfaced — the audit cannot proceed');
        }
        if (!tester.any(find.byType(NavigationBar)) &&
            workspaceTile.evaluate().isNotEmpty) {
          await pause('00c-workspaces', size: '900x720');
          await capture('00c-workspaces');
          await tester.tap(workspaceTile.first);
          // The open is slow over a real link (round trips + possible
          // password KDF) and the manager covers itself with a busy
          // barrier while it runs — give the unlock banner / the shell a
          // generous budget.
          await waitUntil(
            tester,
            () =>
                tester.any(find.text('Unlock')) ||
                tester.any(find.byType(NavigationBar)) ||
                tester.any(find.byType(NavigationRail)),
            maxSteps: 240,
            step: const Duration(milliseconds: 500),
            waitingFor: 'unlock affordance or shell',
          );
          if (tester.any(find.text('Unlock'))) {
            await tester.tap(find.text('Unlock').first);
            await waitUntil(
              tester,
              () => tester.any(find.text('Unlock workspace')),
              waitingFor: 'unlock dialog',
            );
            await pause('00c2-unlock-dialog', size: '900x720');
            await capture('00c2-unlock-dialog');
            await tester.enterText(
              find.byType(TextFormField).first,
              serverPassword,
            );
            await tester.tap(
              find.descendant(
                of: find.byType(AlertDialog),
                matching: find.widgetWithText(FilledButton, 'Unlock'),
              ),
            );
          }
        }
      } else {
        await tester.tap(find.text('Continue offline'));
      }
    });

    // ---- first sync: the natural background-sync progress bar ----------
    // The shell renders immediately (sync never blocks) — so gate the walk
    // on the SYNC completing, not the shell appearing: the barSeen capture
    // grabs the natural progress bar (snapshot byte progress included).
    // A large real workspace (163 MB restore + ~10k-envelope catch-up)
    // takes several minutes — budget generously.
    await step('first sync', () async {
      var barSeen = false;
      for (var i = 0; i < 1500; i++) {
        await tester.pump(const Duration(milliseconds: 1000));
        final st = tester
            .element(find.byType(MaterialApp))
            .read<SyncStatusProvider>();
        if (!barSeen && st.showProgressBar) {
          barSeen = true;
          await pause('00d-first-sync', size: '390x844');
          await capture('00d-first-sync');
        }
        if ((tester.any(find.byType(NavigationBar)) ||
                tester.any(find.byType(NavigationRail))) &&
            !st.syncing) {
          return;
        }
      }
      throw StateError('first sync never completed');
    });

    final ctx = tester.element(find.byType(MaterialApp));
    final auth = ctx.read<AuthProvider>();
    if (!serverMode && !_seeded) {
      await _seedAuditData(auth);
      _seeded = true;
      await pump(tester, const Duration(milliseconds: 400));
    }

    // ---- the walk -------------------------------------------------------
    await step('home', () async {
      // The shell can still be building after the (slow) workspace open —
      // wait for it before navigating.
      await waitUntil(
        tester,
        () =>
            tester.any(find.byType(NavigationBar)) ||
            tester.any(find.byType(NavigationRail)),
        maxSteps: 120,
        step: const Duration(milliseconds: 500),
        waitingFor: 'the shell',
      );
      if (!serverMode) {
        await waitUntil(tester, () => tester.any(find.text(_todayLabel())));
      }
      await pump(tester);
      await pause('01-home', size: '390x844');
      await capture('01-home');
    });

    if (env['NOTEES_AUDIT_CALENDAR_ONLY'] == '1') {
      await step('occurrence calendar surfaces', () async {
        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 600));
          await pause(name, size: size);
          await capture(name);
        }

        GoRouter.of(shellContext(tester)).push(Routes.calendar);
        await waitUntil(
          tester,
          () => tester.any(find.text('Month')),
          waitingFor: 'the occurrence calendar',
        );
        await captureAt('32-calendar-month', '390x844');
        await captureAt('32-calendar-month-tablet', '768x1024');
        await captureAt('32-calendar-month-wide', '1440x900');
        await tester.tap(find.text('Week'));
        await waitUntil(
          tester,
          () => tester.any(find.text('Weekly sync with Sam')),
          waitingFor: 'the week occurrence view',
        );
        await captureAt('32-calendar-week', '390x844');
        await tester.tap(find.text('Day'));
        await waitUntil(
          tester,
          () => tester.any(find.text('Weekly sync with Sam')),
          waitingFor: 'the day occurrence view',
        );
        await captureAt('32-calendar-day', '390x844');
        await tester.tap(find.text('Year'));
        await tester.pump(const Duration(milliseconds: 500));
        await captureAt('32-calendar-year', '390x844');
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the calendar walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_WORKFLOWS_ONLY'] == '1') {
      await step('workflow settings', () async {
        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 800));
          await pause('$name-layout', size: size);
          await tester.pump(const Duration(milliseconds: 250));
          await pause(name, size: size);
          await capture(name);
        }

        final workflows = WorkflowService(auth.syncService!);
        expect(await workflows.state(), WorkflowState.available);
        GoRouter.of(shellContext(tester)).push(Routes.settings);
        const toggle = ValueKey('research-workflow-toggle');
        for (var attempt = 0; attempt < 12; attempt++) {
          if (tester.any(find.byKey(toggle))) break;
          await tester.drag(
            find.byType(ListView).first,
            const Offset(0, -300),
          );
          await tester.pump(const Duration(milliseconds: 250));
        }
        await waitUntil(
          tester,
          () => tester.any(find.byKey(toggle)),
          waitingFor: 'workflow settings',
        );
        Future<void> revealToggle() async {
          for (final delta in const [300.0, -300.0]) {
            for (var attempt = 0; attempt < 8; attempt++) {
              if (tester.any(find.byKey(toggle))) break;
              await tester.drag(
                find.byType(ListView).first,
                Offset(0, delta),
              );
              await tester.pump(const Duration(milliseconds: 250));
            }
            if (tester.any(find.byKey(toggle))) break;
          }
          await tester.ensureVisible(find.byKey(toggle));
          await tester.pump(const Duration(milliseconds: 200));
        }

        Future<void> captureWorkflow(String name, String size) async {
          await revealToggle();
          await tester.drag(
            find.byType(ListView).first,
            const Offset(0, 320),
          );
          await tester.pump(const Duration(milliseconds: 300));
          await captureAt(name, size);
        }

        await captureWorkflow('33-workflows-available', '390x844');

        await tester.tap(find.byKey(toggle));
        await waitUntil(
          tester,
          () => tester.any(find.text('Installed')),
          maxSteps: 120,
          waitingFor: 'the installed research workflow',
        );
        expect(await workflows.state(), WorkflowState.installed);
        expect(await workflows.instanceCount(), 0);
        await captureWorkflow('33-workflows-installed', '390x844');
        await captureWorkflow('33-workflows-installed-tablet', '768x1024');
        await captureWorkflow('33-workflows-installed-desktop', '1440x900');

        final instanceId = Uuid7.generate();
        final synthesisId = workflowEntityId('class', 'synthesis');
        await auth.syncService!.emitLocal(
          opType: 'object.create',
          payload: {
            'objectId': instanceId,
            'classIds': [synthesisId],
            'contentAst': [
              {'type': 'text', 'text': 'Workflow settings audit synthesis'},
            ],
          },
          affectedNodeIds: [instanceId],
        );
        expect(await workflows.instanceCount(), 1);
        await revealToggle();
        await tester.tap(find.byKey(toggle));
        await waitUntil(
          tester,
          () => tester.any(
            find.text(
              '1 node carries this vocabulary; they keep it — the vocabulary hides from pickers.',
            ),
          ),
          waitingFor: 'the workflow disable confirmation',
        );
        await captureAt('33-workflows-disable-confirm', '390x844');
        await tester.tap(find.byKey(const ValueKey('research-disable-confirm')));
        await waitUntil(
          tester,
          () => tester.any(find.text('Re-enable')),
          maxSteps: 120,
          waitingFor: 'the disabled research workflow',
        );
        expect(await workflows.state(), WorkflowState.disabled);
        final instance = await auth.syncService!.getCachedNode(instanceId);
        expect(instance!.isArchived, isFalse);
        expect(instance.classesUuid, contains(synthesisId));
        await captureWorkflow('33-workflows-disabled', '390x844');

        await tester.tap(find.byKey(toggle));
        await waitUntil(
          tester,
          () => tester.any(find.text('Disable')),
          maxSteps: 120,
          waitingFor: 'the re-enabled research workflow',
        );
        expect(await workflows.state(), WorkflowState.installed);
        expect(
          (await auth.syncService!.getCachedNode(instanceId))!.classesUuid,
          contains(synthesisId),
        );
        await auth.syncService!.emitLocal(
          opType: 'object.delete',
          payload: {'objectId': instanceId},
          affectedNodeIds: [instanceId],
        );
        await popTop(tester);
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the workflow settings walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_WORKSPACE_SECURITY_ONLY'] == '1') {
      await step('workspace key rotation', () async {
        if (!serverMode) {
          throw StateError(
            'the workspace security walk requires an isolated server',
          );
        }
        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 800));
          await pause('$name-layout', size: size);
          await tester.pump(const Duration(milliseconds: 250));
          await pause(name, size: size);
          await capture(name);
        }

        const secondEmail = 'member@example.com';
        const secondPassword = 'MemberPass123!';
        final secondDio = Dio(BaseOptions(baseUrl: auth.dio!.options.baseUrl));
        final signup = await secondDio.post<Map<String, dynamic>>(
          '/auth/signup',
          data: {
            'email': secondEmail,
            'password': secondPassword,
            'displayName': 'Member Two',
          },
        );
        final secondMaster = await unwrapMasterKey(
          secondPassword,
          KdfRecord.fromJson(signup.data!['kdf'] as Map<String, dynamic>),
        );
        final secondPair = await generateKeyDistributionKeypair();
        secondDio.options.headers['Authorization'] =
            'Bearer ${signup.data!['token']}';
        await secondDio.put<void>(
          '/auth/me/keys',
          data: {
            'publicKey': b64uEncode(secondPair.publicKey),
            'wrappedPrivateKey': await wrapWorkspaceKey(
              secondMaster,
              SecretKey(secondPair.privateKey),
            ),
          },
        );

        final workspaceId = auth.activeWorkspaceId!;
        final workspace = auth.workspaces!.firstWhere(
          (candidate) => candidate.uuid == workspaceId,
        );
        GoRouter.of(shellContext(tester)).push(Routes.workspaces);
        await waitUntil(
          tester,
          () => tester.any(
            find.byTooltip('Members & keys for ${workspace.displayName}'),
          ),
          waitingFor: 'the active workspace administration action',
        );
        await tester.tap(
          find.byTooltip('Members & keys for ${workspace.displayName}'),
        );
        await waitUntil(
          tester,
          () => tester.any(find.text('Rotate workspace key')),
          waitingFor: 'the workspace security sheet',
        );
        await captureAt('36-workspace-security', '390x844');
        await captureAt('36-workspace-security-tablet', '768x1024');
        await captureAt('36-workspace-security-desktop', '1440x900');

        await tester.tap(find.byType(DropdownButtonFormField<int>));
        await tester.pumpAndSettle();
        await tester.tap(find.text('4 KiB buckets').last);
        await tester.pumpAndSettle();
        expect(auth.syncService!.keyringCrypto!.keyring.paddingBucket, 4096);
        expect(auth.prefs.getInt('paddingBucket.$workspaceId'), 4096);
        await captureAt('36-workspace-padding', '390x844');

        await tester.ensureVisible(find.text('Retire old keys'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Retire old keys'));
        await waitUntil(
          tester,
          () => tester.any(find.text('Retire old workspace keys?')),
          waitingFor: 'the retirement confirmation',
        );
        await captureAt('38-workspace-retire-confirm', '390x844');
        await tester.ensureVisible(
          find.byKey(const ValueKey('workspace-retire-confirm')),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.byKey(const ValueKey('workspace-retire-confirm')));
        await waitUntil(
          tester,
          () => tester.any(find.textContaining('Retired ')),
          maxSteps: 180,
          waitingFor: 'the relay history prune',
        );
        await captureAt('38-workspace-retired', '390x844');

        await tester.tap(find.text('Rotate workspace key'));
        await waitUntil(
          tester,
          () => auth.syncService?.keyringCrypto?.activeEpoch == 1,
          maxSteps: 120,
          waitingFor: 'the live keyring to adopt epoch 1',
        );
        final members = await auth.dio!.get<Map<String, dynamic>>(
          '/workspaces/$workspaceId/members',
        );
        expect((members.data!['activeEpoch'] as num).toInt(), 1);
        expect(auth.syncService!.keyringCrypto!.activeEpoch, 1);
        expect(auth.syncService!.keyringCrypto!.keyring.paddingBucket, 4096);
        await waitUntil(
          tester,
          () => tester.any(find.text('Rotated to epoch 1.')),
          maxSteps: 120,
          waitingFor: 'the rotation marker to sync',
        );
        expect(await auth.syncService!.pendingOutboxCount(), 0);
        await captureAt('36-workspace-rotated', '390x844');

        await tester.enterText(find.byType(TextField), secondEmail);
        await tester.tap(find.text('Invite'));
        await waitUntil(
          tester,
          () => tester.any(find.text('Member Two')),
          maxSteps: 120,
          waitingFor: 'the invited member',
        );
        await tester.tap(find.text('Remove & rotate'));
        await waitUntil(
          tester,
          () => tester.any(find.text('Remove $secondEmail and rotate keys?')),
          waitingFor: 'the member removal confirmation',
        );
        await captureAt('36-workspace-remove-confirm', '390x844');
        await tester.tap(
          find.byKey(const ValueKey('workspace-remove-confirm')),
        );
        await waitUntil(
          tester,
          () => tester.any(find.text('Member removed; rotated to epoch 2.')),
          maxSteps: 120,
          waitingFor: 'member removal and epoch-2 rotation',
        );
        expect(auth.syncService!.keyringCrypto!.activeEpoch, 2);
        expect(auth.syncService!.keyringCrypto!.keyring.paddingBucket, 4096);
        expect(await auth.syncService!.pendingOutboxCount(), 0);
        final remaining = await auth.dio!.get<Map<String, dynamic>>(
          '/workspaces/$workspaceId/members',
        );
        expect((remaining.data!['activeEpoch'] as num).toInt(), 2);
        expect((remaining.data!['members'] as List), hasLength(1));
        await captureAt('36-workspace-member-removed', '390x844');
        await popTop(tester);

        await tester.tap(find.text('New workspace'));
        await waitUntil(
          tester,
          () => tester.any(find.byType(TextField)),
          waitingFor: 'the new workspace name field',
        );
        await tester.enterText(find.byType(TextField), 'Disposable');
        await tester.tap(find.text('Create'));
        await waitUntil(
          tester,
          () => auth.activeWorkspaceId != null &&
              auth.activeWorkspaceId != workspaceId,
          maxSteps: 120,
          waitingFor: 'the disposable workspace to open',
        );
        final disposableId = auth.activeWorkspaceId!;
        GoRouter.of(shellContext(tester)).push(Routes.workspaces);
        await waitUntil(
          tester,
          () => tester.any(find.byTooltip('Actions for Disposable')),
          waitingFor: 'the disposable workspace delete action',
        );
        await tester.tap(find.byTooltip('Actions for Disposable'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Delete'));
        await waitUntil(
          tester,
          () => tester.any(find.text('Delete "Disposable"?')),
          waitingFor: 'the workspace deletion confirmation',
        );
        await captureAt('37-workspace-delete-confirm', '390x844');
        await tester.tap(
          find.byKey(const ValueKey('workspace-delete-confirm')),
        );
        await waitUntil(
          tester,
          () => auth.activeWorkspaceId == null &&
              !tester.any(find.text('Disposable')),
          maxSteps: 120,
          waitingFor: 'the deleted workspace to disappear',
        );
        final remainingWorkspaces = await auth.dio!.get<Map<String, dynamic>>(
          '/workspaces',
        );
        final workspaceIds = [
          for (final row in remainingWorkspaces.data!['workspaces'] as List)
            (row as Map)['id'] as String,
        ];
        expect(workspaceIds, contains(workspaceId));
        expect(workspaceIds, isNot(contains(disposableId)));
        expect(activeWorkspaceKeyring, isNull);
        await captureAt('37-workspace-deleted', '390x844');
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the workspace security walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_AUTOMATION_ONLY'] == '1') {
      await step('workflow rule administration', () async {
        if (!serverMode) {
          throw StateError('the automation walk requires an isolated admin server');
        }
        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 800));
          await pause('$name-layout', size: size);
          await tester.pump(const Duration(milliseconds: 250));
          await pause(name, size: size);
          await capture(name);
        }

        Future<void> reveal(Finder finder) async {
          for (final delta in const [300.0, -300.0]) {
            for (var attempt = 0; attempt < 8; attempt++) {
              if (tester.any(finder)) break;
              await tester.drag(
                find.byType(ListView).first,
                Offset(0, delta),
              );
              await tester.pump(const Duration(milliseconds: 250));
            }
            if (tester.any(finder)) break;
          }
          await tester.ensureVisible(finder);
          await tester.pump(const Duration(milliseconds: 200));
        }

        Future<void> captureRule(String name, String size, Finder finder) async {
          await reveal(finder);
          await tester.drag(
            find.byType(ListView).first,
            const Offset(0, 260),
          );
          await tester.pump(const Duration(milliseconds: 300));
          await captureAt(name, size);
        }

        final repository = WorkflowRuleRepository(dio: auth.dio!);
        expect(await repository.list(), isEmpty);
        final actionSchemaId = Uuid7.generate();
        await auth.syncService!.emitLocal(
          opType: 'propertySchema.create',
          payload: OperationPayloads.propertySchemaCreate(
            propertySchemaId: actionSchemaId,
            name: 'Automation review',
            type: 'text',
          ),
          affectedNodeIds: [actionSchemaId],
        );
        expect(await auth.syncService!.flush(), isEmpty);
        GoRouter.of(shellContext(tester)).push(Routes.settings);
        await reveal(find.byKey(const ValueKey('workflow-new-rule')));
        await tester.tap(find.byKey(const ValueKey('workflow-new-rule')));
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('workflow-rule-name'))),
          waitingFor: 'the workflow rule editor',
        );
        await tester.enterText(
          find.byKey(const ValueKey('workflow-rule-name')),
          'Review papers',
        );
        await tester.enterText(
          find.byKey(const ValueKey('workflow-action-property-0')),
          actionSchemaId,
        );
        await tester.enterText(
          find.byKey(const ValueKey('workflow-action-value-0')),
          '"review"',
        );
        await reveal(find.byKey(const ValueKey('workflow-rule-save')));
        await captureAt('35-automation-editor', '390x844');
        await tester.tap(find.byKey(const ValueKey('workflow-rule-save')));
        await waitUntil(
          tester,
          () => tester.any(find.text('Review papers')),
          maxSteps: 120,
          waitingFor: 'the created workflow rule',
        );
        expect((await repository.list()).single.name, 'Review papers');
        final ruleId = (await repository.list()).single.id;
        final enabled = ValueKey('workflow-enabled-$ruleId');
        await captureRule(
          '35-automation-rule',
          '390x844',
          find.byKey(enabled),
        );
        await captureRule(
          '35-automation-rule-tablet',
          '768x1024',
          find.byKey(enabled),
        );
        await captureRule(
          '35-automation-rule-desktop',
          '1440x900',
          find.byKey(enabled),
        );

        await reveal(find.byKey(enabled));
        await tester.tap(find.byKey(enabled));
        await tester.pump(const Duration(milliseconds: 700));
        expect((await repository.list()).single.enabled, isFalse);
        await captureRule(
          '35-automation-paused',
          '390x844',
          find.byKey(enabled),
        );

        await reveal(find.byKey(ValueKey('workflow-edit-$ruleId')));
        await tester.tap(find.byKey(ValueKey('workflow-edit-$ruleId')));
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('workflow-rule-name'))),
          waitingFor: 'the existing rule editor',
        );
        await tester.enterText(
          find.byKey(const ValueKey('workflow-rule-name')),
          'Review research',
        );
        await reveal(find.byKey(const ValueKey('workflow-rule-save')));
        await captureAt('35-automation-edit-ready', '390x844');
        await tester.drag(
          find.byType(SingleChildScrollView),
          const Offset(0, -500),
        );
        await tester.pump(const Duration(milliseconds: 300));
        await captureAt('35-automation-edit-save-visible', '390x844');
        debugPrint(
          'Workflow save rect: ${tester.getRect(find.byKey(const ValueKey('workflow-rule-save')))}',
        );
        await tester.tap(find.byKey(const ValueKey('workflow-rule-save')));
        await tester.pump(const Duration(milliseconds: 500));
        await captureAt('35-automation-edit-after-save', '390x844');
        await waitUntil(
          tester,
          () => tester.any(find.text('Review research')),
          waitingFor: 'the renamed workflow rule',
        );
        expect((await repository.list()).single.name, 'Review research');
        expect((await repository.list()).single.enabled, isFalse);

        await reveal(find.byKey(enabled));
        await tester.tap(find.byKey(enabled));
        await tester.pump(const Duration(milliseconds: 700));
        expect((await repository.list()).single.enabled, isTrue);
        auth.syncService!.invalidateWorkflowRuleCache();

        final triggeredNodeId = Uuid7.generate();
        await auth.syncService!.emitLocal(
          opType: 'object.create',
          payload: OperationPayloads.objectCreate(
            objectId: triggeredNodeId,
            contentAst: const [
              {'type': 'text', 'text': 'Automation trigger'},
            ],
          ),
          affectedNodeIds: [triggeredNodeId],
        );
        final execution = await auth.syncService!.syncCycle();
        expect(execution.push.errors, isEmpty);
        expect(execution.pullError, isNull);
        await auth.syncService!.settleWorkflowEvaluations();
        var executed = false;
        for (var attempt = 0; attempt < 40 && !executed; attempt++) {
          final runs = await repository.runs(ruleId);
          executed = runs.any(
            (run) =>
                run.nodeId == triggeredNodeId &&
                run.outcome == 'actions_written' &&
                run.actionsWritten.isNotEmpty,
          );
          if (!executed) {
            await tester.pump(const Duration(milliseconds: 250));
          }
        }
        expect(executed, isTrue, reason: 'the native evaluator posts its real run');
        final automatedProperties = await auth.syncService!.cache
            .getEffectiveProperties(triggeredNodeId);
        expect(
          automatedProperties.singleWhere(
            (row) => row.propertySchemaId == actionSchemaId,
          ).value,
          'review',
        );
        await reveal(find.byKey(const ValueKey('workflow-refresh')));
        await tester.tap(find.byKey(const ValueKey('workflow-refresh')));
        await waitUntil(
          tester,
          () => tester.any(find.textContaining('Last run: actions written')),
          waitingFor: 'the newest run audit',
        );
        await captureRule(
          '35-automation-audit',
          '390x844',
          find.byKey(enabled),
        );

        await reveal(find.byKey(ValueKey('workflow-delete-$ruleId')));
        await tester.tap(find.byKey(ValueKey('workflow-delete-$ruleId')));
        await waitUntil(
          tester,
          () => tester.any(find.text('Delete Review research?')),
          waitingFor: 'the rule deletion confirmation',
        );
        await captureAt('35-automation-delete-confirm', '390x844');
        await tester.tap(find.byKey(const ValueKey('workflow-delete-confirm')));
        await waitUntil(
          tester,
          () => tester.any(find.text('No rules yet.')),
          waitingFor: 'the empty rule list',
        );
        expect(await repository.list(), isEmpty);
        await captureAt('35-automation-empty', '390x844');
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the workflow rule walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_PLUGINS_ONLY'] == '1') {
      await step('plugin registry settings', () async {
        if (!serverMode) {
          throw StateError('the plugin walk requires an isolated admin server');
        }
        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 800));
          await pause('$name-layout', size: size);
          await tester.pump(const Duration(milliseconds: 250));
          await pause(name, size: size);
          await capture(name);
        }

        Future<void> reveal(Finder finder) async {
          for (final delta in const [300.0, -300.0]) {
            for (var attempt = 0; attempt < 8; attempt++) {
              if (tester.any(finder)) break;
              await tester.drag(
                find.byType(ListView).first,
                Offset(0, delta),
              );
              await tester.pump(const Duration(milliseconds: 250));
            }
            if (tester.any(finder)) break;
          }
          await tester.ensureVisible(finder);
          await tester.pump(const Duration(milliseconds: 200));
        }

        Future<void> capturePlugin(String name, String size, Finder finder) async {
          await reveal(finder);
          await tester.drag(
            find.byType(ListView).first,
            const Offset(0, 260),
          );
          await tester.pump(const Duration(milliseconds: 300));
          await captureAt(name, size);
        }

        const manifest =
            '{"manifestVersion":1,"id":"com.example.research","name":"Research tools","version":"1.2.3","capabilities":{"exportFormats":[{"id":"dossier","label":"Dossier","mime":"text/markdown"}],"commands":[{"id":"review","label":"Review"}]}}';
        GoRouter.of(shellContext(tester)).push(Routes.settings);
        const paste = ValueKey('plugin-manifest-paste');
        await reveal(find.byKey(paste));
        await capturePlugin(
          '34-plugins-empty',
          '390x844',
          find.byKey(paste),
        );

        await reveal(find.byKey(paste));
        await tester.enterText(find.byKey(paste), '{');
        await reveal(find.byKey(const ValueKey('plugin-install')));
        await captureAt('34-plugins-install-ready', '390x844');
        await tester.tap(find.byKey(const ValueKey('plugin-install')));
        await waitUntil(
          tester,
          () => tester.any(find.text('The pasted text is not valid JSON.')),
          waitingFor: 'client-side manifest validation',
        );
        await reveal(find.byKey(paste));
        await tester.enterText(find.byKey(paste), manifest);
        await reveal(find.byKey(const ValueKey('plugin-install')));
        await captureAt('34-plugins-install-valid-ready', '390x844');
        await tester.tap(find.byKey(const ValueKey('plugin-install')));
        await waitUntil(
          tester,
          () => tester.any(find.text('Research tools 1.2.3')),
          maxSteps: 120,
          waitingFor: 'the installed plugin row',
        );
        expect(
          (await PluginRepository(dio: auth.dio!).list()).single.enabled,
          isFalse,
        );
        const enabled = ValueKey('plugin-enabled-com.example.research');
        await capturePlugin(
          '34-plugins-installed',
          '390x844',
          find.byKey(enabled),
        );
        await capturePlugin(
          '34-plugins-installed-tablet',
          '768x1024',
          find.byKey(enabled),
        );
        await capturePlugin(
          '34-plugins-installed-desktop',
          '1440x900',
          find.byKey(enabled),
        );

        await reveal(find.byKey(enabled));
        await tester.tap(find.byKey(enabled));
        var registryEnabled = false;
        for (var attempt = 0; attempt < 40 && !registryEnabled; attempt++) {
          await tester.pump(const Duration(milliseconds: 250));
          registryEnabled = (await PluginRepository(
            dio: auth.dio!,
          ).list()).single.enabled;
        }
        expect(registryEnabled, isTrue);
        await reveal(
          find.byKey(const ValueKey('plugin-uninstall-com.example.research')),
        );
        await tester.tap(
          find.byKey(const ValueKey('plugin-uninstall-com.example.research')),
        );
        await waitUntil(
          tester,
          () => tester.any(find.text('Uninstall Research tools?')),
          waitingFor: 'the plugin uninstall confirmation',
        );
        await captureAt('34-plugins-uninstall-confirm', '390x844');
        await tester.tap(find.byKey(const ValueKey('plugin-uninstall-confirm')));
        await waitUntil(
          tester,
          () => tester.any(find.text('No plugins installed')),
          maxSteps: 120,
          waitingFor: 'the empty plugin registry',
        );
        expect(await PluginRepository(dio: auth.dio!).list(), isEmpty);
        await popTop(tester);
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the plugin registry walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_MARKDOWN_IMPORT_ONLY'] == '1') {
      await step('Markdown file import', () async {
        final previousPicker = FileSelectorPlatform.instance;
        final importDir = await Directory.systemTemp.createTemp(
          'notees-markdown-import',
        );
        addTearDown(() {
          FileSelectorPlatform.instance = previousPicker;
          importDir.deleteSync(recursive: true);
        });
        const importedId = '01a29e00-0000-7000-8000-0000000000aa';
        final importFile = await File('${importDir.path}/audit.md')
            .writeAsString(
          '---\n'
          'title: Markdown import audit\n'
          'uuid: $importedId\n'
          'tags: [Markdown audit tag]\n'
          'icon: mdiFileDocument\n'
          'color: "#aabbcc"\n'
          'properties:\n'
          '  Audit note: Imported from Markdown\n'
          '  Missing property: skipped\n'
          '---\n'
          '# Imported heading\n'
          'Body with **bold** text.\n',
          flush: true,
        );
        FileSelectorPlatform.instance = _AuditFileSelectorPlatform([
          importFile.path,
        ]);
        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 600));
          await pause(name, size: size);
          await capture(name);
        }

        await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
        await tester.sendKeyEvent(LogicalKeyboardKey.keyK);
        await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
        await tester.pump(const Duration(milliseconds: 400));
        await tester.enterText(find.byType(TextField), 'Import Markdown');
        await tester.pump(const Duration(milliseconds: 250));
        await tester.tap(find.text('Import Markdown file…'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.tap(find.byKey(const ValueKey('markdown-import-pick')));
        await waitUntil(
          tester,
          () => tester.any(find.text('audit.md')),
          waitingFor: 'the picked Markdown file',
        );
        await captureAt('30-markdown-import', '390x844');
        await captureAt('30-markdown-import-tablet', '768x1024');
        await captureAt('30-markdown-import-wide', '1440x900');
        await tester.tap(find.byKey(const ValueKey('markdown-import-apply')));
        await waitUntil(
          tester,
          () =>
              tester.any(find.byKey(const ValueKey('markdown-import-report'))),
          waitingFor: 'the Markdown import report',
        );
        expect(find.textContaining('1 values were skipped'), findsOneWidget);
        await captureAt('30-markdown-import-report', '390x844');
        await tester.tap(find.byKey(const ValueKey('markdown-import-open')));
        await waitUntil(
          tester,
          () => tester.any(find.byType(NodeEditorScreen)),
          waitingFor: 'the imported page editor',
        );
        final imported = await auth.syncService!.cache.getByUuid(importedId);
        expect(imported?.displayName, 'Markdown import audit');
        expect(imported?.icon, 'mdiFileDocument');
        expect(imported?.color, '#aabbcc');
        expect(imported?.tagsUuid, hasLength(1));
        final children = await auth.syncService!.cache.getChildren(importedId);
        expect(children.any((child) => child.name.contains('bold')), isTrue);
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the Markdown import flow must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_TABLE_IMPORT_ONLY'] == '1') {
      await step('table CSV and XLSX export and import round trips', () async {
        final previousSharePlatform = SharePlatform.instance;
        final previousPicker = FileSelectorPlatform.instance;
        final sharePlatform = _AuditSharePlatform();
        SharePlatform.instance = sharePlatform;
        final importDir = await Directory.systemTemp.createTemp(
          'notees-table-import',
        );
        addTearDown(() {
          SharePlatform.instance = previousSharePlatform;
          FileSelectorPlatform.instance = previousPicker;
          importDir.deleteSync(recursive: true);
        });
        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 600));
          await pause(name, size: size);
          await capture(name);
        }

        GoRouter.of(shellContext(tester)).push(Routes.search);
        await waitUntil(
          tester,
          () => tester.any(find.byType(SearchScreen)),
          waitingFor: 'the Search route',
        );
        await tester.enterText(find.byType(TextField).first, 'Buy oat milk');
        await tester.pump(const Duration(milliseconds: 900));
        await waitUntil(
          tester,
          () => tester.any(find.text('Buy oat milk')),
          waitingFor: 'the seeded search result',
        );
        await tester.tap(find.byTooltip('Change view'));
        await tester.pump(const Duration(milliseconds: 250));
        await tester.tap(find.text('Table'));
        await waitUntil(
          tester,
          () => tester.any(find.byType(NodeTableView)),
          waitingFor: 'the editable node table',
        );
        await tester.tap(find.byTooltip('Export CSV'));
        await waitUntil(
          tester,
          () => sharePlatform.params.length == 1,
          waitingFor: 'the CSV native share',
        );
        final shared = sharePlatform.params.single;
        expect(shared.fileNameOverrides?.single, endsWith('.csv'));
        final csv = await File(shared.files!.single.path).readAsString();
        expect(csv, contains('Name'));
        final importFile = await File(
          '${importDir.path}/roundtrip.csv',
        ).writeAsString(csv, flush: true);
        FileSelectorPlatform.instance = _AuditFileSelectorPlatform([
          importFile.path,
        ]);
        await tester.tap(find.byTooltip('Import table'));
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('table-import-preview'))),
          waitingFor: 'the table import preview',
        );
        await captureAt('28-table-import', '390x844');
        await captureAt('28-table-import-tablet', '768x1024');
        await captureAt('28-table-import-wide', '1440x900');
        await tester.tap(find.byKey(const ValueKey('table-import-apply')));
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('table-import-report'))),
          waitingFor: 'the table import report',
        );
        expect(find.textContaining('0 cell failures'), findsOneWidget);
        await captureAt('28-table-import-report', '390x844');
        expect(
          await auth.syncService!.cache.searchNodes('Buy oat milk'),
          hasLength(2),
        );

        await tester.tap(find.text('Done'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.tap(find.byTooltip('Export Excel'));
        await waitUntil(
          tester,
          () => sharePlatform.params.length == 2,
          waitingFor: 'the XLSX native share',
        );
        final sharedExcel = sharePlatform.params[1];
        expect(sharedExcel.fileNameOverrides?.single, endsWith('.xlsx'));
        final xlsx = await File(sharedExcel.files!.single.path).readAsBytes();
        final matrix = parseXlsxTable(xlsx);
        expect(matrix.first.first, 'uuid');
        expect(matrix.first, contains('Name'));
        expect(matrix.length, greaterThan(1));
        expect(matrix[1].first, isNotEmpty);
        final importExcelFile = await File(
          '${importDir.path}/roundtrip.xlsx',
        ).writeAsBytes(xlsx, flush: true);
        FileSelectorPlatform.instance = _AuditFileSelectorPlatform([
          importExcelFile.path,
        ]);
        await tester.tap(find.byTooltip('Import table'));
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('table-import-preview'))),
          waitingFor: 'the XLSX import preview',
        );
        expect(
          find.textContaining('will update existing nodes'),
          findsOneWidget,
        );
        await captureAt('29-table-xlsx-import', '390x844');
        await captureAt('29-table-xlsx-import-tablet', '768x1024');
        await captureAt('29-table-xlsx-import-wide', '1440x900');
        await tester.tap(find.byKey(const ValueKey('table-import-apply')));
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('table-import-report'))),
          waitingFor: 'the XLSX import report',
        );
        expect(find.textContaining('0 cell failures'), findsOneWidget);
        await captureAt('29-table-xlsx-import-report', '390x844');
        expect(
          await auth.syncService!.cache.searchNodes('Buy oat milk'),
          hasLength(2),
        );
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the table CSV and XLSX round trips must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_SOURCES_ONLY'] != '1' &&
        env['NOTEES_AUDIT_OCCURRENCE_ONLY'] != '1' &&
        env['NOTEES_AUDIT_ADVANCED_ONLY'] != '1' &&
        env['NOTEES_AUDIT_REFERENCES_ONLY'] != '1' &&
        env['NOTEES_AUDIT_PRESENCE_ONLY'] != '1' &&
        env['NOTEES_AUDIT_CONFIDENTIAL_ONLY'] != '1' &&
        env['NOTEES_AUDIT_LIVE_ONLY'] != '1' &&
        env['NOTEES_AUDIT_SHARED_SPACE_ONLY'] != '1' &&
        env['NOTEES_AUDIT_EXPORT_ONLY'] != '1' &&
        env['NOTEES_AUDIT_SHARES_HUB_ONLY'] != '1') {
      await step('Contacts hub', () async {
      if (serverMode) return;
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final contacts = ContactService(repo);
      final sharePlatform = _AuditSharePlatform();
      ContactsScreen.debugShareClient = share_plus.SharePlus.custom(
        sharePlatform,
      );
      addTearDown(() => ContactsScreen.debugShareClient = null);

      Future<void> captureContacts(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 600));
        await pause(name, size: size);
        await capture(name);
      }

      Future<void> createContact({
        required String name,
        required String email,
        required String phone,
        bool organization = false,
      }) async {
        await tester.tap(find.byKey(const ValueKey('contact-create')));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.enterText(
          find.byKey(const ValueKey('contact-name-input')),
          name,
        );
        if (organization) {
          await tester.tap(find.byType(DropdownButtonFormField<ContactKind>));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('Organization').last);
          await tester.pump(const Duration(milliseconds: 250));
        }
        await tester.enterText(
          find.byKey(const ValueKey('contact-email-input')),
          email,
        );
        await tester.enterText(
          find.byKey(const ValueKey('contact-phone-input')),
          phone,
        );
        await tester.tap(find.byKey(const ValueKey('contact-create-save')));
        await waitUntil(
          tester,
          () => tester.any(find.byType(NodeEditorScreen)),
          maxSteps: 100,
          waitingFor: 'the new contact editor',
        );
        await popTop(tester);
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('contact-search'))),
        );
      }

      await ensureNav(tester);
      GoRouter.of(shellContext(tester)).push(Routes.contacts);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('contact-search'))),
        waitingFor: 'the Contacts hub',
      );
      expect(find.text('No contacts yet'), findsOneWidget);
      await createContact(
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        phone: '+34 600 000 000',
      );
      await createContact(
        name: 'Notees Lab',
        email: 'hello@notees.org',
        phone: '+34 611 111 111',
        organization: true,
      );
      final created = await contacts.listContacts();
      final ada = created.singleWhere(
        (contact) => contact.title == 'Ada Lovelace',
      );
      final lab = created.singleWhere(
        (contact) => contact.title == 'Notees Lab',
      );
      await auth.syncService!.setPropertyValue(
        objectId: ada.id,
        propertySchemaId: SystemPropertyUuids.worksAt,
        value: {'nodeId': lab.id},
      );
      GoRouter.of(shellContext(tester)).pushReplacement(Routes.contacts);
      await tester.pump(const Duration(milliseconds: 700));
      await captureContacts('04a1-contacts', '390x844');
      await captureContacts('04a2-contacts-tablet', '768x1024');
      await captureContacts('04a3-contacts-desktop', '1440x900');

      await tester.enterText(
        find.byKey(const ValueKey('contact-search')),
        'example.com',
      );
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.byKey(ValueKey('contact-card-${ada.id}')), findsOneWidget);
      expect(find.byKey(ValueKey('contact-card-${lab.id}')), findsNothing);
      await tester.tap(find.byTooltip('Clear contact search'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(
        find.byKey(const ValueKey('contact-filter-organization')),
      );
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.byKey(ValueKey('contact-card-${lab.id}')), findsOneWidget);
      expect(find.byKey(ValueKey('contact-card-${ada.id}')), findsNothing);
      await tester.tap(find.byKey(const ValueKey('contact-export')));
      await tester.pump(const Duration(milliseconds: 700));
      expect(sharePlatform.params, hasLength(1));
      final exportParams = sharePlatform.params.single;
      expect(exportParams.fileNameOverrides, ['contacts.vcf']);
      final exported = await File(
        exportParams.files!.single.path,
      ).readAsString();
      expect(exported, contains('FN:Notees Lab\r\n'));
      expect(exported, contains('KIND:org\r\n'));
      expect(exported, isNot(contains('FN:Ada Lovelace')));

      await tester.tap(find.byKey(const ValueKey('contact-filter-all')));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byTooltip('Edit channels for Ada Lovelace'));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.tap(find.byKey(ValueKey('add-email-${ada.id}')));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.enterText(
        find.byKey(const ValueKey('channel-text-input')),
        'ada@example.org',
      );
      await tester.tap(find.byKey(const ValueKey('channel-kind-input')));
      await tester.pump(const Duration(milliseconds: 250));
      await tester.tap(find.text('Mobile').last);
      await tester.pump(const Duration(milliseconds: 250));
      await tester.tap(find.byKey(const ValueKey('channel-save')));
      await tester.pump(const Duration(milliseconds: 800));
      final edited = (await contacts.listContacts()).singleWhere(
        (contact) => contact.id == ada.id,
      );
      expect(edited.emails, hasLength(2));
      expect(edited.emails.last.text, 'ada@example.org');
      expect(edited.emails.last.kind, 'mobile');
      await captureContacts('04a4-contact-channels', '390x844');

      for (final id in [ada.id, lab.id]) {
        await auth.syncService!.emitLocal(
          opType: 'object.delete',
          payload: OperationPayloads.objectDelete(
            objectId: id,
            permanent: true,
          ),
          affectedNodeIds: [id],
        );
      }
      await popTop(tester);
    });
    }

    if (env['NOTEES_AUDIT_CONTACTS_ONLY'] == '1') {
      expect(
        stepFailed,
        isFalse,
        reason: 'the Contacts hub walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_SOURCES_ONLY'] != '1' &&
        env['NOTEES_AUDIT_OCCURRENCE_ONLY'] != '1' &&
        env['NOTEES_AUDIT_ADVANCED_ONLY'] != '1' &&
        env['NOTEES_AUDIT_REFERENCES_ONLY'] != '1' &&
        env['NOTEES_AUDIT_PRESENCE_ONLY'] != '1' &&
        env['NOTEES_AUDIT_CONFIDENTIAL_ONLY'] != '1' &&
        env['NOTEES_AUDIT_LIVE_ONLY'] != '1' &&
        env['NOTEES_AUDIT_SHARED_SPACE_ONLY'] != '1' &&
        env['NOTEES_AUDIT_EXPORT_ONLY'] != '1' &&
        env['NOTEES_AUDIT_SHARES_HUB_ONLY'] != '1') {
      await step('vCard import', () async {
      if (serverMode) return;
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final contacts = ContactService(repo);
      final importDir = Directory.systemTemp.createTempSync(
        'notees_vcard_import',
      );
      final source = File('${importDir.path}/address-book.vcf');
      const cards = [
        'BEGIN:VCARD',
        'VERSION:4.0',
        'UID:ada-1',
        'FN:Ada Lovelace',
        'N:Lovelace;Ada;;;',
        'ORG:Notees Lab',
        'TITLE:Mathematician',
        'EMAIL;TYPE=work:ada@example.com',
        'TEL;TYPE=cell:+34 600 000 000',
        'URL:https://example.com',
        'END:VCARD',
        'BEGIN:VCARD',
        'VERSION:4.0',
        'UID:lab-1',
        'FN:Notees Lab',
        'KIND:org',
        'EMAIL;TYPE=work:hello@notees.org',
        'END:VCARD',
      ];
      source.writeAsStringSync('${cards.join('\r\n')}\r\n', flush: true);
      final previousPicker = FileSelectorPlatform.instance;
        FileSelectorPlatform.instance = _AuditFileSelectorPlatform([
          source.path,
        ]);
      addTearDown(() {
        FileSelectorPlatform.instance = previousPicker;
        importDir.deleteSync(recursive: true);
      });

      Future<void> captureImport(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 600));
        await pause(name, size: size);
        await capture(name);
      }

      Future<void> importSource() async {
        await tester.tap(find.byKey(const ValueKey('contact-import')));
        await waitUntil(
          tester,
          () => tester.any(find.text('Import contacts')),
          maxSteps: 100,
          waitingFor: 'the vCard dry run',
        );
      }

      await ensureNav(tester);
      GoRouter.of(shellContext(tester)).push(Routes.contacts);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('contact-search'))),
        waitingFor: 'the Contacts hub',
      );
      await importSource();
      expect(find.text('New contacts (2)'), findsOneWidget);
      await captureImport('04b1-vcard-preview', '390x844');
      await captureImport('04b2-vcard-preview-tablet', '768x1024');
      await captureImport('04b3-vcard-preview-desktop', '1440x900');
      await tester.tap(find.byKey(const ValueKey('import-apply')));
      await waitUntil(
        tester,
        () => tester.any(find.textContaining('vCard writes applied')),
        maxSteps: 100,
        waitingFor: 'the completed import',
      );
      final created = await contacts.listContacts();
      expect(created, hasLength(2));
      final ada = created.singleWhere(
        (contact) => contact.title == 'Ada Lovelace',
      );
      final lab = created.singleWhere(
        (contact) => contact.title == 'Notees Lab',
      );
      expect(ada.organizations, ['Notees Lab']);

      await importSource();
      expect(find.text('No changes'), findsOneWidget);
      final noChanges = tester.widget<FilledButton>(
        find.byKey(const ValueKey('import-apply')),
      );
      expect(noChanges.onPressed, isNull);
      Navigator.of(tester.element(find.text('Cancel'))).pop();
      await tester.pump(const Duration(milliseconds: 400));
      await contacts.setChannel(
        ada.id,
        SystemPropertyUuids.email,
        ContactChannel(
          elementId: ada.emails.single.elementId,
          idx: ada.emails.single.idx,
          text: 'local@example.com',
          kind: 'home',
          metadata: ada.emails.single.metadata,
        ),
      );
      final conflicted = File('${importDir.path}/conflicts.vcf');
      conflicted.writeAsStringSync(
        source.readAsStringSync().replaceAll('Ada Lovelace', 'Ada Changed'),
        flush: true,
      );
      FileSelectorPlatform.instance = _AuditFileSelectorPlatform([
        conflicted.path,
      ]);
      await importSource();
      expect(
        find.textContaining('title: Ada Lovelace → Ada Changed · kept'),
        findsOneWidget,
      );
      tester
          .widget<SwitchListTile>(
            find.byKey(const ValueKey('import-source-wins')),
          )
          .onChanged!(true);
      await tester.pump(const Duration(milliseconds: 500));
      expect(
        find.textContaining('title: Ada Lovelace → Ada Changed · replaced'),
        findsOneWidget,
      );
      await captureImport('04b4-vcard-source-wins', '390x844');
      await tester.tap(find.byKey(const ValueKey('import-apply')));
      await waitUntil(
        tester,
        () => tester.any(find.textContaining('vCard writes applied')),
        maxSteps: 100,
        waitingFor: 'the completed source-wins import',
      );
      final changed = (await contacts.listContacts()).singleWhere(
        (contact) => contact.id == ada.id,
      );
      expect(changed.title, 'Ada Changed');
      expect(changed.emails.single.text, 'ada@example.com');

      final labOnly = File('${importDir.path}/lab-only.vcf');
      labOnly.writeAsStringSync(
        '${cards.sublist(11).join('\r\n')}\r\n',
        flush: true,
      );
      FileSelectorPlatform.instance = _AuditFileSelectorPlatform([
        labOnly.path,
      ]);
      await importSource();
        expect(
          find.textContaining('Vanished from file — kept'),
          findsOneWidget,
        );
      Navigator.of(tester.element(find.text('Cancel'))).pop();
      await tester.pump(const Duration(milliseconds: 400));
      expect(
        (await contacts.listContacts()).map((contact) => contact.id),
        containsAll([ada.id, lab.id]),
      );
      for (final id in [ada.id, lab.id]) {
        await auth.syncService!.emitLocal(
          opType: 'object.delete',
          payload: OperationPayloads.objectDelete(
            objectId: id,
            permanent: true,
          ),
          affectedNodeIds: [id],
        );
      }
      await popTop(tester);
    });
    }

    if (env['NOTEES_AUDIT_IMPORT_ONLY'] == '1') {
      expect(
        stepFailed,
        isFalse,
        reason: 'the vCard import walk must complete every step',
      );
      return;
    }

    await step('Sources hub', () async {
      if (serverMode ||
          env['NOTEES_AUDIT_OCCURRENCE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_ADVANCED_ONLY'] == '1' ||
          env['NOTEES_AUDIT_REFERENCES_ONLY'] == '1' ||
          env['NOTEES_AUDIT_PRESENCE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_CONFIDENTIAL_ONLY'] == '1' ||
          env['NOTEES_AUDIT_LIVE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_SHARED_SPACE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_EXPORT_ONLY'] == '1' ||
          env['NOTEES_AUDIT_SHARES_HUB_ONLY'] == '1') {
        return;
      }
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final resolver = SourceResolverService(sync: auth.syncService!);
      final article = await resolver.create(
        record: ResolvedSourceRecord.fromJson(const {
          'classKey': 'journal_article',
          'title': 'The Test Article',
          'authors': ['Curie, Marie'],
          'editors': <String>[],
          'fields': {'publicationTitle': 'Journal of Testing'},
          'doi': '10.5555/flutter-audit',
          'year': 2023,
        }),
      );
      final book = await resolver.create(
        record: ResolvedSourceRecord.fromJson(const {
          'classKey': 'book',
          'title': 'Notes on the Analytical Engine',
          'authors': ['Lovelace, Ada'],
          'editors': <String>[],
          'fields': <String, String>{},
          'year': 1843,
        }),
      );

      Future<void> captureSources(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 600));
        await pause(name, size: size);
        await capture(name);
      }

      Future<void> openSourceCard(String nodeId) async {
        final card = find.byKey(ValueKey('source-card-$nodeId'));
        await tester.scrollUntilVisible(
          card,
          240,
          scrollable: find.byType(Scrollable).first,
        );
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(card);
      }

      await ensureNav(tester);
      GoRouter.of(
        shellContext(tester),
      ).push('/sources?type=journal_article&q=Curie&sort=year%3Adesc');
      await waitUntil(
        tester,
        () =>
            tester.any(find.byKey(ValueKey('source-card-${article.nodeUuid}'))),
        waitingFor: 'the deep-linked Sources hub',
      );
      expect(
        find.byKey(ValueKey('source-card-${book.nodeUuid}')),
        findsNothing,
      );
      GoRouter.of(shellContext(tester)).pushReplacement(Routes.sources);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(ValueKey('source-card-${book.nodeUuid}'))),
      );
      await captureSources('04c1-sources', '390x844');
      await captureSources('04c2-sources-tablet', '768x1024');
      await captureSources('04c3-sources-desktop', '1440x900');

      await pause('04c-sources-compact', size: '390x844');
      await tester.pump(const Duration(milliseconds: 600));
      await tester.tap(find.byKey(const ValueKey('source-type-book')));
      await tester.pump(const Duration(milliseconds: 350));
      expect(
        find.byKey(ValueKey('source-card-${article.nodeUuid}')),
        findsNothing,
      );
      expect(
        find.byKey(ValueKey('source-card-${book.nodeUuid}')),
        findsOneWidget,
      );
      await tester.tap(find.byKey(const ValueKey('source-type-book')));
      await tester.pump(const Duration(milliseconds: 350));
      await tester.enterText(
        find.byKey(const ValueKey('source-search')),
        'Lovelace',
      );
      await tester.pump(const Duration(milliseconds: 450));
      expect(
        find.byKey(ValueKey('source-card-${article.nodeUuid}')),
        findsNothing,
      );
      await tester.tap(find.byTooltip('Clear source search'));
      await tester.pump(const Duration(milliseconds: 350));
      var pdfResolveMultipart = false;
      var pdfUploadFields = <String, String>{};
      auth.dio!.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            if (options.path == '/resolve/pdf') {
              pdfResolveMultipart =
                  options.method == 'POST' && options.data is FormData;
              return handler.resolve(
                Response(
                  requestOptions: options,
                  data: const {
                    'classKey': 'journal_article',
                    'title': 'The PDF Article',
                    'authors': ['Curie, Marie'],
                    'editors': <String>[],
                    'fields': {'publicationTitle': 'Journal of Testing'},
                    'doi': '10.5555/flutter-pdf',
                    'year': 2024,
                  },
                ),
              );
            }
            if (options.path == '/assets') {
              final form = options.data as FormData;
              pdfUploadFields = {
                for (final field in form.fields) field.key: field.value,
              };
              return handler.resolve(
                Response(
                  requestOptions: options,
                  statusCode: 201,
                  data: {
                    'assetId': '50000000-0000-4000-8000-000000000002',
                    'hash': 'b' * 64,
                    'mimeType': 'application/pdf',
                    'size': 8,
                    'originalName': 'audit-paper.pdf',
                  },
                ),
              );
            }
            if (options.path == '/resolve') {
              final query = options.queryParameters;
              final isbn = query['isbn'];
              final arxiv = query['arxiv'];
              return handler.resolve(
                Response(
                  requestOptions: options,
                  data: isbn != null
                      ? {
                          'classKey': 'book',
                          'title': 'The ISBN Book',
                          'authors': ['Lovelace, Ada'],
                          'editors': <String>[],
                          'fields': <String, String>{},
                          'isbn': isbn,
                          'year': 2024,
                        }
                      : arxiv != null
                      ? {
                          'classKey': 'preprint',
                          'title': 'The arXiv Preprint',
                          'authors': ['Curie, Marie'],
                          'editors': <String>[],
                          'fields': <String, String>{},
                          'url': 'https://arxiv.org/abs/$arxiv',
                          'year': 2024,
                        }
                      : const {
                          'classKey': 'journal_article',
                          'title': 'The Test Article',
                          'authors': ['Curie, Marie'],
                          'editors': <String>[],
                          'fields': {'publicationTitle': 'Journal of Testing'},
                          'doi': '10.5555/flutter-audit',
                          'publisher': 'Test Press',
                          'year': 2023,
                        },
                ),
              );
            }
            return handler.next(options);
          },
        ),
      );
      await auth.syncService!.emitLocal(
        opType: 'workspace.feature.set',
        payload: OperationPayloads.workspaceFeatureSet(
          feature: 'sources',
          enabled: true,
          settings: const {'citekeyPattern': '[auth:lower][year]'},
        ),
        affectedNodeIds: const [],
      );
      Future<String> addThroughSheet(String input, String title) async {
        await tester.tap(find.byKey(const ValueKey('source-add')));
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('source-add-input'))),
          waitingFor: 'the add-source sheet',
        );
        await tester.enterText(
          find.byKey(const ValueKey('source-add-input')),
          input,
        );
        await tester.tap(find.text('Fetch'));
        await waitUntil(
          tester,
          () => tester.any(find.text(title)),
          waitingFor: 'the resolved $title preview',
        );
        await captureSources(
          title == 'The ISBN Book'
              ? '04c0a-source-add-isbn'
              : '04c0b-source-add-arxiv',
          '390x844',
        );
        await tester.tap(find.text('Create'));
        await waitUntil(
          tester,
          () => tester.any(find.byType(NodeEditorScreen)),
          waitingFor: 'the created $title editor',
        );
        await popTop(tester);
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('source-search'))),
        );
        final source = (await repo.searchNodes(
          title,
        )).singleWhere((node) => node.displayName == title);
        return source.uuid;
      }

      final isbnId = await addThroughSheet(
        '978-0-13-468599-1',
        'The ISBN Book',
      );
      final arxivId = await addThroughSheet(
        'arxiv:2103.12345v2',
        'The arXiv Preprint',
      );
      expect(
        (await repo.getCachedNode(arxivId))!.classesUuid,
        contains(SystemClassUuids.preprint),
      );
      expect(
        await auth.syncService!.cache.propertyValuesOnSchema(
          arxivId,
          SystemPropertyUuids.citekey,
        ),
        ['curie2024'],
      );
      await tester.tap(find.byKey(const ValueKey('source-add')));
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-add-input'))),
      );
      await tester.enterText(
        find.byKey(const ValueKey('source-add-input')),
        '9780134685991',
      );
      await tester.tap(find.text('Fetch'));
      await waitUntil(
        tester,
        () => tester.any(find.textContaining('Already in your library')),
        waitingFor: 'the normalized ISBN duplicate pause',
      );
      await tester.tap(find.text('Open existing'));
      await waitUntil(
        tester,
        () => tester.any(find.byType(NodeEditorScreen)),
        waitingFor: 'the existing ISBN source',
      );
      expect(find.text('The ISBN Book'), findsWidgets);
      expect(isbnId, isNotEmpty);
      await popTop(tester);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-search'))),
      );

      final pdfDir = await Directory.systemTemp.createTemp('notees-source-pdf');
      final pdf = await File(
        '${pdfDir.path}/audit-paper.pdf',
      ).writeAsBytes(const [37, 80, 68, 70, 45, 49, 46, 52], flush: true);
      final previousPicker = FileSelectorPlatform.instance;
      FileSelectorPlatform.instance = _AuditFileSelectorPlatform([pdf.path]);
      final workspaceId = (await auth.syncService!.getWorkspaceId())!;
      final previousKey = activeWorkspaceKey;
      installWorkspaceKeyForTests(
        workspaceId,
        SecretKey(Uint8List.fromList(List.filled(32, 0x42))),
      );
      addTearDown(() {
        FileSelectorPlatform.instance = previousPicker;
        if (previousKey == null) {
          clearCryptoCustody();
        } else {
          installWorkspaceKeyForTests(workspaceId, previousKey);
        }
        pdfDir.deleteSync(recursive: true);
      });
      await tester.tap(find.byKey(const ValueKey('source-add')));
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-pdf-pick'))),
      );
      await tester.tap(find.byKey(const ValueKey('source-pdf-pick')));
      await waitUntil(
        tester,
        () => tester.any(find.text('The PDF Article')),
        maxSteps: 100,
        waitingFor: 'the resolved PDF preview',
      );
      expect(find.text('audit-paper.pdf'), findsOneWidget);
      await captureSources('04c0c-source-add-pdf', '390x844');
      await tester.tap(find.text('Create'));
      await waitUntil(
        tester,
        () => tester.any(find.byType(NodeEditorScreen)),
        maxSteps: 100,
        waitingFor: 'the created PDF source editor',
      );
      final pdfSource = (await repo.searchNodes(
        'The PDF Article',
      )).singleWhere((node) => node.displayName == 'The PDF Article');
      final db = await auth.syncService!.database.database;
      final attachments = await db.query(
        'relay_operations',
        where: 'op_type = ?',
        whereArgs: ['asset.attach'],
      );
      final attachment =
          jsonDecode(attachments.last['payload'] as String)
              as Map<String, dynamic>;
      expect(attachment, {
        'objectId': pdfSource.uuid,
        'assetId': '50000000-0000-4000-8000-000000000002',
        'hash': 'b' * 64,
        'mimeType': 'application/pdf',
        'size': 8,
        'originalName': 'audit-paper.pdf',
      });
      expect(pdfResolveMultipart, isTrue);
      expect(pdfUploadFields['encrypted'], '1');
      expect(pdfUploadFields['mimeType'], 'application/pdf');
      expect(pdfUploadFields['iv'], isNotEmpty);
      await popTop(tester);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-search'))),
      );
      GoRouter.of(shellContext(tester)).pushReplacement(Routes.sources);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-search'))),
        waitingFor: 'the Sources hub after the PDF source editor',
      );
      if (tester.any(find.bySemanticsLabel('Collapse shelve'))) {
        await tester.tap(find.bySemanticsLabel('Collapse shelve'));
        await tester.pump(const Duration(milliseconds: 300));
      }
      await openSourceCard(article.nodeUuid);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-title'))),
        waitingFor: 'the source detail sheet',
      );
      await tester.enterText(
        find.byKey(const ValueKey('source-title')),
        'Edited source title',
      );
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pump(const Duration(milliseconds: 500));
      expect(
        (await repo.getCachedNode(article.nodeUuid))!.displayName,
        'Edited source title',
      );
      tester
          .widget<TextField>(find.byKey(const ValueKey('source-title')))
          .controller!
              .text =
          'The Test Article';
      tester
          .widget<IconButton>(find.byKey(const ValueKey('source-title-save')))
          .onPressed!();
      await tester.pump(const Duration(milliseconds: 500));
      debugPrint(
        'SOURCE-TITLE-AFTER-REVERT ${(await repo.getCachedNode(article.nodeUuid))!.displayName}',
      );
      expect(
        (await repo.getCachedNode(article.nodeUuid))!.displayName,
        'The Test Article',
      );
      await tester.tap(find.byKey(const ValueKey('source-fetch')));
      await waitUntil(
        tester,
        () => tester.any(find.text('Filled 1 (publisher).')),
        waitingFor: 'the metadata fill',
      );
      await captureSources('04f1-source-detail', '390x844');
      await tester.tap(find.byKey(const ValueKey('source-open')));
      await waitUntil(
        tester,
        () => tester.any(find.byType(NodeEditorScreen)),
        waitingFor: 'the source editor',
      );
      await popTop(tester);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-search'))),
      );

      await repo.archiveNode(SystemClassUuids.journalArticle);
      GoRouter.of(shellContext(tester)).pushReplacement(Routes.sources);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-search'))),
        waitingFor: 'the Sources hub after archiving a type',
      );
      await captureSources('04c4-sources-hidden-type', '1440x900');
      await tester.tap(find.text('Hidden types'));
      await tester.pump(const Duration(milliseconds: 350));
      final enableJournal = find.byKey(
        const ValueKey('source-enable-journal_article'),
      );
      await tester.scrollUntilVisible(
        enableJournal,
        180,
        scrollable: find.descendant(
          of: find.byKey(const ValueKey('source-facet-list')),
          matching: find.byType(Scrollable),
        ),
      );
      await tester.tap(enableJournal);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-table'))),
        waitingFor: 'the re-enabled source type',
      );
      expect(
        (await repo.getCachedNode(SystemClassUuids.journalArticle))!.isArchived,
        isFalse,
      );
      await captureSources('04c5-sources-enabled-type', '1440x900');

      final duplicate = await resolver.create(
        record: ResolvedSourceRecord.fromJson(const {
          'classKey': 'journal_article',
          'title': 'The Test Article — duplicate',
          'authors': ['Curie, Marie'],
          'editors': <String>[],
          'fields': {'publicationTitle': 'Journal of Testing'},
          'doi': '10.5555/flutter-audit',
          'year': 2023,
        }),
      );
      GoRouter.of(shellContext(tester)).pushReplacement(Routes.sources);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-search'))),
      );
      await pause('04d-sources-compact', size: '390x844');
      await tester.pump(const Duration(milliseconds: 600));
      await tester.tap(find.byKey(const ValueKey('source-view-options')));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byKey(const ValueKey('source-duplicates')));
      await waitUntil(
        tester,
        () => tester.any(find.text('Matching DOI')),
        waitingFor: 'the duplicate cluster',
      );
      await captureSources('04d1-source-duplicates', '390x844');
      await captureSources('04d2-source-duplicates-tablet', '768x1024');
      await captureSources('04d3-source-duplicates-desktop', '1440x900');
      final mergeIds = [article.nodeUuid, duplicate.nodeUuid]..sort();
      final keptId = mergeIds.first;
      final discardedId = mergeIds.last;
      await tester.tap(find.byKey(ValueKey('merge-group-$keptId')));
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('merge-summary'))),
        waitingFor: 'the merge preview',
      );
      await captureSources('04d4-source-merge-preview', '390x844');
      await tester.tap(find.byKey(const ValueKey('merge-preview-confirm')));
      await tester.pump(const Duration(milliseconds: 350));
      await tester.tap(find.byKey(const ValueKey('merge-confirm')));
      await waitUntil(
        tester,
        () => tester.any(find.text('No duplicates')),
        maxSteps: 100,
        waitingFor: 'the applied merge',
      );
      final discarded = await repo.getCachedNode(discardedId);
      expect(discarded!.isArchived || discarded.isDeleted, isTrue);
      final keptAuthors = await auth.syncService!.cache.propertyValuesOnSchema(
        keptId,
        SystemPropertyUuids.authors,
      );
      expect(keptAuthors, hasLength(2));
      await auth.syncService!.undoJournal.undo();
      final restored = await repo.getCachedNode(discardedId);
      expect(restored!.isArchived || restored.isDeleted, isFalse);

      final matrixSharePlatform = _AuditSharePlatform();
      SourcesScreen.debugShareClient = share_plus.SharePlus.custom(
        matrixSharePlatform,
      );
      addTearDown(() => SourcesScreen.debugShareClient = null);
      GoRouter.of(shellContext(tester)).pushReplacement(
        '/sources?mode=matrix&ids=${article.nodeUuid},${book.nodeUuid}',
      );
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('matrix-grid'))),
        waitingFor: 'the literature matrix',
      );
      await tester.tap(
        find.byKey(
          const ValueKey('matrix-field-${SystemPropertyUuids.authors}'),
        ),
      );
      await tester.tap(
        find.byKey(
          const ValueKey(
            'matrix-field-${SystemPropertyUuids.publicationTitle}',
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 400));
      await captureSources('04e1-source-matrix', '390x844');
      await captureSources('04e2-source-matrix-tablet', '768x1024');
      await captureSources('04e3-source-matrix-desktop', '1440x900');
      await tester.tap(find.byKey(const ValueKey('matrix-export')));
      await tester.pump(const Duration(milliseconds: 700));
      expect(matrixSharePlatform.params, hasLength(1));
      final matrixParams = matrixSharePlatform.params.single;
      expect(matrixParams.fileNameOverrides, ['sources-matrix.csv']);
      final matrixCsv = await File(
        matrixParams.files!.single.path,
      ).readAsString();
      expect(matrixCsv, contains('The Test Article'));
      expect(matrixCsv, contains('Curie, Marie'));
      await tester.tap(find.byKey(const ValueKey('matrix-new-comparison')));
      await waitUntil(
        tester,
        () => tester.any(find.byType(NodeEditorScreen)),
        maxSteps: 160,
        waitingFor: 'the Research workflow and comparison editor',
      );
      final comparison =
          (await auth.syncService!.cache.getClassMembersClosure(
            comparisonClassId,
          )).singleWhere(
        (node) =>
            node.displayName ==
            'Comparison — The Test Article vs Notes on the Analytical Engine',
      );
      expect(comparison.classesUuid, contains(comparisonClassId));
      expect(
        await auth.syncService!.cache.getChildren(comparison.uuid),
        hasLength(2),
      );
      final editorTree = tester.widget<BlockTreeEditor>(
        find.byType(BlockTreeEditor),
      );
      debugPrint(
        'COMPARISON-EMBEDS sync=${editorTree.syncService != null} '
        'views=${find.byType(EmbedRefView).evaluate().length} '
        'names=${editorTree.roots.map((root) => root.node.name).toList()}',
      );
      expect(find.byType(EmbedRefView), findsNWidgets(2));
      await captureSources('04e4-source-comparison', '390x844');
      await popTop(tester);

      await tester.tap(find.byKey(const ValueKey('source-view-options')));
      await tester.pump(const Duration(milliseconds: 250));
      await tester.tap(find.byKey(const ValueKey('source-export')));
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-export-bibtex'))),
        waitingFor: 'the bibliography format sheet',
      );
      await captureSources('04g1-source-export', '390x844');
      await tester.tap(find.byKey(const ValueKey('source-export-bibtex')));
      await tester.pump(const Duration(milliseconds: 700));
      expect(matrixSharePlatform.params, hasLength(2));
      final bibParams = matrixSharePlatform.params[1];
      expect(bibParams.fileNameOverrides, ['sources.bib']);
      final bib = await File(bibParams.files!.single.path).readAsString();
      expect(bib, contains('@article{curie2023thetestarticle,'));
      expect(bib, contains('author = {Curie, Marie}'));
      expect(bib, contains('@book{lovelace1843notesonthe,'));
      await tester.enterText(
        find.byKey(const ValueKey('source-search')),
        'curie2023thetestarticle',
      );
      await tester.pump(const Duration(milliseconds: 400));
      await tester.tap(find.byKey(const ValueKey('source-view-options')));
      await tester.pump(const Duration(milliseconds: 250));
      await tester.tap(find.byKey(const ValueKey('source-export')));
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-export-csl'))),
      );
      await tester.tap(find.byKey(const ValueKey('source-export-csl')));
      await tester.pump(const Duration(milliseconds: 700));
      expect(matrixSharePlatform.params, hasLength(3));
      final cslParams = matrixSharePlatform.params[2];
      expect(cslParams.fileNameOverrides, ['sources.json']);
      final csl =
          jsonDecode(await File(cslParams.files!.single.path).readAsString())
              as List<dynamic>;
      expect(csl, hasLength(1));
      expect(csl.single['title'], 'The Test Article');
      expect(csl.single['type'], 'article-journal');
      expect(csl.single['author'], [
        {'family': 'Curie', 'given': 'Marie'},
      ]);
      await tester.tap(find.byTooltip('Clear source search'));
      await tester.pump(const Duration(milliseconds: 300));

      final importDir = await Directory.systemTemp.createTemp(
        'notees-source-import',
      );
      final bibFile = await File('${importDir.path}/library.bib').writeAsString(
        '@book{importedbook2024,\n'
        '  title = {The Imported Book},\n'
        '  author = {Doe, Jane and Lovelace, Ada},\n'
        '  year = {2024},\n'
        '  publisher = {Test Press},\n'
        '  isbn = {9780134685991}\n'
        '}\n',
        flush: true,
      );
      final cslFile = await File('${importDir.path}/library.json')
          .writeAsString(
        '[{"id":"importedbook2024","type":"book",'
        '"title":"The Imported Book, revised",'
        '"author":[{"family":"Doe","given":"Jane"}],'
        '"issued":{"date-parts":[[2024]]},'
        '"publisher":"Test Press","ISBN":"9780134685991"}]',
        flush: true,
      );
      final previousImportPicker = FileSelectorPlatform.instance;
      addTearDown(() {
        FileSelectorPlatform.instance = previousImportPicker;
        importDir.deleteSync(recursive: true);
      });
      final appDb = await auth.syncService!.database.database;
      Future<int> importOperationCount() async =>
          (await appDb.query('relay_operations')).length;
      Future<void> openImport(String path) async {
        FileSelectorPlatform.instance = _AuditFileSelectorPlatform([path]);
        await tester.tap(find.byKey(const ValueKey('source-view-options')));
        await tester.pump(const Duration(milliseconds: 250));
        await tester.tap(find.byKey(const ValueKey('source-import')));
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('source-import-apply'))),
          maxSteps: 100,
          waitingFor: 'the bibliography dry-run plan',
        );
      }

      final beforeImport = await importOperationCount();
      await openImport(bibFile.path);
      expect(find.textContaining('1 create'), findsOneWidget);
      expect(find.text('The Imported Book'), findsOneWidget);
      expect(await importOperationCount(), beforeImport);
      await captureSources('04g2-source-import', '390x844');
      await tester.tap(find.byKey(const ValueKey('source-import-apply')));
      await waitUntil(
        tester,
        () => find
            .byKey(const ValueKey('source-import-apply'))
            .evaluate()
            .isEmpty,
        maxSteps: 100,
        waitingFor: 'the applied BibTeX import',
      );
      var imported = (await repo.searchNodes(
        'The Imported Book',
      )).singleWhere((node) => node.displayName == 'The Imported Book');
      expect(imported.classesUuid, contains(SystemClassUuids.book));
      expect(
        await auth.syncService!.cache.propertyValuesOnSchema(
          imported.uuid,
          SystemPropertyUuids.authors,
        ),
        ['Doe, Jane', 'Lovelace, Ada'],
      );
      await openImport(cslFile.path);
      expect(find.textContaining('1 update'), findsOneWidget);
      expect(find.text('The Imported Book, revised'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('source-import-apply')));
      await waitUntil(
        tester,
        () => find
            .byKey(const ValueKey('source-import-apply'))
            .evaluate()
            .isEmpty,
        maxSteps: 100,
        waitingFor: 'the reconciled CSL import',
      );
      imported = (await repo.searchNodes('The Imported Book, revised'))
          .singleWhere(
            (node) => node.displayName == 'The Imported Book, revised',
          );
      expect(
        await auth.syncService!.cache.propertyValuesOnSchema(
          imported.uuid,
          SystemPropertyUuids.authors,
        ),
        ['Doe, Jane'],
      );

      GoRouter.of(shellContext(tester)).push(Routes.settings);
      Future<void> revealSetting(Finder finder) async {
        for (var attempt = 0; attempt < 10; attempt++) {
          if (tester.any(finder)) return;
          await tester.drag(find.byType(ListView).first, const Offset(0, -300));
          await tester.pump(const Duration(milliseconds: 250));
        }
        throw StateError('setting did not become visible: $finder');
      }

      await revealSetting(
        find.byKey(const ValueKey('sources-citekey-pattern')),
      );
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('sources-pattern-preview'))),
        waitingFor: 'Sources settings',
      );
      await captureSources('04f2-sources-settings', '390x844');
      await captureSources('04f3-sources-settings-tablet', '768x1024');
      await captureSources('04f4-sources-settings-desktop', '1440x900');
      await pause('04f-settings-compact', size: '390x844');
      await tester.pump(const Duration(milliseconds: 600));
      if (tester.any(find.bySemanticsLabel('Collapse shelve'))) {
        await tester.tap(find.bySemanticsLabel('Collapse shelve'));
        await tester.pump(const Duration(milliseconds: 300));
      }
      await tester.enterText(
        find.byKey(const ValueKey('sources-citekey-pattern')),
        '[auth:lower][year]',
      );
      tester
          .widget<IconButton>(
            find.byKey(const ValueKey('sources-pattern-save')),
          )
          .onPressed!();
      await tester.pump(const Duration(milliseconds: 500));
      await revealSetting(
        find.byKey(const ValueKey('sources-resolver-enabled')),
      );
      tester
          .widget<SwitchListTile>(
            find.byKey(const ValueKey('sources-resolver-enabled')),
          )
          .onChanged!(false);
      await tester.pump(const Duration(milliseconds: 500));
      await revealSetting(
        find.byKey(const ValueKey('sources-reading-tracker')),
      );
      tester
          .widget<SwitchListTile>(
            find.byKey(const ValueKey('sources-reading-tracker')),
          )
          .onChanged!(true);
      await tester.pump(const Duration(milliseconds: 700));
      final settingsRow = await auth.syncService!.cache.workspaceFeatureRow(
        (await auth.syncService!.getWorkspaceId())!,
        'sources',
      );
      expect(settingsRow?.settings?['citekeyPattern'], '[auth:lower][year]');
      expect(settingsRow?.settings?['resolverEnabled'], isFalse);
      expect(settingsRow?.settings?['readingTracker'], isTrue);
      expect(
        await auth.syncService!.cache.getPropertySchema(
          ReadingTrackerUuids.estado,
        ),
        isNotNull,
      );
      GoRouter.of(shellContext(tester)).pushReplacement(Routes.sources);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('source-search'))),
      );
      await openSourceCard(article.nodeUuid);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('reading-consumido'))),
        waitingFor: 'the reading actions',
      );
      await tester.tap(find.byKey(const ValueKey('reading-consumido')));
      await waitUntil(
        tester,
        () => tester.any(find.text('consumido')),
        waitingFor: 'the completed reading state',
      );
      expect(
        await auth.syncService!.cache.propertyValuesOnSchema(
          article.nodeUuid,
          ReadingTrackerUuids.primeraLectura,
        ),
        hasLength(1),
      );
      expect(
        await auth.syncService!.cache.propertyValuesOnSchema(
          article.nodeUuid,
          ReadingTrackerUuids.ultimaLectura,
        ),
        hasLength(1),
      );
      await captureSources('04f5-source-reading', '390x844');
      await tester.tap(find.byKey(const ValueKey('reading-abandonado')));
      await tester.pump(const Duration(milliseconds: 350));
      await tester.enterText(
        find.byKey(const ValueKey('source-abandon-reason')),
        'Audit reason',
      );
      await tester.tap(find.byKey(const ValueKey('source-abandon-confirm')));
      await tester.pump(const Duration(milliseconds: 600));
      expect(
        await auth.syncService!.cache.propertyValuesOnSchema(
          article.nodeUuid,
          ReadingTrackerUuids.abandonadoEl,
        ),
        hasLength(1),
      );

      for (final id in [
        comparison.uuid,
        article.nodeUuid,
        duplicate.nodeUuid,
        book.nodeUuid,
      ]) {
        await auth.syncService!.emitLocal(
          opType: 'object.delete',
          payload: OperationPayloads.objectDelete(
            objectId: id,
            permanent: true,
          ),
          affectedNodeIds: [id],
        );
      }
      await popTop(tester);
    });

    if (env['NOTEES_AUDIT_SOURCES_ONLY'] == '1') {
      expect(
        stepFailed,
        isFalse,
        reason: 'the Sources hub walk must complete every step',
      );
      return;
    }

    await step('Assets hub', () async {
      if (serverMode ||
          env['NOTEES_AUDIT_OCCURRENCE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_ADVANCED_ONLY'] == '1' ||
          env['NOTEES_AUDIT_REFERENCES_ONLY'] == '1' ||
          env['NOTEES_AUDIT_PRESENCE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_CONFIDENTIAL_ONLY'] == '1' ||
          env['NOTEES_AUDIT_LIVE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_SHARED_SPACE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_EXPORT_ONLY'] == '1' ||
          env['NOTEES_AUDIT_SHARES_HUB_ONLY'] == '1') {
        return;
      }
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final assetDir = Directory.systemTemp.createTempSync('notees_asset_hub');
      final png = File('${assetDir.path}/audit-gallery.png')
        ..writeAsBytesSync(
          base64Decode(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          ),
          flush: true,
        );
      final audio = File(
        '${assetDir.path}/audit-voice.m4a',
      )..writeAsBytesSync(const [0, 0, 0, 24, 102, 116, 121, 112], flush: true);
      final pdf = File('${assetDir.path}/audit-paper.pdf')
        ..writeAsBytesSync(const [37, 80, 68, 70, 45, 49, 46, 52], flush: true);
      final previousPicker = FileSelectorPlatform.instance;
      final picker = _AuditFileSelectorPlatform([
        png.path,
        audio.path,
        pdf.path,
      ]);
      FileSelectorPlatform.instance = picker;
      addTearDown(() => FileSelectorPlatform.instance = previousPicker);
      final sharePlatform = _AuditSharePlatform();
      AssetsScreen.debugShareClient = share_plus.SharePlus.custom(
        sharePlatform,
      );
      addTearDown(() {
        AssetsScreen.debugShareClient = null;
        assetDir.deleteSync(recursive: true);
      });

      Future<void> captureAssets(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 600));
        await pause(name, size: size);
        await capture(name);
      }

      await ensureNav(tester);
      GoRouter.of(shellContext(tester)).push(Routes.assets);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('asset-search'))),
        waitingFor: 'the Assets hub',
      );
      expect(find.text('No assets yet'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('asset-upload')));
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('asset-gallery'))),
        maxSteps: 100,
        waitingFor: 'the uploaded asset gallery',
      );
      expect(picker.multiple, isTrue);
      expect(find.text('3 assets'), findsOneWidget);
      final uploadedNodes = await repo.fetchClassMembers(
        SystemClassUuids.asset,
      );
      expect(uploadedNodes, hasLength(3));
      await captureAssets('03a1-assets-gallery', '390x844');
      await captureAssets('03a2-assets-gallery-tablet', '768x1024');
      await captureAssets('03a3-assets-gallery-desktop', '1440x900');

      await tester.enterText(
        find.byKey(const ValueKey('asset-search')),
        'voice',
      );
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.text('1 asset'), findsOneWidget);
      expect(find.text('audit-voice.m4a'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('asset-filter-image')));
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.text('No matching assets'), findsOneWidget);
      await tester.tap(find.byTooltip('Clear search'));
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.text('audit-gallery.png'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('asset-filter-all')));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byKey(const ValueKey('asset-layout-toggle')));
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.byKey(const ValueKey('asset-list')), findsOneWidget);
      await captureAssets('03a4-assets-list', '390x844');
      await tester.tap(find.byKey(const ValueKey('asset-layout-toggle')));
      await tester.pump(const Duration(milliseconds: 400));

      await Scrollable.ensureVisible(
        tester.element(find.byTooltip('Actions for audit-gallery.png')),
      );
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byTooltip('Actions for audit-gallery.png'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.text('Share image'));
      await tester.pump(const Duration(milliseconds: 700));
      expect(sharePlatform.params, hasLength(1));
      final sharedParams = sharePlatform.params.single;
      expect(sharedParams.subject, 'audit-gallery.png');
      expect(sharedParams.fileNameOverrides, ['audit-gallery.png']);
      expect(sharedParams.files, hasLength(1));
      expect(sharedParams.files!.single.mimeType, 'image/png');
      expect(File(sharedParams.files!.single.path).existsSync(), isTrue);
      expect(
        sharedParams.files!.single.path.endsWith('/audit-gallery.png'),
        isTrue,
      );

      await tester.enterText(
        find.byKey(const ValueKey('asset-search')),
        'voice',
      );
      await tester.pump(const Duration(milliseconds: 400));
      await tester.tap(find.byTooltip('Actions for audit-voice.m4a'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.text('Move to Trash'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byKey(const ValueKey('confirm-delete-asset')));
      await tester.pump(const Duration(milliseconds: 800));
      expect(find.text('No matching assets'), findsOneWidget);
      tester.widget<SnackBarAction>(find.byType(SnackBarAction)).onPressed();
      await tester.pump(const Duration(milliseconds: 800));
      expect(find.text('audit-voice.m4a'), findsOneWidget);
      await tester.tap(find.byTooltip('Clear search'));
      await tester.pump(const Duration(milliseconds: 300));

      for (final node in uploadedNodes) {
        await auth.syncService!.emitLocal(
          opType: 'object.delete',
          payload: OperationPayloads.objectDelete(
            objectId: node.uuid,
            permanent: true,
          ),
          affectedNodeIds: [node.uuid],
        );
      }
      await popTop(tester);
    });

    if (env['NOTEES_AUDIT_ASSETS_ONLY'] == '1') {
      expect(
        stepFailed,
        isFalse,
        reason: 'the Assets hub walk must complete every step',
      );
      return;
    }

    Future<void> verifyPresence(
      Future<void> Function(String name, String size) captureAt,
    ) async {
      final blockText = find.descendant(
        of: find.byType(NodeEditorScreen),
        matching: find.byWidgetPredicate(
          (widget) =>
              widget is RichText &&
              widget.text.toPlainText().contains('Morning walk'),
        ),
      );
      final sync = auth.syncService!;
      final page = await NodeRepository(
        dio: auth.dio!,
        syncService: sync,
      ).fetchPageContent(dateToDayUuid(DateTime.now()));
      final morning = page.node.children.firstWhere(
        (node) => node.name.contains('Morning walk'),
      );
      final workspaceId = await sync.getWorkspaceId();
      final previousSender = sync.presenceSenderOverride;
      final presenceSent = <Map<String, dynamic>>[];
      sync.presenceSenderOverride =
          ({
        required String? nodeId,
        int? anchor,
        int? head,
        bool typing = false,
      }) {
        presenceSent.add({
          'nodeId': nodeId,
          'anchor': anchor,
          'head': head,
          'typing': typing,
        });
        return true;
      };
      RemotePresence peer({bool left = false}) => RemotePresence(
        workspaceId: workspaceId!,
        actorId: 'audit-remote-actor',
        userId: null,
        displayName: 'Audit peer',
        deviceId: 'audit-web-device',
        nodeId: morning.uuid,
        anchor: 8,
        head: 14,
        typing: true,
        left: left,
        at: DateTime.now().millisecondsSinceEpoch,
      );
      try {
        await tester.tap(blockText.first);
        await tester.pump(const Duration(milliseconds: 250));
        sync.emitPresenceForTest(peer());
        await tester.pump(const Duration(milliseconds: 300));
        expect(find.text('Audit peer'), findsOneWidget);
        expect(find.byKey(const ValueKey('presence-count')), findsOneWidget);
        expect(
          presenceSent.any((frame) => frame['nodeId'] == morning.uuid),
          isTrue,
          reason: 'focusing the block publishes its real uuid',
        );
        await captureAt('02-presence', '390x844');
        await captureAt('02-presence-tablet', '768x1024');
        await captureAt('02-presence-wide', '1440x900');
        sync.emitPresenceForTest(peer(left: true));
        await tester.pump(const Duration(milliseconds: 300));
        expect(find.text('Audit peer'), findsNothing);
        expect(find.byKey(const ValueKey('presence-count')), findsNothing);
        FocusManager.instance.primaryFocus?.unfocus();
        await tester.pump(const Duration(milliseconds: 200));
        expect(presenceSent.last['nodeId'], isNull);
      } finally {
        sync.emitPresenceForTest(peer(left: true));
        sync.presenceSenderOverride = previousSender;
      }
    }

    if (env['NOTEES_AUDIT_EXPORT_ONLY'] == '1') {
      await step('rich document export', () async {
        final previousSharePlatform = SharePlatform.instance;
        final sharePlatform = _AuditSharePlatform();
        SharePlatform.instance = sharePlatform;
        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 600));
          await pause(name, size: size);
          await capture(name);
        }

        try {
          await ensureNav(tester);
          GoRouter.of(
            shellContext(tester),
          ).push('${Routes.editor}/${SystemPageUuids.inbox}');
          await waitUntil(
            tester,
            () => tester.any(find.byType(NodeEditorScreen)),
            waitingFor: 'the Inbox editor',
          );
          await tester.tap(find.byTooltip('More options'));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('Export'));
          await waitUntil(
            tester,
            () => tester.any(find.byKey(const ValueKey('export-format'))),
            waitingFor: 'the export sheet',
          );
          await captureAt('27-export-markdown', '390x844');
          await tester.tap(find.byKey(const ValueKey('export-format')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('HTML').last);
          await tester.pump(const Duration(milliseconds: 450));
          await Scrollable.ensureVisible(
            tester.element(find.text('Show classes')),
            alignment: 0.15,
          );
          await tester.tap(find.text('Show classes'));
          await tester.pump(const Duration(milliseconds: 450));
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-preview'))),
            alignment: 0.1,
          );
          await captureAt('27-export-html', '390x844');
          await captureAt('27-export-html-tablet', '768x1024');
          await captureAt('27-export-html-wide', '1440x900');
          final preview = tester
              .widget<TextField>(find.byKey(const ValueKey('export-preview')))
              .controller!
              .text;
          expect(preview, contains('<h1>Inbox</h1>'));
          expect(preview, contains('<main class="content">'));
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-share'))),
            alignment: 0.15,
          );
          await tester.tap(find.byKey(const ValueKey('export-share')));
          await waitUntil(
            tester,
            () => sharePlatform.params.length == 1,
            waitingFor: 'the HTML native share',
          );
          final shared = sharePlatform.params.single;
          expect(shared.fileNameOverrides?.single, endsWith('.html'));
          final bytes = await File(shared.files!.single.path).readAsString();
          expect(bytes, preview);
          expect(bytes, contains('<h1>Inbox</h1>'));
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-format'))),
            alignment: 0.1,
          );
          await tester.tap(find.byKey(const ValueKey('export-format')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('Markdown bundle (.zip)').last);
          await tester.pump(const Duration(milliseconds: 450));
          await Scrollable.ensureVisible(
            tester.element(find.text('Include asset files')),
            alignment: 0.15,
          );
          await tester.tap(find.text('Include asset files'));
          await tester.pump(const Duration(milliseconds: 450));
          await captureAt('27-export-zip', '390x844');
          await captureAt('27-export-zip-tablet', '768x1024');
          await captureAt('27-export-zip-wide', '1440x900');
          final zipPreview = tester
              .widget<TextField>(find.byKey(const ValueKey('export-preview')))
              .controller!
              .text;
          expect(zipPreview, contains('notees-markdown'));
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-share'))),
            alignment: 0.15,
          );
          await tester.tap(find.byKey(const ValueKey('export-share')));
          await waitUntil(
            tester,
            () => sharePlatform.params.length == 2,
            waitingFor: 'the ZIP native share',
          );
          final sharedZip = sharePlatform.params.last;
          expect(sharedZip.fileNameOverrides?.single, endsWith('.zip'));
          final zipBytes = await File(
            sharedZip.files!.single.path,
          ).readAsBytes();
          final zipArchive = ZipDecoder().decodeBytes(zipBytes);
          final manifestFile = zipArchive.firstWhere(
            (file) => file.name == 'notees-manifest.json',
          );
          final manifest =
              jsonDecode(utf8.decode(manifestFile.content as List<int>))
                  as Map<String, dynamic>;
          final previewManifest =
              jsonDecode(zipPreview) as Map<String, dynamic>;
          expect(manifest['nodes'], previewManifest['nodes']);
          expect(manifest['format'], 'notees-markdown');
          expect(manifest['version'], 2);
          expect(zipArchive.any((file) => file.name.endsWith('.md')), isTrue);
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-format'))),
            alignment: 0.1,
          );
          await tester.tap(find.byKey(const ValueKey('export-format')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('PDF').last);
          await tester.pump(const Duration(milliseconds: 450));
          await tester.tap(find.byKey(const ValueKey('export-layout')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('Academic (two columns)').last);
          await tester.pump(const Duration(milliseconds: 450));
          await tester.tap(find.byKey(const ValueKey('export-page-format')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('Letter').last);
          await tester.pump(const Duration(milliseconds: 2500));
          await captureAt('27-export-pdf', '390x844');
          await captureAt('27-export-pdf-tablet', '768x1024');
          await captureAt('27-export-pdf-wide', '1440x900');
          expect(
            find.byKey(const ValueKey('export-pdf-preview')),
            findsOneWidget,
          );
          expect(find.text('Copy'), findsNothing);
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-share'))),
            alignment: 0.15,
          );
          await tester.tap(find.byKey(const ValueKey('export-share')));
          await waitUntil(
            tester,
            () => sharePlatform.params.length == 3,
            waitingFor: 'the PDF native share',
          );
          final sharedPdf = sharePlatform.params.last;
          expect(sharedPdf.fileNameOverrides?.single, endsWith('.pdf'));
          final pdfBytes = await File(
            sharedPdf.files!.single.path,
          ).readAsBytes();
          expect(utf8.decode(pdfBytes.sublist(0, 5)), '%PDF-');
          expect(pdfBytes.length, greaterThan(1000));
          final raster = await Printing.raster(pdfBytes).first;
          final rasterPng = await raster.toPng();
          expect(rasterPng.length, greaterThan(1000));
          await File(
            '/tmp/notees-pdf-native-raster.png',
          ).writeAsBytes(rasterPng, flush: true);
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-format'))),
            alignment: 0.1,
          );
          await tester.tap(find.byKey(const ValueKey('export-format')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('Word (.docx)').last);
          await tester.pump(const Duration(milliseconds: 450));
          await tester.tap(find.byKey(const ValueKey('export-layout')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('Academic').last);
          await tester.pump(const Duration(milliseconds: 450));
          await captureAt('27-export-docx', '390x844');
          await captureAt('27-export-docx-tablet', '768x1024');
          await captureAt('27-export-docx-wide', '1440x900');
          expect(find.byKey(const ValueKey('export-preview')), findsNothing);
          expect(find.text('Copy'), findsNothing);
          expect(find.textContaining('binary packages'), findsOneWidget);
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-share'))),
            alignment: 0.15,
          );
          await tester.tap(find.byKey(const ValueKey('export-share')));
          await waitUntil(
            tester,
            () => sharePlatform.params.length == 4,
            waitingFor: 'the DOCX native share',
          );
          final sharedDocx = sharePlatform.params.last;
          expect(sharedDocx.fileNameOverrides?.single, endsWith('.docx'));
          final docxBytes = await File(
            sharedDocx.files!.single.path,
          ).readAsBytes();
          final docxArchive = ZipDecoder().decodeBytes(docxBytes);
          final docxFiles = {
            for (final file in docxArchive)
              file.name: utf8.decode(file.content as List<int>),
          };
          expect(docxFiles['word/document.xml'], contains('Inbox'));
          expect(docxFiles['word/styles.xml'], contains('w:ascii="Georgia"'));
          expect(docxFiles['word/styles.xml'], contains('w:line="360"'));
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-format'))),
            alignment: 0.1,
          );
          await tester.tap(find.byKey(const ValueKey('export-format')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('LaTeX').last);
          await tester.pump(const Duration(milliseconds: 450));
          await tester.tap(find.byKey(const ValueKey('export-layout')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('Academic (two columns)').last);
          await tester.pump(const Duration(milliseconds: 450));
          await captureAt('27-export-latex', '390x844');
          await captureAt('27-export-latex-tablet', '768x1024');
          await captureAt('27-export-latex-wide', '1440x900');
          final latexPreview = tester
              .widget<TextField>(find.byKey(const ValueKey('export-preview')))
              .controller!
              .text;
          expect(
            latexPreview,
            contains(r'\documentclass[11pt,twocolumn]{article}'),
          );
          expect(latexPreview, contains(r'\section*{Inbox}'));
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-share'))),
            alignment: 0.15,
          );
          await tester.tap(find.byKey(const ValueKey('export-share')));
          await waitUntil(
            tester,
            () => sharePlatform.params.length == 5,
            waitingFor: 'the LaTeX native share',
          );
          final sharedLatex = sharePlatform.params.last;
          expect(sharedLatex.fileNameOverrides?.single, endsWith('.tex'));
          final latexBytes = await File(
            sharedLatex.files!.single.path,
          ).readAsString();
          expect(latexBytes, latexPreview);
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-format'))),
            alignment: 0.1,
          );
          await tester.tap(find.byKey(const ValueKey('export-format')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('JSON archive').last);
          await tester.pump(const Duration(milliseconds: 450));
          await captureAt('27-export-json', '390x844');
          await captureAt('27-export-json-tablet', '768x1024');
          await captureAt('27-export-json-wide', '1440x900');
          final jsonPreview = tester
              .widget<TextField>(find.byKey(const ValueKey('export-preview')))
              .controller!
              .text;
          expect(jsonPreview, contains('"format": "notees-json-archive"'));
          expect(jsonPreview, contains('"version": 2'));
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('export-share'))),
            alignment: 0.15,
          );
          await tester.tap(find.byKey(const ValueKey('export-share')));
          await waitUntil(
            tester,
            () => sharePlatform.params.length == 6,
            waitingFor: 'the JSON native share',
          );
          final sharedJson = sharePlatform.params.last;
          expect(sharedJson.fileNameOverrides?.single, endsWith('.json'));
          final archiveBytes = await File(
            sharedJson.files!.single.path,
          ).readAsString();
          final archive = jsonDecode(archiveBytes) as Map<String, dynamic>;
          final previewArchive =
              jsonDecode(jsonPreview) as Map<String, dynamic>;
          expect(archive['nodes'], previewArchive['nodes']);
          expect(archive['generatedAt'], isA<String>());
          expect(archive['format'], 'notees-json-archive');
          expect(archive['version'], 2);
          expect(archive['nodes'], isNotEmpty);
          expect(archive['nodes'].first['contentAst'], isA<List>());
        } finally {
          SharePlatform.instance = previousSharePlatform;
        }
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the rich export walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_LIVE_ONLY'] == '1') {
      await step('live public sharing', () async {
        final sync = auth.syncService!;
        final workspaceId = (await sync.getWorkspaceId())!;
        final workspaceKey = SecretKey(List<int>.generate(32, (i) => i + 1));
        final record = await createKdfRecord(workspaceKey, 'audit-password');
        await deriveMasterKey('audit-password', record.toJson());
        installWorkspaceKeyForTests(workspaceId, workspaceKey);
        sync.keyringCrypto = KeyringCrypto(activeWorkspaceKeyring!);
        Map<String, dynamic>? subtreeRow;
        Map<String, dynamic>? minted;
        String? accountPublic;
        var revokedAt = 0;
        final unexpected = <String>[];
        final interceptor = InterceptorsWrapper(
          onRequest: (options, handler) {
            Map<String, dynamic>? data;
            if (options.path == '/auth/me/keys' && options.method == 'GET') {
              data = null;
            } else if (options.path == '/auth/me/keys' &&
                options.method == 'PUT') {
              accountPublic = (options.data as Map)['publicKey'] as String;
              data = <String, dynamic>{};
            } else if (options.path ==
                '/workspaces/$workspaceId/subtree-keys') {
              data = {
                'keys': [?subtreeRow],
              };
            } else if (options.path == '/workspaces/$workspaceId/members') {
              data = {
                'members': [
                  {
                    'userId': 'user-1',
                    'email': 'owner@example.com',
                    'keyPublic': accountPublic,
                  },
                ],
              };
            } else if (options.method == 'PUT' &&
                options.path.startsWith(
                  '/workspaces/$workspaceId/subtree-keys/',
                )) {
              final body = options.data as Map<String, dynamic>;
              final wraps = body['wraps'] as List;
              subtreeRow = {
                'keyId': options.path.split('/').last,
                'rootNodeId': body['rootNodeId'],
                'wrappedKey': (wraps.first as Map)['wrappedKey'],
                'canWrite': true,
              };
              data = {'ok': true};
            } else if (options.path == '/shares' && options.method == 'POST') {
              minted = Map<String, dynamic>.from(options.data as Map);
              data = {
                'share': {
                  'id': 'live-1',
                  'nodeId': SystemPageUuids.inbox,
                  'workspaceId': workspaceId,
                  'createdAt': 1000,
                  'token': 'opaque-live',
                  'urlPath': '/s/live-1',
                  'mode': 'live',
                  'keyId': minted!['keyId'],
                  'hasArtifact': true,
                },
              };
            } else if (options.path == '/sharing/shares') {
              final sealed = options.queryParameters['kind'] == 'sealed';
              data = {
                'shares': sealed || minted == null
                    ? <dynamic>[]
                    : [
                        {
                          'id': 'live-1',
                          'nodeId': SystemPageUuids.inbox,
                          'workspaceId': workspaceId,
                          'createdAt': 1000,
                          'revokedAt': revokedAt == 0 ? null : revokedAt,
                          'mode': 'live',
                          'keyId': minted!['keyId'],
                          'hasArtifact': true,
                        },
                      ],
              };
            } else if (options.method == 'DELETE' &&
                options.path == '/sharing/shares/live-1') {
              revokedAt = 2000;
              data = {'ok': true};
            } else {
              unexpected.add('${options.method} ${options.path}');
              data = <String, dynamic>{};
            }
            handler.resolve(Response(requestOptions: options, data: data));
          },
        );
        auth.dio!.interceptors.add(interceptor);
        final previousSharePlatform = SharePlatform.instance;
        final sharePlatform = _AuditSharePlatform();
        SharePlatform.instance = sharePlatform;
        final shareAuth = _AuditShareAuthProvider(
          preferences: prefs,
          dioOverride: auth.dio!,
          syncOverride: sync,
        );
        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 600));
          await pause(name, size: size);
          await capture(name);
        }

        try {
          await ensureNav(tester);
          unawaited(
            showModalBottomSheet<void>(
              context: shellContext(tester),
              isScrollControlled: true,
              builder: (_) => ChangeNotifierProvider<AuthProvider>.value(
                value: shareAuth,
                child: const SharesBottomSheet(nodeUuid: SystemPageUuids.inbox),
              ),
            ),
          );
          await waitUntil(
            tester,
            () => tester.any(find.byKey(const ValueKey('public-link-mode'))),
            waitingFor: 'the public link form',
          );
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('public-link-mode'))),
            alignment: 0.2,
          );
          await tester.pump(const Duration(milliseconds: 300));
          await tester.tap(find.byKey(const ValueKey('public-link-mode')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('Live').last);
          await tester.pump(const Duration(milliseconds: 250));
          await captureAt('25-live-share-form', '390x844');
          await Scrollable.ensureVisible(
            tester.element(find.text('Create and share live link')),
            alignment: 0.2,
          );
          await tester.pump(const Duration(milliseconds: 300));
          await tester.tap(find.text('Create and share live link'));
          await tester.pump(const Duration(milliseconds: 500));
          final historyScroll = tester.state<ScrollableState>(
            find.byType(Scrollable).first,
          );
          historyScroll.position.jumpTo(historyScroll.position.maxScrollExtent);
          await tester.pump(const Duration(milliseconds: 300));
          expect(find.textContaining('/s/live-1#'), findsWidgets);
          expect(minted, isNotNull);
          expect(minted!['mode'], 'live');
          expect(minted!['artifact'], isNot(contains('Buy oat milk')));
          expect(sharePlatform.params, hasLength(1));
          final url = sharePlatform.params.single.uri!;
          expect(url.toString(), contains('/s/live-1#'));
          final key = SecretKey(b64uDecode(url.fragment));
          final opened = await decryptBytes(
            key,
            Uint8List.fromList(b64uDecode(minted!['artifact'] as String)),
          );
          final bundle =
              jsonDecode(utf8.decode(opened)) as Map<String, dynamic>;
          expect(bundle['rootNodeId'], SystemPageUuids.inbox);
          expect(bundle['html'], contains('Buy oat milk'));
          expect(bundle['nodes'], isNotEmpty);
          await captureAt('25-live-created', '390x844');
          await captureAt('25-live-created-tablet', '768x1024');
          await captureAt('25-live-created-wide', '1440x900');
          await tester.ensureVisible(find.text('Revoke').last);
          await tester.tap(find.text('Revoke').last);
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.widgetWithText(FilledButton, 'Revoke'));
          await waitUntil(
            tester,
            () => tester.any(find.textContaining('Revoked')),
            waitingFor: 'the revoked live row',
          );
          expect(revokedAt, 2000);
          expect(unexpected, isEmpty);
        } finally {
          auth.dio!.interceptors.remove(interceptor);
          SharePlatform.instance = previousSharePlatform;
          resetInMemoryCustodyForTests();
        }
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the live sharing walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_SHARED_SPACE_ONLY'] == '1') {
      await step('live shared space lifecycle', () async {
        final sync = auth.syncService!;
        final workspaceId = (await sync.getWorkspaceId())!;
        final workspaceKey = SecretKey(List<int>.generate(32, (i) => i + 7));
        final kdf = await createKdfRecord(workspaceKey, 'audit-password');
        await deriveMasterKey('audit-password', kdf.toJson());
        installWorkspaceKeyForTests(workspaceId, workspaceKey);
        sync.keyringCrypto = KeyringCrypto(activeWorkspaceKeyring!);
        final sourceWrapped = await wrapWorkspaceKey(
          currentMasterKey()!,
          workspaceKey,
        );
        var targetId = '';
        var targetWrapped = '';
        var revokedAt = 0;
        final targetWires = <Map<String, dynamic>>[];
        final unexpected = <String>[];
        Map<String, dynamic> spaceRecord() => {
          'id': '50000000-0000-4000-8000-000000000001',
          'sourceWorkspaceId': workspaceId,
          'rootNodeId': SystemPageUuids.inbox,
          'sharedWorkspaceId': targetId,
          'ownerUserId': sync.actorId,
          'createdAt': 1000,
          'revokedAt': revokedAt == 0 ? null : revokedAt,
        };
        Map<String, dynamic> workspaceRow(String id) => {
          'id': id,
          'name': id == workspaceId ? 'Local workspace' : 'Shared Inbox',
          'role': 'owner',
          'createdAt': 1,
          'envelopeCount': id == targetId ? targetWires.length : 0,
          'latestSeq': id == targetId ? targetWires.length : 0,
          'encrypted': true,
        };
        final interceptor = InterceptorsWrapper(
          onRequest: (options, handler) {
            Map<String, dynamic>? data;
            if (options.path == '/workspaces' && options.method == 'GET') {
              data = {
                'workspaces': [
                  workspaceRow(workspaceId),
                  if (targetId.isNotEmpty) workspaceRow(targetId),
                ],
              };
            } else if (options.path == '/workspaces' &&
                options.method == 'POST') {
              final body = options.data as Map<String, dynamic>;
              targetId = body['id'] as String;
              targetWrapped = body['wrappedKey'] as String;
              data = workspaceRow(targetId);
            } else if (options.path == '/workspaces/$workspaceId/key') {
              data = {'wrappedKey': sourceWrapped};
            } else if (options.path == '/workspaces/$workspaceId/keys') {
              data = {
                'activeEpoch': 0,
                'keys': [
                  {'epoch': 0, 'wrappedKey': sourceWrapped},
                ],
              };
            } else if (targetId.isNotEmpty &&
                options.path == '/workspaces/$targetId/key') {
              data = {'wrappedKey': targetWrapped};
            } else if (targetId.isNotEmpty &&
                options.path == '/workspaces/$targetId/keys') {
              data = {
                'activeEpoch': 0,
                'keys': [
                  {'epoch': 0, 'wrappedKey': targetWrapped},
                ],
              };
            } else if (options.path == '/auth/me/keys') {
              data = null;
            } else if (options.path == '/relay/v2/snapshot') {
              data = {
                'snapshotId': null,
                'hasSnapshot': false,
                'restoreEpoch': 0,
                'sealed': true,
              };
            } else if (options.path == '/relay/v2/snapshot/data' &&
                options.method == 'PUT') {
              data = <String, dynamic>{};
            } else if (options.path == '/relay/v2/catch-up') {
              final body = options.data as Map<String, dynamic>;
              final target = body['workspaceId'] == targetId;
              final after = (body['afterSeq'] as num).toInt();
              final envelopes = target
                  ? targetWires.where((row) => (row['seq'] as int) > after)
                  : const <Map<String, dynamic>>[];
              data = {
                'envelopes': envelopes
                    .map((row) => {...row}..remove('seq'))
                    .toList(),
                'nextAfterSeq': target && targetWires.isNotEmpty
                    ? targetWires.length
                    : after,
                'hasMore': false,
                'restoreEpoch': 0,
              };
            } else if (options.path == '/relay/v2/batch') {
              final body = options.data as Map<String, dynamic>;
              for (final wire in body['envelopes'] as List) {
                targetWires.add({
                  ...Map<String, dynamic>.from(wire as Map),
                  'seq': targetWires.length + 1,
                });
              }
              data = {
                'savedCount': (body['envelopes'] as List).length,
                'savedIds': [
                  for (final wire in body['envelopes'] as List) wire['id'],
                ],
              };
            } else if (options.path == '/shared-spaces' &&
                options.method == 'GET') {
              data = {
                'sharedSpaces': targetId.isEmpty ? const [] : [spaceRecord()],
              };
            } else if (options.path == '/shared-spaces' &&
                options.method == 'POST') {
              data = {'sharedSpace': spaceRecord()};
            } else if (options.method == 'DELETE' &&
                options.path ==
                    '/shared-spaces/50000000-0000-4000-8000-000000000001') {
              revokedAt = 2000;
              data = {'sharedSpace': spaceRecord()};
            } else if (options.method == 'DELETE' &&
                options.path.endsWith('/leader')) {
              data = {'released': true};
            } else if (options.path.endsWith('/leader/acquire') ||
                options.path.endsWith('/leader/renew')) {
              data = {
                'lease': {
                  'leaderId': 'audit-leader',
                  'acquiredAt': 1000,
                  'expiresAt': DateTime.now().millisecondsSinceEpoch + 30000,
                },
              };
            } else if (options.path == '/sharing/shares' ||
                options.path == '/confidential-shares') {
              data = {'shares': const []};
            } else {
              unexpected.add('${options.method} ${options.path}');
              data = <String, dynamic>{};
            }
            handler.resolve(Response(requestOptions: options, data: data));
          },
        );
        final previousBaseUrl = auth.dio!.options.baseUrl;
        final previousSyncBaseUrl = sync.dio.options.baseUrl;
        auth.dio!.options.baseUrl = 'https://notees.example.com/api';
        sync.dio.options.baseUrl = 'https://notees.example.com/api';
        auth.dio!.interceptors.add(interceptor);
        sync.dio.interceptors.add(interceptor);
        final shareAuth = _AuditShareAuthProvider(
          preferences: prefs,
          dioOverride: auth.dio!,
          syncOverride: sync,
        );
        Future<void> openSheet() async {
          unawaited(
            showModalBottomSheet<void>(
              context: shellContext(tester),
              isScrollControlled: true,
              builder: (_) => ChangeNotifierProvider<AuthProvider>.value(
                value: shareAuth,
                child: const SharesBottomSheet(nodeUuid: SystemPageUuids.inbox),
              ),
            ),
          );
          await waitUntil(
            tester,
            () =>
                tester.any(find.byKey(const ValueKey('shared-space-mode'))) ||
                tester.any(find.text('Open target')),
            waitingFor: 'the shared-space controls',
          );
        }

        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 600));
          await pause(name, size: size);
          await capture(name);
        }

        try {
          await ensureNav(tester);
          await openSheet();
          await Scrollable.ensureVisible(
            tester.element(find.byKey(const ValueKey('shared-space-mode'))),
            alignment: 0.15,
          );
          await tester.pump(const Duration(milliseconds: 300));
          await tester.tap(find.byKey(const ValueKey('shared-space-mode')));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.text('Editor').last);
          await tester.pump(const Duration(milliseconds: 250));
          await captureAt('26-shared-space-create', '390x844');
          await tester.tap(find.text('Create shared space'));
          var targetReady = false;
          for (var attempt = 0; attempt < 160; attempt++) {
            await tester.pump(const Duration(milliseconds: 250));
            if (tester.any(find.text('Open target'))) {
              targetReady = true;
              break;
            }
          }
          if (!targetReady) {
            final texts = tester
                .widgetList<Text>(find.byType(Text))
                .map((text) => text.data ?? text.textSpan?.toPlainText() ?? '')
                .where((text) => text.isNotEmpty)
                .toList();
            debugPrint('shared-space creation state: ${texts.join(' | ')}');
            await captureAt('26-shared-space-error', '390x844');
            throw StateError(
              'timed out waiting for the independently keyed target: ${texts.join(' | ')}',
            );
          }
          expect(targetId, isNotEmpty);
          expect(targetWires, isNotEmpty);
          expect(
            targetWires.every(
              (wire) => (wire['payload'] as Map).containsKey(r'$e'),
            ),
            isTrue,
          );
          await Scrollable.ensureVisible(
            tester.element(find.text('Open target')),
            alignment: 0.15,
          );
          await captureAt('26-shared-space-active', '390x844');
          await captureAt('26-shared-space-active-tablet', '768x1024');
          await captureAt('26-shared-space-active-wide', '1440x900');
          await tester.tap(find.text('Open target'));
          await waitUntil(
            tester,
            () => tester.any(find.byType(NodeEditorScreen)),
            maxSteps: 160,
            waitingFor: 'the target editor',
          );
          expect(await sync.getWorkspaceId(), targetId);
          await captureAt('26-shared-space-target', '390x844');
          await shareAuth.switchWorkspace(workspaceId);
          await openSheet();
          await Scrollable.ensureVisible(
            tester.element(find.text('Revoke').last),
            alignment: 0.15,
          );
          await tester.tap(find.text('Revoke').last);
          await tester.pump(const Duration(milliseconds: 250));
          await tester.tap(find.widgetWithText(FilledButton, 'Revoke'));
          await waitUntil(
            tester,
            () => tester.any(find.text('Create shared space')),
            maxSteps: 160,
            waitingFor: 'the revoked shared space',
          );
          expect(revokedAt, 2000);
          expect(unexpected, isEmpty);
          await captureAt('26-shared-space-revoked', '390x844');
        } finally {
          await SharedSpaceRuntimeRegistry.closeAll();
          auth.dio!.interceptors.remove(interceptor);
          sync.dio.interceptors.remove(interceptor);
          auth.dio!.options.baseUrl = previousBaseUrl;
          sync.dio.options.baseUrl = previousSyncBaseUrl;
          resetInMemoryCustodyForTests();
        }
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the shared-space lifecycle walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_SHARES_HUB_ONLY'] == '1') {
      await step('unified shares hub', () async {
        var revoked = false;
        var auditRequests = 0;
        final interceptor = InterceptorsWrapper(
          onRequest: (options, handler) {
            if (options.path == '/sharing/audit') auditRequests++;
            if (options.path == '/sharing/shares/link-1' &&
                options.method == 'DELETE') {
              revoked = true;
            }
            Object? data = <String, dynamic>{};
            if (options.path == '/sharing/shares') {
              data = {
                'shares': revoked
                    ? const []
                    : [
                        {
                          'id': 'link-1',
                          'kind': 'link',
                          'nodeId': SystemPageUuids.inbox,
                          'workspaceId': 'workspace-1',
                          'capability': 'read',
                          'createdAt': 1000,
                          'hasArtifact': true,
                          'sealedAt': 900,
                          'sourceRevision': 42,
                          'mode': 'snapshot',
                        },
                        {
                          'id': 'grant-1',
                          'kind': 'grant',
                          'nodeId': 'node-2',
                          'workspaceId': 'workspace-1',
                          'capability': 'edit',
                          'subjectEmail': 'editor@example.com',
                          'createdAt': 1001,
                        },
                        {
                          'id': 'sealed-1',
                          'kind': 'sealed',
                          'nodeId': 'node-3',
                          'workspaceId': 'workspace-1',
                          'capability': 'read',
                          'displayName': 'Private page',
                          'createdAt': 1003,
                        },
                      ],
              };
            } else if (options.path == '/sharing/inbox') {
              data = {
                'grants': [
                  {
                    'id': 'incoming-1',
                    'nodeId': SystemPageUuids.inbox,
                    'workspaceId': 'workspace-2',
                    'role': 'edit',
                    'createdBy': 'owner-1',
                    'createdAt': 1004,
                    'grantedByEmail': 'owner@example.com',
                    'workspaceRole': 'member',
                  },
                ],
                'confidential': [
                  {
                    'id': 'confidential-1',
                    'nodeId': 'node-5',
                    'workspaceId': 'workspace-2',
                    'displayName': 'Incoming private',
                    'grantedByEmail': 'owner@example.com',
                    'createdAt': 1005,
                  },
                ],
              };
            } else if (options.path == '/sharing/audit') {
              data = {
                'events': [
                  {
                    'id': 'event-1',
                    'shareId': 'link-1',
                    'kind': 'link',
                    'event': 'view',
                    'actorId': null,
                    'at': 1006,
                    'outcome': 'ok',
                  },
                ],
              };
            }
            handler.resolve(Response(requestOptions: options, data: data));
          },
        );
        auth.dio!.interceptors.add(interceptor);
        addTearDown(() => auth.dio!.interceptors.remove(interceptor));
        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 600));
          await pause(name, size: size);
          await capture(name);
        }

        GoRouter.of(shellContext(tester)).push(Routes.shares);
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('unified-share-link-1'))),
          waitingFor: 'the unified outgoing shares',
        );
        expect(find.text('Private page'), findsOneWidget);
        expect(find.text('Incoming private'), findsOneWidget);
        expect(auditRequests, 0);
        await captureAt('31-shares-hub', '390x844');
        await captureAt('31-shares-hub-tablet', '768x1024');
        await captureAt('31-shares-hub-wide', '1440x900');
        await tester.tap(find.text('Activity'));
        await waitUntil(
          tester,
          () => tester.any(find.text('view · ok')),
          waitingFor: 'the share audit trail',
        );
        expect(auditRequests, 1);
        await captureAt('31-shares-activity', '390x844');
        await tester.tap(find.text('Shares 3'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.byKey(const ValueKey('revoke-share-link-1')));
        await tester.pump(const Duration(milliseconds: 300));
        await Scrollable.ensureVisible(
          tester.element(find.byKey(const ValueKey('share-confirm-action'))),
        );
        await tester.tap(find.byKey(const ValueKey('share-confirm-action')));
        await waitUntil(tester, () => revoked, waitingFor: 'the revoked share');
        expect(
          find.byKey(const ValueKey('unified-share-link-1')),
          findsNothing,
        );
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the unified shares hub walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_CONFIDENTIAL_ONLY'] == '1') {
      await step('confidential sharing', () async {
        Map<String, dynamic>? minted;
        var revokedAt = 0;
        final requests = <String>[];
        final unexpected = <String>[];
        final interceptor = InterceptorsWrapper(
          onRequest: (options, handler) {
            requests.add('${options.method} ${options.path}');
            if (options.method == 'POST' &&
                options.path == '/confidential-shares') {
              minted = Map<String, dynamic>.from(options.data as Map);
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {
                    'share': {
                      'id': 'sealed-1',
                      'nodeId': SystemPageUuids.inbox,
                      'createdAt': 1000,
                    },
                  },
                ),
              );
              return;
            }
            if (options.method == 'GET' &&
                options.path == '/confidential-shares/inbox') {
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {
                    'shares': [
                      {
                        'id': 'sealed-1',
                        'nodeId': SystemPageUuids.inbox,
                        'workspaceId': 'workspace-1',
                        'displayName': 'Inbox',
                        'grantedByEmail': 'owner@example.com',
                        'createdAt': 1000,
                        'accessCount': 0,
                      },
                    ],
                  },
                ),
              );
              return;
            }
            if (options.method == 'GET' &&
                options.path == '/confidential-shares/sealed-1/artifact' &&
                minted != null) {
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {
                    'artifact': minted!['artifact'],
                    'salt': minted!['salt'],
                    'kdf': minted!['kdf'],
                  },
                ),
              );
              return;
            }
            if (options.method == 'GET' && options.path == '/sharing/shares') {
              final sealed = options.queryParameters['kind'] == 'sealed';
              handler.resolve(
                Response(
                  requestOptions: options,
                  data: {
                    'shares': sealed && minted != null
                        ? [
                            {
                              'id': 'sealed-1',
                              'nodeId': SystemPageUuids.inbox,
                              'workspaceId': 'workspace-1',
                              'displayName': 'Inbox',
                              'subjectEmail': minted!['recipientEmail'],
                              'createdAt': 1000,
                              'revokedAt': revokedAt == 0 ? null : revokedAt,
                            },
                          ]
                        : <dynamic>[],
                  },
                ),
              );
              return;
            }
            if (options.method == 'DELETE' &&
                options.path == '/sharing/shares/sealed-1') {
              revokedAt = 2000;
              handler.resolve(
                Response(requestOptions: options, data: {'ok': true}),
              );
              return;
            }
            unexpected.add('${options.method} ${options.path}');
            handler.resolve(
              Response(requestOptions: options, data: <String, dynamic>{}),
            );
          },
        );
        auth.dio!.interceptors.add(interceptor);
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
        final shareAuth = _AuditShareAuthProvider(
          preferences: prefs,
          dioOverride: auth.dio!,
          syncOverride: auth.syncService!,
        );
        Future<void> openOwnerSheet() async {
          unawaited(
            showModalBottomSheet<void>(
              context: shellContext(tester),
              isScrollControlled: true,
              builder: (_) => ChangeNotifierProvider<AuthProvider>.value(
                value: shareAuth,
                child: const SharesBottomSheet(nodeUuid: SystemPageUuids.inbox),
              ),
            ),
          );
          await waitUntil(
            tester,
            () => tester.any(find.byKey(const ValueKey('confidential-email'))),
            waitingFor: 'the confidential share form',
          );
        }

        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 600));
          await pause(name, size: size);
          await capture(name);
        }

        try {
          await ensureNav(tester);
          await openOwnerSheet();
          await tester.ensureVisible(
            find.byKey(const ValueKey('confidential-email')),
          );
          await tester.enterText(
            find.byKey(const ValueKey('confidential-email')),
            'reader@example.com',
          );
          await tester.enterText(
            find.byKey(const ValueKey('confidential-password')),
            'audit-right',
          );
          await tester.pump();
          await captureAt('25-confidential-share', '390x844');
          await tester.tap(find.byKey(const ValueKey('confidential-create')));
          await waitUntil(
            tester,
            () => tester.any(find.textContaining('Sealed. Share the password')),
            maxSteps: 80,
            waitingFor: 'the confidential mint',
          );
          expect(minted, isNotNull);
          expect(minted!['recipientEmail'], 'reader@example.com');
          expect(minted!.containsKey('password'), isFalse);
          expect(minted.toString(), isNot(contains('audit-right')));
          expect(minted!['kdf'], confidentialKdf.toJson());
          final directHtml = await openConfidentialSnapshot(
            artifact: minted!['artifact'] as String,
            password: 'audit-right',
            salt: minted!['salt'] as String,
            kdf: ConfidentialKdf.fromJson(
              Map<String, dynamic>.from(minted!['kdf'] as Map),
            ),
          );
          expect(directHtml, contains('Inbox'));
          await captureAt('25-confidential-created', '390x844');
          Navigator.of(shellContext(tester)).pop();
          await tester.pump(const Duration(milliseconds: 400));

          GoRouter.of(shellContext(tester)).push(Routes.shares);
          await waitUntil(
            tester,
            () => tester.any(find.text('Shared with me')),
            waitingFor: 'the recipient inbox',
          );
          await tester.tap(
            find.byKey(const ValueKey('confidential-share-sealed-1')),
          );
          await waitUntil(
            tester,
            () => tester.any(
              find.byKey(const ValueKey('confidential-open-password')),
            ),
            waitingFor: 'the confidential unlock sheet',
          );
          await tester.enterText(
            find.byKey(const ValueKey('confidential-open-password')),
            'wrong',
          );
          await tester.pump();
          await tester.tap(find.byKey(const ValueKey('confidential-open')));
          await waitUntil(
            tester,
            () => tester.any(
              find.text('Wrong password, or the share could not be fetched.'),
            ),
            maxSteps: 80,
            waitingFor: 'the wrong-password error',
          );
          expect(
            find.byKey(const ValueKey('confidential-document')),
            findsNothing,
          );
          await captureAt('26-confidential-unlock-error', '390x844');
          await waitUntil(
            tester,
            () =>
                tester
                    .widget<TextField>(
                      find.byKey(const ValueKey('confidential-open-password')),
                    )
                    .enabled ==
                true,
            waitingFor: 'the unlocked password field',
          );
          await tester.tap(
            find.byKey(const ValueKey('confidential-open-password')),
          );
          await tester.enterText(
            find.byKey(const ValueKey('confidential-open-password')),
            'audit-right',
          );
          await waitUntil(
            tester,
            () =>
                tester
                    .widget<TextField>(
                      find.byKey(const ValueKey('confidential-open-password')),
                    )
                    .controller
                    ?.text ==
                'audit-right',
            waitingFor: 'the replacement password text',
          );
          await tester.pump();
          expect(
            tester
                .widget<TextField>(
                  find.byKey(const ValueKey('confidential-open-password')),
                )
                .controller
                ?.text,
            'audit-right',
          );
          expect(
            tester
                .widget<FilledButton>(
                  find.byKey(const ValueKey('confidential-open')),
                )
                .onPressed,
            isNotNull,
          );
          await tester.tap(find.byKey(const ValueKey('confidential-open')));
          await waitUntil(
            tester,
            () =>
                requests
                    .where(
                  (request) =>
                          request ==
                          'GET /confidential-shares/sealed-1/artifact',
                    )
                    .length >=
                2,
            waitingFor: 'the correct-password artifact request',
          );
          await waitUntil(
            tester,
            () =>
                tester.any(find.byKey(const ValueKey('confidential-document'))),
            maxSteps: 80,
            waitingFor: 'the decrypted document',
          );
          await captureAt('26-confidential-document', '390x844');
          await captureAt('26-confidential-document-tablet', '768x1024');
          await captureAt('26-confidential-document-wide', '1440x900');
          await tester.tap(find.byTooltip('Close'));
          await tester.pump(const Duration(milliseconds: 400));
          await popTop(tester);

          await openOwnerSheet();
          await waitUntil(
            tester,
            () => tester.any(find.text('Revoke')),
            waitingFor: 'the confidential owner row',
          );
          await tester.ensureVisible(find.text('Revoke').last);
          await tester.tap(find.text('Revoke').last);
          await tester.pump(const Duration(milliseconds: 300));
          await tester.tap(find.widgetWithText(FilledButton, 'Revoke'));
          await waitUntil(
            tester,
            () => tester.any(find.textContaining('Revoked')),
            waitingFor: 'the revoked owner row',
          );
          expect(revokedAt, 2000);
          expect(requests, contains('DELETE /sharing/shares/sealed-1'));
          expect(unexpected, isEmpty);
        } finally {
          auth.dio!.interceptors.remove(interceptor);
          confidentialKeyDeriverOverride = null;
        }
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the confidential sharing walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_PRESENCE_ONLY'] == '1') {
      await step('editor presence', () async {
        await ensureNav(tester);
        GoRouter.of(
          shellContext(tester),
        ).push('${Routes.editor}/${dateToDayUuid(DateTime.now())}');
        await waitUntil(
          tester,
          () => tester.any(find.byType(NodeEditorScreen)),
          waitingFor: 'the editor route',
        );
        await waitUntil(
          tester,
          () => tester.any(
            find.descendant(
              of: find.byType(NodeEditorScreen),
              matching: find.byWidgetPredicate(
                (widget) =>
                    widget is RichText &&
                    widget.text.toPlainText().contains('Morning walk'),
              ),
            ),
          ),
          waitingFor: 'the populated editor body',
        );
        Future<void> captureAt(String name, String size) async {
          await pause('$name-resize', size: size);
          await tester.pump(const Duration(milliseconds: 600));
          await pause(name, size: size);
          await capture(name);
        }

        await verifyPresence(captureAt);
      });
      expect(
        stepFailed,
        isFalse,
        reason: 'the presence walk must complete every step',
      );
      return;
    }

    await step('RR5 repeat editor', () async {
      if (serverMode ||
          env['NOTEES_AUDIT_OCCURRENCE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_ADVANCED_ONLY'] == '1' ||
          env['NOTEES_AUDIT_REFERENCES_ONLY'] == '1' ||
          env['NOTEES_AUDIT_PRESENCE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_CONFIDENTIAL_ONLY'] == '1' ||
          env['NOTEES_AUDIT_LIVE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_SHARED_SPACE_ONLY'] == '1' ||
          env['NOTEES_AUDIT_EXPORT_ONLY'] == '1' ||
          env['NOTEES_AUDIT_SHARES_HUB_ONLY'] == '1') {
        return;
      }
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final task = (await repo.searchNodes(
        'Submit the expense report',
      )).singleWhere((node) => node.displayName == 'Submit the expense report');
      final originalRows = await repo.fetchEffectiveProperties(task.uuid);
      final originalRepeat = originalRows
          .where(
            (row) =>
                row.propertySchemaId == SystemPropertyUuids.repeat &&
                row.source == 'authored',
          )
          .firstOrNull;
      final originalScheduled = originalRows
          .where(
            (row) =>
                row.propertySchemaId == SystemPropertyUuids.taskScheduled &&
                row.source == 'authored',
          )
          .firstOrNull;
      final today = DateTime.now();
      final todayNode = await repo.getOrCreateDailyJournal(today);
      await auth.syncService!.setPropertyValue(
        objectId: task.uuid,
        propertySchemaId: SystemPropertyUuids.taskScheduled,
        value: {'nodeId': todayNode.uuid},
      );
      await auth.syncService!.setPropertyValue(
        objectId: task.uuid,
        propertySchemaId: SystemPropertyUuids.repeat,
        value: 'RRULE:FREQ=DAILY',
        metadata: {
          'exdates': [
            DateFormat('yyyy-MM-dd').format(today.add(const Duration(days: 1))),
          ],
          'completedOccurrences': [DateFormat('yyyy-MM-dd').format(today)],
        },
      );

      Future<void> revealRepeat() async {
        final cell = find.byWidgetPredicate(
          (widget) =>
              widget is PropertyValueCell &&
              widget.property.uuid == SystemPropertyUuids.repeat,
        );
        await Scrollable.ensureVisible(tester.element(cell), alignment: 0.25);
        await tester.pump(const Duration(milliseconds: 300));
      }

      Future<void> captureRepeat(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 500));
        await revealRepeat();
        await pause(name, size: size);
        await capture(name);
      }

      await ensureNav(tester);
      GoRouter.of(shellContext(tester)).push('${Routes.editor}/${task.uuid}');
      await waitUntil(
        tester,
        () => tester.any(find.text('Properties')),
        maxSteps: 80,
        waitingFor: 'the task editor',
      );
      final properties = find.text('Properties');
      await Scrollable.ensureVisible(tester.element(properties));
      await tester.tap(properties);
      await tester.pump(const Duration(milliseconds: 500));
      await revealRepeat();
      expect(find.text('Daily'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('repeat-frequency')));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.text('weeks').last);
      await tester.pump(const Duration(milliseconds: 700));
      await tester.tap(find.byKey(const ValueKey('repeat-end')));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.text('After occurrences').last);
      await tester.pump(const Duration(milliseconds: 500));
      await tester.enterText(find.byKey(const ValueKey('repeat-count')), '4');
      await tester.pump(const Duration(milliseconds: 1000));
      final todayCode = const [
        'MO',
        'TU',
        'WE',
        'TH',
        'FR',
        'SA',
        'SU',
      ][today.weekday - 1];
      final expectedRule = 'RRULE:FREQ=WEEKLY;BYDAY=$todayCode;COUNT=4';
      final editedRows = await repo.fetchEffectiveProperties(task.uuid);
      final edited = editedRows.singleWhere(
        (row) => row.propertySchemaId == SystemPropertyUuids.repeat,
      );
      expect(edited.value, expectedRule);
      expect(edited.metadata, {
        'exdates': [
          DateFormat('yyyy-MM-dd').format(today.add(const Duration(days: 1))),
        ],
        'completedOccurrences': [DateFormat('yyyy-MM-dd').format(today)],
      });
      expect(find.textContaining('ends after 4 occurrences'), findsOneWidget);
      await captureRepeat('02r1-repeat-editor', '390x844');
      await captureRepeat('02r2-repeat-editor-tablet', '768x1024');
      await captureRepeat('02r3-repeat-editor-desktop', '1440x900');

      await tester.tap(find.byKey(const ValueKey('repeat-clear')));
      await tester.pump(const Duration(milliseconds: 900));
      expect(
        (await repo.fetchEffectiveProperties(task.uuid)).where(
          (row) =>
              row.propertySchemaId == SystemPropertyUuids.repeat &&
              row.source == 'authored',
        ),
        isEmpty,
      );
      if (originalRepeat != null) {
        await auth.syncService!.setPropertyValue(
          objectId: task.uuid,
          propertySchemaId: SystemPropertyUuids.repeat,
          value: originalRepeat.value,
          idx: originalRepeat.idx,
          metadata: originalRepeat.metadata is Map<String, dynamic>
              ? originalRepeat.metadata as Map<String, dynamic>
              : null,
        );
      }
      if (originalScheduled == null) {
        await auth.syncService!.unsetPropertyValue(
          objectId: task.uuid,
          propertySchemaId: SystemPropertyUuids.taskScheduled,
        );
      } else {
        await auth.syncService!.setPropertyValue(
          objectId: task.uuid,
          propertySchemaId: SystemPropertyUuids.taskScheduled,
          value: originalScheduled.value,
          idx: originalScheduled.idx,
          metadata: originalScheduled.metadata is Map<String, dynamic>
              ? originalScheduled.metadata as Map<String, dynamic>
              : null,
        );
      }
      await popTop(tester);
    });

    await step('occurrence deletion scopes', () async {
      if (serverMode ||
          env['NOTEES_AUDIT_ADVANCED_ONLY'] == '1' ||
          env['NOTEES_AUDIT_REFERENCES_ONLY'] == '1') {
        return;
      }
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final id = Uuid7.generate();
      final today = await repo.getOrCreateDailyJournal(DateTime.now());
      await auth.syncService!.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: id,
          classIds: const [SystemClassUuids.task],
          name: 'Occurrence probe',
        ),
        affectedNodeIds: [id],
      );
      final iso = DateFormat('yyyy-MM-dd').format(DateTime.now());
      final completedIso = DateFormat(
        'yyyy-MM-dd',
      ).format(DateTime.now().subtract(const Duration(days: 1)));
      await auth.syncService!.setPropertyValue(
        objectId: id,
        propertySchemaId: SystemPropertyUuids.taskScheduled,
        value: {'nodeId': today.uuid},
      );
      await auth.syncService!.setPropertyValue(
        objectId: id,
        propertySchemaId: SystemPropertyUuids.repeat,
        value: 'RRULE:FREQ=DAILY',
        metadata: {
          'completedOccurrences': [completedIso],
        },
      );
      Future<dynamic> metadata() async =>
          (await repo.fetchEffectiveProperties(id))
              .singleWhere(
                (row) => row.propertySchemaId == SystemPropertyUuids.repeat,
              )
          .metadata;
      Future<void> deleteProbe() async {
        await waitUntil(
          tester,
          () => tester.any(find.text('Occurrence probe')),
          maxSteps: 100,
          waitingFor: 'the recurring task row',
        );
        await tester.drag(
          find.text('Occurrence probe').first,
          const Offset(-500, 0),
        );
        await tester.pump(const Duration(milliseconds: 500));
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('occurrence-delete-one'))),
          waitingFor: 'the occurrence scope sheet',
        );
      }

      Future<void> undo() async {
        await waitUntil(
          tester,
          () => tester.any(find.byType(SnackBarAction)),
          maxSteps: 100,
          waitingFor: 'the occurrence Undo action',
        );
        tester.widget<SnackBarAction>(find.byType(SnackBarAction)).onPressed();
        await tester.pump(const Duration(milliseconds: 700));
      }

      await ensureNav(tester);
      GoRouter.of(shellContext(tester)).push(Routes.tasks);
      await waitUntil(tester, () => tester.any(find.text('Occurrence probe')));
      await deleteProbe();
      await pause('02s1-occurrence-delete', size: '390x844');
      await tester.tap(find.byKey(const ValueKey('occurrence-delete-one')));
      await tester.pump(const Duration(milliseconds: 700));
      expect(exdatesOf(await metadata()), [iso]);
      expect(completedOccurrencesOf(await metadata()), [completedIso]);
      expect((await repo.getCachedNode(id))!.isArchived, isFalse);
      await undo();
      expect(exdatesOf(await metadata()), isEmpty);

      await deleteProbe();
      await tester.tap(
        find.byKey(const ValueKey('occurrence-delete-following')),
      );
      await tester.pump(const Duration(milliseconds: 700));
      expect(recurrenceUntilOf(await metadata()), isNull);
      expect((await repo.getCachedNode(id))!.isArchived, isTrue);
      await undo();
      expect((await repo.getCachedNode(id))!.isArchived, isFalse);

      GoRouter.of(shellContext(tester)).pushReplacement(Routes.tasks);
      await deleteProbe();
      await tester.tap(find.byKey(const ValueKey('occurrence-delete-all')));
      await tester.pump(const Duration(milliseconds: 700));
      expect((await repo.getCachedNode(id))!.isArchived, isTrue);
      await undo();
      expect((await repo.getCachedNode(id))!.isArchived, isFalse);
      await auth.syncService!.emitLocal(
        opType: 'object.delete',
        payload: OperationPayloads.objectDelete(objectId: id, permanent: true),
        affectedNodeIds: [id],
      );
    });

    await step('occurrence move scopes', () async {
      if (serverMode ||
          env['NOTEES_AUDIT_ADVANCED_ONLY'] == '1' ||
          env['NOTEES_AUDIT_REFERENCES_ONLY'] == '1') {
        return;
      }
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final id = Uuid7.generate();
      final today = await repo.getOrCreateDailyJournal(DateTime.now());
      await auth.syncService!.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: id,
          classIds: const [SystemClassUuids.task],
          name: 'Occurrence move probe',
        ),
        affectedNodeIds: [id],
      );
      await auth.syncService!.setPropertyValue(
        objectId: id,
        propertySchemaId: SystemPropertyUuids.taskScheduled,
        value: {'nodeId': today.uuid},
      );
      await auth.syncService!.setPropertyValue(
        objectId: id,
        propertySchemaId: SystemPropertyUuids.repeat,
        value: 'RRULE:FREQ=DAILY',
      );
      final iso = DateFormat('yyyy-MM-dd').format(DateTime.now());
      final tomorrow = DateTime.now().add(const Duration(days: 1));
      final tomorrowIso = DateFormat('yyyy-MM-dd').format(tomorrow);
      Future<void> moveProbe() async {
        await waitUntil(
          tester,
          () => tester.any(find.text('Occurrence move probe')),
          maxSteps: 100,
          waitingFor: 'the recurring move row',
        );
        if (tester.any(find.bySemanticsLabel('Collapse shelve'))) {
          await tester.tap(find.bySemanticsLabel('Collapse shelve'));
          await tester.pump(const Duration(milliseconds: 300));
        }
        await tester.drag(
          find.text('Occurrence move probe').first,
          const Offset(500, 0),
        );
        await tester.pump(const Duration(milliseconds: 400));
        await tester.tap(find.text('${tomorrow.day}').last);
        await waitUntil(
          tester,
          () => tester.any(find.byKey(const ValueKey('occurrence-move-one'))),
          waitingFor: 'the occurrence move scope sheet',
        );
      }

      Future<void> undo([String? createdCopyId]) async {
        await auth.syncService!.undoJournal.undo();
        if (createdCopyId != null) {
          await auth.syncService!.emitLocal(
            opType: 'object.delete',
            payload: OperationPayloads.objectDelete(
              objectId: createdCopyId,
              permanent: true,
            ),
            affectedNodeIds: [createdCopyId],
          );
        }
        await tester.pump(const Duration(milliseconds: 500));
      }

      Future<dynamic> metadata() async =>
          (await repo.fetchEffectiveProperties(id))
              .singleWhere(
                (row) => row.propertySchemaId == SystemPropertyUuids.repeat,
              )
          .metadata;
      Future<void> expectScheduledTomorrow() async {
        for (var attempt = 0; attempt < 40; attempt++) {
          await tester.pump(const Duration(milliseconds: 250));
          final rows = await repo.fetchEffectiveProperties(id);
          final date = rows
              .where(
                (row) =>
                    row.propertySchemaId == SystemPropertyUuids.taskScheduled,
              )
              .firstOrNull;
          if (date?.value['nodeId'] == dayUuidFromIsoDate(tomorrowIso)) return;
        }
        throw StateError('series date did not move to $tomorrowIso');
      }

      await ensureNav(tester);
      GoRouter.of(shellContext(tester)).push(Routes.tasks);
      await moveProbe();
      await pause('02s2-occurrence-move', size: '390x844');
      await tester.tap(find.byKey(const ValueKey('occurrence-move-one')));
      await tester.pump(const Duration(milliseconds: 700));
      expect(exdatesOf(await metadata()), [iso]);
      final copies = await repo.searchNodes('Occurrence move probe');
      expect(copies, hasLength(2));
      final detached = copies.singleWhere((node) => node.uuid != id);
      final detachedRows = await repo.fetchEffectiveProperties(detached.uuid);
      expect(
        detachedRows.where(
          (row) =>
              row.propertySchemaId == SystemPropertyUuids.repeat &&
              row.source == 'authored',
        ),
        isEmpty,
      );
      expect(
        detachedRows
            .singleWhere(
              (row) =>
                  row.propertySchemaId == SystemPropertyUuids.taskScheduled,
            )
            .value['nodeId'],
        dayUuidFromIsoDate(tomorrowIso),
      );
      await undo(detached.uuid);
      expect(exdatesOf(await metadata()), isEmpty);
      expect(await repo.getCachedNode(detached.uuid), isNull);

      await moveProbe();
      await tester.tap(find.byKey(const ValueKey('occurrence-move-following')));
      await tester.pump(const Duration(milliseconds: 700));
      await expectScheduledTomorrow();
      await undo();
      GoRouter.of(shellContext(tester)).pushReplacement(Routes.tasks);
      await moveProbe();
      await tester.ensureVisible(
        find.byKey(const ValueKey('occurrence-move-all')),
      );
      await tester.pump(const Duration(milliseconds: 250));
      await tester.tap(find.byKey(const ValueKey('occurrence-move-all')));
      await tester.pump(const Duration(milliseconds: 700));
      await expectScheduledTomorrow();
      await undo();
      await auth.syncService!.emitLocal(
        opType: 'object.delete',
        payload: OperationPayloads.objectDelete(objectId: id, permanent: true),
        affectedNodeIds: [id],
      );
    });

    await step('agenda occurrences', () async {
      if (serverMode ||
          env['NOTEES_AUDIT_ADVANCED_ONLY'] == '1' ||
          env['NOTEES_AUDIT_REFERENCES_ONLY'] == '1') {
        return;
      }
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final id = Uuid7.generate();
      final today = await repo.getOrCreateDailyJournal(DateTime.now());
      await auth.syncService!.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: id,
          classIds: const [SystemClassUuids.event],
          name: 'Agenda probe',
        ),
        affectedNodeIds: [id],
      );
      await auth.syncService!.setPropertyValue(
        objectId: id,
        propertySchemaId: SystemPropertyUuids.eventDate,
        value: {'nodeId': today.uuid, 'time': '09:00'},
      );
      final todayIso = DateFormat('yyyy-MM-dd').format(DateTime.now());
      final tomorrowIso = DateFormat(
        'yyyy-MM-dd',
      ).format(DateTime.now().add(const Duration(days: 1)));
      final excludedIso = DateFormat(
        'yyyy-MM-dd',
      ).format(DateTime.now().add(const Duration(days: 2)));
      await auth.syncService!.setPropertyValue(
        objectId: id,
        propertySchemaId: SystemPropertyUuids.repeat,
        value: 'RRULE:FREQ=DAILY',
        metadata: {
          'exdates': [excludedIso],
          'completedOccurrences': [tomorrowIso],
        },
      );
      await ensureNav(tester);
      GoRouter.of(shellContext(tester)).push(Routes.journals);
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('journal-agenda'))),
        waitingFor: 'the Journal agenda action',
      );
      await tester.tap(find.byKey(const ValueKey('journal-agenda')));
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('agenda-list'))),
        maxSteps: 100,
        waitingFor: 'the agenda occurrences',
      );
      expect(find.byKey(ValueKey('agenda-$todayIso-$id')), findsOneWidget);
      expect(find.byKey(ValueKey('agenda-$tomorrowIso-$id')), findsOneWidget);
      expect(find.byKey(ValueKey('agenda-$excludedIso-$id')), findsNothing);
      final completedTitle = tester.widget<Text>(
        find.descendant(
          of: find.byKey(ValueKey('agenda-$tomorrowIso-$id')),
          matching: find.text('Agenda probe'),
        ),
      );
      expect(completedTitle.style?.decoration, TextDecoration.lineThrough);
      await pause('02t1-agenda', size: '390x844');
      await tester.tap(find.byKey(ValueKey('agenda-$todayIso-$id')));
      await waitUntil(
        tester,
        () => tester.any(find.byType(NodeEditorScreen)),
        waitingFor: 'the agenda event editor',
      );
      await auth.syncService!.emitLocal(
        opType: 'object.delete',
        payload: OperationPayloads.objectDelete(objectId: id, permanent: true),
        affectedNodeIds: [id],
      );
    });

    if (env['NOTEES_AUDIT_RECURRENCE_ONLY'] == '1' ||
        env['NOTEES_AUDIT_OCCURRENCE_ONLY'] == '1') {
      expect(
        stepFailed,
        isFalse,
        reason: 'the recurrence walk must complete every step',
      );
      return;
    }

    await step('page reference sections', () async {
      if (serverMode) return;
      final target = Uuid7.generate();
      final sourcePage = Uuid7.generate();
      final linkedBlock = Uuid7.generate();
      final unlinkedBlock = Uuid7.generate();
      final ignoredBlock = Uuid7.generate();
      Future<void> create(
        String id,
        String title, {
        String? parentId,
        List<Map<String, dynamic>>? contentAst,
      }) async {
        await auth.syncService!.emitLocal(
          opType: 'object.create',
          payload: OperationPayloads.objectCreate(
            objectId: id,
            parentId: parentId,
            isEmbedded: parentId != null,
            name: title,
            contentAst: contentAst,
          ),
          affectedNodeIds: [id],
        );
      }

      await create(target, 'Reference target probe');
      await create(sourcePage, 'Reference source page');
      await create(
        linkedBlock,
        'Reference source block',
        parentId: sourcePage,
        contentAst: [
          {'type': 'text', 'text': 'Reference source block '},
          {'type': 'mention', 'targetNodeId': target},
        ],
      );
      await create(
        unlinkedBlock,
        'Reference target probe planning',
        parentId: sourcePage,
      );
      await create(
        ignoredBlock,
        'Reference target probe ignored',
        parentId: sourcePage,
      );
      await auth.syncService!.cache.reindexAll();
      GoRouter.of(shellContext(tester)).push('${Routes.editor}/$target');
      await waitUntil(
        tester,
        () => tester.any(find.text('Backlinks')),
        maxSteps: 100,
        waitingFor: 'the Backlinks section',
      );
      await tester.ensureVisible(find.text('Unlinked mentions'));
      await tester.pump(const Duration(milliseconds: 200));
      await tester.tap(find.text('Unlinked mentions'));
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.text('Reference target probe planning'), findsOneWidget);
      expect(find.text('Reference target probe ignored'), findsOneWidget);
      Future<void> captureReferences(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 800));
        await pause('$name-layout', size: size);
        await tester.pump(const Duration(milliseconds: 250));
        await pause(name, size: size);
        await capture(name);
      }

      await captureReferences('09r1-reference-sections', '390x844');
      await captureReferences('09r1-reference-sections-tablet', '768x1024');
      await captureReferences('09r1-reference-sections-desktop', '1440x900');
      final promote = find.byKey(ValueKey('promote-$unlinkedBlock'));
      await tester.ensureVisible(promote);
      await tester.pump(const Duration(milliseconds: 200));
      await tester.tap(promote);
      for (var attempt = 0; attempt < 40; attempt++) {
        await tester.pump(const Duration(milliseconds: 250));
        final ids = (await auth.syncService!.cache.getLinkedReferences(
          target,
        )).references.map((row) => row.sourceNode.uuid).toSet();
        if (ids.containsAll({linkedBlock, unlinkedBlock})) break;
        if (attempt == 39) {
          throw StateError('Promote did not create both expected backlinks');
        }
      }
      final ignore = find.byKey(ValueKey('ignore-$ignoredBlock'));
      await waitUntil(
        tester,
        () => tester.any(ignore),
        maxSteps: 80,
        waitingFor: 'the remaining unlinked row',
      );
      await tester.ensureVisible(ignore);
      await tester.pump(const Duration(milliseconds: 200));
      await tester.tap(ignore);
      await tester.pump(const Duration(milliseconds: 500));
      final ignoredIds =
          (await SharedPreferences.getInstance()).getStringList(
            'unlinked_ignored.$target',
          ) ??
          const <String>[];
      expect(ignoredIds, contains(ignoredBlock));
      await waitUntil(
        tester,
        () => !tester.any(find.text('Unlinked mentions')),
        waitingFor: 'the ignored unlinked section to disappear',
      );
      await captureReferences('09r2-reference-actions', '390x844');
      await tester.tap(find.text('Reference source block').first);
      await tester.pump(const Duration(milliseconds: 700));
      expect(find.byType(NodeEditorScreen), findsOneWidget);
      await popTop(tester);
      await popTop(tester);
    });

    if (env['NOTEES_AUDIT_REFERENCES_ONLY'] == '1') {
      expect(
        stepFailed,
        isFalse,
        reason: 'the page reference walk must complete every step',
      );
      return;
    }

    await step('advanced collection views', () async {
      if (serverMode) return;
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      final now = DateTime.now();
      final today = await repo.getOrCreateDailyJournal(now);
      final tomorrow = await repo.getOrCreateDailyJournal(
        now.add(const Duration(days: 1)),
      );
      final deadline = await repo.getOrCreateDailyJournal(
        now.add(const Duration(days: 5)),
      );
      Future<String> createProbe(String title) async {
        final id = Uuid7.generate();
        await auth.syncService!.emitLocal(
          opType: 'object.create',
          payload: OperationPayloads.objectCreate(
            objectId: id,
            classIds: const [SystemClassUuids.task],
            name: title,
          ),
          affectedNodeIds: [id],
        );
        return id;
      }

      final alpha = await createProbe('Timeline probe Alpha');
      final beta = await createProbe('Timeline probe Beta');
      await createProbe('Timeline probe Unscheduled');
      for (final (id, date) in [(alpha, today), (beta, tomorrow)]) {
        await auth.syncService!.setPropertyValue(
          objectId: id,
          propertySchemaId: SystemPropertyUuids.taskScheduled,
          value: {'nodeId': date.uuid},
        );
      }
      await auth.syncService!.setPropertyValue(
        objectId: alpha,
        propertySchemaId: SystemPropertyUuids.taskDeadline,
        value: {'nodeId': deadline.uuid},
      );
      Future<void> captureAdvanced(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 1000));
        await pause(name, size: size);
        await capture(name);
      }

      await ensureNav(tester);
      GoRouter.of(shellContext(tester)).push(Routes.search);
      await waitUntil(tester, () => tester.any(find.byTooltip('Change view')));
      await tester.enterText(find.byType(TextField).first, 'Timeline probe');
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('collection-sort'))),
        maxSteps: 80,
        waitingFor: 'the timeline probe collection',
      );
      await tester.tap(find.byTooltip('Change view'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.ensureVisible(find.text('Pivot'));
      await tester.pump(const Duration(milliseconds: 200));
      await tester.tap(find.text('Pivot'));
      await waitUntil(
        tester,
        () => tester.any(find.byType(NodePivotView)),
        waitingFor: 'the pivot collection',
      );
      try {
        await waitUntil(
          tester,
          () => tester.any(
            find.byWidgetPredicate(
              (widget) =>
                  widget is NodePivotView &&
                  widget.propertySchemas.values.any(
                    (schema) => schema.name == 'Scheduled',
                  ),
            ),
          ),
          waitingFor: 'the pivot property metadata',
        );
      } catch (_) {
        final view = tester.widget<NodePivotView>(find.byType(NodePivotView));
        debugPrint(
          'Pivot received schemas: ${view.propertySchemas.values.map((schema) => schema.name).toList()}',
        );
        rethrow;
      }
      Future<void> chooseOption(String label) async {
        await tester.scrollUntilVisible(
          find.text(label),
          300,
          scrollable: find.byType(Scrollable).last,
        );
        await Scrollable.ensureVisible(
          tester.element(find.text(label)),
          alignment: 0.5,
        );
        await tester.pump(const Duration(milliseconds: 200));
        await tester.tap(find.text(label));
        await tester.pump(const Duration(milliseconds: 500));
      }

      await tester.tap(find.byKey(const ValueKey('pivot-rows')));
      await tester.pump(const Duration(milliseconds: 300));
      await chooseOption('Property: Scheduled');
      expect(find.text('Property: Scheduled'), findsWidgets);
      await captureAdvanced('09p1-pivot', '390x844');
      await captureAdvanced('09p1-pivot-tablet', '768x1024');
      await captureAdvanced('09p1-pivot-desktop', '1440x900');

      await tester.tap(find.byTooltip('Change view'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.ensureVisible(find.text('Gantt'));
      await tester.pump(const Duration(milliseconds: 200));
      await tester.tap(find.text('Gantt'));
      await waitUntil(
        tester,
        () => tester.any(find.byType(NodeGanttView)),
        waitingFor: 'the gantt collection',
      );
      await tester.tap(find.byKey(const ValueKey('gantt-start')));
      await tester.pump(const Duration(milliseconds: 300));
      await chooseOption('Scheduled');
      await tester.tap(find.byKey(const ValueKey('gantt-end')));
      await tester.pump(const Duration(milliseconds: 300));
      await chooseOption('Deadline');
      expect(find.byKey(ValueKey('gantt-bar-$alpha')), findsOneWidget);
      expect(find.text('Unscheduled'), findsWidgets);
      await captureAdvanced('09p2-gantt', '390x844');
      await captureAdvanced('09p2-gantt-tablet', '768x1024');
      await captureAdvanced('09p2-gantt-desktop', '1440x900');
      await tester.tap(find.byKey(ValueKey('gantt-bar-$alpha')));
      await tester.pump(const Duration(milliseconds: 900));
      expect(find.text('Timeline probe Alpha'), findsWidgets);
      await popTop(tester);
      await popTop(tester);
    });

    if (env['NOTEES_AUDIT_ADVANCED_ONLY'] == '1') {
      expect(
        stepFailed,
        isFalse,
        reason: 'the advanced collection walk must complete every step',
      );
      return;
    }

    await step('collection sorting', () async {
      if (serverMode) return;
      Future<void> captureSort(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 600));
        await pause(name, size: size);
        await capture(name);
      }

      await ensureNav(tester);
      GoRouter.of(shellContext(tester)).push(Routes.search);
      await waitUntil(tester, () => tester.any(find.byTooltip('Change view')));
      await tester.enterText(find.byType(TextField).first, 'Deep');
      await tester.pump(const Duration(milliseconds: 1200));
      await pause('09s0-search-results', size: '390x844');
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('collection-sort'))),
        maxSteps: 80,
        waitingFor: 'the Deep result collection',
      );
      expect(find.byType(NodeListView), findsOneWidget);
      expect(
        tester.widget<NodeListView>(find.byType(NodeListView)).nodes.length,
        greaterThan(1),
      );
      await tester.tap(find.byKey(const ValueKey('collection-sort')));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.tap(find.byKey(const ValueKey('sort-add-Name')));
      await tester.pump(const Duration(milliseconds: 200));
      await tester.tap(find.byKey(const ValueKey('sort-add-Created')));
      await tester.pump(const Duration(milliseconds: 200));
      await tester.tap(find.byTooltip('Move Name down'));
      await tester.pump(const Duration(milliseconds: 200));
      expect(find.text('1. Created'), findsOneWidget);
      expect(find.text('2. Name'), findsOneWidget);
      await tester.tap(find.byTooltip('Move Created down'));
      await tester.pump(const Duration(milliseconds: 200));
      expect(find.text('1. Name'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('sort-direction-Created')));
      await tester.pump(const Duration(milliseconds: 200));
      await captureSort('09s1-sort-sheet', '390x844');
      await captureSort('09s1-sort-sheet-tablet', '768x1024');
      await captureSort('09s1-sort-sheet-desktop', '1440x900');
      await tester.tap(find.byTooltip('Remove Created sort'));
      await tester.pump(const Duration(milliseconds: 200));
      await tester.tap(find.byKey(const ValueKey('sort-done')));
      await tester.pump(const Duration(milliseconds: 400));
      final actual = tester
          .widget<NodeListView>(find.byType(NodeListView))
          .nodes
          .map((node) => node.displayName.toLowerCase())
          .toList();
      final expected = List<String>.of(actual)..sort();
      expect(actual, expected);
      expect(find.text('Sort · 1'), findsOneWidget);
      await captureSort('09s2-sorted-list', '390x844');
      await captureSort('09s2-sorted-list-tablet', '768x1024');
      await captureSort('09s2-sorted-list-desktop', '1440x900');
      await popTop(tester);
    });

    if (env['NOTEES_AUDIT_SORT_ONLY'] == '1') {
      expect(
        stepFailed,
        isFalse,
        reason: 'the collection sort walk must complete every step',
      );
      return;
    }

    await step('collection grouping', () async {
      if (serverMode) return;
      Future<void> captureGroup(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 600));
        await pause(name, size: size);
        await capture(name);
      }

      await ensureNav(tester);
      GoRouter.of(shellContext(tester)).push(Routes.search);
      await waitUntil(tester, () => tester.any(find.byTooltip('Change view')));
      await tester.enterText(find.byType(TextField).first, 'Deep');
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('collection-group'))),
        maxSteps: 80,
        waitingFor: 'the grouping result collection',
      );
      await tester.tap(find.byKey(const ValueKey('collection-group')));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.scrollUntilVisible(
        find.byKey(const ValueKey('group-add-Class')),
        100,
        scrollable: find
            .descendant(
          of: find.byType(BottomSheet),
          matching: find.byType(Scrollable),
            )
            .last,
      );
      await tester.tap(find.byKey(const ValueKey('group-add-Class')));
      await tester.pump(const Duration(milliseconds: 300));
      await captureGroup('09g1-group-picker', '390x844');
      await tester.tap(find.byKey(const ValueKey('group-done')));
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.byType(CollectionGroupedView), findsOneWidget);
      expect(find.text('Books'), findsOneWidget);
      expect(find.text('Query'), findsOneWidget);
      expect(find.text('Class'), findsOneWidget);
      await captureGroup('09g2-grouped-list', '390x844');
      await captureGroup('09g2-grouped-list-tablet', '768x1024');
      await captureGroup('09g2-grouped-list-desktop', '1440x900');

      await tester.tap(find.byTooltip('Change view'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.text('Cards'));
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.byType(CollectionGroupedView), findsOneWidget);
      await captureGroup('09g3-grouped-cards', '390x844');
      await tester.tap(find.byTooltip('Change view'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.text('Table'));
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.byType(CollectionGroupedView), findsOneWidget);
      expect(find.byType(NodeTableView), findsAtLeastNWidgets(2));
      await captureGroup('09g4-grouped-table', '768x1024');
      await popTop(tester);
    });

    if (env['NOTEES_AUDIT_GROUP_ONLY'] == '1') {
      expect(
        stepFailed,
        isFalse,
        reason: 'the collection grouping walk must complete every step',
      );
      return;
    }

    await step('ranked board', () async {
      if (serverMode) return;
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      Future<void> captureBoard(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 600));
        await pause(name, size: size);
        await capture(name);
      }

      final expense = (await repo.searchNodes(
        'Submit the expense report',
      )).singleWhere((node) => node.displayName == 'Submit the expense report');
      await auth.syncService!.emitLocal(
        opType: 'workspace.feature.set',
        payload: OperationPayloads.workspaceFeatureSet(
          feature: 'tasks',
          enabled: true,
        ),
        affectedNodeIds: const [],
      );
      final statusSchema = await repo.fetchPropertySchema(
        SystemPropertyUuids.taskStatus,
      );
      final doingOption = statusSchema!.options.singleWhere(
        (option) => option.name == 'Doing',
      );
      await ensureNav(tester);
      GoRouter.of(shellContext(tester)).push(Routes.search);
      await waitUntil(tester, () => tester.any(find.byTooltip('Change view')));
      await tester.enterText(
        find.byType(TextField).first,
        'Submit the expense report',
      );
      await waitUntil(tester, () => tester.any(find.byTooltip('Change view')));
      await tester.tap(find.byTooltip('Change view'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.text('Kanban'));
      await waitUntil(
        tester,
        () => tester.any(find.byKey(const ValueKey('board-card-order'))),
      );
      await tester.tap(find.byKey(const ValueKey('board-card-order')));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byKey(const ValueKey('board-order-ranked')));
      await tester.pump(const Duration(milliseconds: 800));
      expect(find.text('Ranked'), findsOneWidget);
      await captureBoard('09b1-ranked-board', '390x844');
      await captureBoard('09b1-ranked-board-tablet', '768x1024');
      await captureBoard('09b1-ranked-board-desktop', '1440x900');
      auth.syncService!.undoJournal.clear();
      final card = find.byKey(ValueKey('board-card-${expense.uuid}'));
      final column = find.byKey(
        ValueKey(
          'board-column-prop:${SystemPropertyUuids.taskStatus}:${doingOption.uuid}',
        ),
      );
      await Scrollable.ensureVisible(tester.element(card), alignment: 0.35);
      await tester.pump(const Duration(milliseconds: 300));
      final gesture = await tester.startGesture(tester.getCenter(card));
      await tester.pump(const Duration(milliseconds: 400));
      await Scrollable.ensureVisible(tester.element(column), alignment: 0.35);
      await tester.pump(const Duration(milliseconds: 300));
      await gesture.moveTo(tester.getCenter(column));
      await gesture.up();
      await tester.pump(const Duration(milliseconds: 1200));
      final moved = await repo.fetchNode(expense.uuid);
      expect(
        moved.properties[SystemPropertyUuids.taskStatus],
        doingOption.uuid,
      );
      final rankId = auth.syncService!.undoJournal.history.isEmpty
          ? null
          : (await repo.fetchPropertySchemas())
                .where((schema) => schema.name == 'Board rank')
                .firstOrNull
                ?.uuid;
      expect(rankId, isNotNull);
      expect(moved.properties[rankId], isNotNull);
      expect(auth.syncService!.undoJournal.history, hasLength(1));
      await captureBoard('09b2-ranked-move', '390x844');
      await captureBoard('09b2-ranked-move-tablet', '768x1024');
      await captureBoard('09b2-ranked-move-desktop', '1440x900');

      final weekly = (await repo.searchNodes(
        'Weekly sync with Sam',
      )).singleWhere((node) => node.displayName == 'Weekly sync with Sam');
      final weeklyOriginalStatus =
          weekly.properties[SystemPropertyUuids.taskStatus];
      await auth.syncService!.setPropertyValue(
        objectId: weekly.uuid,
        propertySchemaId: SystemPropertyUuids.taskStatus,
        value: doingOption.uuid,
      );
      await tester.enterText(find.byType(TextField).first, 'e');
      await tester.pump(const Duration(milliseconds: 800));
      await tester.tap(find.byTooltip('Column actions Doing'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.text('Set WIP limit'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.enterText(
        find.byKey(const ValueKey('board-wip-input')),
        '1',
      );
      await tester.tap(find.byKey(const ValueKey('board-wip-save')));
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.text('2/1'), findsOneWidget);
      await captureBoard('09b3-wip-warning', '390x844');
      await captureBoard('09b3-wip-warning-tablet', '768x1024');
      await captureBoard('09b3-wip-warning-desktop', '1440x900');

      final reviewingOption = statusSchema.options.singleWhere(
        (option) => option.name == 'Reviewing',
      );
      final reviewPlan = planBoardMove(
        nodes: [moved],
        draggedId: expense.uuid,
        groupSchema: statusSchema,
        targetGroupId: reviewingOption.uuid,
        targetIndex: null,
        rankSchemaId: rankId,
      );
      await repo.moveBoardCard(reviewPlan.writes);
      expect(
        (await repo.fetchNode(
          expense.uuid,
        )).properties[SystemPropertyUuids.taskStatus],
        reviewingOption.uuid,
      );
      await tester.tap(find.byTooltip('Column actions Pending'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.text('Move column right'));
      await tester.pump(const Duration(milliseconds: 700));
      final reorderedSchema = await repo.fetchPropertySchema(
        SystemPropertyUuids.taskStatus,
      );
      expect(reorderedSchema!.options.take(2).map((option) => option.uuid), [
        statusSchema.options.first.uuid,
        doingOption.uuid,
      ]);
      await captureBoard('09b4-column-reorder', '768x1024');

      await tester.tap(find.byTooltip('Column actions Doing'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.text('Set WIP limit'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.enterText(find.byKey(const ValueKey('board-wip-input')), '');
      await tester.tap(find.byKey(const ValueKey('board-wip-save')));
      await tester.pump(const Duration(milliseconds: 300));
      if (weeklyOriginalStatus == null) {
        await auth.syncService!.unsetPropertyValue(
          objectId: weekly.uuid,
          propertySchemaId: SystemPropertyUuids.taskStatus,
        );
      } else {
        await auth.syncService!.setPropertyValue(
          objectId: weekly.uuid,
          propertySchemaId: SystemPropertyUuids.taskStatus,
          value: weeklyOriginalStatus,
        );
      }
      await repo.updatePropertySchema(
        propertySchemaId: SystemPropertyUuids.taskStatus,
        options: [
          for (final option in statusSchema.options)
            {
              'id': option.uuid,
              'label': option.name,
              if (option.icon != null) 'icon': option.icon,
              if (option.color != null) 'color': option.color,
            },
        ],
      );

      final pendingOption = statusSchema.options.singleWhere(
        (option) => option.name == 'Pending',
      );
      await auth.syncService!.setPropertyValue(
        objectId: expense.uuid,
        propertySchemaId: SystemPropertyUuids.taskStatus,
        value: pendingOption.uuid,
      );
      await auth.syncService!.unsetPropertyValue(
        objectId: expense.uuid,
        propertySchemaId: rankId!,
      );
      await auth.syncService!.emitLocal(
        opType: 'propertySchema.delete',
        payload: OperationPayloads.propertySchemaDelete(
          propertySchemaId: rankId,
        ),
        affectedNodeIds: [rankId],
      );
      await popTop(tester);
    });

    if (env['NOTEES_AUDIT_BOARD_ONLY'] == '1') {
      expect(
        stepFailed,
        isFalse,
        reason: 'the ranked board walk must complete every step',
      );
      return;
    }

    if (env['NOTEES_AUDIT_TABLE_ONLY'] != '1') {
      await step('editor (today or first page)', () async {
      Future<void> openToday() async {
        await tester.tap(find.text(_todayLabel()));
        await tester.pump(const Duration(milliseconds: 800));
      }

      Future<void> captureAt(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 600));
        await pause(name, size: size);
        await capture(name);
      }

      Finder blockText(String text, {bool skipOffstage = true}) =>
          find.byWidgetPredicate(
            (w) => w is RichText && w.text.toPlainText().contains(text),
            skipOffstage: skipOffstage,
          );

      Future<void> revealBlock(Finder finder) async {
          await Scrollable.ensureVisible(
            tester.element(finder),
            alignment: 0.35,
          );
        await tester.pump(const Duration(milliseconds: 300));
      }

      if (tester.any(find.text(_todayLabel()))) {
        await openToday();
      } else {
        GoRouter.of(shellContext(tester)).push(Routes.library);
        await waitUntil(tester, () => tester.any(find.text('All pages')));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.tap(find.byType(ListTile).first);
      }
      if (!serverMode) {
        await waitUntil(
          tester,
          () => blockText('Morning walk').first.evaluate().isNotEmpty,
          waitingFor: 'the populated editor body',
        );
      }
      await tester.pump(const Duration(milliseconds: 800));
      await captureAt('02-editor', '390x844');
      if (!serverMode && env['NOTEES_AUDIT_DRAG_ONLY'] != '1') {
        await verifyPresence(captureAt);
        final morningAfterPresence = blockText('Morning walk');
        if (morningAfterPresence.evaluate().isNotEmpty) {
          await tester.tap(morningAfterPresence.first);
          await tester.pump(const Duration(milliseconds: 300));
        }
        expect(find.byType(TextField), findsOneWidget);
        await tester.enterText(
          find.byType(TextField).first,
          '**Morning walk:** changed for undo',
        );
        await tester.pump(const Duration(milliseconds: 1200));
        await tester.tap(find.byTooltip('Undo edit text'));
        await tester.pump(const Duration(milliseconds: 1000));
        await captureAt('02h0-undo-after', '390x844');
        expect(
          blockText('Morning walk: 5km', skipOffstage: false).first,
          findsOneWidget,
        );
        await tester.tap(find.byTooltip('Redo edit text'));
        await tester.pump(const Duration(milliseconds: 1000));
        await captureAt('02h0-redo-after', '390x844');
        expect(
          blockText('changed for undo', skipOffstage: false).first,
          findsOneWidget,
        );
        await tester.tap(find.byTooltip('More options'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.tap(find.text('Undo history'));
        await tester.pump(const Duration(milliseconds: 500));
        expect(find.text('History'), findsOneWidget);
        await captureAt('02h0-undo-history', '390x844');
        await captureAt('02h0a-undo-history-tablet', '768x1024');
        await captureAt('02h0b-undo-history-desktop', '1440x900');
        await tester.tap(find.text('Undo edit text').last);
        await tester.pump(const Duration(milliseconds: 600));
        await tester.tap(find.byType(BackButton));
        await tester.pump(const Duration(milliseconds: 500));

        await tester.tap(find.byTooltip('Undo edit text'));
        await tester.pump(const Duration(milliseconds: 1000));
        expect(
          blockText('Morning walk: 5km', skipOffstage: false).first,
          findsOneWidget,
        );

        tester
            .widget<KeyboardListener>(
              find.byKey(const ValueKey('undo-shortcuts')),
            )
            .focusNode
            .requestFocus();
        await tester.pump(const Duration(milliseconds: 200));
        await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
        await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
        await tester.sendKeyEvent(LogicalKeyboardKey.keyZ);
        await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
        await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
        await tester.pump(const Duration(milliseconds: 1000));
        expect(
          blockText('changed for undo', skipOffstage: false).first,
          findsOneWidget,
        );
        await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
        await tester.sendKeyEvent(LogicalKeyboardKey.keyZ);
        await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
        await tester.pump(const Duration(milliseconds: 1000));
        expect(
          blockText('Morning walk: 5km', skipOffstage: false).first,
          findsOneWidget,
        );

        await revealBlock(find.text('Properties'));
        await tester.tap(find.text('Properties'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Add property'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.enterText(find.byType(TextField), 'Audit note');
        await tester.pump(const Duration(milliseconds: 200));
        await tester.tap(find.widgetWithText(ListTile, 'Audit note'));
        await tester.pump(const Duration(milliseconds: 900));
        final auditPropertyCell = find.byWidgetPredicate(
          (widget) =>
              widget is PropertyValueCell &&
              widget.property.name == 'Audit note',
        );
        expect(auditPropertyCell, findsOneWidget);
        final auditPropertyField = find.descendant(
          of: auditPropertyCell,
          matching: find.byType(TextField),
        );
        await tester.enterText(auditPropertyField, 'Native lifecycle');
        await tester.pump(const Duration(milliseconds: 1200));
        await revealBlock(auditPropertyCell);
        await captureAt('02h4-properties-value', '390x844');
        await captureAt('02h4a-properties-tablet', '768x1024');
        await captureAt('02h4b-properties-desktop', '1440x900');
        await tester.tap(find.byTooltip('Audit note actions'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Empty property'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          tester.widget<TextField>(auditPropertyField).controller?.text,
          isEmpty,
        );
        expect(auditPropertyCell, findsOneWidget);
        await tester.tap(find.byTooltip('Undo empty property'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          tester.widget<TextField>(auditPropertyField).controller?.text,
          'Native lifecycle',
        );
        await tester.tap(find.byTooltip('Redo empty property'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          tester.widget<TextField>(auditPropertyField).controller?.text,
          isEmpty,
        );
        await tester.enterText(auditPropertyField, 'Remove me');
        await tester.pump(const Duration(milliseconds: 1200));
        await tester.tap(find.byTooltip('Audit note actions'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.ensureVisible(find.text('Remove from node'));
        await tester.pump(const Duration(milliseconds: 200));
        await tester.tap(find.text('Remove from node'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(auditPropertyCell, findsNothing);
        expect(find.text('Add property'), findsOneWidget);
        await tester.tap(find.byTooltip('Undo unassign property'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(auditPropertyCell, findsOneWidget);
        expect(
          tester.widget<TextField>(auditPropertyField).controller?.text,
          isEmpty,
        );
        await tester.tap(find.byTooltip('Redo unassign property'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(auditPropertyCell, findsNothing);

        Future<void> assignAuditProperty(String name) async {
          await tester.tap(find.text('Add property'));
          await tester.pump(const Duration(milliseconds: 300));
          await tester.enterText(find.byType(TextField), name);
          await tester.pump(const Duration(milliseconds: 150));
          await tester.tap(find.widgetWithText(ListTile, name));
          await tester.pump(const Duration(milliseconds: 700));
        }

        Future<void> removeAuditProperty(String name) async {
          await tester.tap(find.byTooltip('$name actions'));
          await tester.pump(const Duration(milliseconds: 250));
          await tester.ensureVisible(find.text('Remove from node'));
          await tester.pump(const Duration(milliseconds: 200));
          await tester.tap(find.text('Remove from node'));
          await tester.pump(const Duration(milliseconds: 700));
        }

        await assignAuditProperty('Audit link');
        await tester.tap(find.text('Select node'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.enterText(find.byType(TextField).last, 'Reading list');
        await waitUntil(
          tester,
          () => tester.any(find.widgetWithText(ListTile, 'Reading list')),
          waitingFor: 'the object picker result',
        );
        await tester.tap(find.widgetWithText(ListTile, 'Reading list'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(find.text('Reading list'), findsWidgets);

        await assignAuditProperty('Audit choice');
        await tester.tap(find.byType(DropdownButtonFormField<String>));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Beta').last);
        await tester.pump(const Duration(milliseconds: 700));
        expect(find.text('Beta'), findsWidgets);

        await assignAuditProperty('Audit labels');
        await tester.tap(find.text('Select options'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.widgetWithText(CheckboxListTile, 'Alpha'));
        await tester.tap(find.widgetWithText(CheckboxListTile, 'Beta'));
        await tester.tap(find.text('Done'));
        await tester.pump(const Duration(milliseconds: 700));
        expect(find.text('2 selected'), findsOneWidget);

        Future<dynamic> typedValue(String name) async {
          final rows = await auth.syncService!.cache.getEffectiveProperties(
            dateToDayUuid(DateTime.now()),
          );
          for (final row in rows) {
            final schema = await auth.syncService!.cache.getPropertySchema(
              row.propertySchemaId,
            );
            if (schema?.name == name) return row.value;
          }
          return null;
        }

        final linkValue = await typedValue('Audit link');
        expect(linkValue, isMap);
        expect(linkValue['nodeId'], isA<String>());
        expect(await typedValue('Audit choice'), isA<String>());
        final labelValue = await typedValue('Audit labels');
        expect(labelValue, hasLength(2));
        expect(labelValue.every((value) => value is String), isTrue);
        await revealBlock(find.text('Properties'));
        await captureAt('02h4c-typed-properties', '390x844');
        await captureAt('02h4d-typed-properties-tablet', '768x1024');
        await captureAt('02h4e-typed-properties-desktop', '1440x900');
        await removeAuditProperty('Audit link');
        await removeAuditProperty('Audit choice');
        await removeAuditProperty('Audit labels');

        await assignAuditProperty('Audit note');
        await tester.tap(find.byTooltip('More options'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Undo history'));
        await tester.pump(const Duration(milliseconds: 400));
        expect(find.text('Undo assign property'), findsOneWidget);
        expect(find.text('Undo unassign property'), findsWidgets);
        expect(
          auth.syncService!.undoJournal.history.map((entry) => entry.verb),
          containsAll([
            'assign property',
            'unassign property',
            'empty property',
          ]),
        );
        await tester.pump(const Duration(seconds: 1));
        await captureAt('02h4z-property-undo-history-top', '390x844');
        await tester.tapAt(const Offset(5, 5));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.byTooltip('Undo assign property'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(auditPropertyCell, findsNothing);
        await tester.tap(find.byTooltip('Redo assign property'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(auditPropertyCell, findsOneWidget);
        await removeAuditProperty('Audit note');

        if (env['NOTEES_AUDIT_PROPERTY_UNDO_ONLY'] == '1') {
          expect(
            stepFailed,
            isFalse,
            reason: 'the property declaration undo walk must complete every step',
          );
          return;
        }

        await tester.tap(find.text('Add property'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.enterText(find.byType(TextField), 'Audit created');
        await tester.pump(const Duration(milliseconds: 150));
        await tester.tap(find.text('Create property "Audit created"'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.tap(find.byKey(const ValueKey('property-type-select')));
        await tester.pump(const Duration(milliseconds: 200));
        await tester.enterText(
          find.byKey(const ValueKey('new-option')),
          'First',
        );
        await tester.tap(find.byTooltip('Add option'));
        await tester.enterText(
          find.byKey(const ValueKey('new-option')),
          'Second',
        );
        await tester.tap(find.byTooltip('Add option'));
        await tester.ensureVisible(
          find.byKey(const ValueKey('create-property')),
        );
        await captureAt('02h4f-property-create', '390x844');
        await captureAt('02h4g-property-create-tablet', '768x1024');
        await captureAt('02h4h-property-create-desktop', '1440x900');
        await tester.ensureVisible(
          find.byKey(const ValueKey('create-property')),
        );
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.byKey(const ValueKey('create-property')));
        await tester.pump(const Duration(milliseconds: 1000));
        final createdSchemaId = (await auth.syncService!.cache
                .getPropertySchemas())
            .singleWhere((property) => property.name == 'Audit created')
            .uuid;
        await tester.tap(find.byTooltip('Undo assign property'));
        await tester.pump(const Duration(milliseconds: 700));
        await tester.tap(find.byTooltip('Undo create property schema'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.getPropertySchemaRow(createdSchemaId),
          isNull,
        );
        await tester.tap(find.byTooltip('Redo create property schema'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await auth.syncService!.cache.getPropertySchemaRow(
            createdSchemaId,
          ))!.options,
          hasLength(2),
        );
        await tester.tap(find.byTooltip('Redo assign property'));
        await tester.pump(const Duration(milliseconds: 700));
        await tester.tap(find.byType(DropdownButtonFormField<String>));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Second').last);
        await tester.pump(const Duration(milliseconds: 700));
        final createdOptionId = await typedValue('Audit created') as String;
        expect(createdOptionId, isNotEmpty);
        await tester.tap(find.byTooltip('Audit created actions'));
        await tester.pump(const Duration(milliseconds: 250));
        await tester.tap(find.text('Value history…'));
        await tester.pump(const Duration(milliseconds: 500));
        expect(find.text('Value history — Audit created'), findsOneWidget);
        expect(find.text('set'), findsOneWidget);
        expect(find.textContaining(createdOptionId), findsOneWidget);
        await captureAt('02h4j-property-history', '390x844');
        await captureAt('02h4k-property-history-tablet', '768x1024');
        await captureAt('02h4l-property-history-desktop', '1440x900');
        await tester.tap(find.byTooltip('Close history'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.byTooltip('Audit created actions'));
        await tester.pump(const Duration(milliseconds: 250));
        await tester.tap(find.text('Property settings'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.enterText(
          find.byKey(const ValueKey('property-settings-name')),
          'Audit renamed',
        );
        await tester.enterText(
          find.byKey(const ValueKey('settings-new-option')),
          'Third',
        );
        await tester.tap(find.byTooltip('Add option'));
        await captureAt('02h4m-property-settings', '390x844');
        await captureAt('02h4n-property-settings-tablet', '768x1024');
        await captureAt('02h4o-property-settings-desktop', '1440x900');
        await tester.ensureVisible(
          find.byKey(const ValueKey('save-property-settings')),
        );
        await tester.pump(const Duration(milliseconds: 200));
          await tester.tap(
            find.byKey(const ValueKey('save-property-settings')),
          );
        await tester.pump(const Duration(milliseconds: 900));
        expect(find.text('Audit renamed'), findsWidgets);
        await tester.tap(find.byTooltip('Undo update property schema'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await auth.syncService!.cache.getPropertySchemaRow(
            createdSchemaId,
          ))!.name,
          'Audit created',
        );
        expect(
          (await auth.syncService!.cache.getPropertySchemaRow(
            createdSchemaId,
          ))!.options,
          hasLength(2),
        );
        await tester.tap(find.byTooltip('Redo update property schema'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await auth.syncService!.cache.getPropertySchemaRow(
            createdSchemaId,
          ))!.options,
          hasLength(3),
        );
        await tester.tap(find.byType(DropdownButtonFormField<String>));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Third').last);
        await tester.pump(const Duration(milliseconds: 700));
        final thirdOptionId = await typedValue('Audit renamed') as String;
        expect(thirdOptionId, isNotEmpty);
        final scopeRepo = NodeRepository(
          dio: auth.dio!,
          syncService: auth.syncService,
        );
        final readingList = (await scopeRepo.searchNodes('Reading list'))
            .singleWhere(
              (node) =>
                  node.displayName == 'Reading list' &&
                  node.parentUuid == null &&
                  !node.isClass,
            );
        await auth.syncService!.enqueue(
          type: 'add_class',
          nodeUuid: readingList.uuid,
          classUuid: SystemClassUuids.quote,
        );
        final scopedProperty = (await scopeRepo.fetchAssignableProperties(
          readingList.uuid,
        )).singleWhere((property) => property.name == 'Audit renamed');
        await scopeRepo.assignNodeProperty(
          readingList.uuid,
          scopedProperty.uuid,
        );
        GoRouter.of(
          shellContext(tester),
        ).push('${Routes.editor}/${readingList.uuid}');
        await tester.pump(const Duration(milliseconds: 900));
        await revealBlock(find.text('Properties'));
        await tester.tap(find.text('Properties'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.byTooltip('Audit renamed actions'));
        await tester.pump(const Duration(milliseconds: 250));
        await tester.tap(find.text('Property settings'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.tap(find.byKey(const ValueKey('property-scope-local')));
        await tester.pump(const Duration(milliseconds: 200));
        await tester.tap(find.text('Add scope class'));
        await tester.pump(const Duration(milliseconds: 300));
        final quoteClassPick = find.byKey(
          ValueKey('class-pick-${SystemClassUuids.quote}'),
        );
        await tester.scrollUntilVisible(
          quoteClassPick,
          240,
          scrollable: find.descendant(
            of: find.byKey(const ValueKey('class-pick-list-Add scope class')),
            matching: find.byType(Scrollable),
          ),
        );
        await tester.pump(const Duration(milliseconds: 100));
        await tester.tap(quoteClassPick);
        await tester.tap(find.text('Done'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.ensureVisible(
          find.byKey(const ValueKey('property-default-value')),
        );
        await tester.pump(const Duration(milliseconds: 200));
          await tester.tap(
            find.byKey(const ValueKey('property-default-value')),
          );
        await tester.pump(const Duration(milliseconds: 300));
        final thirdDefaultOption = find.byKey(
          ValueKey('default-option-$thirdOptionId'),
        );
        await tester.ensureVisible(thirdDefaultOption);
        await tester.pump(const Duration(milliseconds: 400));
        await tester.tap(thirdDefaultOption);
        await tester.pump(const Duration(milliseconds: 300));
        await captureAt('02h4s-property-default', '390x844');
        await captureAt('02h4t-property-default-tablet', '768x1024');
        await captureAt('02h4u-property-default-desktop', '1440x900');
        await captureAt('02h4p-property-scope', '390x844');
        await captureAt('02h4q-property-scope-tablet', '768x1024');
        await captureAt('02h4r-property-scope-desktop', '1440x900');
        await tester.ensureVisible(
          find.byKey(const ValueKey('save-property-settings')),
        );
        await tester.pump(const Duration(milliseconds: 200));
          await tester.tap(
            find.byKey(const ValueKey('save-property-settings')),
          );
        await tester.pump(const Duration(milliseconds: 900));
        final withDefault = (await scopeRepo.fetchAssignableProperties(
          readingList.uuid,
        )).singleWhere((property) => property.uuid == scopedProperty.uuid);
        expect(withDefault.defaultValue, thirdOptionId);
        await tester.tap(find.byTooltip('Undo update property schema'));
        await tester.pump(const Duration(milliseconds: 900));
        final withoutScopeAndDefault =
            await auth.syncService!.cache.getPropertySchemaRow(createdSchemaId);
        expect(withoutScopeAndDefault!.scopeClassIds, isNull);
        expect(withoutScopeAndDefault.defaultValue, isNull);
        await tester.tap(find.byTooltip('Redo update property schema'));
        await tester.pump(const Duration(milliseconds: 900));
        final restoredScopeAndDefault =
            await auth.syncService!.cache.getPropertySchemaRow(createdSchemaId);
        expect(restoredScopeAndDefault!.scopeClassIds, [
          SystemClassUuids.quote,
        ]);
        expect(restoredScopeAndDefault.defaultValue, thirdOptionId);
        await auth.syncService!.emitLocal(
          opType: 'class.property.set',
          payload: OperationPayloads.classPropertySet(
            classId: SystemClassUuids.quote,
            propertySchemaId: scopedProperty.uuid,
          ),
          affectedNodeIds: [SystemClassUuids.quote],
        );
        final defaultRow = (await scopeRepo.fetchNodeProperties(
          readingList.uuid,
        )).singleWhere((row) => row.property.uuid == scopedProperty.uuid);
        expect(defaultRow.source, 'default');
        expect(defaultRow.values, [thirdOptionId]);
        expect(
          (await auth.syncService!.cache.propertyValuesFor(
            readingList.uuid,
          )).where((row) => row.schemaId == scopedProperty.uuid),
          isEmpty,
        );
        await auth.syncService!.emitLocal(
          opType: 'class.property.unset',
          payload: OperationPayloads.classPropertyUnset(
            classId: SystemClassUuids.quote,
            propertySchemaId: scopedProperty.uuid,
          ),
          affectedNodeIds: [SystemClassUuids.quote],
        );
        await tester.tap(find.byTooltip('Audit renamed actions'));
        await tester.pump(const Duration(milliseconds: 250));
        await tester.ensureVisible(find.text('Convert…'));
        await tester.tap(find.text('Convert…'));
        await tester.pump(const Duration(milliseconds: 400));
        expect(find.textContaining('has values on 1 node'), findsOneWidget);
        await captureAt('02h4x-property-convert-blocked', '390x844');
        await tester.tap(find.text('Close'));
        await tester.pump(const Duration(milliseconds: 300));

        final conversionProperty = await scopeRepo.createPropertySchema(
          name: 'Audit conversion',
          type: 'select',
          options: [
            {'id': thirdOptionId, 'label': 'Third'},
          ],
          defaultValue: thirdOptionId,
        );
        await scopeRepo.assignNodeProperty(
          readingList.uuid,
          conversionProperty.uuid,
        );
        await auth.syncService!.emitLocal(
          opType: 'class.property.set',
          payload: OperationPayloads.classPropertySet(
            classId: SystemClassUuids.quote,
            propertySchemaId: conversionProperty.uuid,
          ),
          affectedNodeIds: [SystemClassUuids.quote],
        );
        await tester.tap(find.byType(BackButton));
        await tester.pump(const Duration(milliseconds: 900));
        GoRouter.of(
          shellContext(tester),
        ).push('${Routes.editor}/${readingList.uuid}');
        await tester.pump(const Duration(milliseconds: 900));
        await revealBlock(find.text('Properties'));
        if (!tester.any(find.text('Add property'))) {
          await tester.tap(find.text('Properties'));
          await tester.pump(const Duration(milliseconds: 300));
        }
        await revealBlock(find.byTooltip('Audit conversion actions'));
        await tester.tap(find.byTooltip('Audit conversion actions'));
        await tester.pump(const Duration(milliseconds: 250));
        await tester.ensureVisible(find.text('Convert…'));
        await tester.tap(find.text('Convert…'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.tap(find.byKey(const ValueKey('convert-type-text')));
        await tester.pump(const Duration(milliseconds: 300));
        await captureAt('02h4v-property-convert', '390x844');
        await captureAt('02h4w-property-convert-tablet', '768x1024');
        await captureAt('02h4z-property-convert-desktop', '1440x900');
        await tester.ensureVisible(
          find.byKey(const ValueKey('property-convert-submit')),
        );
        await tester.pump(const Duration(milliseconds: 200));
          await tester.tap(
            find.byKey(const ValueKey('property-convert-submit')),
          );
        await tester.pump(const Duration(milliseconds: 1200));
        expect(find.textContaining('0 values copied'), findsOneWidget);
        await captureAt('02h4y-property-convert-result', '390x844');
        final convertedProperty = (await scopeRepo.fetchAssignableProperties(
          readingList.uuid,
        )).singleWhere((property) => property.name == 'Audit conversion');
        expect(convertedProperty.uuid, isNot(conversionProperty.uuid));
        expect(convertedProperty.type, 'text');
        expect(convertedProperty.defaultValue, thirdOptionId);
        expect(
          await scopeRepo.countPropertyReferences(convertedProperty.uuid),
          0,
        );
        expect(
          await auth.syncService!.cache.getPropertySchema(
            conversionProperty.uuid,
          ),
          isNull,
        );
        expect(
          await scopeRepo.fetchClassPropertyBindingActive(
            SystemClassUuids.quote,
            convertedProperty.uuid,
          ),
          isTrue,
        );
        await tester.tap(find.byKey(const ValueKey('property-convert-done')));
        await tester.pump(const Duration(milliseconds: 900));
        await auth.syncService!.emitLocal(
          opType: 'class.property.unset',
          payload: OperationPayloads.classPropertyUnset(
            classId: SystemClassUuids.quote,
            propertySchemaId: convertedProperty.uuid,
          ),
          affectedNodeIds: [SystemClassUuids.quote],
        );
        await auth.syncService!.emitLocal(
          opType: 'propertySchema.delete',
          payload: OperationPayloads.propertySchemaDelete(
            propertySchemaId: convertedProperty.uuid,
          ),
          affectedNodeIds: [convertedProperty.uuid],
        );
        await tester.tap(find.byTooltip('Undo delete property schema'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await auth.syncService!.cache.getPropertySchemaRow(
            convertedProperty.uuid,
          ))!.defaultValue,
          thirdOptionId,
        );
        await tester.tap(find.byTooltip('Redo delete property schema'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.getPropertySchemaRow(
            convertedProperty.uuid,
          ),
          isNull,
        );
        await removeAuditProperty('Audit renamed');
        await tester.tap(find.byTooltip('More options'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Undo history'));
        await tester.pump(const Duration(milliseconds: 400));
        expect(find.text('Undo delete property schema'), findsWidgets);
        expect(
          auth.syncService!.undoJournal.history.map((entry) => entry.verb),
          containsAll([
            'create property schema',
            'update property schema',
            'delete property schema',
          ]),
        );
        await captureAt('02h5q-schema-undo-history', '390x844');
        await captureAt('02h5r-schema-undo-history-desktop', '1440x900');
        await tester.tapAt(const Offset(5, 5));
        await tester.pump(const Duration(milliseconds: 300));
        if (env['NOTEES_AUDIT_SCHEMA_UNDO_ONLY'] == '1') {
          expect(
            stepFailed,
            isFalse,
            reason: 'the property schema undo walk must complete',
          );
          return;
        }
        final parentClassId = Uuid7.generate();
        final childClassId = Uuid7.generate();
        final grandchildClassId = Uuid7.generate();
        for (final entry in [
          (parentClassId, 'Audit parent'),
          (childClassId, 'Audit child'),
          (grandchildClassId, 'Audit grandchild'),
        ]) {
          await auth.syncService!.emitLocal(
            opType: 'class.create',
            payload: OperationPayloads.classCreate(
              classId: entry.$1,
              name: entry.$2,
            ),
            affectedNodeIds: [entry.$1],
          );
        }
        await tester.pump(const Duration(milliseconds: 500));
        await tester.tap(find.byTooltip('Undo create class'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await auth.syncService!.cache.getByUuid(
            grandchildClassId,
          ))!.isArchived,
          isTrue,
        );
        await tester.tap(find.byTooltip('Redo create class'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await auth.syncService!.cache.getByUuid(
            grandchildClassId,
          ))!.isArchived,
          isFalse,
        );

        await auth.syncService!.emitLocal(
          opType: 'class.update',
          payload: OperationPayloads.classUpdate(
            classId: childClassId,
            name: 'Audit child renamed',
            parentlessRole: 'block',
            displayTemplate: '@{{title}}',
          ),
          affectedNodeIds: [childClassId],
        );
        await tester.pump(const Duration(milliseconds: 500));
        await tester.tap(find.byTooltip('Undo update class'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await auth.syncService!.cache.getByUuid(
            childClassId,
          ))!.displayName,
          'Audit child',
        );
        expect(
          await auth.syncService!.cache.classParentlessRole(childClassId),
          isNull,
        );
        expect(
          await auth.syncService!.cache.classDisplayTemplate(childClassId),
          isNull,
        );
        await tester.tap(find.byTooltip('Redo update class'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await auth.syncService!.cache.getByUuid(
            childClassId,
          ))!.displayName,
          'Audit child renamed',
        );
        expect(
          await auth.syncService!.cache.classParentlessRole(childClassId),
          'block',
        );
        expect(
          await auth.syncService!.cache.classDisplayTemplate(childClassId),
          '@{{title}}',
        );
        await tester.tap(find.byTooltip('Undo update class'));
        await tester.pump(const Duration(milliseconds: 900));
        await tester.tap(find.byTooltip('Redo update class'));
        await tester.pump(const Duration(milliseconds: 900));
        await auth.syncService!.emitLocal(
          opType: 'class.update',
          payload: OperationPayloads.classUpdate(
            classId: childClassId,
            name: 'Audit child',
            parentlessRole: null,
            displayTemplate: null,
          ),
          affectedNodeIds: [childClassId],
        );
        await tester.pump(const Duration(milliseconds: 500));

        final featureWorkspaceId = await auth.syncService!.getWorkspaceId();
        final priorSourceFeature = await auth.syncService!.cache
            .workspaceFeatureRow(featureWorkspaceId!, 'sources');
        await auth.syncService!.emitLocal(
          opType: 'workspace.feature.set',
          payload: OperationPayloads.workspaceFeatureSet(
            feature: 'sources',
            enabled: false,
            settings: {'audit': true},
          ),
          affectedNodeIds: const [],
        );
        await tester.pump(const Duration(milliseconds: 500));
        await tester.tap(find.byTooltip('Undo toggle feature'));
        await tester.pump(const Duration(milliseconds: 900));
        final restoredSourceFeature = await auth.syncService!.cache
            .workspaceFeatureRow(featureWorkspaceId, 'sources');
        expect(
          restoredSourceFeature?.enabled,
          priorSourceFeature?.enabled ?? true,
        );
        expect(restoredSourceFeature?.settings, priorSourceFeature?.settings);
        await tester.tap(find.byTooltip('Redo toggle feature'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await auth.syncService!.cache.workspaceFeatureRow(
            featureWorkspaceId,
            'sources',
          ))!.settings,
          {'audit': true},
        );
        await tester.tap(find.byTooltip('Undo toggle feature'));
        await tester.pump(const Duration(milliseconds: 900));
        await tester.tap(find.byTooltip('Redo toggle feature'));
        await tester.pump(const Duration(milliseconds: 900));
        await auth.syncService!.emitLocal(
          opType: 'workspace.feature.set',
          payload: OperationPayloads.workspaceFeatureSet(
            feature: 'sources',
            enabled: priorSourceFeature?.enabled ?? true,
            settings: priorSourceFeature?.settings,
          ),
          affectedNodeIds: const [],
        );
        await tester.pump(const Duration(milliseconds: 500));

        final metadataNodeId = dateToDayUuid(DateTime.now());
        await auth.syncService!.emitLocal(
          opType: 'collection.member.add',
          payload: OperationPayloads.collectionMemberAdd(
            collectionId: readingList.uuid,
            objectId: metadataNodeId,
          ),
          affectedNodeIds: [readingList.uuid, metadataNodeId],
        );
        await tester.pump(const Duration(milliseconds: 500));
        await tester.tap(find.byTooltip('Undo add to collection'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.collectionMembership(
            readingList.uuid,
            metadataNodeId,
          ),
          isFalse,
        );
        await tester.tap(find.byTooltip('Redo add to collection'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.collectionMembership(
            readingList.uuid,
            metadataNodeId,
          ),
          isTrue,
        );
        await auth.syncService!.emitLocal(
          opType: 'collection.member.remove',
          payload: OperationPayloads.collectionMemberRemove(
            collectionId: readingList.uuid,
            objectId: metadataNodeId,
          ),
          affectedNodeIds: [readingList.uuid, metadataNodeId],
        );
        await tester.pump(const Duration(milliseconds: 500));
        await tester.tap(find.byTooltip('Undo remove from collection'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.collectionMembership(
            readingList.uuid,
            metadataNodeId,
          ),
          isTrue,
        );
        await tester.tap(find.byTooltip('Redo remove from collection'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.collectionMembership(
            readingList.uuid,
            metadataNodeId,
          ),
          isFalse,
        );

        const metadataRef = 'audit:undo:metadata';
        await auth.syncService!.emitLocal(
          opType: 'external_ref.set',
          payload: OperationPayloads.externalRefSet(
            ref: metadataRef,
            nodeId: readingList.uuid,
          ),
          affectedNodeIds: [readingList.uuid],
        );
        await tester.pump(const Duration(milliseconds: 500));
        await tester.tap(find.byTooltip('Undo set external ref'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.resolveExternalRef(
            featureWorkspaceId,
            metadataRef,
          ),
          isNull,
        );
        await tester.tap(find.byTooltip('Redo set external ref'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.resolveExternalRef(
            featureWorkspaceId,
            metadataRef,
          ),
          readingList.uuid,
        );
        await auth.syncService!.emitLocal(
          opType: 'external_ref.set',
          payload: OperationPayloads.externalRefSet(
            ref: metadataRef,
            nodeId: metadataNodeId,
          ),
          affectedNodeIds: [metadataNodeId],
        );
        await tester.pump(const Duration(milliseconds: 500));
        await tester.tap(find.byTooltip('Undo set external ref'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.resolveExternalRef(
            featureWorkspaceId,
            metadataRef,
          ),
          readingList.uuid,
        );
        await tester.tap(find.byTooltip('Redo set external ref'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.resolveExternalRef(
            featureWorkspaceId,
            metadataRef,
          ),
          metadataNodeId,
        );
        await auth.syncService!.emitLocal(
          opType: 'external_ref.delete',
          payload: OperationPayloads.externalRefDelete(ref: metadataRef),
          affectedNodeIds: const [],
        );
        await tester.pump(const Duration(milliseconds: 500));
        await tester.tap(find.byTooltip('Undo delete external ref'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.resolveExternalRef(
            featureWorkspaceId,
            metadataRef,
          ),
          metadataNodeId,
        );
        await tester.tap(find.byTooltip('Redo delete external ref'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.resolveExternalRef(
            featureWorkspaceId,
            metadataRef,
          ),
          isNull,
        );

        String plainTextOf(String source) => [
          for (final token in jsonDecode(source) as List)
            if (token is Map && token['type'] == 'text')
              token['text'] as String,
        ].join();
        final preMergeText = plainTextOf(
          (await auth.syncService!.cache.getByUuid(metadataNodeId))!.name,
        );
        await auth.syncService!.emitLocal(
          opType: 'object.text.merge',
          payload: {
            'objectId': metadataNodeId,
            'lamport': 1,
            'edits': const [
              {
                'type': 'insert',
                'after': null,
                'atoms': [
                  {'kind': 'text', 'char': 'X'},
                ],
              },
            ],
          },
          affectedNodeIds: [metadataNodeId],
        );
        await tester.pump(const Duration(milliseconds: 500));
        expect(
          plainTextOf(
            (await auth.syncService!.cache.getByUuid(metadataNodeId))!.name,
          ),
          startsWith('X'),
        );
        await tester.tap(find.byTooltip('Undo edit text'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          plainTextOf(
            (await auth.syncService!.cache.getByUuid(metadataNodeId))!.name,
          ),
          preMergeText,
        );
        await tester.tap(find.byTooltip('Redo edit text'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          plainTextOf(
            (await auth.syncService!.cache.getByUuid(metadataNodeId))!.name,
          ),
          startsWith('X'),
        );

        await tester.tap(find.byTooltip('More options'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Undo history'));
        await tester.pump(const Duration(milliseconds: 400));
        expect(find.text('Undo delete external ref'), findsWidgets);
        expect(find.text('Undo remove from collection'), findsWidgets);
        expect(
          auth.syncService!.undoJournal.history.map((entry) => entry.verb),
          containsAll([
            'create class',
            'update class',
            'toggle feature',
            'add to collection',
            'remove from collection',
            'set external ref',
            'delete external ref',
          ]),
        );
        await captureAt('02h5s-class-feature-undo-history', '390x844');
        await captureAt('02h5t-class-feature-undo-history-desktop', '1440x900');
        await tester.tapAt(const Offset(5, 5));
        await tester.pump(const Duration(milliseconds: 300));
        if (env['NOTEES_AUDIT_CLASS_FEATURE_UNDO_ONLY'] == '1' ||
            env['NOTEES_AUDIT_METADATA_UNDO_ONLY'] == '1') {
          expect(
            stepFailed,
            isFalse,
            reason: 'the class, feature, collection, and reference undo walk must complete',
          );
          return;
        }
        GoRouter.of(
          shellContext(tester),
        ).push('${Routes.editor}/$childClassId');
        await tester.pump(const Duration(milliseconds: 900));
        expect((await scopeRepo.fetchNode(childClassId)).isClass, isTrue);
        debugPrint(
          'CLASS-ACTIONS: ${tester.widgetList<IconButton>(find.byType(IconButton)).map((button) => button.tooltip).toList()}',
        );
        await waitUntil(
          tester,
          () => tester.any(find.byTooltip('Edit class')),
          waitingFor: 'the loaded class editor action',
        );
        await tester.tap(find.byTooltip('Edit class'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.ensureVisible(find.text('Add parent class'));
        await tester.tap(find.text('Add parent class'));
        await tester.pump(const Duration(milliseconds: 300));
        final parentClassPick = find.byKey(
          ValueKey('class-pick-$parentClassId'),
        );
        await tester.scrollUntilVisible(
          parentClassPick,
          240,
          scrollable: find.descendant(
              of: find.byKey(
                const ValueKey('class-pick-list-Add parent class'),
              ),
            matching: find.byType(Scrollable),
          ),
        );
        await tester.pump(const Duration(milliseconds: 200));
        await tester.tap(parentClassPick);
        await tester.tap(find.text('Done'));
        await tester.pump(const Duration(milliseconds: 1200));
        expect(find.text('Audit parent'), findsWidgets);
        await captureAt('02h5a-class-extends', '390x844');
        await captureAt('02h5b-class-extends-tablet', '768x1024');
        await captureAt('02h5c-class-extends-desktop', '1440x900');
        expect(
          (await scopeRepo.fetchClasses())
              .singleWhere((cls) => cls.uuid == childClassId)
              .extendsUuid,
          [parentClassId],
        );
        await tester.ensureVisible(find.text('Cancel'));
        await tester.tap(find.text('Cancel'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.byTooltip('Undo change inheritance'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await scopeRepo.fetchClasses())
              .singleWhere((cls) => cls.uuid == childClassId)
              .extendsUuid,
          isEmpty,
        );
        await tester.tap(find.byTooltip('Redo change inheritance'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await scopeRepo.fetchClasses())
              .singleWhere((cls) => cls.uuid == childClassId)
              .extendsUuid,
          [parentClassId],
        );

        final inheritedProperty = await scopeRepo.createPropertySchema(
          name: 'Audit inherited binding',
          type: 'text',
        );
          await scopeRepo.setClassProperty(
            parentClassId,
            inheritedProperty.uuid,
          );
        final bindingProperty = await scopeRepo.createPropertySchema(
          name: 'Audit binding candidate',
          type: 'text',
        );
        GoRouter.of(
          shellContext(tester),
        ).pushReplacement('${Routes.editor}/$childClassId');
        await tester.pump(const Duration(milliseconds: 1200));
        await revealBlock(find.text('Class properties'));
        await tester.tap(find.text('Bind property'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.enterText(
          find.byType(TextField).last,
          'Audit binding candidate',
        );
        await tester.pump(const Duration(milliseconds: 200));
        await tester.tap(
          find.byKey(ValueKey('add-property-${bindingProperty.uuid}')),
        );
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await scopeRepo.fetchClassBindingDefinitions(
            childClassId,
          )).direct.map((binding) => binding.propertyUuid),
          [bindingProperty.uuid],
        );
        await tester.tap(find.byTooltip('Undo set class property'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.classPropertyBindingSnapshot(
            childClassId,
            bindingProperty.uuid,
          ),
          isNull,
        );
        await tester.tap(find.byTooltip('Redo set class property'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.classPropertyBindingSnapshot(
            childClassId,
            bindingProperty.uuid,
          ),
          (active: true, pinned: false, showInNodeRows: false),
        );

        final bindingRow = find.byKey(
          ValueKey('class-binding-${bindingProperty.uuid}'),
        );
        await revealBlock(bindingRow);
        await tester.tap(
          find.byKey(ValueKey('binding-options-${bindingProperty.uuid}')),
        );
        await tester.pump(const Duration(milliseconds: 400));
        await captureAt('02h5d-class-binding-options', '390x844');
        await tester.tap(
          find.byKey(ValueKey('binding-active-${bindingProperty.uuid}')),
        );
        await tester.pump(const Duration(milliseconds: 700));
        await revealBlock(bindingRow);
        await tester.tap(
          find.byKey(ValueKey('binding-options-${bindingProperty.uuid}')),
        );
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(
          find.byKey(ValueKey('binding-pinned-${bindingProperty.uuid}')),
        );
        await tester.pump(const Duration(milliseconds: 700));
        await revealBlock(bindingRow);
        await tester.tap(
          find.byKey(ValueKey('binding-options-${bindingProperty.uuid}')),
        );
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(
          find.byKey(ValueKey('binding-preview-${bindingProperty.uuid}')),
        );
        await tester.pump(const Duration(milliseconds: 700));
        final updatedBinding = (await scopeRepo.fetchClassBindingDefinitions(
          childClassId,
        )).direct.single;
        expect(updatedBinding.active, isFalse);
        expect(updatedBinding.pinned, isTrue);
        expect(updatedBinding.showInNodeRows, isTrue);
        for (var i = 0; i < 3; i++) {
          await tester.tap(find.byTooltip('Undo set class property'));
          await tester.pump(const Duration(milliseconds: 700));
        }
        expect(
          await auth.syncService!.cache.classPropertyBindingSnapshot(
            childClassId,
            bindingProperty.uuid,
          ),
          (active: true, pinned: false, showInNodeRows: false),
        );
        for (var i = 0; i < 3; i++) {
          await tester.tap(find.byTooltip('Redo set class property'));
          await tester.pump(const Duration(milliseconds: 700));
        }
        expect(
          await auth.syncService!.cache.classPropertyBindingSnapshot(
            childClassId,
            bindingProperty.uuid,
          ),
          (active: false, pinned: true, showInNodeRows: true),
        );
        await revealBlock(find.text('Inherited'));
        await tester.tap(find.text('Inherited'));
        await tester.pump(const Duration(milliseconds: 400));
        expect(find.text('Inherited from Audit parent'), findsOneWidget);
        await revealBlock(bindingRow);
        await captureAt('02h5e-class-bindings', '390x844');
        await captureAt('02h5f-class-bindings-tablet', '768x1024');
        await captureAt('02h5g-class-bindings-desktop', '1440x900');
        await tester.tap(
          find.byTooltip('Remove Audit binding candidate from class'),
        );
        await tester.pump(const Duration(milliseconds: 300));
          await tester.tap(
            find.byKey(const ValueKey('confirm-remove-binding')),
          );
        await tester.pump(const Duration(milliseconds: 700));
        expect(
          (await scopeRepo.fetchClassBindingDefinitions(childClassId)).direct,
          isEmpty,
        );
        await tester.tap(find.byTooltip('Undo remove class property'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.classPropertyBindingSnapshot(
            childClassId,
            bindingProperty.uuid,
          ),
          (active: false, pinned: true, showInNodeRows: true),
        );
        await tester.tap(find.byTooltip('Redo remove class property'));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          await auth.syncService!.cache.classPropertyBindingSnapshot(
            childClassId,
            bindingProperty.uuid,
          ),
          isNull,
        );
        await tester.tap(find.byTooltip('More options'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Undo history'));
        await tester.pump(const Duration(milliseconds: 400));
        expect(find.text('Undo set class property'), findsWidgets);
        expect(find.text('Undo remove class property'), findsWidgets);
        await captureAt('02h5o-class-binding-undo-history', '390x844');
        await captureAt('02h5p-class-binding-undo-history-desktop', '1440x900');
        await tester.tapAt(const Offset(5, 5));
        await tester.pump(const Duration(milliseconds: 300));
        await scopeRepo.unsetClassProperty(
          parentClassId,
          inheritedProperty.uuid,
        );
        for (final property in [bindingProperty, inheritedProperty]) {
          await auth.syncService!.emitLocal(
            opType: 'propertySchema.delete',
            payload: OperationPayloads.propertySchemaDelete(
              propertySchemaId: property.uuid,
            ),
            affectedNodeIds: [property.uuid],
          );
        }
        if (env['NOTEES_AUDIT_CLASS_BINDING_UNDO_ONLY'] == '1') {
          expect(
            stepFailed,
            isFalse,
            reason: 'the class binding undo walk must complete',
          );
          return;
        }
        await scopeRepo.setClassExtends(grandchildClassId, [childClassId]);
        final extenderRoots = await scopeRepo.fetchClassExtenders(
          parentClassId,
        );
        expect(extenderRoots.map((row) => row.node.uuid), [childClassId]);
        expect(extenderRoots.single.children.map((row) => row.node.uuid), [
          grandchildClassId,
        ]);
        GoRouter.of(
          shellContext(tester),
        ).pushReplacement('${Routes.editor}/$parentClassId');
        await waitUntil(
          tester,
          () => tester.any(find.text('Extended by')),
          waitingFor: 'the parent class Extended by section',
        );
        await revealBlock(find.text('Extended by'));
        expect(find.text('Audit child'), findsWidgets);
        expect(find.text('Audit grandchild'), findsOneWidget);
        expect(
          find.byKey(ValueKey('extended-by-$childClassId')),
          findsOneWidget,
        );
        expect(
          find.byKey(ValueKey('extended-by-$grandchildClassId')),
          findsOneWidget,
        );
        await captureAt('02h5h-extended-by', '390x844');
        await captureAt('02h5i-extended-by-tablet', '768x1024');
        await captureAt('02h5j-extended-by-desktop', '1440x900');
        await tester.tap(
          find.byKey(ValueKey('extended-by-$grandchildClassId')),
        );
        await tester.pump(const Duration(milliseconds: 900));
        expect(find.text('Audit grandchild'), findsWidgets);
        expect(find.byTooltip('Edit class'), findsOneWidget);
        GoRouter.of(shellContext(tester)).pop();
        await tester.pump(const Duration(milliseconds: 700));

        final templateId = Uuid7.generate();
        final templateChildId = Uuid7.generate();
        await auth.syncService!.emitLocal(
          opType: 'object.create',
          payload: OperationPayloads.objectCreate(
            objectId: templateId,
            contentAst: [
              {'type': 'text', 'text': 'Audit template {{name}}'},
            ],
            classIds: [SystemClassUuids.template],
          ),
          affectedNodeIds: [templateId],
        );
        await auth.syncService!.emitLocal(
          opType: 'object.create',
          payload: OperationPayloads.objectCreate(
            objectId: templateChildId,
            parentId: templateId,
            contentAst: [
              {'type': 'text', 'text': 'Captured {{name}} {{today}}'},
            ],
            classIds: [SystemClassUuids.template],
          ),
          affectedNodeIds: [templateChildId, templateId],
        );
        await revealBlock(find.byType(TemplatesSection).last);
        if (!tester.any(find.text('Bind template'))) {
          await tester.tap(find.byType(TemplatesSection).last);
          await tester.pump(const Duration(milliseconds: 300));
        }
        await tester.tap(find.text('Bind template').last);
        await tester.pump(const Duration(milliseconds: 400));
        await tester.enterText(find.byType(TextField).last, 'Audit template');
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.byKey(ValueKey('template-pick-$templateId')));
        await tester.pump(const Duration(milliseconds: 900));
        expect(
          (await scopeRepo.fetchTemplateBindings(
            parentClassId,
          )).map((binding) => binding.node.uuid),
          [templateId],
        );
        await revealBlock(find.byKey(ValueKey('template-card-$templateId')));
        await captureAt('02h5k-templates', '390x844');
        await captureAt('02h5l-templates-tablet', '768x1024');
        await captureAt('02h5m-templates-desktop', '1440x900');
          final targetChildrenBefore =
              (await auth.syncService!.cache.getChildren(
          readingList.uuid,
        )).map((node) => node.uuid).toSet();
        await revealBlock(find.byKey(ValueKey('apply-template-$templateId')));
        expect(
          tester
              .widget<IconButton>(
                find.byKey(ValueKey('apply-template-$templateId')),
              )
              .onPressed,
          isNotNull,
        );
        await tester.tap(find.byKey(ValueKey('apply-template-$templateId')));
        await waitUntil(
          tester,
          () => tester.any(
            find.descendant(
              of: find.byType(BottomSheet),
              matching: find.byType(TextField),
            ),
          ),
          waitingFor: 'the apply-target node picker',
        );
        await tester.enterText(
          find.descendant(
            of: find.byType(BottomSheet),
            matching: find.byType(TextField),
          ),
          'Reading list',
        );
        await waitUntil(
          tester,
          () => tester.any(
            find.descendant(
              of: find.byType(BottomSheet),
              matching: find.byWidgetPredicate(
                (widget) => widget is Text && widget.data == 'Reading list',
              ),
            ),
          ),
          waitingFor: 'the Reading list apply-target result',
        );
        expect(await scopeRepo.extractTemplateVariables(templateId), [
          'name',
          'today',
        ]);
        final applyTargetResult = find.descendant(
          of: find.byType(BottomSheet),
          matching: find.byWidgetPredicate(
            (widget) => widget is Text && widget.data == 'Reading list',
          ),
        );
        FocusManager.instance.primaryFocus?.unfocus();
        await tester.ensureVisible(applyTargetResult);
        await tester.pump(const Duration(milliseconds: 200));
        await tester.tap(applyTargetResult);
        await tester.pump(const Duration(milliseconds: 300));
        await waitUntil(
          tester,
            () => tester.any(
              find.byKey(const ValueKey('template-variable-name')),
            ),
          waitingFor: 'the template variable sheet',
        );
        await tester.enterText(
          find.byKey(const ValueKey('template-variable-name')),
          'World',
        );
        await captureAt('02h5n-template-variables', '390x844');
        await tester.tap(
          find.byKey(const ValueKey('apply-template-variables')),
        );
        await tester.pump(const Duration(milliseconds: 1500));
        final generatedRows =
              (await scopeRepo.fetchEffectiveProperties(
                readingList.uuid,
              )).where(
              (row) =>
                  row.propertySchemaId == SystemPropertyUuids.generatedFrom &&
                  row.source == 'authored',
            );
        expect(generatedRows, hasLength(1));
        expect(
          (generatedRows.single.value as Map<String, dynamic>)['nodeId'],
          templateId,
        );
          final clonedChildren =
              (await auth.syncService!.cache.getChildren(readingList.uuid))
                  .where((node) => !targetChildrenBefore.contains(node.uuid))
                  .toList();
        expect(clonedChildren, hasLength(1));
        expect(clonedChildren.single.name, contains('Captured World'));
        expect(
          (await scopeRepo.fetchNode(readingList.uuid)).displayName,
          'Reading list',
        );
          await revealBlock(
            find.byKey(ValueKey('unbind-template-$templateId')),
          );
        await tester.tap(find.byKey(ValueKey('unbind-template-$templateId')));
        await tester.pump(const Duration(milliseconds: 700));
        expect(await scopeRepo.fetchTemplateBindings(parentClassId), isEmpty);
        expect(
          await auth.syncService!.cache.getChildren(readingList.uuid),
          hasLength(targetChildrenBefore.length + 1),
        );
        await auth.syncService!.emitLocal(
          opType: 'object.delete',
          payload: OperationPayloads.objectDelete(
            objectId: clonedChildren.single.uuid,
            permanent: true,
          ),
          affectedNodeIds: [clonedChildren.single.uuid],
        );
        await auth.syncService!.emitLocal(
          opType: 'property.unset',
          payload: OperationPayloads.propertyUnset(
            objectId: readingList.uuid,
            propertySchemaId: SystemPropertyUuids.generatedFrom,
          ),
          affectedNodeIds: [readingList.uuid],
        );
        await auth.syncService!.emitLocal(
          opType: 'object.delete',
          payload: OperationPayloads.objectDelete(
            objectId: templateId,
            permanent: true,
          ),
          affectedNodeIds: [templateId, templateChildId],
        );
        for (final classId in [
          grandchildClassId,
          childClassId,
          parentClassId,
        ]) {
          await auth.syncService!.emitLocal(
            opType: 'object.delete',
            payload: OperationPayloads.objectDelete(
              objectId: classId,
              permanent: true,
            ),
            affectedNodeIds: [classId],
          );
        }
        await auth.syncService!.enqueue(
          type: 'remove_class',
          nodeUuid: readingList.uuid,
          classUuid: SystemClassUuids.quote,
        );
        GoRouter.of(shellContext(tester)).pop();
        await tester.pump(const Duration(milliseconds: 900));
        GoRouter.of(shellContext(tester)).pop();
        await tester.pump(const Duration(milliseconds: 900));
        final journalProperties = find.text('Properties').last;
        await revealBlock(journalProperties);
        if (!tester.any(find.text('Add property'))) {
          await tester.tap(journalProperties);
          await tester.pump(const Duration(milliseconds: 300));
        }

        await tester.tap(find.text('Add property').last);
        await tester.pump(const Duration(milliseconds: 300));
        await tester.enterText(find.byType(TextField).last, 'Layout probe');
        await tester.pump(const Duration(milliseconds: 150));
        await tester.tap(find.text('Create property "Layout probe"'));
        await tester.pump(const Duration(milliseconds: 800));
        expect(find.text('Create property'), findsOneWidget);
        expect(find.byKey(const ValueKey('create-property')), findsOneWidget);
        await captureAt('02h4i-property-create-phone', '390x844');
        final cancelCreate = find.text('Cancel');
        await tester.ensureVisible(cancelCreate);
        await tester.pump(const Duration(milliseconds: 200));
        await tester.tap(cancelCreate);
        await tester.pump(const Duration(milliseconds: 300));

        await revealBlock(find.text('Local graph', skipOffstage: false).last);
        await tester.tap(find.text('Local graph').last);
        await tester.pump(const Duration(milliseconds: 500));
          expect(
            find.text('No connected nodes within 2 levels'),
            findsOneWidget,
          );
        await captureAt('02h5-local-graph-empty', '390x844');
        await tester.tap(find.text('Local graph'));
        await tester.pump(const Duration(milliseconds: 300));

        await revealBlock(
          find.text('Table of content', skipOffstage: false).last,
        );
        await tester.tap(
          find.text('Table of content', skipOffstage: false).last,
        );
        await tester.pump(const Duration(milliseconds: 400));
        expect(find.text('Daily outline'), findsWidgets);
        expect(find.text('Capture and review'), findsWidgets);
        await captureAt('02h6-toc', '390x844');
        await tester.tap(find.text('Capture and review').last);
        await tester.pump(const Duration(milliseconds: 500));
        expect(
          tester.getCenter(blockText('Capture and review').first).dy,
          inInclusiveRange(48, 700),
        );
        await tester.ensureVisible(find.text('Table of content'));
        await captureAt('02h7-toc-tablet', '768x1024');
        await captureAt('02h7b-toc-desktop', '1440x900');

        await tester.ensureVisible(find.text('Activity'));
        await tester.tap(find.text('Activity'));
        await tester.pump(const Duration(milliseconds: 400));
        expect(find.text('Created'), findsOneWidget);
        await captureAt('02h8-activity', '390x844');

        await tester.tap(find.text('Activity'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.ensureVisible(find.text('Comments'));
          await tester.drag(
            find.byType(Scrollable).first,
            const Offset(0, -160),
          );
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Comments'));
        await tester.pump(const Duration(milliseconds: 500));
        expect(
          find.text('Can we tighten the morning routine notes?'),
          findsOneWidget,
        );
        expect(
          find.text('Yes — I will group the route and distance together.'),
          findsOneWidget,
        );
        await tester.ensureVisible(find.text('Version history'));
        await captureAt('02i1-comments', '390x844');
        await captureAt('02i2-comments-tablet', '768x1024');
        await captureAt('02i3-comments-desktop', '1440x900');

        await tester.ensureVisible(find.text('Version history'));
        await tester.tap(find.text('Version history'));
        await tester.pump(const Duration(milliseconds: 500));
        expect(find.text('Created'), findsWidgets);
        await tester.ensureVisible(find.text('Created').first);
        await captureAt('02i4-history', '390x844');
        final createdEntry = find.text('Created').first;
        await tester.ensureVisible(createdEntry);
        await tester.tap(createdEntry);
        await tester.pump(const Duration(milliseconds: 400));
        expect(find.text('Restore this version'), findsOneWidget);
        await captureAt('02i5-history-snapshot', '390x844');
        final historyBeforeRestore = (await auth.syncService!.nodeHistory(
          dateToDayUuid(DateTime.now()),
        )).length;
        await tester.ensureVisible(find.text('Restore this version'));
        await tester.tap(find.text('Restore this version'));
        await tester.pump(const Duration(milliseconds: 1000));
        expect(
            (await auth.syncService!.nodeHistory(
              dateToDayUuid(DateTime.now()),
            )),
          hasLength(historyBeforeRestore + 1),
        );
        await waitUntil(
          tester,
          () => tester.any(find.byTooltip('View: outline')),
          waitingFor: 'the editor to reload after restoring a version',
        );
          await tester.drag(
            find.byType(Scrollable).first,
            const Offset(0, 1400),
          );
        await tester.pump(const Duration(milliseconds: 300));
      }
      final dayUuid = dateToDayUuid(DateTime.now());
      final undoAssetId = Uuid7.generate();
      final undoAsset = OperationPayloads.assetAttach(
        objectId: dayUuid,
        assetId: undoAssetId,
        hash: 'a' * 64,
        mimeType: 'text/plain',
        size: 4,
        originalName: 'undo-note.txt',
      );
      await auth.syncService!.emitLocal(
        opType: 'asset.attach',
        payload: undoAsset,
        affectedNodeIds: [dayUuid, undoAssetId],
      );
      await tester.pump(const Duration(milliseconds: 500));
      await tester.tap(find.byTooltip('Undo attach asset'));
      await tester.pump(const Duration(milliseconds: 900));
      expect(
        await auth.syncService!.cache.assetSnapshot(
          dayUuid,
          undoAssetId,
        ),
        isNull,
      );
      await tester.tap(find.byTooltip('Redo attach asset'));
      await tester.pump(const Duration(milliseconds: 900));
      expect(
        (await auth.syncService!.cache.assetSnapshot(
          dayUuid,
          undoAssetId,
        ))!.originalName,
        'undo-note.txt',
      );
      await auth.syncService!.emitLocal(
        opType: 'asset.detach',
        payload: OperationPayloads.assetDetach(
          objectId: dayUuid,
          assetId: undoAssetId,
        ),
        affectedNodeIds: [dayUuid, undoAssetId],
      );
      await tester.pump(const Duration(milliseconds: 500));
      await tester.tap(find.byTooltip('Undo detach asset'));
      await tester.pump(const Duration(milliseconds: 900));
      expect(
        (await auth.syncService!.cache.assetSnapshot(
          dayUuid,
          undoAssetId,
        ))!.originalName,
        'undo-note.txt',
      );
      await tester.tap(find.byTooltip('Redo detach asset'));
      await tester.pump(const Duration(milliseconds: 900));
      expect(
        await auth.syncService!.cache.assetSnapshot(
          dayUuid,
          undoAssetId,
        ),
        isNull,
      );
      await tester.tap(find.byTooltip('More options'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.text('Undo history'));
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.text('Undo attach asset'), findsWidgets);
      expect(find.text('Undo detach asset'), findsWidgets);
      await captureAt('02h6a-asset-undo-history', '390x844');
      await captureAt('02h6b-asset-undo-history-tablet', '768x1024');
      await captureAt('02h6c-asset-undo-history-desktop', '1440x900');
      await tester.tapAt(const Offset(5, 5));
      await tester.pump(const Duration(milliseconds: 300));

      if (env['NOTEES_AUDIT_ASSET_UNDO_ONLY'] == '1') {
        expect(
          stepFailed,
          isFalse,
          reason: 'the asset attach and detach undo walk must complete',
        );
        return;
      }

      final classifiedNode = (await auth.syncService!.cache.getChildren(
        dateToDayUuid(DateTime.now()),
      )).singleWhere((node) => node.name.contains('Classified reading note'));
      final priorClassOrder = classifiedNode.classesUuid;
      final reversedClassOrder = priorClassOrder.reversed.toList();
      await auth.syncService!.reorderClasses(
        objectId: classifiedNode.uuid,
        classIds: reversedClassOrder,
      );
      await tester.pump(const Duration(milliseconds: 500));
      await tester.tap(find.byTooltip('Undo reorder classes'));
      await tester.pump(const Duration(milliseconds: 900));
      expect(
        (await auth.syncService!.cache.getByUuid(
          classifiedNode.uuid,
        ))!.classesUuid,
        priorClassOrder,
      );
      await tester.tap(find.byTooltip('Redo reorder classes'));
      await tester.pump(const Duration(milliseconds: 900));
      expect(
        (await auth.syncService!.cache.getByUuid(
          classifiedNode.uuid,
        ))!.classesUuid,
        reversedClassOrder,
      );

      if (env['NOTEES_AUDIT_CLASS_UNDO_ONLY'] == '1') {
        expect(
          stepFailed,
          isFalse,
          reason: 'the class ordering and inheritance undo walk must complete',
        );
        return;
      }

      if (!serverMode && env['NOTEES_AUDIT_DRAG_ONLY'] != '1') {
        await tester.tap(find.byTooltip('View: outline'));
        await tester.pump(const Duration(milliseconds: 400));
        await tester.tap(find.text('Prose'));
        await tester.pump(const Duration(milliseconds: 400));
        expect(find.byTooltip('View: prose'), findsOneWidget);
        await captureAt('02p-editor-prose', '390x844');
        await tester.tap(find.byTooltip('View: prose'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Condensed'));
        await tester.pump(const Duration(milliseconds: 400));
        expect(find.byTooltip('View: condensed'), findsOneWidget);
        await captureAt('02q-editor-condensed', '390x844');
        final stretchMark = find.byTooltip('Stretch block').first;
        await Scrollable.ensureVisible(
          tester.element(stretchMark),
          alignment: 0.5,
        );
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(stretchMark);
        await tester.pump(const Duration(milliseconds: 300));
        await captureAt('02r-editor-stretched', '390x844');
        await tester.tap(find.byTooltip('View: condensed'));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text('Outline'));
        await tester.pump(const Duration(milliseconds: 400));
      }
      if (!serverMode) {
        await tester.ensureVisible(blockText('Morning walk').first);
        await tester.longPress(blockText('Morning walk').first);
        await tester.pump(const Duration(milliseconds: 500));
        await tester.ensureVisible(blockText('Ideas:').first);
        await tester.tapAt(tester.getCenter(blockText('Ideas:').first));
        await tester.pump(const Duration(milliseconds: 300));
        expect(find.text('2 selected'), findsOneWidget);
        await captureAt('02c-editor-selection', '390x844');
        await captureAt('02c-editor-selection-tablet', '768x1024');
        await captureAt('02c-editor-selection-desktop', '1440x900');
        if (tester.any(find.byTooltip('Clear selection'))) {
          await tester.tap(find.byTooltip('Clear selection'));
          await tester.pump(const Duration(milliseconds: 300));
        }

        await tester.ensureVisible(blockText('Morning walk').first);
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tapAt(
          tester.getCenter(blockText('Morning walk').first),
        );
        await tester.pump(const Duration(milliseconds: 500));
        await captureAt('02b-editor-focused', '390x844');
      }
      await captureAt('02d-editor-tablet', '768x1024');
      await captureAt('02e-editor-desktop', '1440x900');

      final previousTheme = ctx.read<ThemeProvider>().themeMode;
      await ctx.read<ThemeProvider>().setThemeMode(AppThemeMode.light);
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump(const Duration(milliseconds: 500));
      await waitUntil(
        tester,
        () => tester.any(find.byType(EditorInlineToolbar)),
        waitingFor: 'the focused inline editor toolbar',
      );
      final lightScheme = Theme.of(
        tester.element(find.byType(EditorInlineToolbar)),
      ).colorScheme;
      expect(lightScheme.brightness, Brightness.light);
      await captureAt('02f-editor-light', '390x844');
      await ctx.read<ThemeProvider>().setThemeMode(previousTheme);
      tester.binding.platformDispatcher.textScaleFactorTestValue = 2.0;
      await tester.pump(const Duration(milliseconds: 500));
      await captureAt('02g-editor-text200', '390x844');
      tester.binding.platformDispatcher.textScaleFactorTestValue = 1.0;
      await tester.pump(const Duration(milliseconds: 300));

      if (!serverMode) {
        await tester.ensureVisible(blockText('Ideas:').first);
        await tester.longPress(blockText('Ideas:').first);
        await tester.pump(const Duration(milliseconds: 300));
        await tester.ensureVisible(
          blockText('Call Sam about the Atlas backup schedule').first,
        );
        await tester.tapAt(
          tester.getCenter(
            blockText('Call Sam about the Atlas backup schedule').first,
          ),
        );
        await tester.pump(const Duration(milliseconds: 300));
        expect(find.text('2 selected'), findsOneWidget);
        final handles = find.byWidgetPredicate(
          (widget) =>
              widget is Semantics &&
              widget.properties.label == 'Drag 2 selected blocks',
        );
        expect(handles, findsNWidgets(2));
        await tester.ensureVisible(handles.first);
        await tester.pump(const Duration(milliseconds: 300));
        await tester.ensureVisible(blockText('Morning walk').first);
        await tester.pump(const Duration(milliseconds: 300));
        final dragStart = tester.getCenter(handles.first);
        final dragEnd =
            tester.getTopLeft(blockText('Morning walk').first) +
            const Offset(0, 2);
        final gesture = await tester.startGesture(dragStart);
        await tester.pump(const Duration(milliseconds: 350));
        await tester.pump();
        await gesture.moveTo(dragEnd);
        await tester.pump(const Duration(milliseconds: 300));
        await captureAt('02h-editor-multiselect-drag', '390x844');
        expect(
          find.text('2 blocks', skipOffstage: false),
          findsOneWidget,
        );
        await gesture.up();
        await tester.pump(const Duration(milliseconds: 1400));
        await captureAt('02h-editor-reordered', '390x844');
        await tester.tap(find.byTooltip('Clear selection'));
        await tester.pump(const Duration(milliseconds: 300));
        await captureAt('02h-editor-reordered-tablet', '768x1024');
        await captureAt('02h-editor-reordered-desktop', '1440x900');

        final classifiedBlock = blockText('Classified reading note');
        expect(classifiedBlock, findsOneWidget);
        await tester.ensureVisible(classifiedBlock);
        await tester.pump(const Duration(milliseconds: 300));
        final classOverflow = find.widgetWithText(ActionChip, '+2');
        expect(classOverflow, findsOneWidget);
        await tester.ensureVisible(classOverflow);
        await tester.tap(classOverflow);
        await tester.pump(const Duration(milliseconds: 500));
        expect(find.text('All classes'), findsOneWidget);
        await captureAt('02h1-class-overflow', '390x844');
        await captureAt('02h2-class-overflow-tablet', '768x1024');
        await tester.tapAt(const Offset(5, 5));
        await tester.pump(const Duration(milliseconds: 400));

        await revealBlock(
          blockText('Call Sam about the Atlas backup schedule'),
        );
          await tester.tap(
            blockText('Call Sam about the Atlas backup schedule'),
          );
        await tester.pump(const Duration(milliseconds: 300));
        messenger.setMockMethodCallHandler(SystemChannels.platform, (
          call,
        ) async {
          if (call.method == 'Clipboard.getData') {
            return <String, dynamic>{'text': '\r\nsecond line'};
          }
          return null;
        });
        await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
        await tester.sendKeyEvent(LogicalKeyboardKey.keyV);
        await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
        messenger.setMockMethodCallHandler(SystemChannels.platform, null);
        await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 300)),
        );
        await tester.pump(const Duration(milliseconds: 700));
        expect(find.text('second line'), findsOneWidget);
        await captureAt('02h3-multiline-paste', '390x844');
        await revealBlock(find.text('second line'));
        await tester.tap(find.text('second line'));
        await tester.pump(const Duration(milliseconds: 300));
        final pastedField = tester.widget<TextField>(find.byType(TextField));
        pastedField.controller!.selection = const TextSelection.collapsed(
          offset: 0,
        );
        await tester.sendKeyEvent(LogicalKeyboardKey.backspace);
        await tester.pump(const Duration(milliseconds: 1200));
        expect(blockText('second line'), findsNothing);
        final morningAfterJoin = find
            .byWidgetPredicate(
              (widget) =>
                  widget is RichText &&
                  widget.text.toPlainText().startsWith('Morning walk'),
            )
            .first;
        await revealBlock(morningAfterJoin);
        await tester.tap(morningAfterJoin);
        await tester.pump(const Duration(milliseconds: 300));
        expect(
          tester.widget<TextField>(find.byType(TextField)).controller?.text,
          contains('Morning walk'),
        );
        await tester.enterText(
          find.byType(TextField).first,
          '**Morning walk:** saved on exit',
        );
        await tester.tap(find.byType(BackButton));
        await waitUntil(
          tester,
          () => !tester.any(find.byType(BackButton)),
          waitingFor: 'the editor to close after saving',
        );
        await ensureNav(tester);
        final afterBack = await auth.syncService!.cache.getChildren(
          dateToDayUuid(DateTime.now()),
        );
        debugPrint(
          'EDITOR-AFTER-BACK: ${afterBack.map((node) => node.name).join(' | ')}',
        );
        final joined = afterBack.where(
          (node) => node.name.contains('second line'),
        );
        expect(joined, hasLength(1));
        expect(joined.single.name, contains('Call Sam'));
        expect(
          afterBack.where(
            (node) => node.name == '[{"type":"text","text":"second line"}]',
          ),
          isEmpty,
        );
        final ideasIndex = afterBack.indexWhere(
          (node) => node.name.contains('Ideas:'),
        );
        final callIndex = afterBack.indexWhere(
          (node) => node.name.contains('Call Sam'),
        );
        final morningIndex = afterBack.indexWhere(
          (node) => node.name.contains('Morning walk'),
        );
        expect(ideasIndex, greaterThanOrEqualTo(0));
        expect(callIndex, greaterThan(ideasIndex));
        expect(morningIndex, greaterThan(callIndex));
        await openToday();
        final saved = blockText('saved on exit');
        await waitUntil(
          tester,
          () => saved.evaluate().isNotEmpty,
          waitingFor: 'the edit saved during immediate back navigation',
        );
        final ideas = blockText('Ideas:');
        expect(
          tester.getTopLeft(ideas).dy,
          lessThan(tester.getTopLeft(saved).dy),
          reason: 'the drag reorder must survive save and reopen',
        );
      }
      try {
        GoRouter.of(shellContext(tester)).go(Routes.dashboard);
        await tester.pump(const Duration(milliseconds: 600));
        await ensureNav(tester);
      } catch (e) {
        debugPrint('⚠️ editor step cleanup skipped: $e');
      }
      if (!serverMode) {
        final readingListLink = find.text('Reading list');
        expect(readingListLink, findsWidgets);
        final openNodes = ctx.read<OpenNodesProvider>();
        final readingListAlreadyShelved = openNodes.entries.any(
          (entry) => entry.title == 'Reading list',
        );
        final expectedShelveCount =
            openNodes.entries.length + (readingListAlreadyShelved ? 0 : 1);
        await revealBlock(readingListLink.first);
        await tester.tap(readingListLink.first);
        await tester.pump(const Duration(milliseconds: 900));
        await waitUntil(
          tester,
            () => tester.any(
              find.textContaining('Shelve · $expectedShelveCount'),
            ),
          waitingFor: 'Reading list to join the existing shelve entries',
        );
        await waitUntil(
          tester,
          () => tester.any(find.text('Deep Work — notes')),
          waitingFor: 'the live query result',
        );
        expect(find.text('Default'), findsOneWidget);
        final editQuery = find.byTooltip('Edit query');
        await tester.ensureVisible(editQuery);
        await tester.tap(editQuery);
        await tester.pump(const Duration(milliseconds: 500));
        expect(find.text('Query builder'), findsOneWidget);
        await tester.tap(find.text('ANY'));
        await tester.pump(const Duration(milliseconds: 700));
        await captureAt('02i3-query-preview', '390x844');
        await captureAt('02i4-query-preview-tablet', '768x1024');
        await tester.tap(find.text('Revert'));
        await tester.pump(const Duration(milliseconds: 500));
        await tester.tapAt(const Offset(5, 5));
        await tester.pump(const Duration(milliseconds: 400));
        await pause('02i2-local-graph-mount-resize', size: '390x844');
        await tester.pump(const Duration(milliseconds: 600));
        await revealBlock(find.text('Local graph', skipOffstage: false));
        await tester.tap(find.text('Local graph'));
        await tester.pump(const Duration(milliseconds: 700));
        expect(find.text('2 nodes · 1 edges'), findsOneWidget);
        expect(find.byType(GraphCanvas), findsOneWidget);
        await captureAt('02i2a-local-graph', '390x844');
        await captureAt('02i2b-local-graph-tablet', '768x1024');
        await captureAt('02i2c-local-graph-desktop', '1440x900');
        await revealBlock(find.text('Local graph', skipOffstage: false));
        await tester.tap(find.text('Local graph'));
        await tester.pump(const Duration(milliseconds: 300));
        await captureAt('02i-shelve', '390x844');
        await captureAt('02j-shelve-tablet', '768x1024');
        expect(find.text('Reading list'), findsWidgets);
        await captureAt('02k-shelve-close', '390x844');
        final closeAll = find.byWidgetPredicate(
          (widget) =>
              widget is Semantics &&
              widget.properties.label == 'Close all nodes',
        );
        final closeAllButton = find.descendant(
          of: closeAll,
          matching: find.byType(IconButton),
        );
        await tester.ensureVisible(closeAllButton);
        await tester.tap(closeAllButton);
        await tester.pump(const Duration(milliseconds: 400));
        await ensureNav(tester);
        expect(find.textContaining('Shelve ·'), findsNothing);
      }
    });
    }

    if (env['NOTEES_AUDIT_TABLE_ONLY'] != '1') {
      await step('template creation and slash', () async {
      if (serverMode) return;
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      Future<void> captureTemplate(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 600));
        await pause(name, size: size);
        await capture(name);
      }

      final templateId = Uuid7.generate();
      final templateChildId = Uuid7.generate();
      await auth.syncService!.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: templateId,
          contentAst: [
            {'type': 'text', 'text': 'Create {{name}}'},
          ],
          classIds: [SystemClassUuids.template],
        ),
        affectedNodeIds: [templateId],
      );
      await auth.syncService!.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: templateChildId,
          parentId: templateId,
          contentAst: [
            {'type': 'text', 'text': '{{name}} body'},
          ],
          classIds: [SystemClassUuids.template],
        ),
        affectedNodeIds: [templateChildId, templateId],
      );

      GoRouter.of(shellContext(tester)).go(Routes.library);
      await waitUntil(tester, () => tester.any(find.text('All pages')));
      await tester.tap(find.byTooltip('New page'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byKey(const ValueKey('new-page-from-template')));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.enterText(find.byType(TextField).last, 'Create');
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byKey(ValueKey('template-pick-$templateId')));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.enterText(
        find.byKey(const ValueKey('template-variable-name')),
        'Library',
      );
      await captureTemplate('02t1-template-create-variables', '390x844');
        await tester.tap(
          find.byKey(const ValueKey('apply-template-variables')),
        );
      await tester.pump(const Duration(milliseconds: 1500));
      final createdPages = (await repo.searchNodes('Create Library'))
          .where(
            (node) =>
                  node.parentUuid == null &&
                  node.name.contains('Create Library'),
          )
          .toList();
      expect(createdPages, hasLength(1));
      final libraryPage = createdPages.single;
      expect(libraryPage.name, contains('Create Library'));
      expect(
        (await repo.fetchEffectiveProperties(libraryPage.uuid)).any(
          (row) =>
              row.propertySchemaId == SystemPropertyUuids.generatedFrom &&
              row.source == 'authored' &&
              (row.value as Map)['nodeId'] == templateId,
        ),
        isTrue,
      );
      expect(
        (await auth.syncService!.cache.getChildren(
          libraryPage.uuid,
        )).map((node) => node.name),
        [contains('Library body')],
      );
      await waitUntil(
        tester,
        () => tester.any(find.text('Create Library')),
        waitingFor: 'the instantiated page to finish rendering',
      );
      await captureTemplate('02t2-template-created', '390x844');
      await captureTemplate('02t2-template-created-tablet', '768x1024');
      await captureTemplate('02t2-template-created-desktop', '1440x900');

      final readingList = (await repo.searchNodes(
        'Reading list',
      )).singleWhere((node) => node.displayName == 'Reading list');
      final originalChildren = {
        for (final child in await auth.syncService!.cache.getChildren(
          readingList.uuid,
        ))
          child.uuid: child.name,
      };
      GoRouter.of(
        shellContext(tester),
      ).go('${Routes.editor}/${readingList.uuid}');
      await waitUntil(
        tester,
        () => tester
            .widgetList<NodeEditorScreen>(find.byType(NodeEditorScreen))
            .any((screen) => screen.nodeUuid == readingList.uuid),
        waitingFor: 'the Reading list editor route',
      );
      final block = find.descendant(
        of: find.byType(BlockTreeEditor).last,
        matching: find.byWidgetPredicate(
          (widget) =>
                widget is RichText &&
                widget.text.toPlainText().trim().isNotEmpty,
        ),
      );
      await tester.ensureVisible(block.first);
      await tester.tap(block.first);
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byTooltip('More commands'));
      await tester.pump(const Duration(milliseconds: 400));
      await pause('02t2-slash-palette', size: '390x844');
      await capture('02t2-slash-palette');
      await tester.scrollUntilVisible(
        find.text('Template'),
        300,
        scrollable: find.descendant(
          of: find.byType(DraggableScrollableSheet),
          matching: find.byType(Scrollable),
        ),
      );
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pump(const Duration(milliseconds: 200));
      await tester.tap(find.text('Template'));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.enterText(find.byType(TextField).last, 'Create');
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byKey(ValueKey('template-pick-$templateId')));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.enterText(
        find.byKey(const ValueKey('template-variable-name')),
        'Slash',
      );
        await tester.tap(
          find.byKey(const ValueKey('apply-template-variables')),
        );
      await tester.pump(const Duration(milliseconds: 1500));
      final slashPages = (await repo.searchNodes('Create Slash'))
          .where(
            (node) =>
                node.parentUuid == null && node.name.contains('Create Slash'),
          )
          .toList();
      expect(slashPages, hasLength(1));
      final slashPage = slashPages.single;
      final linkedChildren = await auth.syncService!.cache.getChildren(
        readingList.uuid,
      );
      final changedChild = linkedChildren.singleWhere(
        (node) => node.name.contains(slashPage.uuid),
      );
      expect(changedChild.name, contains('Create Slash'));
      await captureTemplate('02t3-template-slash', '390x844');
      await auth.syncService!.emitLocal(
        opType: 'object.update',
        payload: OperationPayloads.objectUpdate(
          objectId: changedChild.uuid,
          contentAst:
              (jsonDecode(originalChildren[changedChild.uuid]!)
                      as List<dynamic>)
                  .cast<Map<String, dynamic>>(),
        ),
        affectedNodeIds: [changedChild.uuid],
      );
      for (final pageId in [libraryPage.uuid, slashPage.uuid, templateId]) {
        await auth.syncService!.emitLocal(
          opType: 'object.delete',
          payload: OperationPayloads.objectDelete(
            objectId: pageId,
            permanent: true,
          ),
          affectedNodeIds: [pageId],
        );
      }
      GoRouter.of(shellContext(tester)).go(Routes.dashboard);
      await tester.pump(const Duration(milliseconds: 500));
      await ensureNav(tester);
    });
    }

    await step('native table grid', () async {
      if (serverMode) return;
      final repo = NodeRepository(
        dio: auth.dio!,
        syncService: auth.syncService,
      );
      Future<void> captureTable(String name, String size) async {
        await pause('$name-resize', size: size);
        await tester.pump(const Duration(milliseconds: 600));
        await pause(name, size: size);
        await capture(name);
      }

      Future<void> revealTableTarget(Finder finder) async {
        await Scrollable.ensureVisible(tester.element(finder), alignment: 0.35);
        await tester.pump(const Duration(milliseconds: 300));
      }

      final readingList = (await repo.searchNodes(
        'Reading list',
      )).singleWhere((node) => node.displayName == 'Reading list');
      GoRouter.of(
        shellContext(tester),
      ).go('${Routes.editor}/${readingList.uuid}');
      await waitUntil(
        tester,
        () => tester
            .widgetList<NodeEditorScreen>(find.byType(NodeEditorScreen))
            .any((screen) => screen.nodeUuid == readingList.uuid),
        waitingFor: 'the table host editor route',
      );
      final block = find.descendant(
        of: find.byType(BlockTreeEditor).last,
        matching: find.byWidgetPredicate(
          (widget) =>
              widget is RichText &&
              widget.text.toPlainText().contains('Sourdough notes'),
        ),
      );
      await Scrollable.ensureVisible(
        tester.element(block.first),
        alignment: 0.35,
      );
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(block.first);
      await tester.pump(const Duration(milliseconds: 300));
      final hostTree = tester.widget<BlockTreeEditor>(
        find.byType(BlockTreeEditor).last,
      );
      expect(hostTree.focusedNode, isNotNull);
      final hostBlock = hostTree.focusedNode!;
      await tester.tap(find.byTooltip('More commands'));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.scrollUntilVisible(
        find.text('Table'),
        300,
        scrollable: find.descendant(
          of: find.byType(DraggableScrollableSheet),
          matching: find.byType(Scrollable),
        ),
      );
      await tester.tap(find.text('Table'));
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.byKey(const ValueKey('table-column-count')), findsOneWidget);
      await captureTable('02u1-table-create', '390x844');
      await tester.tap(find.byKey(const ValueKey('create-table')));
      await tester.pump(const Duration(milliseconds: 1500));
      final createdChildren = await auth.syncService!.cache.getChildren(
        hostBlock.node.uuid,
      );
      debugPrint(
        'TABLE-AFTER-CREATE: ${createdChildren.map((node) => '${node.uuid}:${node.classesUuid}:${node.name}').toList()}',
      );
      debugPrint(
        'TABLE-MESSAGES: ${tester.widgetList<SnackBar>(find.byType(SnackBar)).map((bar) => bar.content).toList()}',
      );
      expect(find.byType(TableGridEditor, skipOffstage: false), findsOneWidget);

      final createdContainer = createdChildren.singleWhere(
        (node) => node.classesUuid.contains(SystemClassUuids.table),
      );
      final createdRows = await auth.syncService!.cache.getChildren(
        createdContainer.uuid,
      );
      expect(createdRows, hasLength(1));
      final createdCells = await auth.syncService!.cache.getChildren(
        createdRows.single.uuid,
      );
      expect(createdCells, hasLength(3));
      await captureTable('02u1b-table-created', '390x844');
      await pause('02u1c-table-edit-desktop', size: '1440x900');
      await tester.pump(const Duration(milliseconds: 600));

      Future<void> editCell(int column, String value) async {
        final target = find.byKey(
          TableGridEditor.cellKey(createdCells[column - 1].uuid),
          skipOffstage: false,
        );
        await revealTableTarget(target);
        debugPrint(
          'TABLE-TARGET-$column: cell=${tester.getRect(target)} grid=${tester.getRect(find.byType(TableGridEditor, skipOffstage: false))}',
        );
        final existingField = find.descendant(
          of: target,
          matching: find.byType(TextField),
          skipOffstage: false,
        );
        if (tester.any(existingField)) {
          await tester.tap(existingField);
        } else {
          final gesture = find.descendant(
            of: target,
            matching: find.byType(GestureDetector),
            skipOffstage: false,
          );
          expect(gesture, findsOneWidget);
          await tester.tap(gesture);
        }
        await tester.pump(const Duration(milliseconds: 300));
        final field = find.descendant(
          of: find.byType(TableGridEditor),
          matching: find.byType(TextField),
        );
        expect(field, findsOneWidget);
        await tester.enterText(field, value);
      }

      await editCell(1, 'Name');
      await editCell(2, 'Alpha');
      await editCell(3, 'Beta');
      await tester.pump(const Duration(milliseconds: 1200));
      final addRow = find.text('+ Row', skipOffstage: false);
      await revealTableTarget(addRow);
      await tester.tap(addRow);
      await tester.pump(const Duration(milliseconds: 1500));
      final addColumn = find.text('+ Column', skipOffstage: false);
      await revealTableTarget(addColumn);
      await tester.tap(addColumn);
      await tester.pump(const Duration(milliseconds: 1500));

      final containers = (await auth.syncService!.cache.getChildren(
        hostBlock.node.uuid,
      )).where((node) => node.classesUuid.contains(SystemClassUuids.table));
      expect(containers, hasLength(1));
      final container = containers.single;
      var rows = await auth.syncService!.cache.getChildren(container.uuid);
      expect(rows, hasLength(2));
      for (final row in rows) {
        expect(
          await auth.syncService!.cache.getChildren(row.uuid),
          hasLength(4),
        );
      }
      final firstCells = await auth.syncService!.cache.getChildren(
        rows.first.uuid,
      );
      expect(firstCells[0].name, contains('Name'));
      expect(firstCells[1].name, contains('Alpha'));
      expect(firstCells[2].name, contains('Beta'));
      expect(firstCells.any((cell) => cell.name.contains('| Header')), isFalse);
      await captureTable('02u2-table-grid', '390x844');
      await captureTable('02u2-table-grid-tablet', '768x1024');
      await captureTable('02u2-table-grid-desktop', '1440x900');

      final deleteColumn = find.text('− Column', skipOffstage: false);
      await revealTableTarget(deleteColumn);
      await tester.tap(deleteColumn);
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byTooltip('Confirm delete column'));
      await tester.pump(const Duration(milliseconds: 1500));
      final deleteRow = find.text('− Row', skipOffstage: false);
      await revealTableTarget(deleteRow);
      await tester.tap(deleteRow);
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byTooltip('Confirm delete row'));
      await tester.pump(const Duration(milliseconds: 1500));
      rows = await auth.syncService!.cache.getChildren(container.uuid);
      expect(rows, hasLength(1));
      expect(
        await auth.syncService!.cache.getChildren(rows.single.uuid),
        hasLength(3),
      );
      await captureTable('02u3-table-structure', '390x844');

      await auth.syncService!.emitLocal(
        opType: 'object.delete',
        payload: OperationPayloads.objectDelete(
          objectId: container.uuid,
          permanent: true,
        ),
        affectedNodeIds: [container.uuid, hostBlock.node.uuid],
      );
      GoRouter.of(shellContext(tester)).go(Routes.dashboard);
      await tester.pump(const Duration(milliseconds: 500));
      await ensureNav(tester);
    });

    if (env['NOTEES_AUDIT_EDITOR_ONLY'] == '1') {
      expect(
        stepFailed,
        isFalse,
        reason: 'the editor walk must complete every step',
      );
      return;
    }

    await step('tasks', () async {
      await ensureNav(tester);
      await tester.tap(find.text('Tasks'));
      await waitUntil(tester, () => tester.any(find.byTooltip('Create task')));
      // The local store answers fast but the first frame can still be the
      // skeleton pass — settle past it so the capture is content, not
      // shimmer placeholders.
      await waitUntil(
        tester,
        () => !tester.any(find.byType(TaskListSkeleton)),
        maxSteps: 40,
        waitingFor: 'tasks content past the skeleton',
      );
      await tester.pump(const Duration(milliseconds: 300));
      await pause('03-tasks', size: '390x844');
      await capture('03-tasks');
      await tester.ensureVisible(find.byTooltip('Create task'));
      await tester.tap(find.byTooltip('Create task'));
      await waitUntil(tester, () => tester.any(find.text('New task')));
      await pause('04-task-create-sheet', size: '390x844');
      await capture('04-task-create-sheet');
      await tester.tap(find.text('Cancel'));
      await tester.pump(const Duration(milliseconds: 400));
    });

    await step('journal + calendar', () async {
      await ensureNav(tester);
      await tester.tap(find.text('Journal'));
      await waitUntil(tester, () => tester.any(find.text('Recent entries')));
      await pause('05-journal', size: '390x844');
      await capture('05-journal');
      if (tester.any(find.byTooltip('Jump to date'))) {
        await tester.tap(find.byTooltip('Jump to date'));
        await waitUntil(tester, () => tester.any(find.text('Jump to journal')));
        await pause('06-journal-calendar', size: '390x844');
        await capture('06-journal-calendar');
        await tester.tap(find.byTooltip('Close'));
        await pump(tester);
      }
    });

    await step('library', () async {
      await ensureNav(tester);
      await tester.tap(find.text('Library'));
      await waitUntil(tester, () => tester.any(find.text('All pages')));
      await pump(tester);
      await pause('07-library', size: '390x844');
      await capture('07-library');
      if (tester.any(find.text('All classes'))) {
        await tester.tap(find.text('All classes'));
        await tester.pump(const Duration(milliseconds: 500));
        await pause('08-library-classes', size: '390x844');
        await capture('08-library-classes');
        await popTop(tester);
      }
    });

    await step('command palette', () async {
      await ensureNav(tester);
      // Search lives in the More sheet on the phone bar (the bar's 5th
      // slot is the labeled More destination).
      await tester.tap(find.text('More'));
      await tester.pump(const Duration(milliseconds: 500));
      await tester.tap(find.text('Search'));
      await waitUntil(tester, () => tester.any(find.text('Go to inbox')));
      await pause('09-command-palette', size: '390x844');
      await capture('09-command-palette');
      await tester.enterText(find.byType(TextField).first, 'notas');
      await tester.pump(const Duration(milliseconds: 800));
      await pause('10-command-palette-query', size: '390x844');
      await capture('10-command-palette-query');
      await popTop(tester);
    });

    await step('cards', () async {
      GoRouter.of(shellContext(tester)).push(Routes.cards);
      await waitUntil(
        tester,
        () => tester.any(find.byType(CardsScreen)),
        waitingFor: 'the Cards route',
      );
      await tester.pump(const Duration(milliseconds: 800));
      await pause('12-cards', size: '390x844');
      await capture('12-cards');
      await popTop(tester);
    });

    await step('graph', () async {
      GoRouter.of(shellContext(tester)).push(Routes.graph);
      await waitUntil(
        tester,
        () => tester.any(find.byType(GraphScreen)),
        waitingFor: 'the Graph route',
      );
      await tester.pump(const Duration(milliseconds: 1500));
      await pause('13-graph', size: '390x844');
      await capture('13-graph');
      await popTop(tester);
    });

    await step('notifications', () async {
      GoRouter.of(shellContext(tester)).push(Routes.notifications);
      await tester.pump(const Duration(milliseconds: 700));
      await pause('14-notifications', size: '390x844');
      await capture('14-notifications');
      await popTop(tester);
    });

    await step('trash and archived', () async {
      GoRouter.of(shellContext(tester)).push(Routes.trash);
      await tester.pump(const Duration(milliseconds: 700));
      await pause('15-trash', size: '390x844');
      await capture('15-trash');
      await popTop(tester);
      GoRouter.of(shellContext(tester)).push(Routes.archived);
      await tester.pump(const Duration(milliseconds: 700));
      await pause('16-archived', size: '390x844');
      await capture('16-archived');
      await popTop(tester);
    });

    await step('quick capture sheet', () async {
      // Pushed routes cover the shell's Capture FAB — reset to the
      // dashboard first so the FAB is actually reachable.
      GoRouter.of(shellContext(tester)).go(Routes.dashboard);
      await tester.pump(const Duration(milliseconds: 600));
      await ensureNav(tester);
      await tester.tap(find.text('Home'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(find.byTooltip('Capture'));
      await pump(tester);
      await pause('17-quick-capture', size: '390x844');
      await capture('17-quick-capture');
      await popTop(tester);
    });

    await step('sealed public share sheet', () async {
      GoRouter.of(shellContext(tester)).go(Routes.dashboard);
      await tester.pump(const Duration(milliseconds: 400));
      await ensureNav(tester);
      final shareDio = Dio(
        BaseOptions(baseUrl: 'https://notees.example.com/api'),
      );
      shareDio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            handler.resolve(
              Response(
                requestOptions: options,
                data: {
                  'shares': [
                    {
                      'id': 'share-1',
                      'nodeId': SystemPageUuids.inbox,
                      'workspaceId': 'workspace-1',
                      'createdAt': 1000,
                      'expiresAt': null,
                      'revokedAt': null,
                      'hasArtifact': true,
                      'sealedAt': 900,
                      'mode': 'snapshot',
                    },
                  ],
                },
              ),
            );
          },
        ),
      );
      final shareAuth = _AuditShareAuthProvider(
        preferences: prefs,
        dioOverride: shareDio,
        syncOverride: auth.syncService!,
      );
      unawaited(
        showModalBottomSheet<void>(
          context: shellContext(tester),
          isScrollControlled: true,
          builder: (_) => ChangeNotifierProvider<AuthProvider>.value(
            value: shareAuth,
            child: const SharesBottomSheet(nodeUuid: SystemPageUuids.inbox),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 800));
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 100)),
      );
      await tester.pump();
      expect(find.text('Share public snapshot'), findsOneWidget);
      expect(
        find.text('Sealed snapshot · full URL available only when minted'),
        findsOneWidget,
      );
      await pause('25-public-share', size: '390x844');
      await capture('25-public-share');
      await tester.tap(find.byTooltip('Close'));
      await tester.pump(const Duration(milliseconds: 400));
    });

    await step('settings + sync section', () async {
      GoRouter.of(shellContext(tester)).push(Routes.settings);
      await waitUntil(tester, () => tester.any(find.text('Appearance')));
      await pause('18-settings-top', size: '390x844');
      await capture('18-settings-top');
      if (tester.any(find.text('Upload workspace snapshot'))) {
        await tester.scrollUntilVisible(
          find.text('Upload workspace snapshot'),
          250,
          scrollable: find.byType(Scrollable).first,
        );
        await pump(tester);
        await pause('19-settings-sync', size: '390x844');
        await capture('19-settings-sync');
      }

      // Dead-letter sheet with representative rows (pure presentation —
      // callbacks are no-ops; nothing drains or uploads).
      final failed = PendingAssetRow(
        id: 'audit-failed-1',
        localPath: '/tmp/audit-recording.m4a',
        mime: 'audio/mp4',
        originalName: 'Recording — team sync.m4a',
        sizeBytes: 812334,
        state: 'failed',
        retryCount: 6,
        lastError: 'Attach failed: target node not found (404)',
        createdAt: DateTime.now().millisecondsSinceEpoch,
      );
      // Fire-and-forget: showModalBottomSheet's future only completes at
      // dismissal — awaiting it here deadlocks the walk before the capture.
      unawaited(
        showModalBottomSheet<void>(
          context: shellContext(tester),
          showDragHandle: true,
          builder: (_) => PendingUploadsSheet(
            pendingCount: 2,
            failed: [failed],
            onRetry: (_) async {},
            onDiscard: (_) async {},
          ),
        ),
      );
      // Let the sheet's entrance animation run to completion before the
      // external capture reads the frame.
      await tester.pump(const Duration(milliseconds: 800));
      debugPrint(
        'pending-uploads sheet in tree: '
        '${tester.any(find.text('Pending uploads'))}',
      );
      await pause('20-pending-uploads-sheet', size: '390x844');
      await capture('20-pending-uploads-sheet');
      await popTop(tester);

      if (tester.any(find.text('Rebuild local data'))) {
        await tester.tap(find.text('Rebuild local data'));
        await pump(tester);
        await pause('21-rebuild-confirm', size: '390x844');
        await capture('21-rebuild-confirm');
        await tester.tap(find.text('Cancel'));
        await pump(tester);
      }
      await popTop(tester);
    });

    await step('sync surfaces', () async {
      final status = tester
          .element(find.byType(MaterialApp))
          .read<SyncStatusProvider>();
      status.syncStarted();
      status.syncProgress(fraction: 0.42, applied: 42, total: 180);
      await pump(tester, const Duration(milliseconds: 600));
      await pause('22-sync-progress-bar', size: '390x844');
      await capture('22-sync-progress-bar');

      // The web-parity detail sheet, opened from the bar.
      // Fire-and-forget (the future completes only at dismissal — awaiting
      // it would deadlock the walk before the capture); the sheet is closed
      // by the tapAt on the barrier below.
      unawaited(SyncStatusSheet.show(shellContext(tester)));
      await tester.pump(const Duration(milliseconds: 800));
      debugPrint(
        'sync sheet in tree: '
        '${tester.any(find.text('Rebuild and checkpoint controls live in Settings → Sync'))}',
      );
      await pause('23-sync-sheet', size: '390x844');
      await capture('23-sync-sheet');
      await tester.tapAt(const Offset(20, 20));
      await tester.pumpAndSettle();
      status.syncCompleted();
      await pump(tester);

      status.syncFailed(
        'DioException [bad response]: null 502 Bad Gateway … long raw dump',
      );
      await pump(tester, const Duration(milliseconds: 400));
      await pause('24-sync-error-banner', size: '390x844');
      await capture('24-sync-error-banner');
      status.dismissError();
      status.syncCompleted();
      await pump(tester);
    });

    await step('offline banner', () async {
      _connectivity.emit([ConnectivityResult.none]);
      await tester.pump(const Duration(milliseconds: 700));
      await pause('24-offline-banner', size: '390x844');
      await capture('24-offline-banner');
      // Restore connectivity; pump past any transient snack bars so the
      // wide pass and the next boot stay clean.
      _connectivity.emit([ConnectivityResult.wifi]);
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump(const Duration(seconds: 5));
    });

    await step('wide rail pass', () async {
      GoRouter.of(shellContext(tester)).go(Routes.dashboard);
      await tester.pump(const Duration(milliseconds: 600));
      await ensureNav(tester);
      await pause('30-home-wide', size: '1440x900');
      await capture('30-home-wide');
      GoRouter.of(shellContext(tester)).push(Routes.settings);
      await waitUntil(tester, () => tester.any(find.text('Appearance')));
      await pause('31-settings-wide', size: '1440x900');
      await capture('31-settings-wide');
      // W1 evidence: a pushed list route at wide width centers in its
      // content column instead of hugging the left edge with dead space.
      GoRouter.of(shellContext(tester)).push(Routes.trash);
      await tester.pump(const Duration(milliseconds: 800));
      await pause('32-trash-wide', size: '1440x900');
      await capture('32-trash-wide');
    });

    debugPrint('Audit walk complete. stepFailed=$stepFailed');
    expect(
      stepFailed,
      isFalse,
      reason: 'every visual-audit step must complete',
    );
  }, timeout: const Timeout(Duration(minutes: 30)));

  debugDefaultTargetPlatformOverride = null;
}

class _AuditShareAuthProvider extends AuthProvider {
  _AuditShareAuthProvider({
    required SharedPreferences preferences,
    required this.dioOverride,
    required this.syncOverride,
  }) : super(
         serverRepository: ServerRepository(prefs: preferences),
         secureStorage: const SecureStorage(),
         prefs: preferences,
       );

  final Dio dioOverride;
  final SyncV2Service syncOverride;

  @override
  Dio get dio => dioOverride;

  @override
  SyncV2Service get syncService => syncOverride;

  @override
  Future<void> switchWorkspace(String workspaceId) async {
    await SharedSpaceRuntimeRegistry.closeAll();
    await syncOverride.setWorkspaceId(workspaceId);
  }
}

String _todayLabel() => DateFormat.yMMMMEEEEd().format(DateTime.now());

class _FakePathProviderPlatform extends PathProviderPlatform
    with MockPlatformInterfaceMixin {
  _FakePathProviderPlatform(this._tempDir);

  final String _tempDir;

  @override
  Future<String?> getApplicationDocumentsPath() async => _tempDir;

  @override
  Future<String?> getApplicationSupportPath() async => _tempDir;

  @override
  Future<String?> getApplicationCachePath() async => _tempDir;

  @override
  Future<String?> getTemporaryPath() async => _tempDir;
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

class _AuditSharePlatform extends SharePlatform {
  final params = <ShareParams>[];

  @override
  Future<ShareResult> share(ShareParams params) async {
    this.params.add(params);
    return ShareResult('success', ShareResultStatus.success);
  }
}

class _AuditFileSelectorPlatform extends FileSelectorPlatform {
  _AuditFileSelectorPlatform(this.paths);

  final List<String> paths;
  bool multiple = false;

  @override
  Future<XFile?> openFile({
    List<XTypeGroup>? acceptedTypeGroups,
    String? initialDirectory,
    String? confirmButtonText,
  }) async {
    return paths.isEmpty ? null : XFile(paths.first);
  }

  @override
  Future<List<XFile>> openFiles({
    List<XTypeGroup>? acceptedTypeGroups,
    String? initialDirectory,
    String? confirmButtonText,
  }) async {
    multiple = true;
    return [for (final path in paths) XFile(path)];
  }
}

/// Seeds the demo workspace (local mode only): journal history, a rich daily
/// note, pages, tasks, inbox items, and two user classes with members — all
/// through the app's own relay-op path.
Future<void> _seedAuditData(AuthProvider auth) async {
  final sync = auth.syncService;
  if (sync == null) {
    fail('local session has no sync service; cannot seed audit data');
  }
  final workspaceId = await sync.getWorkspaceId();
  if (workspaceId == null) {
    fail('local session has no workspace; cannot seed audit data');
  }
  return sync.withoutUndoCapture(() async {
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

    await sync.emitLocal(
      opType: 'propertySchema.create',
      payload: OperationPayloads.propertySchemaCreate(
        propertySchemaId: Uuid7.generate(),
        name: 'Audit note',
        type: 'text',
      ),
      affectedNodeIds: const [],
    );

    await sync.emitLocal(
      opType: 'propertySchema.create',
      payload: OperationPayloads.propertySchemaCreate(
        propertySchemaId: Uuid7.generate(),
        name: 'Audit link',
        type: 'object',
      ),
      affectedNodeIds: const [],
    );
    final auditAlpha = Uuid7.generate();
    final auditBeta = Uuid7.generate();
    final auditOptions = [
      {'id': auditAlpha, 'label': 'Alpha'},
      {'id': auditBeta, 'label': 'Beta'},
    ];
    await sync.emitLocal(
      opType: 'propertySchema.create',
      payload: OperationPayloads.propertySchemaCreate(
        propertySchemaId: Uuid7.generate(),
        name: 'Audit choice',
        type: 'select',
        options: auditOptions,
      ),
      affectedNodeIds: const [],
    );
    await sync.emitLocal(
      opType: 'propertySchema.create',
      payload: OperationPayloads.propertySchemaCreate(
        propertySchemaId: Uuid7.generate(),
        name: 'Audit labels',
        type: 'multi_select',
        options: auditOptions,
      ),
      affectedNodeIds: const [],
    );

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
    final yesterdayUuid = dateToDayUuid(
      today.subtract(const Duration(days: 1)),
    );
    await create(
      uuid: Uuid7.generate(),
      title: 'Read 20 pages of "The Design of Everyday Things"',
      parentId: yesterdayUuid,
    );

    final readingList = Uuid7.generate();
    final meetingNotes = Uuid7.generate();
    final recipe = Uuid7.generate();
    await create(uuid: readingList, title: 'Reading list');
    await create(uuid: meetingNotes, title: 'Meeting notes');
    await create(uuid: recipe, title: 'Recipe — tortilla de patatas');
    await create(
      uuid: Uuid7.generate(),
      title: '',
      parentId: readingList,
      classIds: [SystemClassUuids.query],
      contentAst: [
        {'type': 'text', 'text': 'Deep Work reading query'},
        {
          'type': 'query',
          'queryAst': {
            'version': 2,
            'scope': {'type': 'entire_workspace'},
            'root': {
              'type': 'group',
              'logic': 'and',
              'children': [
                {'type': 'content', 'op': 'contains', 'value': 'Deep Work'},
              ],
            },
          },
        },
      ],
    );
    await create(
      uuid: Uuid7.generate(),
      title: 'Sourdough notes',
      parentId: readingList,
    );
    await create(
      uuid: Uuid7.generate(),
      title: 'Deep Work — notes',
      parentId: readingList,
    );
    final connectedCompanion = Uuid7.generate();
    await sync.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: connectedCompanion,
        parentId: readingList,
        isEmbedded: false,
        name: 'Connected companion',
      ),
      affectedNodeIds: [connectedCompanion, readingList],
    );
    await create(
      uuid: Uuid7.generate(),
      title: 'Align on Q1 roadmap',
      parentId: meetingNotes,
    );
    await create(
      uuid: Uuid7.generate(),
      title: '3 eggs, 2 potatoes, 1 onion',
      parentId: recipe,
    );
    await create(
      uuid: Uuid7.generate(),
      title: 'Low heat, 8 minutes per side',
      parentId: recipe,
    );
    await create(uuid: Uuid7.generate(), title: 'Project Atlas overview');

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
    final todayDate = DateTime.now();
    final todayMeeting = Uuid7.generate();
    await create(
      uuid: todayMeeting,
      title: 'Weekly sync with Sam',
      classIds: [SystemClassUuids.meeting],
    );
    await sync.emitLocal(
      opType: 'property.set',
      payload: OperationPayloads.propertySet(
        objectId: todayMeeting,
        propertySchemaId: SystemPropertyUuids.eventDate,
        value: {
          'nodeId': dayUuidFromIsoDate(
            DateFormat('yyyy-MM-dd').format(todayDate),
          ),
          'time': '10:30',
        },
      ),
      affectedNodeIds: [todayMeeting],
    );
    final todayTask = Uuid7.generate();
    await create(
      uuid: todayTask,
      title: 'Submit the expense report',
      classIds: [SystemClassUuids.task],
    );
    await sync.emitLocal(
      opType: 'property.set',
      payload: OperationPayloads.propertySet(
        objectId: todayTask,
        propertySchemaId: SystemPropertyUuids.taskDeadline,
        value: DateTime(
          todayDate.year,
          todayDate.month,
          todayDate.day,
        ).toIso8601String(),
      ),
      affectedNodeIds: [todayTask],
    );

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
    await create(uuid: Uuid7.generate(), title: 'Deep Work', classIds: [books]);
    await create(
      uuid: Uuid7.generate(),
      title: 'Sam Rivera',
      classIds: [people],
    );
    await create(
      uuid: Uuid7.generate(),
      title: 'Classified reading note',
      parentId: todayUuid,
      classIds: [books, SystemClassUuids.meeting, SystemClassUuids.quote],
    );

    final dailyOutline = Uuid7.generate();
    await create(
      uuid: dailyOutline,
      title: '',
      parentId: todayUuid,
      contentAst: [
        {
          'type': 'heading',
          'children': AstBuilder.parseInline('Daily outline'),
        },
      ],
    );
    await create(
      uuid: Uuid7.generate(),
      title: '',
      parentId: dailyOutline,
      contentAst: [
        {
          'type': 'heading',
          'children': AstBuilder.parseInline('Capture and review'),
        },
      ],
    );

    final reviewComment = Uuid7.generate();
    await create(
      uuid: reviewComment,
      title: 'Can we tighten the morning routine notes?',
      parentId: todayUuid,
      classIds: [SystemClassUuids.comment],
    );
    await create(
      uuid: Uuid7.generate(),
      title: 'Yes — I will group the route and distance together.',
      parentId: reviewComment,
      classIds: [SystemClassUuids.comment],
    );

    final actorId = sync.hasUserActor ? sync.actorId : null;
    await sync.cache.addFavorite(workspaceId, readingList, actorId: actorId);
    await sync.cache.addFavorite(workspaceId, meetingNotes, actorId: actorId);
    await sync.cache.addFavorite(workspaceId, todayUuid, actorId: actorId);
  });
}
