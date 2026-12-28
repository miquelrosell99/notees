import 'package:flutter_test/flutter_test.dart';
import 'package:notees/features/peek/models/peek_stack_state.dart';

void main() {
  test('peeking deduplicates to the front and caps at twenty entries', () {
    final s0 = PeekStackState(
      nodeIds: const [],
      collapsedIds: const {},
      isOpen: false,
    );
    final s1 = s0.peek('a').peek('b').peek('a');
    expect(s1.nodeIds, ['a', 'b']);
    expect(s1.isOpen, isTrue);

    var s = s0;
    for (var i = 0; i < 24; i++) {
      s = s.peek('node-$i');
    }
    expect(s.nodeIds, hasLength(20));
    expect(s.nodeIds.first, 'node-23');
    expect(s.nodeIds.last, 'node-4');
  });

  test('collapsed set never outlives stack membership', () {
    var s = PeekStackState(
      nodeIds: const [],
      collapsedIds: const {},
      isOpen: false,
    ).peek('a').peek('b').peek('c');
    s = s.toggleCollapsed('a').toggleCollapsed('b');
    expect(s.collapsedIds, {'a', 'b'});

    s = s.close('a');
    expect(s.nodeIds, ['c', 'b']);
    expect(s.collapsedIds, {'b'});

    s = s.closeOthers('b');
    expect(s.nodeIds, ['b']);
    expect(s.collapsedIds, {'b'});
  });

  test(
    'closing the last card closes the panel and close operations never alter order',
    () {
      final s = PeekStackState(
        nodeIds: const [],
        collapsedIds: const {},
        isOpen: true,
      ).peek('a').peek('b');
      expect(s.nodeIds, ['b', 'a']);

      final closedInactive = s.close('a');
      expect(closedInactive.nodeIds, ['b']);
      expect(closedInactive.isOpen, isTrue);

      final closedLast = closedInactive.close('b');
      expect(closedLast.nodeIds, isEmpty);
      expect(closedLast.isOpen, isFalse);
    },
  );

  test(
    'collapse others keeps the named card expanded and collapses every other card',
    () {
      final s = PeekStackState(
        nodeIds: const [],
        collapsedIds: const {},
        isOpen: true,
      ).peek('a').peek('b').peek('c');
      final collapsed = s.collapseOthers('b');
      expect(collapsed.nodeIds, ['c', 'b', 'a']);
      expect(collapsed.isCollapsed('b'), isFalse);
      expect(collapsed.isCollapsed('a'), isTrue);
      expect(collapsed.isCollapsed('c'), isTrue);

      final expanded = collapsed.expandAll();
      expect(expanded.collapsedIds, isEmpty);
      final allCollapsed = expanded.collapseAll();
      expect(allCollapsed.collapsedIds, {'a', 'b', 'c'});
    },
  );

  test('panel open flag can be toggled explicitly with or without cards', () {
    var s = PeekStackState(
      nodeIds: const [],
      collapsedIds: const {},
      isOpen: false,
    );
    s = s.setPanelOpen(true);
    expect(s.isOpen, isTrue);
    s = s.closeAll();
    expect(s.isOpen, isFalse);
  });
}
