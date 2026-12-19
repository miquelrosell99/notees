import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/shared/widgets/templated_node_title.dart';

void main() {
  testWidgets('title shows content immediately then the resolved template', (
    tester,
  ) async {
    final node = Node(
      id: 1,
      uuid: 'node-1',
      name: 'Source title',
      displayName: 'Source title',
    );

    await tester.pumpWidget(
      MaterialApp(
        home: TemplatedNodeTitle(
          node: node,
          resolver: (_) async => '@lovelace1843',
        ),
      ),
    );

    expect(find.text('Source title'), findsOneWidget);
    await tester.pump();
    expect(find.text('@lovelace1843'), findsOneWidget);
    expect(find.text('Source title'), findsNothing);
  });

  testWidgets('an unresolved template keeps the ordinary content title', (
    tester,
  ) async {
    final node = Node(
      id: 1,
      uuid: 'node-1',
      name: 'Source title',
      displayName: 'Source title',
    );

    await tester.pumpWidget(
      MaterialApp(
        home: TemplatedNodeTitle(node: node, resolver: (_) async => null),
      ),
    );
    await tester.pump();

    expect(find.text('Source title'), findsOneWidget);
  });
}
