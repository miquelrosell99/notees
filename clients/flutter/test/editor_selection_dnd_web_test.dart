import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/features/editor/selection_utils.dart';
import 'package:notees/features/editor/widgets/block_tree_editor.dart';

BlockNode _block(String uuid, String text) => BlockNode(
  node: Node(
    id: 1,
    uuid: uuid,
    name: jsonEncode([
      {'type': 'text', 'text': text},
    ]),
    displayName: text,
  ),
  controller: TextEditingController(text: text),
);

Finder _richText(String text) => find.byWidgetPredicate(
  (w) => w is RichText && w.text.toPlainText() == text,
);

void main() {
  test(
    'moveBlockSession after parent places sibling after its whole subtree',
    () {
      final parent = _block('p', 'Parent');
      final child = _block('c', 'Child');
      parent.children.add(child);
      child.parent = parent;
      final sibling = _block('s', 'Sibling');
      final roots = <BlockNode>[parent, sibling];
      final moved = _block('m', 'Moved');
      roots.insert(0, moved);

      expect(
        moveBlockSession(
          roots,
          BlockDragSession(lead: moved, blocks: [moved]),
          parent,
          DropPosition.after,
        ),
        isTrue,
      );
      expect(roots, [parent, moved, sibling]);
      expect(parent.children, [child]);
      expect(moved.parent, isNull);
    },
  );

  Widget treeHost({
    required List<BlockNode> roots,
    bool selectionMode = false,
    Set<BlockNode> selectedBlocks = const {},
    ValueChanged<BlockNode>? onToggleSelected,
    ValueChanged<BlockNode>? onRangeSelect,
    VoidCallback? onExitSelection,
    ValueChanged<BlockNode?>? onFocus,
    void Function(BlockDragSession, BlockNode, DropPosition)? onMove,
  }) {
    return MaterialApp(
      home: Scaffold(
        body: BlockTreeEditor(
          roots: roots,
          classNames: const {},
          dio: Dio(),
          focusedNode: null,
          onFocus: onFocus ?? (_) {},
          onDelete: (_) {},
          onMove: onMove ?? (_, _, _) {},
          onAddSibling: () {},
          onAddChild: (_) {},
          onIndent: (_) {},
          onOutdent: (_) {},
          onToggleCollapse: (_) {},
          selectionMode: selectionMode,
          selectedBlocks: selectedBlocks,
          onToggleSelected: onToggleSelected,
          onRangeSelect: onRangeSelect,
          onExitSelection: onExitSelection,
        ),
      ),
    );
  }

  testWidgets(
    'after drop line for an expanded parent renders at subtree bottom and never between parent and child',
    (tester) async {
      tester.view.physicalSize = const Size(900, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);

      final parent = _block('p1', 'Parent');
      final kid = _block('k1', 'Kid');
      parent.children.add(kid);
      kid.parent = parent;
      final middle = _block('m1', 'Middle');
      final last = _block('l1', 'Last');
      final roots = <BlockNode>[parent, middle, last];

      final moves = <(BlockDragSession, BlockNode, DropPosition)>[];
      await tester.pumpWidget(
        StatefulBuilder(
          builder: (context, setState) => treeHost(
            roots: roots,
            onMove: (session, target, position) {
              moves.add((session, target, position));
              setState(
                () => moveBlockSession(roots, session, target, position),
              );
            },
          ),
        ),
      );

      final handleOfLast = find.byWidgetPredicate(
        (w) =>
            w is LongPressDraggable<BlockDragSession> && w.data?.lead == last,
      );
      expect(handleOfLast, findsOneWidget);

      final gesture = await tester.startGesture(tester.getCenter(handleOfLast));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pump();

      final dragTargets = find.byType(DragTarget<BlockDragSession>);
      // 4 row child targets + 4 before lines + 3 subtree-end after lines.
      expect(dragTargets, findsNWidgets(11));
      expect(
        find.byWidgetPredicate(
          (w) => w is AnimatedOpacity && w.opacity == 0.45,
        ),
        findsOneWidget,
      );

      final lineTargets = <Finder>[];
      for (var i = 0; i < dragTargets.evaluate().length; i++) {
        final candidate = dragTargets.at(i);
        if (tester.getSize(candidate).height == 8) lineTargets.add(candidate);
      }
      expect(lineTargets, hasLength(7));

      double leftInset(Finder line) {
        final padding = tester.widget<Padding>(
          find.descendant(of: line, matching: find.byType(Padding)).first,
        );
        return (padding.padding as EdgeInsets).left;
      }

      final parentRect = tester.getRect(_richText('Parent'));
      final kidRect = tester.getRect(_richText('Kid'));
      final middleRect = tester.getRect(_richText('Middle'));

      // Only the `before` line for `kid` sits between parent and kid, and it
      // is indented to kid's bullet offset (depth 1 -> 24 + 24 = 48), never an
      // `after` line for parent (which would start at 0 + 24 = 24).
      final betweenParentAndKid = lineTargets.where((line) {
        final centerDy = tester.getCenter(line).dy;
        return centerDy > parentRect.bottom && centerDy < kidRect.top;
      }).toList();
      expect(betweenParentAndKid, hasLength(1));
      expect(leftInset(betweenParentAndKid.single), 48.0);

      // Below kid and above Middle sit two lines: `after` for `parent` (the
      // subtree-bottom line) followed by `before` for `middle`.
      final afterSubtreeBand =
          lineTargets.where((line) {
            final centerDy = tester.getCenter(line).dy;
            return centerDy > kidRect.bottom && centerDy < middleRect.top;
          }).toList()..sort(
            (a, b) => tester.getCenter(a).dy.compareTo(tester.getCenter(b).dy),
          );
      expect(afterSubtreeBand, hasLength(2));
      expect(leftInset(afterSubtreeBand.first), 24.0);
      expect(leftInset(afterSubtreeBand.last), 24.0);

      await gesture.moveTo(tester.getCenter(afterSubtreeBand.first));
      await tester.pump();
      await gesture.up();
      await tester.pump(const Duration(milliseconds: 200));

      expect(moves, hasLength(1));
      expect(moves.single.$2, same(parent));
      expect(moves.single.$3, DropPosition.after);
      expect(roots, [parent, last, middle]);
      expect(parent.children, [kid]);
      expect(last.parent, isNull);

      // Drag ended cleanly: idle rows are back to their 4 child DragTargets.
      expect(dragTargets, findsNWidgets(4));
    },
  );

  testWidgets('child drop on a row body still nests into that row', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(900, 900);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    final source = _block('s1', 'Source');
    final target = _block('t1', 'Target');
    final roots = <BlockNode>[source, target];
    final moves = <(BlockDragSession, BlockNode, DropPosition)>[];

    await tester.pumpWidget(
      treeHost(
        roots: roots,
        onMove: (session, row, position) => moves.add((session, row, position)),
      ),
    );

    final handleOfSource = find.byWidgetPredicate(
      (w) =>
          w is LongPressDraggable<BlockDragSession> && w.data?.lead == source,
    );
    final gesture = await tester.startGesture(tester.getCenter(handleOfSource));
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump();
    await gesture.moveTo(tester.getCenter(_richText('Target')));
    await tester.pump();
    await gesture.up();
    await tester.pump(const Duration(milliseconds: 200));

    expect(moves, hasLength(1));
    expect(moves.single.$2, same(target));
    expect(moves.single.$3, DropPosition.child);
  });

  testWidgets(
    'Ctrl/Cmd+tap toggles selection callback without focusing block',
    (tester) async {
      final alpha = _block('a1', 'Alpha');
      final beta = _block('b1', 'Beta');
      final toggled = <BlockNode>[];
      final focused = <BlockNode?>[];

      await tester.pumpWidget(
        treeHost(
          roots: [alpha, beta],
          onToggleSelected: toggled.add,
          onFocus: focused.add,
        ),
      );

      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.tap(_richText('Beta'));
      await tester.pump();
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);

      expect(toggled, [beta]);
      expect(focused, isEmpty);
      expect(find.byType(TextField), findsNothing);

      await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
      await tester.tap(_richText('Alpha'));
      await tester.pump();
      await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);

      expect(toggled, [beta, alpha]);
      expect(focused, isEmpty);

      // Plain tap still enters edit focus.
      await tester.tap(_richText('Alpha'));
      await tester.pump();
      expect(focused, [alpha]);
    },
  );

  testWidgets('Shift+tap invokes onRangeSelect instead of editing block', (
    tester,
  ) async {
    final alpha = _block('a1', 'Alpha');
    final beta = _block('b1', 'Beta');
    final ranged = <BlockNode>[];
    final focused = <BlockNode?>[];

    await tester.pumpWidget(
      treeHost(
        roots: [alpha, beta],
        onRangeSelect: ranged.add,
        onFocus: focused.add,
      ),
    );

    await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
    await tester.tap(_richText('Beta'));
    await tester.pump();
    await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);

    expect(ranged, [beta]);
    expect(focused, isEmpty);
    expect(find.byType(TextField), findsNothing);
  });

  testWidgets(
    'contiguous selected rows render one joined rounded card with outer corners only',
    (tester) async {
      final a = _block('a1', 'Alpha');
      final b = _block('b1', 'Beta');
      final c = _block('c1', 'Gamma');
      final d = _block('d1', 'Delta');

      BoxDecoration decorationOf(WidgetTester t, BlockNode block) {
        final container = t.widget<Container>(
          find.byKey(ValueKey('selection-card-${block.node.uuid}')),
        );
        return container.decoration! as BoxDecoration;
      }

      await tester.pumpWidget(
        treeHost(
          roots: [a, b, c, d],
          selectionMode: true,
          selectedBlocks: {a, b, c},
        ),
      );

      final colors = Theme.of(
        tester.element(find.byType(BlockTreeEditor)),
      ).colorScheme;
      final expectedFill = Color.alphaBlend(
        colors.primary.withAlpha((0.08 * 255).round()),
        colors.surfaceContainer,
      );
      final radius12 = Radius.circular(12);

      final first = decorationOf(tester, a);
      expect(first.color, expectedFill);
      expect(
        first.borderRadius,
        BorderRadius.only(topLeft: radius12, topRight: radius12),
      );
      final firstBorder = first.border! as Border;
      expect(firstBorder.top.width, 1);
      expect(firstBorder.bottom.width, 0);
      expect(firstBorder.left.width, 1);
      expect(firstBorder.right.width, 1);

      final middle = decorationOf(tester, b);
      expect(middle.color, expectedFill);
      expect(middle.borderRadius, BorderRadius.zero);
      final middleBorder = middle.border! as Border;
      expect(middleBorder.top.width, 0);
      expect(middleBorder.bottom.width, 0);

      final last = decorationOf(tester, c);
      expect(
        last.borderRadius,
        BorderRadius.only(bottomLeft: radius12, bottomRight: radius12),
      );
      final lastBorder = last.border! as Border;
      expect(lastBorder.top.width, 0);
      expect(lastBorder.bottom.width, 1);

      expect(find.byKey(const ValueKey('selection-card-d1')), findsNothing);

      // Disjoint selection gets separate full-radius single cards.
      await tester.pumpWidget(
        treeHost(
          roots: [a, b, c, d],
          selectionMode: true,
          selectedBlocks: {a, c},
        ),
      );
      expect(decorationOf(tester, a).borderRadius, BorderRadius.circular(12));
      expect(decorationOf(tester, c).borderRadius, BorderRadius.circular(12));
      expect(find.byKey(const ValueKey('selection-card-b1')), findsNothing);
    },
  );
}
