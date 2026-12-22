import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../data/models/node.dart';
import '../../data/models/property.dart';
import '../../domain/services/collection_group.dart';
import 'node_card_view.dart';
import 'node_list_view.dart';
import 'node_table_view.dart';
import 'node_view_mode.dart';

class CollectionGroupedView extends StatefulWidget {
  const CollectionGroupedView({
    super.key,
    required this.mode,
    required this.groups,
    required this.onNodeTap,
    this.favoriteUuids,
    this.onFavoriteToggle,
    this.classIndex,
    this.dateFormat,
    this.propertySchemas = const {},
  });

  final NodeViewMode mode;
  final List<CollectionGroup> groups;
  final ValueChanged<Node> onNodeTap;
  final Set<String>? favoriteUuids;
  final ValueChanged<Node>? onFavoriteToggle;
  final Map<String, Node>? classIndex;
  final String? dateFormat;
  final Map<String, Property> propertySchemas;

  @override
  State<CollectionGroupedView> createState() => _CollectionGroupedViewState();
}

class _CollectionGroupedViewState extends State<CollectionGroupedView> {
  final _collapsed = <String>{};

  @override
  Widget build(BuildContext context) {
    if (widget.groups.isEmpty) return const Center(child: Text('No groups'));
    return ListView.builder(
      itemCount: widget.groups.length,
      itemBuilder: (context, index) {
        final group = widget.groups[index];
        final collapsed = _collapsed.contains(group.id);
        final colors = Theme.of(context).colorScheme;
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            InkWell(
              onTap: () {
                HapticFeedback.lightImpact();
                setState(() {
                  if (!_collapsed.remove(group.id)) _collapsed.add(group.id);
                });
              },
              child: SizedBox(
                height: 48,
                child: Row(
                  children: [
                    const SizedBox(width: 12),
                    Icon(
                      collapsed ? MdiIcons.chevronRight : MdiIcons.chevronDown,
                      size: 20,
                      color: colors.onSurfaceVariant,
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        group.label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: Theme.of(context).textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 8,
                        vertical: 2,
                      ),
                      decoration: BoxDecoration(
                        color: colors.surfaceContainerHighest,
                        borderRadius: BorderRadius.circular(9),
                      ),
                      child: Text(
                        '${group.items.length}',
                        style: Theme.of(context).textTheme.labelSmall?.copyWith(
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                    ),
                    const SizedBox(width: 12),
                  ],
                ),
              ),
            ),
            if (!collapsed) _buildGroupBody(group),
          ],
        );
      },
    );
  }

  Widget _buildGroupBody(CollectionGroup group) {
    return switch (widget.mode) {
      NodeViewMode.list => NodeListView(
        nodes: group.items,
        onNodeTap: widget.onNodeTap,
        shrinkWrap: true,
        favoriteUuids: widget.favoriteUuids,
        onFavoriteToggle: widget.onFavoriteToggle,
        dateFormat: widget.dateFormat,
      ),
      NodeViewMode.card => NodeCardView(
        nodes: group.items,
        onNodeTap: widget.onNodeTap,
        shrinkWrap: true,
        favoriteUuids: widget.favoriteUuids,
        onFavoriteToggle: widget.onFavoriteToggle,
        classIndex: widget.classIndex,
        dateFormat: widget.dateFormat,
      ),
      NodeViewMode.table => NodeTableView(
        nodes: group.items,
        onNodeTap: widget.onNodeTap,
        shrinkWrap: true,
        favoriteUuids: widget.favoriteUuids,
        onFavoriteToggle: widget.onFavoriteToggle,
        dateFormat: widget.dateFormat,
        propertySchemas: widget.propertySchemas,
      ),
      _ => throw StateError('Grouped ${widget.mode.name} is not supported'),
    };
  }
}
