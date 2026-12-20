import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/utils/ast_stringifier.dart';
import 'block_tree_editor.dart';
import 'page_context_section.dart';

class TocEntry {
  const TocEntry({
    required this.block,
    required this.label,
    required this.depth,
  });

  final BlockNode block;
  final String label;
  final int depth;
}

String? headingLabelOf(BlockNode block) {
  final ast = contentTokensFromSource(block.node.name);
  if (ast.length != 1 || ast.single['type'] != 'heading') return null;
  final label = astToPlainText(ast).trim();
  return label.isEmpty ? null : label;
}

List<TocEntry> tocEntriesOf(List<BlockNode> roots) {
  final entries = <TocEntry>[];
  final visited = <BlockNode>{};

  void walk(List<BlockNode> nodes, int depth, int remaining) {
    if (remaining <= 0) return;
    for (final block in nodes) {
      if (block.node.isClass || !visited.add(block)) continue;
      final label = headingLabelOf(block);
      if (label != null) {
        entries.add(TocEntry(block: block, label: label, depth: depth));
        walk(block.children, 1, remaining - 1);
      } else {
        walk(block.children, depth, remaining - 1);
      }
    }
  }

  walk(roots, 0, 16);
  return entries;
}

class TableOfContentsSection extends StatelessWidget {
  const TableOfContentsSection({
    super.key,
    required this.roots,
    required this.onJumpToBlock,
  });

  final List<BlockNode> roots;
  final ValueChanged<BlockNode> onJumpToBlock;

  @override
  Widget build(BuildContext context) {
    final entries = tocEntriesOf(roots);
    if (entries.isEmpty) return const SizedBox.shrink();
    return PageContextSection(
      title: 'Table of content',
      icon: MdiIcons.tableOfContents,
      count: entries.length,
      child: Column(
        children: [
          for (final entry in entries)
            Padding(
              padding: EdgeInsets.only(left: entry.depth * 20),
              child: Tooltip(
                message: entry.label,
                child: InkWell(
                  borderRadius: BorderRadius.circular(12),
                  onTap: () {
                    HapticFeedback.selectionClick();
                    onJumpToBlock(entry.block);
                  },
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(minHeight: 48),
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 8),
                        child: Text(
                          entry.label,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: Theme.of(context).textTheme.bodyMedium,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}
