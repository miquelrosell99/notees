import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:notees/data/models/node.dart';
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
  }) {
    return MaterialApp(
      home: Scaffold(
        body: BlockTreeEditor(
          roots: [root],
          onGhostRealize: onGhostRealize,
          onSplitBlock: onSplitBlock,
          classNames: const {},
          dio: Dio(),
          focusedNode: focusedNode,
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
    );
  }

  /// Matches the plain text accumulated by a RichText (AstRichText renders
  /// through spans, so find.text cannot see it).
  Finder richTextContaining(String text) => find.byWidgetPredicate(
        (w) => w is RichText && w.text.toPlainText().contains(text),
      );

  testWidgets('single-token AST blocks render rows', (tester) async {
    final root = block('aaaaaaaa-0000-0000-0000-000000000001',
        '[{"type":"text","text":"Morning walk: 5km along the river"}]');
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
    final root = block('aaaaaaaa-0000-0000-0000-000000000001',
        '[{"type":"future_widget","text":"survives"}]');
    await tester.pumpWidget(host(root));

    expect(richTextContaining('survives'), findsOneWidget);
  });

  testWidgets('unparseable content shows the inline placeholder', (tester) async {
    final root = block(
      'aaaaaaaa-0000-0000-0000-000000000001',
      '[1,2,3]', // parses to a list with no tokens
    );
    await tester.pumpWidget(host(root));

    expect(find.text('Content unavailable'), findsOneWidget);
  });

  testWidgets('Enter splits while Shift+Enter inserts a hard break', (tester) async {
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

  testWidgets('list markers derive from the contiguous sibling run', (tester) async {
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

  testWidgets('collapse and ghost controls have accessible 48dp targets', (tester) async {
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
}
