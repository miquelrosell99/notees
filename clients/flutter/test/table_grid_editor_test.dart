import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/features/editor/widgets/block_tree_editor.dart';
import 'package:notees/features/editor/widgets/table_column_count_sheet.dart';
import 'package:notees/features/editor/widgets/table_grid_editor.dart';

void main() {
  BlockNode block(String uuid, String text, {bool isTable = false}) =>
      BlockNode(
        node: Node(
          id: uuid.hashCode,
          uuid: uuid,
          name: '[{"type":"text","text":"$text"}]',
          displayName: text,
          isTable: isTable,
          classesUuid: isTable ? const [SystemClassUuids.table] : const [],
        ),
        controller: TextEditingController(text: text),
      );

  BlockNode table(List<List<String>> values) {
    final root = block('table', '', isTable: true);
    for (var rowIndex = 0; rowIndex < values.length; rowIndex++) {
      final row = block('row-$rowIndex', '');
      row.parent = root;
      root.children.add(row);
      for (
        var columnIndex = 0;
        columnIndex < values[rowIndex].length;
        columnIndex++
      ) {
        final cell = block(
          'cell-$rowIndex-$columnIndex',
          values[rowIndex][columnIndex],
        );
        cell.parent = row;
        row.children.add(cell);
      }
    }
    return root;
  }

  Finder richText(String text) => find.byWidgetPredicate(
    (widget) => widget is RichText && widget.text.toPlainText() == text,
  );

  testWidgets('table cells render once and ragged rows retain blank slots', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final root = table([
      ['A1', 'B1', 'C1'],
      ['A2'],
    ]);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: BlockTreeEditor(
            roots: [root],
            classNames: const {},
            dio: Dio(),
            focusedNode: null,
            onFocus: (_) {},
            onDelete: (_) {},
            onMove: (_, _, _) {},
            onAddSibling: () {},
            onAddChild: (_) {},
            onIndent: (_) {},
            onOutdent: (_) {},
            onToggleCollapse: (_) {},
          ),
        ),
      ),
    );
    await tester.pump();
    expect(find.byType(TableGridEditor), findsOneWidget);
    expect(
      find.byKey(TableGridEditor.cellKey('cell-0-0')),
      findsOneWidget,
    );
    for (final value in ['A1', 'B1', 'C1', 'A2']) {
      expect(richText(value), findsOneWidget);
    }
    expect(find.bySemanticsLabel('Table cell row 2, column 2'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('blank cells expose their full slot as the focus tap target', (
    tester,
  ) async {
    final root = table([
      ['', ''],
    ]);
    final cell = root.children.single.children.first;
    cell.node = Node(
      id: cell.node.id,
      uuid: cell.node.uuid,
      name: '[]',
      displayName: '',
    );
    BlockNode? focused;
    await tester.pumpWidget(
      StatefulBuilder(
        builder: (context, setState) => MaterialApp(
          home: Scaffold(
            body: BlockTreeEditor(
              roots: [root],
              classNames: const {},
              dio: Dio(),
              focusedNode: focused,
              onFocus: (node) => setState(() => focused = node),
              onDelete: (_) {},
              onMove: (_, _, _) {},
              onAddSibling: () {},
              onAddChild: (_) {},
              onIndent: (_) {},
              onOutdent: (_) {},
              onToggleCollapse: (_) {},
            ),
          ),
        ),
      ),
    );
    expect(find.text('Content unavailable'), findsNothing);
    await tester.tap(find.byKey(TableGridEditor.cellKey(cell.node.uuid)));
    await tester.pump();
    expect(focused, same(cell));
    expect(find.byType(TextField), findsOneWidget);
  });

  testWidgets('focused cells edit through the original controller and keys', (
    tester,
  ) async {
    final root = table([
      ['Alpha', 'Beta'],
    ]);
    final cell = root.children.single.children.first;
    var changes = 0;
    final splits = <BlockNode>[];
    BlockNode? focused = cell;
    await tester.pumpWidget(
      StatefulBuilder(
        builder: (context, setState) => MaterialApp(
          home: Scaffold(
            body: BlockTreeEditor(
              roots: [root],
              classNames: const {},
              dio: Dio(),
              focusedNode: focused,
              onFocus: (node) => setState(() => focused = node),
              onDelete: (_) {},
              onMove: (_, _, _) {},
              onAddSibling: () {},
              onAddChild: (_) {},
              onIndent: (_) {},
              onOutdent: (_) {},
              onToggleCollapse: (_) {},
              onContentChanged: () => changes++,
              onSplitBlock: splits.add,
            ),
          ),
        ),
      ),
    );
    final originalController = cell.controller;
    await tester.enterText(find.byType(TextField), 'Edited cell');
    expect(changes, greaterThan(0));
    expect(cell.controller, same(originalController));
    expect(cell.controller.text, 'Edited cell');
    cell.controller.selection = const TextSelection.collapsed(offset: 6);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    expect(splits, [cell]);
  });

  testWidgets('structure actions route adds and inline-confirmed deletes', (
    tester,
  ) async {
    final root = table([
      ['A1', 'B1'],
    ]);
    final actions = <TableStructureAction>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: BlockTreeEditor(
            roots: [root],
            classNames: const {},
            dio: Dio(),
            focusedNode: null,
            onFocus: (_) {},
            onDelete: (_) {},
            onMove: (_, _, _) {},
            onAddSibling: () {},
            onAddChild: (_) {},
            onIndent: (_) {},
            onOutdent: (_) {},
            onToggleCollapse: (_) {},
            onTableStructure: (_, action) async => actions.add(action),
          ),
        ),
      ),
    );
    await tester.tap(find.text('+ Row'));
    await tester.pump();
    await tester.tap(find.text('+ Column'));
    await tester.pump();
    expect(actions, [
      TableStructureAction.addRow,
      TableStructureAction.addColumn,
    ]);

    await tester.tap(find.text('− Row'));
    await tester.pump();
    expect(actions, hasLength(2));
    expect(find.byTooltip('Confirm delete row'), findsOneWidget);
    await tester.tap(find.byTooltip('Cancel'));
    await tester.pump();
    expect(actions, hasLength(2));
    await tester.tap(find.text('− Row'));
    await tester.pump();
    await tester.tap(find.byTooltip('Confirm delete row'));
    await tester.pump();
    expect(actions.last, TableStructureAction.deleteRow);

    await tester.tap(find.text('− Column'));
    await tester.pump();
    await tester.tap(find.byTooltip('Confirm delete column'));
    await tester.pump();
    expect(actions.last, TableStructureAction.deleteColumn);
  });

  testWidgets('column count sheet creates with the clamped typed count', (
    tester,
  ) async {
    int? result;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => FilledButton(
              onPressed: () async =>
                  result = await TableColumnCountSheet.show(context),
              child: const Text('Open'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Open'));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('table-column-count')), findsOneWidget);
    await tester.enterText(
      find.byKey(const ValueKey('table-column-count')),
      '25',
    );
    await tester.tap(find.byKey(const ValueKey('create-table')));
    await tester.pumpAndSettle();
    expect(result, 20);
  });
}
