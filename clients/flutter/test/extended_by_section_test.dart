import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/models/class_extender.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/features/editor/widgets/extended_by_section.dart';

Node _classNode(String id, String name) =>
    Node(id: 0, uuid: id, name: name, displayName: name, isClass: true);

void main() {
  testWidgets('an empty extender list hides the section', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ExtendedBySection(roots: const [], onOpenClass: (_) {}),
        ),
      ),
    );
    expect(find.text('Extended by'), findsNothing);
  });

  testWidgets('nested classes collapse and open through read-only rows', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final opened = <String>[];
    final roots = [
      ClassExtender(
        node: _classNode('child', 'Child'),
        children: [
          ClassExtender(
            node: _classNode('grandchild', 'Grandchild'),
            children: [
              ClassExtender(node: _classNode('great', 'Great-grandchild')),
            ],
          ),
        ],
      ),
    ];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ExtendedBySection(roots: roots, onOpenClass: opened.add),
        ),
      ),
    );

    expect(find.text('Child'), findsOneWidget);
    expect(find.text('Grandchild'), findsOneWidget);
    expect(find.text('Great-grandchild'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('extended-by-grandchild')));
    expect(opened, ['grandchild']);

    await tester.tap(find.byKey(const ValueKey('extended-by-toggle-child')));
    await tester.pump();
    expect(find.text('Grandchild'), findsNothing);
    expect(find.text('Great-grandchild'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('extended-by-toggle-child')));
    await tester.pump();
    expect(find.text('Grandchild'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('extended-by-child')));
    expect(opened, ['grandchild', 'child']);
    expect(tester.takeException(), isNull);
  });
}
