import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/utils/ast_stringifier.dart';
import 'package:notees/core/utils/class_icon_resolver.dart';
import 'package:notees/core/utils/class_links.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/features/editor/widgets/block_tree_editor.dart';
import 'package:notees/features/editor/widgets/class_pills.dart';

void main() {
  const one = '10000000-0000-7000-8000-000000000001';
  const two = '10000000-0000-7000-8000-000000000002';
  const three = '10000000-0000-7000-8000-000000000003';

  test('inline links hide duplicate pills but nested links still dissolve', () {
    final source = jsonEncode([
      {'type': 'class_link', 'classId': one, 'displayText': 'Custom'},
      {
        'type': 'quote',
        'children': [
          {'type': 'class_link', 'classId': two},
        ],
      },
    ]);
    expect(inlineLinkedClassIds(source), {one, two});
    final dissolved = dissolveClassLinks(
      contentTokensFromSource(source),
      one,
      'Fallback',
    );
    expect(dissolved.first, {'type': 'text', 'text': 'Custom'});
    expect(inlineLinkedClassIds(dissolved), {two});
  });

  testWidgets('compact rows show the first pill and overflow manages every '
      'class including inline-linked memberships', (tester) async {
    final opened = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ClassPills(
            classIds: const [one, two, three],
            names: const {one: 'One', two: 'Two', three: 'Three'},
            styles: const {},
            source: jsonEncode([
              {'type': 'class_link', 'classId': two},
            ]),
            overflow: true,
            compact: true,
            onOpen: opened.add,
            onRemove: (_) {},
            onAdd: () {},
          ),
        ),
      ),
    );
    expect(find.text('One'), findsOneWidget);
    expect(find.text('Two'), findsNothing);
    expect(find.text('Three'), findsNothing);
    expect(find.text('+1'), findsOneWidget);

    await tester.tap(find.widgetWithText(ActionChip, '+1'));
    await tester.pumpAndSettle();
    expect(find.text('All classes'), findsOneWidget);
    expect(find.text('One'), findsNWidgets(2));
    expect(find.text('Two'), findsOneWidget);
    expect(find.text('Three'), findsOneWidget);
    await tester.tap(find.text('Three'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Open'));
    await tester.pumpAndSettle();
    expect(opened, [three]);
  });

  testWidgets('an unclassified block only offers Add class while focused', (
    tester,
  ) async {
    final block = BlockNode(
      node: Node(id: 1, uuid: one, name: 'Plain block', displayName: ''),
      controller: TextEditingController(text: 'Plain block'),
    );
    Future<void> pump(bool focused) => tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: BlockTreeEditor(
            roots: [block],
            classNames: const {},
            dio: Dio(),
            focusedNode: focused ? block : null,
            onFocus: (_) {},
            onDelete: (_) {},
            onMove: (_, _, _) {},
            onAddSibling: () {},
            onAddChild: (_) {},
            onIndent: (_) {},
            onOutdent: (_) {},
            onToggleCollapse: (_) {},
            onAddClass: (_) {},
          ),
        ),
      ),
    );
    await pump(false);
    expect(find.text('Add class'), findsNothing);
    await pump(true);
    expect(find.text('Add class'), findsOneWidget);
  });

  testWidgets('journal-class deletion is refused before the write callback', (
    tester,
  ) async {
    var removals = 0;
    const day = '00000000-0000-0000-0001-000000000005';
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ClassPills(
            classIds: const [day],
            names: const {day: 'Day'},
            styles: const <String, ResolvedClassStyle>{},
            onRemove: (_) => removals += 1,
          ),
        ),
      ),
    );
    await tester.tap(find.byTooltip("Day can't be removed"));
    await tester.pump();
    expect(removals, 0);
    expect(find.textContaining('identity-bearing'), findsOneWidget);
  });
}
