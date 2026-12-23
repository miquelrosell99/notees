import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/features/editor/selection_utils.dart';
import 'package:notees/features/editor/widgets/block_tree_editor.dart';

BlockNode _block(String uuid) => BlockNode(
  node: Node(id: 0, uuid: uuid, name: '', displayName: uuid),
  controller: TextEditingController(),
);

void main() {
  // Tree under test:
  //   a
  //     b
  //     c
  //       d
  //   e
  late BlockNode a, b, c, d, e;
  late List<BlockNode> roots;

  setUp(() {
    a = _block('a');
    b = _block('b');
    c = _block('c');
    d = _block('d');
    e = _block('e');
    a.children.addAll([b, c]);
    b.parent = a;
    c.parent = a;
    c.children.add(d);
    d.parent = c;
    roots = [a, e];
  });

  group('effectiveSelection', () {
    test('drops blocks with a selected ancestor', () {
      expect(effectiveSelection({a, c}), [a]);
      expect(effectiveSelection({a, b, c, d}), [a]);
    });

    test('keeps nested selection when the ancestor is not selected', () {
      expect(effectiveSelection({b, d}), unorderedEquals([b, d]));
    });

    test('drops a block whose ancestor is selected', () {
      expect(effectiveSelection({c, d}), [c]);
    });

    test('keeps siblings across different parents', () {
      expect(effectiveSelection({b, e}), unorderedEquals([b, e]));
    });

    test('returns empty for empty input', () {
      expect(effectiveSelection({}), isEmpty);
    });
  });

  group('orderBlocksByTree', () {
    test('returns the selection in visible depth-first order', () {
      expect(orderBlocksByTree(roots, {e, b, c}), [b, c, e]);
    });

    test('applies effectiveSelection before ordering', () {
      expect(orderBlocksByTree(roots, {a, c, e}), [a, e]);
    });

    test('returns empty when nothing is selected', () {
      expect(orderBlocksByTree(roots, {}), isEmpty);
    });
  });

  group('moveBlockSession', () {
    test('deduplicates nested selections and keeps document order', () {
      final target = _block('target');
      roots.add(target);

      final moved = moveBlockSession(
        roots,
        BlockDragSession(lead: e, blocks: [e, a, c]),
        target,
        DropPosition.before,
      );

      expect(moved, isTrue);
      expect(roots, [a, e, target]);
      expect(a.children, [b, c]);
      expect(c.children, [d]);
      expect(a.parent, isNull);
      expect(e.parent, isNull);
    });

    test('moves selections from different parents in visible order', () {
      final moved = moveBlockSession(
        roots,
        BlockDragSession(lead: e, blocks: [e, b]),
        c,
        DropPosition.before,
      );

      expect(moved, isTrue);
      expect(roots, [a]);
      expect(a.children, [b, e, c]);
      expect(b.parent, a);
      expect(e.parent, a);
      expect(c.children, [d]);
    });

    test('appends child drops in order and expands the target', () {
      c.collapsed = true;

      final moved = moveBlockSession(
        roots,
        BlockDragSession(lead: b, blocks: [e, b]),
        c,
        DropPosition.child,
      );

      expect(moved, isTrue);
      expect(roots, [a]);
      expect(a.children, [c]);
      expect(c.children, [d, b, e]);
      expect(b.parent, c);
      expect(e.parent, c);
      expect(c.collapsed, isFalse);
    });

    test('preserves the existing single-block before and after moves', () {
      expect(
        moveBlockSession(
          roots,
          BlockDragSession(lead: b, blocks: [b]),
          c,
          DropPosition.after,
        ),
        isTrue,
      );
      expect(a.children, [c, b]);

      expect(
        moveBlockSession(
          roots,
          BlockDragSession(lead: b, blocks: [b]),
          c,
          DropPosition.before,
        ),
        isTrue,
      );
      expect(a.children, [b, c]);
    });

    test('rejects self and descendant drops without changing the tree', () {
      for (final target in [a, b, d]) {
        expect(
          canDropBlockSession(
            BlockDragSession(lead: a, blocks: [a, e]),
            target,
          ),
          isFalse,
        );
      }

      expect(
        moveBlockSession(
          roots,
          BlockDragSession(lead: a, blocks: [a]),
          d,
          DropPosition.child,
        ),
        isFalse,
      );
      expect(roots, [a, e]);
      expect(a.children, [b, c]);
      expect(c.children, [d]);
      expect(d.parent, c);
    });
  });

  test('list markers cover numbered, alphabetical, and Roman sequences', () {
    expect(listStyleMarker('numbered', 3), '3.');
    expect(listStyleMarker('alpha', 1), 'a.');
    expect(listStyleMarker('alpha', 26), 'z.');
    expect(listStyleMarker('alpha', 27), 'aa.');
    expect(listStyleMarker('roman', 4), 'iv.');
    expect(listStyleMarker('roman', 9), 'ix.');
    expect(listStyleMarker('roman', 14), 'xiv.');
    expect(listStyleMarker('bullet', 1), isEmpty);
  });

  test('class ids move before their target without losing members', () {
    expect(moveIdBefore(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b']);
    expect(moveIdBefore(['a', 'b', 'c'], 'a', 'c'), ['b', 'a', 'c']);
    expect(moveIdBefore(['a', 'b', 'c'], 'b', 'c'), ['a', 'b', 'c']);
    expect(moveIdBefore(['a', 'b', 'c'], 'missing', 'a'), ['a', 'b', 'c']);
  });

  test('nested duplication preserves the parent and descendant links', () {
    final copy = duplicateBlockTree(c, parent: c.parent);

    expect(copy.parent, a);
    expect(copy.node.uuid, isEmpty);
    expect(copy.children.single.node.uuid, isEmpty);
    expect(copy.children.single.parent, copy);
    expect(copy.controller.text, c.controller.text);
  });
}
