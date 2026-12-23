import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/models/linked_reference.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/features/editor/widgets/page_reference_sections.dart';

Node node(String id, String title) => Node(
  id: id.hashCode,
  uuid: id,
  name: title,
  displayName: title,
  isPage: true,
  isEmbedded: false,
);

LinkedReference reference(String id, String title) => LinkedReference(
  sourceNode: node(id, title),
  sourcePage: node(id, title),
  linkType: 'direct',
  context: title,
);

void main() {
  testWidgets('sections load lazily and refresh after actions', (tester) async {
    var linkedLoads = 0;
    var unlinkedLoads = 0;
    var promoted = false;
    var ignored = false;
    var unlinkedCount = 1;
    List<LinkedReference>? unlinkedRows;
    String? opened;
    final linked = reference('linked', 'Linked source');
    final unlinked = reference('unlinked', 'Unlinked source');

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: PageReferenceSections(
            nodeUuid: 'page',
            isJournal: false,
            dateFormat: 'yyyy-MM-dd',
            refreshKey: 0,
            loadLinked: () async {
              linkedLoads++;
              return LinkedReferencesResult(
                references: [linked],
                totalCount: 1,
              );
            },
            loadBacklinkCount: () async => 1,
            loadUnlinked: () async {
              unlinkedLoads++;
              return unlinkedRows ?? [unlinked];
            },
            loadUnlinkedCount: () async => unlinkedCount,
            onOpenNode: (uuid) => opened = uuid,
            onPromote: (_) async {
              promoted = true;
              return true;
            },
            onIgnore: (_) async {
              ignored = true;
              unlinkedCount = 0;
              unlinkedRows = const [];
              return true;
            },
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Linked source'), findsOneWidget);
    expect(find.text('Unlinked source'), findsNothing);
    expect(unlinkedLoads, 0);
    await tester.tap(find.text('Linked source'));
    expect(opened, 'linked');

    await tester.tap(find.text('Unlinked mentions'));
    await tester.pumpAndSettle();
    expect(unlinkedLoads, 1);
    expect(find.text('Unlinked source'), findsOneWidget);

    await tester.tap(find.byTooltip('Promote Unlinked source to a link'));
    await tester.pumpAndSettle();
    expect(promoted, isTrue);
    expect(linkedLoads, greaterThanOrEqualTo(2));

    await tester.tap(find.byTooltip('Ignore Unlinked source on this device'));
    await tester.pumpAndSettle();
    expect(ignored, isTrue);
    expect(find.text('Unlinked mentions'), findsNothing);
  });

  testWidgets('journal pages mount no reference reads', (tester) async {
    var called = false;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: PageReferenceSections(
            nodeUuid: 'day',
            isJournal: true,
            dateFormat: 'yyyy-MM-dd',
            refreshKey: 0,
            loadLinked: () async {
              called = true;
              return const LinkedReferencesResult(
                references: [],
                totalCount: 0,
              );
            },
            loadBacklinkCount: () async {
              called = true;
              return 0;
            },
            loadUnlinked: () async {
              called = true;
              return const [];
            },
            loadUnlinkedCount: () async {
              called = true;
              return 0;
            },
            onOpenNode: (_) {},
            onPromote: (_) async => true,
            onIgnore: (_) async => true,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Backlinks'), findsNothing);
    expect(find.text('Unlinked mentions'), findsNothing);
    expect(called, isFalse);
  });
}
