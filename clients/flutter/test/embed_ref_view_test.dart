import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/page_content.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/features/editor/widgets/embed_ref_view.dart';

void main() {
  testWidgets('full embed renders the live target subtree', (tester) async {
    final cache = _FakeCache({
      'target': PageContent(
        node: Node(
          id: 1,
          uuid: 'target',
          name: 'Target page',
          displayName: 'Target page',
          children: [
            Node(
              id: 2,
              uuid: 'child',
              name: 'Embedded child',
              displayName: 'Embedded child',
            ),
          ],
        ),
        linkedReferences: const [],
      ),
    });

    await tester.pumpWidget(
      MaterialApp(
        home: EmbedRefView(nodeId: 'target', cache: cache),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Target page'), findsOneWidget);
    expect(
      find.byWidgetPredicate(
        (widget) =>
            widget is RichText &&
            widget.text.toPlainText().contains('Embedded child'),
      ),
      findsOneWidget,
    );
  });

  testWidgets('wide card shows identity and excerpt without transcluding', (
    tester,
  ) async {
    final cache = _FakeCache({
      'target': PageContent(
        node: Node(
          id: 1,
          uuid: 'target',
          name: 'Target page',
          displayName: 'Target page',
          children: [
            Node(
              id: 2,
              uuid: 'child',
              name: 'Must not mount',
              displayName: 'Must not mount',
            ),
          ],
        ),
        linkedReferences: const [],
      ),
    });

    await tester.pumpWidget(
      MaterialApp(
        home: EmbedRefView(nodeId: 'target', cache: cache, view: 'wide_card'),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Target page'), findsWidgets);
    expect(find.text('Must not mount'), findsNothing);
  });

  testWidgets('cycles and missing targets render honest bounded fallbacks', (
    tester,
  ) async {
    final cache = _FakeCache({});

    await tester.pumpWidget(
      MaterialApp(
        home: EmbedRefView(
          nodeId: 'target',
          cache: _FakeCache({}),
          ancestry: {'target'},
        ),
      ),
    );
    expect(find.text('Embed cycle'), findsOneWidget);

    await tester.pumpWidget(
      MaterialApp(
        home: EmbedRefView(nodeId: 'missing', cache: cache),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Unavailable embed'), findsOneWidget);
  });
}

class _FakeCache extends NodeCacheRepository {
  _FakeCache(this.pages) : super(AppDatabase());

  final Map<String, PageContent> pages;

  @override
  Future<PageContent> getPageContent(String uuid) {
    final page = pages[uuid];
    if (page == null) {
      return Future.delayed(
        const Duration(milliseconds: 1),
        () => throw StateError('Missing $uuid'),
      );
    }
    return Future.value(page);
  }
}
