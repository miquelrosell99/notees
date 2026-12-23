import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../data/models/node.dart';
import '../../data/models/property.dart';
import '../../domain/services/collection_group.dart';
import '../../domain/services/collection_sort.dart';
import '../widgets/collection_group_sheet.dart';
import '../widgets/collection_sort_sheet.dart';
import 'collection_grouped_view.dart';
import './node_calendar_view.dart';
import './node_card_view.dart';
import './node_kanban_view.dart';
import './node_list_view.dart';
import './node_pivot_view.dart';
import './node_gantt_view.dart';
import './node_table_view.dart';
import './node_view_mode.dart';

/// Dispatcher widget that renders a collection of nodes according to the
/// selected view mode.
class NodeCollection extends StatefulWidget {
  const NodeCollection({
    super.key,
    required this.mode,
    required this.nodes,
    required this.onNodeTap,
    this.emptyMessage = 'No items',
    this.footer,
    this.favoriteUuids,
    this.onFavoriteToggle,
    this.classIndex,
    this.dateFormat,
    this.propertySchemas = const {},
    this.nodeIndex = const {},
    this.effectiveValues = const {},
    this.surfaceKey = 'collection',
    this.onEnsureRankSchema,
    this.onMoveCard,
    this.onBoardChanged,
    this.carriedPropertyKeys,
    this.onReorderOptions,
  });

  final NodeViewMode mode;
  final List<Node> nodes;
  final ValueChanged<Node> onNodeTap;
  final String emptyMessage;
  final Widget? footer;
  final Set<String>? favoriteUuids;
  final ValueChanged<Node>? onFavoriteToggle;

  /// Class uuid → class node, forwarded to the card view for colored pills.
  final Map<String, Node>? classIndex;

  /// Optional user date-format preference; forwarded to child views.
  final String? dateFormat;

  final Map<String, Property> propertySchemas;
  final Map<String, Node> nodeIndex;
  final Map<String, Map<String, dynamic>> effectiveValues;
  final String surfaceKey;
  final BoardRankSchemaLoader? onEnsureRankSchema;
  final BoardCardMove? onMoveCard;
  final Future<void> Function()? onBoardChanged;
  final Set<String>? carriedPropertyKeys;
  final BoardOptionReorder? onReorderOptions;

  @override
  State<NodeCollection> createState() => _NodeCollectionState();
}

class _NodeCollectionState extends State<NodeCollection> {
  List<CollectionSortSpec> _sortSpecs = const [];
  CollectionGroupSpec? _groupSpec;

  @override
  Widget build(BuildContext context) {
    if (widget.nodes.isEmpty) {
      return Center(child: Text(widget.emptyMessage));
    }
    if (widget.mode == NodeViewMode.kanban ||
        widget.mode == NodeViewMode.pivot ||
        widget.mode == NodeViewMode.gantt) {
      return _buildView(widget.nodes);
    }

    final nodeIndex = <String, Node>{
      ...?widget.classIndex,
      ...widget.nodeIndex,
    };
    final sorted = sortCollectionNodes(
      widget.nodes,
      _sortSpecs,
      propertySchemas: widget.propertySchemas,
      nodeIndex: nodeIndex,
      dateFormat: widget.dateFormat,
    );
    final colors = Theme.of(context).colorScheme;
    return Column(
      children: [
        SizedBox(
          height: 48,
          child: Row(
            children: [
              const SizedBox(width: 16),
              Text(
                '${widget.nodes.length} items',
                style: Theme.of(context).textTheme.labelMedium?.copyWith(
                  color: colors.onSurfaceVariant,
                ),
              ),
              const Spacer(),
              TextButton.icon(
                key: const ValueKey('collection-group'),
                onPressed: () => CollectionGroupSheet.show(
                  context,
                  initialSpec: _groupSpec,
                  fields: availableCollectionGroupFields(
                    widget.nodes,
                    widget.propertySchemas,
                    carriedPropertyKeys: widget.carriedPropertyKeys,
                  ),
                  propertySchemas: widget.propertySchemas,
                  onChanged: (spec) => setState(() => _groupSpec = spec),
                ),
                icon: Icon(MdiIcons.folderMultipleOutline, size: 18),
                label: Text(_groupLabel),
                style: TextButton.styleFrom(
                  minimumSize: const Size(48, 48),
                  tapTargetSize: MaterialTapTargetSize.padded,
                ),
              ),
              TextButton.icon(
                key: const ValueKey('collection-sort'),
                onPressed: () => CollectionSortSheet.show(
                  context,
                  initialSpecs: _sortSpecs,
                  fields: availableCollectionSortFields(
                    widget.nodes,
                    widget.propertySchemas,
                    carriedPropertyKeys: widget.carriedPropertyKeys,
                  ),
                  propertySchemas: widget.propertySchemas,
                  onChanged: (specs) => setState(() => _sortSpecs = specs),
                ),
                icon: Icon(MdiIcons.sort, size: 18),
                label: Text(
                  _sortSpecs.isEmpty ? 'Sort' : 'Sort · ${_sortSpecs.length}',
                ),
                style: TextButton.styleFrom(
                  minimumSize: const Size(48, 48),
                  tapTargetSize: MaterialTapTargetSize.padded,
                ),
              ),
              const SizedBox(width: 8),
            ],
          ),
        ),
        Expanded(child: _buildBody(sorted, nodeIndex)),
      ],
    );
  }

  String get _groupLabel {
    final spec = _groupSpec;
    if (spec == null) return 'Group';
    final label = collectionGroupFieldLabel(spec, widget.propertySchemas);
    final zoom = spec.zoom;
    return zoom == null ? label : '$label · ${collectionDateZoomLabel(zoom)}';
  }

  Widget _buildBody(List<Node> nodes, Map<String, Node> nodeIndex) {
    final spec = _groupSpec;
    if (spec == null) return _buildView(nodes);
    return CollectionGroupedView(
      mode: widget.mode,
      groups: groupCollectionNodes(
        nodes,
        spec,
        propertySchemas: widget.propertySchemas,
        nodeIndex: nodeIndex,
        dateFormat: widget.dateFormat,
      ),
      onNodeTap: widget.onNodeTap,
      favoriteUuids: widget.favoriteUuids,
      onFavoriteToggle: widget.onFavoriteToggle,
      classIndex: widget.classIndex,
      dateFormat: widget.dateFormat,
      propertySchemas: widget.propertySchemas,
    );
  }

  Widget _buildView(List<Node> nodes) {
    return switch (widget.mode) {
      NodeViewMode.list => NodeListView(
        nodes: nodes,
        onNodeTap: widget.onNodeTap,
        footer: widget.footer,
        favoriteUuids: widget.favoriteUuids,
        onFavoriteToggle: widget.onFavoriteToggle,
        dateFormat: widget.dateFormat,
      ),
      NodeViewMode.card => NodeCardView(
        nodes: nodes,
        onNodeTap: widget.onNodeTap,
        favoriteUuids: widget.favoriteUuids,
        onFavoriteToggle: widget.onFavoriteToggle,
        classIndex: widget.classIndex,
        dateFormat: widget.dateFormat,
      ),
      NodeViewMode.table => NodeTableView(
        nodes: nodes,
        onNodeTap: widget.onNodeTap,
        favoriteUuids: widget.favoriteUuids,
        onFavoriteToggle: widget.onFavoriteToggle,
        dateFormat: widget.dateFormat,
        propertySchemas: widget.propertySchemas,
      ),
      NodeViewMode.kanban => NodeKanbanView(
        nodes: nodes,
        onNodeTap: widget.onNodeTap,
        favoriteUuids: widget.favoriteUuids,
        onFavoriteToggle: widget.onFavoriteToggle,
        dateFormat: widget.dateFormat,
        propertySchemas: widget.propertySchemas,
        nodeIndex: widget.nodeIndex,
        surfaceKey: widget.surfaceKey,
        onEnsureRankSchema: widget.onEnsureRankSchema,
        onMoveCard: widget.onMoveCard,
        onBoardChanged: widget.onBoardChanged,
        carriedPropertyKeys: widget.carriedPropertyKeys,
        onReorderOptions: widget.onReorderOptions,
      ),
      NodeViewMode.calendar => NodeCalendarView(
        nodes: nodes,
        onNodeTap: widget.onNodeTap,
        favoriteUuids: widget.favoriteUuids,
        onFavoriteToggle: widget.onFavoriteToggle,
        dateFormat: widget.dateFormat,
      ),
      NodeViewMode.pivot => NodePivotView(
        nodes: nodes,
        onNodeTap: widget.onNodeTap,
        propertySchemas: widget.propertySchemas,
        nodeIndex: {...?widget.classIndex, ...widget.nodeIndex},
        classIndex: widget.classIndex ?? const {},
        effectiveValues: widget.effectiveValues,
      ),
      NodeViewMode.gantt => NodeGanttView(
        nodes: nodes,
        onNodeTap: widget.onNodeTap,
        propertySchemas: widget.propertySchemas,
        effectiveValues: widget.effectiveValues,
      ),
    };
  }
}
