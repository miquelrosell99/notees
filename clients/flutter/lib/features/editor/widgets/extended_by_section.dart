import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/utils/class_icon_resolver.dart';
import '../../../core/utils/node_icon.dart';
import '../../../data/models/class_extender.dart';
import 'page_context_section.dart';

class ExtendedBySection extends StatefulWidget {
  const ExtendedBySection({
    super.key,
    required this.roots,
    required this.onOpenClass,
    this.classStyles = const {},
  });

  final List<ClassExtender> roots;
  final ValueChanged<String> onOpenClass;
  final Map<String, ResolvedClassStyle> classStyles;

  @override
  State<ExtendedBySection> createState() => _ExtendedBySectionState();
}

class _ExtendedBySectionState extends State<ExtendedBySection> {
  final Set<String> _collapsed = {};

  @override
  Widget build(BuildContext context) {
    if (widget.roots.isEmpty) return const SizedBox.shrink();
    return PageContextSection(
      title: 'Extended by',
      icon: MdiIcons.fileTree,
      count: widget.roots.length,
      initiallyExpanded: true,
      child: Column(
        children: [for (final root in widget.roots) _buildNode(root, depth: 0)],
      ),
    );
  }

  Widget _buildNode(ClassExtender extender, {required int depth}) {
    final node = extender.node;
    final hasChildren = extender.children.isNotEmpty;
    final collapsed = _collapsed.contains(node.uuid);
    return Column(
      children: [
        Padding(
          padding: EdgeInsets.only(left: depth * 16),
          child: Row(
            children: [
              SizedBox(
                width: 48,
                height: 48,
                child: hasChildren
                    ? IconButton(
                        key: ValueKey('extended-by-toggle-${node.uuid}'),
                        onPressed: () {
                          HapticFeedback.selectionClick();
                          setState(() {
                            if (collapsed) {
                              _collapsed.remove(node.uuid);
                            } else {
                              _collapsed.add(node.uuid);
                            }
                          });
                        },
                        tooltip: collapsed
                            ? 'Expand ${node.displayName}'
                            : 'Collapse ${node.displayName}',
                        icon: Icon(
                          collapsed
                              ? MdiIcons.chevronRight
                              : MdiIcons.chevronDown,
                          size: 18,
                        ),
                      )
                    : null,
              ),
              Expanded(
                child: Semantics(
                  button: true,
                  label: 'Open ${node.displayName}',
                  child: InkWell(
                    key: ValueKey('extended-by-${node.uuid}'),
                    borderRadius: BorderRadius.circular(8),
                    onTap: () => widget.onOpenClass(node.uuid),
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(minHeight: 48),
                      child: Row(
                        children: [
                          NodeIcon(
                            iconField: node.icon,
                            size: 20,
                            fallbackIcon: MdiIcons.shapeOutline,
                            fallbackColor:
                                widget.classStyles[node.uuid]?.color ??
                                Theme.of(context).colorScheme.primary,
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Text(
                              node.displayName,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: Theme.of(context).textTheme.bodyMedium,
                            ),
                          ),
                          const SizedBox(width: 8),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
        if (hasChildren && !collapsed)
          for (final child in extender.children)
            _buildNode(child, depth: depth + 1),
      ],
    );
  }
}
