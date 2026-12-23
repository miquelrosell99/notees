import 'package:material_ui/material_ui.dart';

import '../../data/models/node.dart';
import 'widgets/block_tree_editor.dart';

/// Pure helpers for block multi-select, kept widget-free so they are unit
/// testable without pumping the editor.

/// Drops selected blocks that have a selected ancestor, so batch operations
/// (delete, duplicate) are not applied twice to nested selections.
List<BlockNode> effectiveSelection(Set<BlockNode> selected) {
  return selected
      .where((block) => !_hasSelectedAncestor(block, selected))
      .toList();
}

bool _hasSelectedAncestor(BlockNode block, Set<BlockNode> selected) {
  // Guard against cyclic parent links in corrupt server data.
  final seen = <BlockNode>{};
  BlockNode? current = block.parent;
  while (current != null && seen.add(current)) {
    if (selected.contains(current)) return true;
    current = current.parent;
  }
  return false;
}

/// Returns the effective selection (see [effectiveSelection]) in visible tree
/// order (depth-first), so batch indent/outdent/duplicate keep relative order.
List<BlockNode> orderBlocksByTree(
  List<BlockNode> roots,
  Set<BlockNode> selected,
) {
  final effective = effectiveSelection(selected).toSet();
  final ordered = <BlockNode>[];
  final visited = <BlockNode>{};

  void visit(List<BlockNode> nodes) {
    for (final node in nodes) {
      if (!visited.add(node)) continue;
      if (effective.contains(node)) ordered.add(node);
      visit(node.children);
    }
  }

  visit(roots);
  return ordered;
}

bool isDescendantBlock(BlockNode ancestor, BlockNode candidate) {
  final seen = <BlockNode>{};
  BlockNode? current = candidate.parent;
  while (current != null && seen.add(current)) {
    if (current == ancestor) return true;
    current = current.parent;
  }
  return false;
}

bool canDropBlockSession(BlockDragSession session, BlockNode target) {
  return session.blocks.isNotEmpty &&
      session.blocks.every(
        (block) => block != target && !isDescendantBlock(block, target),
      );
}

bool moveBlockSession(
  List<BlockNode> roots,
  BlockDragSession session,
  BlockNode target,
  DropPosition position,
) {
  final moved = orderBlocksByTree(roots, session.blocks.toSet());
  final orderedSession = BlockDragSession(lead: session.lead, blocks: moved);
  if (!canDropBlockSession(orderedSession, target)) return false;
  if (position != DropPosition.child &&
      !(target.parent?.children ?? roots).contains(target)) {
    return false;
  }

  for (final block in moved) {
    if (block.parent == null) {
      roots.remove(block);
    } else {
      block.parent!.children.remove(block);
    }
  }

  final newParent = position == DropPosition.child ? target : target.parent;
  final siblings = newParent?.children ?? roots;
  var insertAt = switch (position) {
    DropPosition.before => siblings.indexOf(target),
    DropPosition.after => siblings.indexOf(target) + 1,
    DropPosition.child => siblings.length,
  };
  for (final block in moved) {
    block.parent = newParent;
    siblings.insert(insertAt, block);
    insertAt += 1;
  }
  if (position == DropPosition.child) target.collapsed = false;
  return true;
}

String listStyleMarker(String style, int number) {
  if (style == 'numbered') return '$number.';
  if (style == 'alpha') {
    var n = number;
    var label = '';
    while (n > 0) {
      n--;
      label = '${String.fromCharCode(97 + n % 26)}$label';
      n ~/= 26;
    }
    return '$label.';
  }
  if (style == 'roman') {
    const values = [1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1];
    const numerals = [
      'm',
      'cm',
      'd',
      'cd',
      'c',
      'xc',
      'l',
      'xl',
      'x',
      'ix',
      'v',
      'iv',
      'i',
    ];
    var n = number;
    var label = '';
    for (var i = 0; i < values.length; i++) {
      while (n >= values[i]) {
        label += numerals[i];
        n -= values[i];
      }
    }
    return '$label.';
  }
  return '';
}

List<String> moveIdBefore(List<String> ids, String movedId, String targetId) {
  final moved = ids.where((id) => id == movedId).toList();
  if (moved.isEmpty || movedId == targetId) return List.of(ids);
  final remaining = ids.where((id) => id != movedId).toList();
  final target = remaining.indexOf(targetId);
  if (target < 0) return List.of(ids);
  remaining.insert(target, movedId);
  return remaining;
}

BlockNode duplicateBlockTree(BlockNode block, {BlockNode? parent}) {
  final source = block.node;
  final copy = BlockNode(
    node: Node(
      id: 0,
      uuid: '',
      name: source.name,
      displayName: source.displayName,
      icon: source.icon,
      color: source.color,
      parentUuid: parent?.node.uuid,
      pageUuid: source.pageUuid,
      sequence: source.sequence,
      isPage: source.isPage,
      isTask: source.isTask,
      isDaily: source.isDaily,
      isMonthly: source.isMonthly,
      isYearly: source.isYearly,
      isTable: source.isTable,
      isAsset: source.isAsset,
      isComment: source.isComment,
      isPrivate: source.isPrivate,
      classes: source.classes,
      classesUuid: source.classesUuid,
      tags: source.tags,
      tagsUuid: source.tagsUuid,
      properties: source.properties,
      children: const [],
      createDate: source.createDate,
      writeDate: source.writeDate,
      isClass: source.isClass,
      isEmbedded: source.isEmbedded,
      listStyle: source.listStyle,
      aliasedNodeId: source.aliasedNodeId,
      coverAssetId: source.coverAssetId,
    ),
    controller: TextEditingController(text: block.controller.text),
    parent: parent,
    isNew: true,
  );
  for (final child in block.children) {
    copy.children.add(duplicateBlockTree(child, parent: copy));
  }
  return copy;
}
