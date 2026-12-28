import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/routing/router.dart';
import 'package:notees/core/utils/class_icon_resolver.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/features/editor/widgets/class_pills.dart';
import 'package:notees/features/peek/services/peek_launcher.dart';
import 'package:notees/features/peek/services/peek_stack_controller.dart';
import 'package:notees/features/peek/widgets/peek_card.dart';
import 'package:notees/features/peek/widgets/peek_icon_button.dart';
import 'package:notees/features/peek/widgets/peek_wide_rail_frame.dart';
import 'package:notees/features/search/widgets/command_palette.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'peek_stack_controller_test.dart' show ScriptedCache, makeNode;

Finder richContaining(String text) => find.byWidgetPredicate(
  (w) => w is RichText && w.text.toPlainText().contains(text),
);

class _PaletteRepo extends NodeRepository {
  _PaletteRepo(this.page) : super(dio: Dio());

  final Node page;

  @override
  Future<List<Node>> fetchRecentPages({int limit = 10}) async => [page];

  @override
  Future<List<Node>> fetchFavorites({int limit = 20}) async => const [];
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late SharedPreferences prefs;
  late ScriptedCache cache;
  late PeekStackController peek;

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    prefs = await SharedPreferences.getInstance();
    cache = ScriptedCache({
      'b': makeNode(
        'b',
        'Beta note',
      ).copyWithChildren([makeNode('b1', 'Body of B', parentUuid: 'b')]),
      'c': makeNode(
        'c',
        'Gamma note',
      ).copyWithChildren([makeNode('c1', 'Body of C', parentUuid: 'c')]),
    });
    peek = PeekStackController(
      prefs: prefs,
      cacheProvider: () => cache,
      dateFormatProvider: () => 'YYYY/MM/DD',
    )..setWorkspace('ws-1');
  });

  tearDown(() async {
    peek.dispose();
  });

  Widget wrap(Widget child) =>
      ChangeNotifierProvider.value(value: peek, child: child);

  testWidgets(
    'phone peek opens a bottom sheet of live cards without moving the main editor',
    (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);

      final router = GoRouter(
        initialLocation: '/editor/a',
        routes: [
          GoRoute(
            path: '/editor/:nodeUuid',
            pageBuilder: (context, state) => CustomTransitionPage<void>(
              key: state.pageKey,
              transitionsBuilder:
                  (context, animation, secondaryAnimation, child) => child,
              child: Scaffold(
                body: Builder(
                  builder: (context) => Center(
                    child: ElevatedButton(
                      onPressed: () => PeekLauncher.peek(context, 'b'),
                      child: Text(
                        'Main editor ${state.pathParameters['nodeUuid']}',
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      );
      addTearDown(router.dispose);

      await tester.pumpWidget(wrap(MaterialApp.router(routerConfig: router)));
      await tester.pumpAndSettle();

      await tester.tap(find.text('Main editor a'));
      await tester.pumpAndSettle();

      expect(find.text('Peek · 1'), findsOneWidget);
      expect(find.text('Beta note'), findsOneWidget);
      expect(richContaining('Body of B'), findsOneWidget);
      expect(find.text('Main editor a'), findsOneWidget);
      expect(router.routeInformationProvider.value.uri.path, '/editor/a');
    },
  );

  testWidgets(
    'Open in main view closes the sheet, pushes the route, removes the card, and preserves Back',
    (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);

      final router = GoRouter(
        initialLocation: '/editor/a',
        routes: [
          GoRoute(
            path: '/editor/:nodeUuid',
            pageBuilder: (context, state) => CustomTransitionPage<void>(
              key: state.pageKey,
              transitionsBuilder:
                  (context, animation, secondaryAnimation, child) => child,
              child: Scaffold(
                body: Builder(
                  builder: (context) => Center(
                    child: ElevatedButton(
                      onPressed: () => PeekLauncher.peek(context, 'b'),
                      child: Text(
                        'Main editor ${state.pathParameters['nodeUuid']}',
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
          GoRoute(
            path: Routes.dashboard,
            builder: (context, state) => const Scaffold(body: Text('Home')),
          ),
        ],
      );
      addTearDown(router.dispose);

      await tester.pumpWidget(wrap(MaterialApp.router(routerConfig: router)));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Main editor a'));
      await tester.pumpAndSettle();
      expect(find.text('Peek · 1'), findsOneWidget);

      await tester.tap(find.byTooltip('Actions for Beta note'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Open in main view'));
      await tester.pumpAndSettle();

      expect(find.text('Main editor b'), findsOneWidget);
      expect(find.textContaining('Peek ·'), findsNothing);
      expect(peek.state.nodeIds, isNot(contains('b')));

      router.pop();
      await tester.pumpAndSettle();
      expect(router.routeInformationProvider.value.uri.path, '/editor/a');
      expect(find.text('Main editor a'), findsOneWidget);
    },
  );

  testWidgets(
    'closing a peek card never navigates and modal sheets block taps from reaching the rail',
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);

      final router = GoRouter(
        initialLocation: '${Routes.editor}/a',
        routes: [
          GoRoute(
            path: '${Routes.editor}/:nodeUuid',
            pageBuilder: (context, state) => CustomTransitionPage<void>(
              key: state.pageKey,
              transitionsBuilder:
                  (context, animation, secondaryAnimation, child) => child,
              child: PeekWideRailFrame(
                child: Scaffold(
                  body: Builder(
                    builder: (context) => Center(
                      child: ElevatedButton(
                        onPressed: () => showModalBottomSheet<void>(
                          context: context,
                          isScrollControlled: true,
                          isDismissible: false,
                          builder: (_) => const SizedBox(
                            height: 300,
                            child: Center(child: Text('Modal layer')),
                          ),
                        ),
                        child: const Text('Open modal'),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      );
      addTearDown(router.dispose);

      await tester.pumpWidget(wrap(MaterialApp.router(routerConfig: router)));
      await tester.pumpAndSettle();
      await peek.peek('b');
      await tester.pumpAndSettle();
      expect(find.text('Peek · 1'), findsOneWidget);

      await tester.tap(find.byTooltip('Close Beta note'));
      await tester.pumpAndSettle();
      expect(peek.state.nodeIds, isEmpty);
      expect(
        router.routeInformationProvider.value.uri.path,
        '${Routes.editor}/a',
      );

      await peek.peek('b');
      await tester.pumpAndSettle();
      await tester.tap(find.text('Open modal'));
      await tester.pumpAndSettle();
      expect(find.text('Modal layer'), findsOneWidget);
      final closeCenter = tester.getCenter(find.byTooltip('Close Beta note'));
      await tester.tapAt(closeCenter);
      await tester.pumpAndSettle();
      expect(peek.state.nodeIds, ['b']);
      expect(find.text('Modal layer'), findsOneWidget);
      expect(
        router.routeInformationProvider.value.uri.path,
        '${Routes.editor}/a',
      );
    },
  );

  testWidgets(
    'PeekCard exposes 48dp targets, single close button semantics, and survives 2x text at 320dp',
    (tester) async {
      tester.view.physicalSize = const Size(320, 640);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      tester.platformDispatcher.textScaleFactorTestValue = 2.0;
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);

      await peek.peek('b');
      final model = peek.cards.single;

      await tester.pumpWidget(
        wrap(
          MaterialApp(
            home: Scaffold(
              body: SingleChildScrollView(
                child: PeekCard(
                  model: model,
                  collapsed: false,
                  onToggleCollapsed: () {},
                  onOpenMain: () {},
                  onMenuAction: (_) {},
                ),
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(tester.takeException(), isNull);
      final buttons = find.descendant(
        of: find.byType(PeekCard),
        matching: find.byType(IconButton),
      );
      for (final element in buttons.evaluate()) {
        final size = tester.getSize(find.byWidget(element.widget));
        expect(size.width, greaterThanOrEqualTo(48));
        expect(size.height, greaterThanOrEqualTo(48));
      }
      final semanticsHandle = tester.ensureSemantics();
      await tester.pump();
      final closeSem = tester.getSemantics(find.byTooltip('Close Beta note'));
      expect(closeSem.tooltip, 'Close Beta note');
      expect('isButton'.allMatches(closeSem.toStringDeep()).length, 1);
      expect(find.byTooltip('Close Beta note'), findsOneWidget);
      semanticsHandle.dispose();
    },
  );

  testWidgets('ClassPills plain tap opens and Shift+click peeks', (
    tester,
  ) async {
    final opened = <String>[];
    final peeked = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ClassPills(
            classIds: const ['class-1'],
            names: const {'class-1': 'Book'},
            styles: const <String, ResolvedClassStyle>{},
            onOpen: opened.add,
            onPeek: peeked.add,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.byType(InputChip));
    await tester.pump();
    expect(opened, ['class-1']);
    expect(peeked, isEmpty);

    await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
    await tester.tap(find.byType(InputChip));
    await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
    await tester.pump();
    expect(opened, ['class-1']);
    expect(peeked, ['class-1']);
  });

  testWidgets(
    'Command palette Shift+Enter returns PeekNodeCommand and Open peek is available',
    (tester) async {
      const pageUuid = '30000000-0000-4000-8000-0000000000f1';
      final repo = _PaletteRepo(makeNode(pageUuid, 'Palette Page'));

      Completer<CommandPaletteItem?> completer =
          Completer<CommandPaletteItem?>();

      Future<void> pumpPalette() async {
        completer = Completer<CommandPaletteItem?>();
        await tester.pumpWidget(
          MaterialApp(
            home: Builder(
              builder: (context) => Scaffold(
                body: ElevatedButton(
                  onPressed: () =>
                      completer.complete(CommandPalette.show(context, repo)),
                  child: const Text('launch'),
                ),
              ),
            ),
          ),
        );
      }

      await pumpPalette();
      final firstFuture = completer.future;
      await tester.tap(find.text('launch'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'Palette Page');
      await tester.pump();
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      await tester.pumpAndSettle();
      final result = await firstFuture;
      expect(result, isA<PeekNodeCommand>());
      expect((result! as PeekNodeCommand).node.uuid, pageUuid);

      await pumpPalette();
      final secondFuture = completer.future;
      await tester.tap(find.text('launch'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'Open peek');
      await tester.pump();
      await tester.tap(find.widgetWithText(ListTile, 'Open peek'));
      await tester.pumpAndSettle();
      final action = await secondFuture;
      expect(action, isA<StaticCommand>());
      expect((action! as StaticCommand).action, CommandPaletteAction.openPeek);
    },
  );

  testWidgets('PeekIconButton opens the phone sheet and shows count badge', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    await peek.peek('b');
    await tester.pumpWidget(
      wrap(
        MaterialApp(
          home: Scaffold(appBar: AppBar(actions: const [PeekIconButton()])),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byType(Badge), findsOneWidget);

    await tester.tap(find.byTooltip('Peek'));
    await tester.pumpAndSettle();
    expect(find.text('Peek · 1'), findsOneWidget);
    expect(find.text('Beta note'), findsOneWidget);
  });
}
