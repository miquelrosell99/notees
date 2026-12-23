import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/utils/date_uuid.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/shared/views/node_collection.dart';
import 'package:notees/shared/views/node_gantt_view.dart';
import 'package:notees/shared/views/node_pivot_view.dart';
import 'package:notees/shared/views/node_view_mode.dart';
import 'package:notees/shared/widgets/view_mode_sheet.dart';

Node node(
  String id,
  String title, {
  Map<String, dynamic> properties = const {},
}) => Node(
  id: id.hashCode,
  uuid: id,
  name: title,
  displayName: title,
  properties: properties,
);

Property schema(String id, String name, String type) =>
    Property(id: id.hashCode, uuid: id, name: name, type: type);

Future<void> pumpView(
  WidgetTester tester,
  Widget child, {
  Size size = const Size(900, 700),
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(home: Scaffold(body: child)));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('pivot pickers regroup effective values and average each cell', (
    tester,
  ) async {
    final rows = [node('a', 'A'), node('b', 'B'), node('c', 'C')];
    await pumpView(
      tester,
      NodePivotView(
        nodes: rows,
        onNodeTap: (_) {},
        propertySchemas: {
          'group': schema('group', 'Group', 'text'),
          'score': schema('score', 'Score', 'number'),
        },
        effectiveValues: const {
          'a': {'group': 'alpha', 'score': 2},
          'b': {'group': 'beta', 'score': 4},
          'c': {'group': 'alpha', 'score': 6},
        },
      ),
    );

    await tester.tap(find.byKey(const ValueKey('pivot-rows')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Property: Group').last);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('pivot-measure')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Average of Score').last);
    await tester.pumpAndSettle();

    final alpha = tester.widget<Text>(
      find.byKey(const ValueKey('pivot-cell-alpha-')),
    );
    final beta = tester.widget<Text>(
      find.byKey(const ValueKey('pivot-cell-beta-')),
    );
    expect(alpha.data, '4');
    expect(beta.data, '4');
    expect(tester.takeException(), isNull);
  });

  testWidgets('advanced collections replace row grouping with their own axes', (
    tester,
  ) async {
    await pumpView(
      tester,
      NodeCollection(
        mode: NodeViewMode.pivot,
        nodes: [node('a', 'A')],
        onNodeTap: (_) {},
      ),
    );
    expect(find.byKey(const ValueKey('pivot-grid')), findsOneWidget);
    expect(find.byKey(const ValueKey('collection-group')), findsNothing);
    expect(find.byKey(const ValueKey('collection-sort')), findsNothing);
  });

  testWidgets('gantt bars and unscheduled names open their nodes on a phone', (
    tester,
  ) async {
    final start = {'nodeId': dayUuidFromIsoDate('2026-01-02')};
    final end = {'nodeId': dayUuidFromIsoDate('2026-01-04')};
    final rows = [
      node('scheduled', 'Scheduled', properties: {'start': start, 'end': end}),
      node('unscheduled', 'Unscheduled'),
    ];
    final opened = <String>[];
    await pumpView(
      tester,
      NodeGanttView(
        nodes: rows,
        onNodeTap: (node) => opened.add(node.uuid),
        propertySchemas: {
          'start': schema('start', 'Start', 'datetime'),
          'end': schema('end', 'End', 'datetime'),
        },
      ),
      size: const Size(390, 844),
    );

    await tester.tap(find.byKey(const ValueKey('gantt-start')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Start').last);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('gantt-end')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('End').last);
    await tester.pumpAndSettle();
    expect(
      tester
          .widgetList<Tooltip>(find.byType(Tooltip))
          .any(
            (tooltip) =>
                tooltip.message?.contains('2026/01/02 – 2026/01/04') == true,
          ),
      isTrue,
    );
    expect(find.text('2025/12'), findsOneWidget);
    expect(find.text('Unscheduled'), findsWidgets);
    await tester.tap(find.byKey(const ValueKey('gantt-bar-scheduled')));
    await tester.pump();
    await tester.tap(find.text('Unscheduled').last);
    await tester.pump();

    expect(opened, ['scheduled', 'unscheduled']);
    expect(tester.takeException(), isNull);
  });

  testWidgets('expanded view sheet scrolls instead of overflowing a phone', (
    tester,
  ) async {
    await pumpView(
      tester,
      const ViewModeSheet(selected: NodeViewMode.list),
      size: const Size(390, 400),
    );
    expect(tester.takeException(), isNull);
    await tester.ensureVisible(find.text('Gantt'));
    await tester.pump();
    expect(find.text('Gantt'), findsOneWidget);
  });

  testWidgets('view sheet hides unavailable gantt but keeps pivot', (
    tester,
  ) async {
    await pumpView(
      tester,
      const ViewModeSheet(
        selected: NodeViewMode.list,
        modes: [NodeViewMode.list, NodeViewMode.pivot],
      ),
    );
    expect(find.text('Pivot'), findsOneWidget);
    expect(find.text('Gantt'), findsNothing);
  });
}
