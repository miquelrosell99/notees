import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:notees/data/models/node.dart';
import 'package:notees/features/editor/widgets/ast_rich_text.dart';
import 'package:notees/features/editor/widgets/block_tree_editor.dart';

/// Regression for the "grey box where page content should be" bug: rows must
/// render for every content shape the grammar produces (and for corrupt
/// data), and one bad block must degrade to a quiet placeholder instead of
/// taking down the page body.
///
/// Root cause of the original bug: `_buildRow`'s DragTarget builder closure
/// captured the `content` local by reference, so by the time the builder ran
/// `content` was the DragTarget itself — an infinitely deep widget tree,
/// a stack overflow, and an ErrorWidget over the whole block body. The
/// seeded-repository counterpart of this scenario (real app, real cache)
/// runs in integration_test/screenshots_test.dart, which opens the seeded
/// daily note in the node editor.
void main() {
  BlockNode block(String uuid, String name) => BlockNode(
    node: Node(id: 1, uuid: uuid, name: name, displayName: ''),
    controller: TextEditingController(text: ''),
  );

  Widget host(
    BlockNode root, {
    VoidCallback? onGhostRealize,
    ValueChanged<BlockNode>? onSplitBlock,
    BlockNode? focusedNode,
    List<BlockNode>? roots,
    void Function(BlockNode, BlockNode, bool)? onJoinBlock,
    void Function(BlockNode, String)? onPasteText,
    EditorBodyMode bodyMode = EditorBodyMode.outline,
    Set<BlockNode> stretchedBlocks = const {},
    ValueChanged<BlockNode>? onToggleStretch,
    ValueChanged<BlockNode>? onToggleCollapse,
    bool selectionMode = false,
    Set<BlockNode> selectedBlocks = const {},
    ValueChanged<BlockNode>? onToggleSelected,
    void Function(BlockDragSession, BlockNode, DropPosition)? onMove,
  }) {
    BlockNode? focused = focusedNode;
    return StatefulBuilder(
      builder: (context, setState) => MaterialApp(
        home: Scaffold(
          body: BlockTreeEditor(
            roots: roots ?? [root],
            onGhostRealize: onGhostRealize,
            onSplitBlock: onSplitBlock,
            onJoinBlock: onJoinBlock,
            onPasteText: onPasteText,
            classNames: const {},
            dio: Dio(),
            focusedNode: focused,
            onFocus: (node) => setState(() => focused = node),
            onDelete: (_) {},
            onMove: onMove ?? (_, _, _) {},
            selectionMode: selectionMode,
            selectedBlocks: selectedBlocks,
            onToggleSelected: onToggleSelected,
            onAddSibling: () {},
            onAddChild: (_) {},
            onIndent: (_) {},
            onOutdent: (_) {},
            onToggleCollapse: onToggleCollapse ?? (_) {},
            bodyMode: bodyMode,
            stretchedBlocks: stretchedBlocks,
            onToggleStretch: onToggleStretch,
          ),
        ),
      ),
    );
  }

  /// Matches the plain text accumulated by a RichText (AstRichText renders
  /// through spans, so find.text cannot see it).
  Finder richTextContaining(String text, {bool skipOffstage = true}) =>
      find.byWidgetPredicate(
        (w) => w is RichText && w.text.toPlainText().contains(text),
        skipOffstage: skipOffstage,
      );

  testWidgets('single-token AST blocks render rows', (tester) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"Morning walk: 5km along the river"}]',
    );
    await tester.pumpWidget(host(root));

    expect(
      richTextContaining('Morning walk: 5km along the river'),
      findsOneWidget,
    );
  });

  testWidgets('cyclic children graph renders without overflow', (tester) async {
    final a = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"Alpha"}]',
    );
    final b = block(
      'aaaaaaaa-0000-0000-0000-000000000002',
      '[{"type":"text","text":"Beta"}]',
    );
    a.children.add(b);
    b.parent = a;
    b.children.add(a); // Corrupt cycle back to the root.

    await tester.pumpWidget(host(a));
    await tester.pump();

    expect(richTextContaining('Alpha'), findsOneWidget);
    expect(richTextContaining('Beta'), findsOneWidget);
  });

  testWidgets('every token shape renders', (tester) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"plain "},'
          '{"type":"hard_break"},'
          '{"type":"mention","targetNodeId":"11111111-2222-3333-4444-555555555555","customLabel":"Mention"},'
          '{"type":"class_link","classId":"11111111-2222-3333-4444-555555555555","displayText":"Chip"},'
          '{"type":"typed_link","text":"Typed"},'
          '{"type":"text","text":"see [Link](https://example.com)"},'
          '{"type":"math","expression":"e=mc^2"},'
          '{"type":"quote","children":[{"type":"text","text":"Quoted"}]}]',
    );
    await tester.pumpWidget(host(root));

    expect(richTextContaining('plain'), findsOneWidget);
    expect(richTextContaining('Mention'), findsOneWidget);
    expect(richTextContaining('Chip'), findsOneWidget);
    expect(richTextContaining('Typed'), findsOneWidget);
    // The markdown span renders its label (not the raw `[label](href)`
    // text) — links live inside text tokens per the render grammar.
    expect(richTextContaining('see Link'), findsOneWidget);
    expect(richTextContaining('[Link](https://example.com)'), findsNothing);
    expect(richTextContaining('e=mc^2'), findsOneWidget);
    expect(richTextContaining('Quoted'), findsOneWidget);
  });

  testWidgets('non-linkable markdown hrefs stay literal text', (tester) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"[safe](javascript:alert(1)) and [rel](docs/page)"}]',
    );
    await tester.pumpWidget(host(root));

    expect(
      richTextContaining('[safe](javascript:alert(1)) and [rel](docs/page)'),
      findsOneWidget,
    );
  });

  testWidgets('unknown token types degrade to their text', (tester) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"future_widget","text":"survives"}]',
    );
    await tester.pumpWidget(host(root));

    expect(richTextContaining('survives'), findsOneWidget);
  });

  testWidgets('unparseable content shows the inline placeholder', (
    tester,
  ) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[1,2,3]', // parses to a list with no tokens
    );
    await tester.pumpWidget(host(root));

    expect(find.text('Content unavailable'), findsOneWidget);
  });

  testWidgets('Enter splits while Shift+Enter inserts a hard break', (
    tester,
  ) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"Alpha beta"}]',
    );
    root.controller.text = 'Alpha beta';
    root.controller.selection = const TextSelection.collapsed(offset: 5);
    final splits = <BlockNode>[];
    await tester.pumpWidget(
      host(root, onSplitBlock: splits.add, focusedNode: root),
    );

    await tester.tap(find.byType(TextField));
    root.controller.selection = const TextSelection.collapsed(offset: 5);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    expect(splits, [root]);

    await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
    expect(root.controller.text, 'Alpha\n beta');
    expect(splits, hasLength(1));
  });

  testWidgets('tapping read-only content enters edit mode with field focus', (
    tester,
  ) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"Alpha"}]',
    );
    await tester.pumpWidget(host(root));
    await tester.tap(richTextContaining('Alpha'));
    await tester.pump();
    final editable = tester.widget<EditableText>(find.byType(EditableText));
    expect(editable.focusNode.hasFocus, isTrue);
  });

  test(
    'joining blocks preserves children and paste normalizes every newline',
    () {
      final first = block('aaaaaaaa-0000-0000-0000-000000000001', '[]');
      final second = block('aaaaaaaa-0000-0000-0000-000000000002', '[]');
      final child = block('aaaaaaaa-0000-0000-0000-000000000003', '[]');
      first.controller.text = 'Alpha';
      second.controller.text = 'Beta';
      second.children.add(child);
      child.parent = second;

      final caret = joinBlockIntoTarget(second, first, targetFirst: true);
      expect(first.controller.text, 'AlphaBeta');
      expect(caret, 5);
      expect(first.children, [child]);
      expect(child.parent, first);
      expect(second.children, isEmpty);
      expect(blockPasteLines('one\r\ntwo\rthree\nfour'), [
        'one',
        'two',
        'three',
        'four',
      ]);
    },
  );

  testWidgets('Backspace and Delete join only at collapsed caret boundaries', (
    tester,
  ) async {
    final first = block('aaaaaaaa-0000-0000-0000-000000000001', '[]');
    final second = block('aaaaaaaa-0000-0000-0000-000000000002', '[]');
    first.controller.text = 'Alpha';
    second.controller.text = 'Beta';
    final joins = <(BlockNode, BlockNode, bool)>[];
    await tester.pumpWidget(
      host(
        second,
        roots: [first, second],
        focusedNode: second,
        onJoinBlock: (block, target, targetFirst) =>
            joins.add((block, target, targetFirst)),
      ),
    );
    await tester.tap(find.byType(TextField));
    second.controller.selection = const TextSelection.collapsed(offset: 0);
    await tester.sendKeyEvent(LogicalKeyboardKey.backspace);
    expect(joins, [(second, first, true)]);

    await tester.pumpWidget(
      host(
        first,
        roots: [first, second],
        focusedNode: first,
        onJoinBlock: (block, target, targetFirst) =>
            joins.add((block, target, targetFirst)),
      ),
    );
    await tester.tap(find.byType(TextField));
    first.controller.selection = const TextSelection.collapsed(offset: 5);
    await tester.sendKeyEvent(LogicalKeyboardKey.delete);
    expect(joins.last, (first, second, false));

    first.controller.selection = const TextSelection(
      baseOffset: 1,
      extentOffset: 3,
    );
    await tester.sendKeyEvent(LogicalKeyboardKey.backspace);
    expect(joins, hasLength(2));
  });

  testWidgets(
    'Ctrl+V routes clipboard text through the structural paste seam',
    (tester) async {
      final root = block('aaaaaaaa-0000-0000-0000-000000000001', '[]');
      final pasted = <String>[];
      await tester.pumpWidget(
        host(
          root,
          focusedNode: root,
          onPasteText: (_, text) => pasted.add(text),
        ),
      );
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, (call) async {
            if (call.method == 'Clipboard.getData') {
              return <String, dynamic>{'text': 'first\r\nsecond'};
            }
            return null;
          });
      addTearDown(() {
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(SystemChannels.platform, null);
      });
      await tester.tap(find.byType(TextField));
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyV);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pump();
      expect(pasted, ['first\r\nsecond']);
    },
  );

  testWidgets('list markers derive from the contiguous sibling run', (
    tester,
  ) async {
    final first = block('aaaaaaaa-0000-0000-0000-000000000001', '[]');
    first.node = Node(
      id: 1,
      uuid: first.node.uuid,
      name: '[]',
      displayName: '',
      listStyle: 'numbered',
    );
    final second = block('aaaaaaaa-0000-0000-0000-000000000002', '[]');
    second.node = Node(
      id: 2,
      uuid: second.node.uuid,
      name: '[]',
      displayName: '',
      listStyle: 'numbered',
    );
    final third = block('aaaaaaaa-0000-0000-0000-000000000003', '[]');
    third.node = Node(
      id: 3,
      uuid: third.node.uuid,
      name: '[]',
      displayName: '',
      listStyle: 'alpha',
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: BlockTreeEditor(
            roots: [first, second, third],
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

    expect(find.text('1.'), findsOneWidget);
    expect(find.text('2.'), findsOneWidget);
    expect(find.text('a.'), findsOneWidget);
  });

  testWidgets('collapse and ghost controls have accessible 48dp targets', (
    tester,
  ) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"Parent"}]',
    );
    root.children.add(
      block(
        'aaaaaaaa-0000-0000-0000-000000000002',
        '[{"type":"text","text":"Child"}]',
      ),
    );
    await tester.pumpWidget(host(root, onGhostRealize: () {}));

    final collapse = find.bySemanticsLabel('Collapse block');
    final add = find.byWidgetPredicate(
      (w) => w is Semantics && w.properties.label == 'Add block',
    );
    expect(collapse, findsOneWidget);
    expect(add, findsOneWidget);
    expect(tester.getSize(collapse), const Size(48, 48));
    expect(tester.getSize(add).height, 48);
  });

  testWidgets('prose flattens bullets while outline preserves them', (
    tester,
  ) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"Paragraph"}]',
    );

    await tester.pumpWidget(host(root));
    expect(find.byType(LongPressDraggable<BlockDragSession>), findsOneWidget);

    await tester.pumpWidget(host(root, bodyMode: EditorBodyMode.prose));
    expect(find.byType(LongPressDraggable<BlockDragSession>), findsNothing);
  });

  testWidgets('condensed caps excerpts and stretching restores full content', (
    tester,
  ) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"A long paragraph that should stretch"}]',
    );
    var stretched = false;

    await tester.pumpWidget(
      host(
        root,
        bodyMode: EditorBodyMode.condensed,
        onToggleStretch: (_) => stretched = true,
      ),
    );
    final rich = tester.widget<AstRichText>(
      find.byWidgetPredicate(
        (widget) =>
            widget is AstRichText &&
            widget.source.toString().contains('A long paragraph'),
      ),
    );
    expect(rich.maxLines, 1);

    await tester.tap(find.byTooltip('Stretch block'));
    expect(stretched, isTrue);

    await tester.pumpWidget(
      host(root, bodyMode: EditorBodyMode.condensed, stretchedBlocks: {root}),
    );
    final expanded = tester.widget<AstRichText>(
      find.byWidgetPredicate(
        (widget) =>
            widget is AstRichText &&
            widget.source.toString().contains('A long paragraph'),
      ),
    );
    expect(expanded.maxLines, 100);
  });

  testWidgets('selection handle drags the effective ordered selection', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(900, 1200));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"Parent"}]',
    );
    final nested = block(
      'aaaaaaaa-0000-0000-0000-000000000002',
      '[{"type":"text","text":"Nested"}]',
    );
    root.children.add(nested);
    nested.parent = root;
    final second = block(
      'aaaaaaaa-0000-0000-0000-000000000003',
      '[{"type":"text","text":"Second"}]',
    );
    final target = block(
      'aaaaaaaa-0000-0000-0000-000000000004',
      '[{"type":"text","text":"Target"}]',
    );
    final moves = <(BlockDragSession, BlockNode, DropPosition)>[];
    final toggles = <BlockNode>[];

    await tester.pumpWidget(
      host(
        root,
        roots: [root, second, target],
        selectionMode: true,
        selectedBlocks: {root, nested, second},
        onToggleSelected: toggles.add,
        onMove: (session, target, position) =>
            moves.add((session, target, position)),
      ),
    );

    expect(find.byType(DragTarget<BlockDragSession>), findsNWidgets(4));
    final selectedHandle = find.byWidgetPredicate(
      (widget) =>
          widget is Semantics &&
          widget.properties.label == 'Drag 2 selected blocks',
      skipOffstage: false,
    );
    expect(selectedHandle, findsNWidgets(3));
    expect(
      find.byWidgetPredicate(
        (widget) =>
            widget is Semantics &&
            widget.properties.label == 'Drag 1 selected block',
        skipOffstage: false,
      ),
      findsOneWidget,
    );
    expect(tester.getSize(selectedHandle.first), const Size(48, 48));

    final targetText = richTextContaining('Target', skipOffstage: false);
    await tester.ensureVisible(targetText);
    await tester.pump();
    await tester.tapAt(tester.getCenter(targetText));
    expect(toggles, [target]);

    final gesture = await tester.startGesture(
      tester.getCenter(selectedHandle.last),
    );
    await tester.pump(const Duration(milliseconds: 300));
    await gesture.moveTo(tester.getCenter(targetText));
    await tester.pump();
    expect(find.text('2 blocks'), findsOneWidget);
    // 4 child row targets + 4 before lines + 3 subtree-end after lines: the
    // parent `root` has expanded child `nested`, so `root`'s after line sits
    // at `nested`'s bottom (targeting `root`), never between parent and child.
    expect(find.byType(DragTarget<BlockDragSession>), findsNWidgets(11));
    await gesture.up();
    await tester.pump(const Duration(milliseconds: 300));

    expect(find.byType(DragTarget<BlockDragSession>), findsNWidgets(4));
    expect(moves, hasLength(1));
    expect(moves.single.$1.blocks, [root, second]);
    expect(moves.single.$2, target);
    expect(moves.single.$3, DropPosition.child);
  });

  testWidgets('single-block selection drag uses singular feedback', (
    tester,
  ) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"Only block"}]',
    );
    await tester.pumpWidget(host(root, selectionMode: true));

    final handle = find.byWidgetPredicate(
      (widget) =>
          widget is Semantics &&
          widget.properties.label == 'Drag 1 selected block',
    );
    final gesture = await tester.startGesture(tester.getCenter(handle));
    await tester.pump(const Duration(milliseconds: 300));
    await gesture.moveBy(const Offset(0, 20));
    await tester.pump();
    expect(find.text('1 block'), findsOneWidget);
    expect(find.text('1 blocks'), findsNothing);
    await gesture.up();
    await tester.pump(const Duration(milliseconds: 300));
  });

  testWidgets('reading modes keep a collapsed-subtree expansion affordance', (
    tester,
  ) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[{"type":"text","text":"Parent"}]',
    )..collapsed = true;
    root.children.add(
      block(
        'aaaaaaaa-0000-0000-0000-000000000002',
        '[{"type":"text","text":"Hidden child"}]',
      ),
    );
    var toggled = false;

    await tester.pumpWidget(
      host(
        root,
        bodyMode: EditorBodyMode.condensed,
        onToggleCollapse: (_) => toggled = true,
      ),
    );

    expect(find.text('Hidden child'), findsNothing);
    await tester.tap(find.byTooltip('Expand block'));
    expect(toggled, isTrue);
  });
}
