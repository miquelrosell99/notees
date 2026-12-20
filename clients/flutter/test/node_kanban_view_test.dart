import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/domain/services/board_rank.dart';
import 'package:notees/shared/views/node_kanban_view.dart';
import 'package:shared_preferences/shared_preferences.dart';

Node node(String id, String title, String group) => Node(
  id: id.hashCode,
  uuid: id,
  name: '[{"type":"text","text":"$title"}]',
  displayName: title,
  properties: {'status': group},
);

Property status() => Property(
  id: 1,
  uuid: 'status',
  name: 'Status',
  type: 'select',
  options: [
    SelectionOption(id: 0, uuid: 'low', name: 'Low'),
    SelectionOption(id: 1, uuid: 'high', name: 'High'),
  ],
);

void main() {
  testWidgets('ranked mode moves cards with Alt+arrow and reloads the board', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    final writes = <BoardPropertyWrite>[];
    var reloads = 0;
    var schemaLoads = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: NodeKanbanView(
            nodes: [node('alpha', 'Alpha', 'low')],
            onNodeTap: (_) {},
            propertySchemas: {'status': status()},
            onEnsureRankSchema: (_) async {
              schemaLoads++;
              return 'rank';
            },
            onMoveCard: (next) async => writes.addAll(next),
            onBoardChanged: () async => reloads++,
          ),
        ),
      ),
    );
    await tester.tap(find.byKey(const ValueKey('board-card-order')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('board-order-ranked')));
    await tester.pumpAndSettle();
    expect(schemaLoads, 1);
    expect(find.text('Ranked'), findsOneWidget);
    final keyboard = tester.widget<KeyboardListener>(
      find.byType(KeyboardListener).first,
    );
    keyboard.focusNode.requestFocus();
    await tester.pump();
    await tester.sendKeyDownEvent(LogicalKeyboardKey.altLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.altLeft);
    await tester.pumpAndSettle();
    expect(writes.map((write) => write.schemaId), ['status', 'rank']);
    expect(writes.first.value, 'high');
    expect(writes.last.value, 1024);
    expect(reloads, 1);
  });

  testWidgets('dragging a card writes its target group and initial rank', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({'board.order.collection': 'rank'});
    final writes = <BoardPropertyWrite>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: NodeKanbanView(
            nodes: [node('alpha', 'Alpha', 'low')],
            onNodeTap: (_) {},
            propertySchemas: {'status': status()},
            onMoveCard: (next) async => writes.addAll(next),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final gesture = await tester.startGesture(
      tester.getCenter(find.byKey(const ValueKey('board-card-alpha'))),
    );
    await tester.pump(const Duration(milliseconds: 400));
    await gesture.moveTo(tester.getCenter(find.byType(DragTarget<Node>).last));
    await gesture.up();
    await tester.pumpAndSettle();
    expect(writes.map((write) => write.schemaId), ['status', 'rank']);
    expect(writes.first.value, 'high');
    expect(writes.last.value, 1024);
  });

  testWidgets('column actions reorder schema options through the writer', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    final schema = status();
    var reordered = <SelectionOption>[];
    var reloads = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: NodeKanbanView(
            nodes: [node('alpha', 'Alpha', 'low')],
            onNodeTap: (_) {},
            propertySchemas: {'status': schema},
            onReorderOptions: (schema, options) async {
              reordered = options;
              schema.options
                ..clear()
                ..addAll(options);
              reloads++;
            },
          ),
        ),
      ),
    );
    await tester.tap(find.byTooltip('Column actions Low'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Move column right'));
    await tester.pumpAndSettle();
    expect(reordered.map((option) => option.uuid), ['high', 'low']);
    expect(schema.options.map((option) => option.uuid), ['high', 'low']);
    expect(reloads, 1);
  });

  testWidgets('WIP limits persist and warn without blocking card moves', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({});
    final writes = <BoardPropertyWrite>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: NodeKanbanView(
            nodes: [node('alpha', 'Alpha', 'low'), node('beta', 'Beta', 'low')],
            onNodeTap: (_) {},
            propertySchemas: {'status': status()},
            onReorderOptions: (_, _) async {},
            onMoveCard: (next) async => writes.addAll(next),
          ),
        ),
      ),
    );
    await tester.tap(find.byTooltip('Column actions Low'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Set WIP limit'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('board-wip-input')), '1');
    await tester.tap(find.byKey(const ValueKey('board-wip-save')));
    await tester.pumpAndSettle();
    expect(find.text('2/1'), findsOneWidget);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getInt('board.wip.collection.prop:status:low'), 1);
    final keyboard = tester.widget<KeyboardListener>(
      find.byType(KeyboardListener).first,
    );
    keyboard.focusNode.requestFocus();
    await tester.pump();
    await tester.sendKeyDownEvent(LogicalKeyboardKey.altLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.altLeft);
    await tester.pumpAndSettle();
    expect(writes, isNotEmpty);
  });

  testWidgets('collapsed columns persist per surface', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final prefs = await SharedPreferences.getInstance();
    Widget host() => MaterialApp(
      home: Scaffold(
        body: NodeKanbanView(
          nodes: [node('alpha', 'Alpha', 'low')],
          onNodeTap: (_) {},
          propertySchemas: {'status': status()},
        ),
      ),
    );
    await tester.pumpWidget(host());
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Collapse Low'));
    await tester.pump();
    expect(find.text('Alpha'), findsNothing);
    expect(prefs.getStringList('board.collapsed.collection'), [
      'prop:status:low',
    ]);
    await tester.pumpWidget(host());
    await tester.pumpAndSettle();
    expect(find.byTooltip('Expand Low'), findsOneWidget);
    expect(find.text('Alpha'), findsNothing);
  });
}
