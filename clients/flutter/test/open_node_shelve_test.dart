import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/api/error_reporter.dart';
import 'package:notees/features/home/providers/open_nodes_provider.dart';
import 'package:notees/features/home/widgets/open_node_shelve.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  late SharedPreferences prefs;
  late OpenNodesProvider provider;
  late GoRouter router;

  OpenNodeEntry entry(String id) => OpenNodeEntry(uuid: id, title: 'Page $id');

  Finder semantic(String label) => find.byWidgetPredicate(
    (widget) => widget is Semantics && widget.properties.label == label,
  );

  Future<void> pump(WidgetTester tester) async {
    router = GoRouter(
      navigatorKey: apiErrorNavigatorKey,
      initialLocation: '/editor/a',
      routes: [
        GoRoute(
          path: '/editor/:id',
          builder: (context, state) =>
              Scaffold(body: Text('Editor ${state.pathParameters['id']}')),
        ),
        GoRoute(
          path: '/dashboard',
          builder: (context, state) => const Scaffold(body: Text('Dashboard')),
        ),
      ],
    );
    await tester.pumpWidget(
      ChangeNotifierProvider.value(
        value: provider,
        child: MaterialApp.router(
          routerConfig: router,
          builder: (context, child) => Column(
            children: [
              Expanded(child: child ?? const SizedBox.shrink()),
              const OpenNodeShelve(validate: false),
            ],
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    prefs = await SharedPreferences.getInstance();
    provider = OpenNodesProvider(prefs);
    provider.recordOpen(entry('b'), workspaceId: 'w1');
    provider.recordOpen(entry('a'), workspaceId: 'w1');
  });

  tearDown(() => router.dispose());

  testWidgets('shelve opens nodes, closes the current node, and collapses', (
    tester,
  ) async {
    await pump(tester);
    expect(find.text('Shelve · 2'), findsOneWidget);

    await tester.tap(find.text('Page b'));
    await tester.pumpAndSettle();
    expect(router.routeInformationProvider.value.uri.path, '/editor/b');
    expect(provider.activeUuid, 'b');

    await tester.tap(
      find.byWidgetPredicate(
        (widget) =>
            widget is Semantics && widget.properties.label == 'Close Page b',
      ),
    );
    await tester.pumpAndSettle();
    expect(router.routeInformationProvider.value.uri.path, '/editor/a');
    expect(provider.entries.map((e) => e.uuid), ['a']);

    await tester.tap(semantic('Collapse shelve'));
    await tester.pumpAndSettle();
    expect(find.text('Page a'), findsNothing);
    await tester.tap(semantic('Expand shelve'));
    await tester.pumpAndSettle();
    expect(find.text('Page a'), findsOneWidget);
  });

  testWidgets('a long literal icon stays inside its shelve glyph box', (
    tester,
  ) async {
    provider.recordOpen(
      const OpenNodeEntry(
        uuid: 'long-icon',
        title: 'Long icon page',
        icon: 'not-an-mdi-icon-name',
      ),
      workspaceId: 'w1',
    );
    await pump(tester);

    expect(tester.takeException(), isNull);
    expect(find.text('not-an-mdi-icon-name'), findsOneWidget);
  });

  testWidgets('close all clears the panel and leaves the editor', (
    tester,
  ) async {
    await pump(tester);
    await tester.tap(semantic('Close all nodes'));
    await tester.pumpAndSettle();

    expect(router.routeInformationProvider.value.uri.path, '/dashboard');
    expect(provider.entries, isEmpty);
    expect(find.textContaining('Shelve'), findsNothing);
  });
}
