import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../core/utils/node_display_name.dart';
import '../../core/utils/node_icon.dart';
import '../../data/models/node.dart';
import '../../data/models/property.dart';
import '../../domain/services/board_rank.dart';
import '../../domain/services/collection_group.dart';
import '../widgets/fleet_card.dart';
import './_view_helpers.dart';

typedef BoardRankSchemaLoader = Future<String?> Function(String? existingId);
typedef BoardCardMove = Future<void> Function(List<BoardPropertyWrite> writes);
typedef BoardOptionReorder =
    Future<void> Function(Property schema, List<SelectionOption> options);

class NodeKanbanView extends StatefulWidget {
  const NodeKanbanView({
    super.key,
    required this.nodes,
    required this.onNodeTap,
    this.favoriteUuids,
    this.onFavoriteToggle,
    this.dateFormat,
    this.propertySchemas = const {},
    this.nodeIndex = const {},
    this.surfaceKey = 'collection',
    this.onEnsureRankSchema,
    this.onMoveCard,
    this.onBoardChanged,
    this.carriedPropertyKeys,
    this.onReorderOptions,
  });

  final List<Node> nodes;
  final ValueChanged<Node> onNodeTap;
  final Set<String>? favoriteUuids;
  final ValueChanged<Node>? onFavoriteToggle;
  final String? dateFormat;
  final Map<String, Property> propertySchemas;
  final Map<String, Node> nodeIndex;
  final String surfaceKey;
  final BoardRankSchemaLoader? onEnsureRankSchema;
  final BoardCardMove? onMoveCard;
  final Future<void> Function()? onBoardChanged;
  final Set<String>? carriedPropertyKeys;
  final BoardOptionReorder? onReorderOptions;

  @override
  State<NodeKanbanView> createState() => _NodeKanbanViewState();
}

class _NodeKanbanViewState extends State<NodeKanbanView> {
  String? _groupByKey;
  String? _rankSchemaId;
  final _collapsed = <String>{};
  final _wipLimits = <String, int>{};
  SharedPreferences? _prefs;
  bool _busy = false;
  String _announcement = '';

  List<Property> get _availableSchemas {
    final carried =
        widget.carriedPropertyKeys ?? collectPropertyKeys(widget.nodes).toSet();
    final schemas = widget.propertySchemas.values.where((schema) {
      return carried.contains(schema.uuid) &&
          (schema.type == 'select' || schema.type == 'multi_select') &&
          schema.options.isNotEmpty;
    }).toList()..sort((a, b) => a.name.compareTo(b.name));
    return schemas;
  }

  @override
  void initState() {
    super.initState();
    _applyDefaultGroup();
    _loadPreferences();
  }

  @override
  void didUpdateWidget(covariant NodeKanbanView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.nodes != oldWidget.nodes ||
        widget.propertySchemas != oldWidget.propertySchemas) {
      _applyDefaultGroup();
    }
  }

  Future<void> _loadPreferences() async {
    final prefs = await SharedPreferences.getInstance();
    if (!mounted) return;
    setState(() {
      _prefs = prefs;
      _rankSchemaId = prefs.getString('board.order.${widget.surfaceKey}');
      _collapsed.addAll(
        prefs.getStringList('board.collapsed.${widget.surfaceKey}') ?? const [],
      );
      for (final group in _buildGroups()) {
        final limit = prefs.getInt(
          'board.wip.${widget.surfaceKey}.${group.id}',
        );
        if (limit != null) _wipLimits[group.id] = limit;
      }
    });
  }

  void _applyDefaultGroup() {
    final available = _availableSchemas;
    if (available.isEmpty) {
      _groupByKey = null;
      return;
    }
    if (_groupByKey != null && available.any((s) => s.uuid == _groupByKey)) {
      return;
    }
    final statusLike = available.firstWhere((schema) {
      final name = schema.name.toLowerCase();
      return name.contains('status') || name.contains('state');
    }, orElse: () => available.first);
    _groupByKey = statusLike.uuid;
  }

  List<CollectionGroup> _buildGroups() {
    final key = _groupByKey;
    if (key == null) {
      return [CollectionGroup(id: 'all', label: 'All', items: widget.nodes)];
    }
    final groups = groupCollectionNodes(
      widget.nodes,
      (kind: CollectionGroupKind.property, schemaId: key, zoom: null),
      propertySchemas: widget.propertySchemas,
      nodeIndex: widget.nodeIndex,
      dateFormat: widget.dateFormat,
      keepEmpty: true,
    );
    final rankId = _rankSchemaId;
    if (rankId != null) {
      for (final group in groups) {
        group.items.sort((a, b) => compareBoardNodes(a, b, rankId));
      }
    }
    return groups;
  }

  Future<void> _openGroupSelector() async {
    final available = _availableSchemas;
    if (available.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('No select properties available')),
      );
      return;
    }
    final result = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (ctx) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          children: [
            Padding(
              padding: const EdgeInsets.all(20),
              child: Text(
                'Group by',
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
            for (final schema in available)
              ListTile(
                title: Text(schema.name),
                trailing: schema.uuid == _groupByKey
                    ? Icon(MdiIcons.check)
                    : null,
                onTap: () => Navigator.of(ctx).pop(schema.uuid),
              ),
          ],
        ),
      ),
    );
    if (result != null) setState(() => _groupByKey = result);
  }

  Future<void> _openCardOrder() async {
    final ranked = _rankSchemaId != null;
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              key: const ValueKey('board-order-automatic'),
              title: const Text('Automatic'),
              subtitle: const Text('Use the collection order'),
              trailing: ranked ? null : Icon(MdiIcons.check),
              onTap: () {
                Navigator.of(ctx).pop();
                _setRanked(false);
              },
            ),
            ListTile(
              key: const ValueKey('board-order-ranked'),
              title: const Text('Ranked'),
              subtitle: const Text('Sync card order through Board rank values'),
              trailing: ranked ? Icon(MdiIcons.check) : null,
              onTap: () {
                Navigator.of(ctx).pop();
                _setRanked(true);
              },
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _setRanked(bool ranked) async {
    if (!ranked) {
      setState(() => _rankSchemaId = null);
      await _prefs?.remove('board.order.${widget.surfaceKey}');
      return;
    }
    final loader = widget.onEnsureRankSchema;
    if (loader == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Ranked ordering needs a synced workspace'),
        ),
      );
      return;
    }
    final schemaId = await loader(_rankSchemaId);
    if (schemaId == null || !mounted) return;
    setState(() => _rankSchemaId = schemaId);
    await _prefs?.setString('board.order.${widget.surfaceKey}', schemaId);
  }

  void _toggleCollapsed(String groupId) {
    HapticFeedback.lightImpact();
    setState(() {
      if (!_collapsed.remove(groupId)) _collapsed.add(groupId);
      _prefs?.setStringList(
        'board.collapsed.${widget.surfaceKey}',
        _collapsed.toList()..sort(),
      );
    });
  }

  Future<void> _moveColumn(CollectionGroup group, int delta) async {
    final schema = widget.propertySchemas[_groupByKey];
    final writer = widget.onReorderOptions;
    if (schema == null || writer == null) return;
    final optionId = _targetGroupId(group);
    final options = schema.options.toList()
      ..sort((a, b) => a.sequence.compareTo(b.sequence));
    final index = options.indexWhere((option) => option.uuid == optionId);
    final target = index + delta;
    if (index < 0 || target < 0 || target >= options.length) return;
    final moved = options.removeAt(index);
    options.insert(target, moved);
    await writer(schema, options);
    await widget.onBoardChanged?.call();
    if (mounted) {
      setState(() {
        _announcement = 'Moved ${group.label} ${delta < 0 ? 'left' : 'right'}';
      });
    }
  }

  Future<void> _setWipLimit(CollectionGroup group) async {
    final controller = TextEditingController(
      text: _wipLimits[group.id]?.toString() ?? '',
    );
    final raw = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('WIP limit · ${group.label}'),
        content: TextField(
          key: const ValueKey('board-wip-input'),
          controller: controller,
          autofocus: true,
          keyboardType: TextInputType.number,
          decoration: const InputDecoration(
            labelText: 'Maximum cards',
            helperText: 'Leave empty for no limit. Excess only warns.',
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('Cancel'),
          ),
          FilledButton(
            key: const ValueKey('board-wip-save'),
            onPressed: () => Navigator.of(ctx).pop(controller.text.trim()),
            child: const Text('Save'),
          ),
        ],
      ),
    );
    WidgetsBinding.instance.addPostFrameCallback((_) => controller.dispose());
    if (raw == null) return;
    final value = int.tryParse(raw);
    setState(() {
      if (value == null || value <= 0) {
        _wipLimits.remove(group.id);
        _prefs?.remove('board.wip.${widget.surfaceKey}.${group.id}');
      } else {
        _wipLimits[group.id] = value;
        _prefs?.setInt('board.wip.${widget.surfaceKey}.${group.id}', value);
      }
    });
  }

  String? _targetGroupId(CollectionGroup group) {
    if (group.id == 'all') return null;
    return group.id.substring(group.id.lastIndexOf(':') + 1);
  }

  Future<void> _moveCard(
    Node dragged,
    CollectionGroup target,
    int? targetIndex,
  ) async {
    if (_busy || _groupByKey == null) return;
    final schema = widget.propertySchemas[_groupByKey]!;
    final targetId = _targetGroupId(target);
    final sourceId = boardOptionIdOf(dragged, schema);
    if (sourceId == targetId && _rankSchemaId == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text(
            'Automatic order is the collection order. Enable Ranked to reorder within a column.',
          ),
        ),
      );
      return;
    }
    final currentTarget = target.items;
    final sourceIndex = currentTarget.indexWhere(
      (node) => node.uuid == dragged.uuid,
    );
    var effectiveIndex = targetIndex;
    if (effectiveIndex != null &&
        sourceIndex >= 0 &&
        sourceIndex < effectiveIndex) {
      effectiveIndex -= 1;
    }
    final plan = planBoardMove(
      nodes: widget.nodes,
      draggedId: dragged.uuid,
      groupSchema: schema,
      targetGroupId: targetId,
      targetIndex: effectiveIndex,
      rankSchemaId: _rankSchemaId,
    );
    if (plan.isNoop) {
      if (plan.notice != null) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(plan.notice!)));
      }
      return;
    }
    final writer = widget.onMoveCard;
    if (writer == null) return;
    setState(() => _busy = true);
    try {
      await writer(plan.writes);
      await widget.onBoardChanged?.call();
      if (mounted) {
        setState(() {
          _announcement =
              'Moved ${resolveNodeDisplayName(dragged)} to ${target.label}';
        });
      }
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Could not move card: $error')));
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final groups = _buildGroups();
    final groupLabel = _groupByKey == null
        ? '${widget.nodes.length} items'
        : 'Grouped by ${widget.propertySchemas[_groupByKey]?.name}';
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 8, 0),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  groupLabel,
                  style: Theme.of(context).textTheme.labelMedium,
                ),
              ),
              TextButton(
                key: const ValueKey('board-card-order'),
                onPressed: _openCardOrder,
                child: Text(_rankSchemaId == null ? 'Automatic' : 'Ranked'),
              ),
              IconButton(
                icon: Icon(MdiIcons.folderMultipleOutline),
                tooltip: 'Group by property',
                onPressed: _openGroupSelector,
              ),
            ],
          ),
        ),
        SizedBox(
          height: 0,
          child: Semantics(liveRegion: true, child: Text(_announcement)),
        ),
        Expanded(
          child: ListView.separated(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            scrollDirection: Axis.horizontal,
            itemCount: groups.length,
            separatorBuilder: (_, _) => const SizedBox(width: 12),
            itemBuilder: (context, index) {
              final group = groups[index];
              final collapsed = _collapsed.contains(group.id);
              return _KanbanColumn(
                group: group,
                collapsed: collapsed,
                onToggleCollapsed: () => _toggleCollapsed(group.id),
                onDrop: (node, targetIndex) =>
                    _moveCard(node, group, targetIndex),
                onAdjacent: (node, delta) {
                  final target = groups[index + delta];
                  _moveCard(node, target, null);
                },
                onMoveColumn: (delta) => _moveColumn(group, delta),
                onSetWipLimit: widget.onReorderOptions == null
                    ? null
                    : () => _setWipLimit(group),
                wipLimit: _wipLimits[group.id],
                onNodeTap: widget.onNodeTap,
                favoriteUuids: widget.favoriteUuids,
                onFavoriteToggle: widget.onFavoriteToggle,
                dateFormat: widget.dateFormat,
                readOnly: widget.onMoveCard == null || _busy,
              );
            },
          ),
        ),
      ],
    );
  }
}

class _KanbanColumn extends StatelessWidget {
  const _KanbanColumn({
    required this.group,
    required this.collapsed,
    required this.onToggleCollapsed,
    required this.onDrop,
    required this.onAdjacent,
    required this.onMoveColumn,
    required this.onSetWipLimit,
    required this.wipLimit,
    required this.onNodeTap,
    required this.readOnly,
    this.favoriteUuids,
    this.onFavoriteToggle,
    this.dateFormat,
  });

  final CollectionGroup group;
  final bool collapsed;
  final VoidCallback onToggleCollapsed;
  final void Function(Node node, int? index) onDrop;
  final void Function(Node node, int delta) onAdjacent;
  final ValueChanged<int> onMoveColumn;
  final VoidCallback? onSetWipLimit;
  final int? wipLimit;
  final ValueChanged<Node> onNodeTap;
  final bool readOnly;
  final Set<String>? favoriteUuids;
  final ValueChanged<Node>? onFavoriteToggle;
  final String? dateFormat;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      key: ValueKey('board-column-${group.id}'),
      width: 260,
      decoration: BoxDecoration(
        color: colors.surfaceContainerHighest.withAlpha((0.4 * 255).round()),
        borderRadius: BorderRadius.circular(16),
      ),
      child: Column(
        children: [
          SizedBox(
            height: 48,
            child: Row(
              children: [
                IconButton(
                  tooltip: collapsed
                      ? 'Expand ${group.label}'
                      : 'Collapse ${group.label}',
                  icon: Icon(
                    collapsed ? MdiIcons.chevronRight : MdiIcons.chevronDown,
                  ),
                  onPressed: onToggleCollapsed,
                ),
                Expanded(
                  child: Text(
                    group.label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                ),
                Container(
                  margin: const EdgeInsets.only(right: 4),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 2,
                  ),
                  decoration: BoxDecoration(
                    color: wipLimit != null && group.items.length > wipLimit!
                        ? colors.errorContainer
                        : colors.surfaceContainerHighest,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: Text(
                    wipLimit == null
                        ? '${group.items.length}'
                        : '${group.items.length}/$wipLimit',
                    style: Theme.of(context).textTheme.labelSmall?.copyWith(
                      color: wipLimit != null && group.items.length > wipLimit!
                          ? colors.onErrorContainer
                          : null,
                      fontWeight:
                          wipLimit != null && group.items.length > wipLimit!
                          ? FontWeight.w700
                          : null,
                    ),
                  ),
                ),
                if (onSetWipLimit != null)
                  PopupMenuButton<String>(
                    tooltip: 'Column actions ${group.label}',
                    icon: Icon(MdiIcons.dotsHorizontal, size: 20),
                    itemBuilder: (context) => [
                      PopupMenuItem(
                        value: 'left',
                        child: const Text('Move column left'),
                      ),
                      PopupMenuItem(
                        value: 'right',
                        child: const Text('Move column right'),
                      ),
                      const PopupMenuItem(
                        value: 'wip',
                        child: Text('Set WIP limit'),
                      ),
                    ],
                    onSelected: (value) {
                      if (value == 'left') onMoveColumn(-1);
                      if (value == 'right') onMoveColumn(1);
                      if (value == 'wip') onSetWipLimit?.call();
                    },
                  ),
              ],
            ),
          ),
          if (!collapsed)
            Expanded(
              child: DragTarget<Node>(
                onAcceptWithDetails: (details) => onDrop(details.data, null),
                builder: (context, candidateData, rejectedData) => Container(
                  color: candidateData.isEmpty
                      ? null
                      : colors.primaryContainer.withAlpha((0.25 * 255).round()),
                  child: ListView.builder(
                    padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
                    itemCount: group.items.length,
                    itemBuilder: (context, index) {
                      final node = group.items[index];
                      return Padding(
                        padding: const EdgeInsets.only(bottom: 8),
                        child: _KanbanCard(
                          key: ValueKey('board-card-${node.uuid}'),
                          node: node,
                          index: index,
                          onDrop: onDrop,
                          onAdjacent: onAdjacent,
                          onTap: () => onNodeTap(node),
                          isFavorite:
                              favoriteUuids?.contains(node.uuid) ?? false,
                          onFavoriteToggle: onFavoriteToggle == null
                              ? null
                              : () => onFavoriteToggle!(node),
                          dateFormat: dateFormat,
                          readOnly: readOnly,
                        ),
                      );
                    },
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _KanbanCard extends StatefulWidget {
  const _KanbanCard({
    super.key,
    required this.node,
    required this.index,
    required this.onDrop,
    required this.onAdjacent,
    required this.onTap,
    required this.readOnly,
    this.isFavorite = false,
    this.onFavoriteToggle,
    this.dateFormat,
  });

  final Node node;
  final int index;
  final void Function(Node node, int? index) onDrop;
  final void Function(Node node, int delta) onAdjacent;
  final VoidCallback onTap;
  final bool readOnly;
  final bool isFavorite;
  final VoidCallback? onFavoriteToggle;
  final String? dateFormat;

  @override
  State<_KanbanCard> createState() => _KanbanCardState();
}

class _KanbanCardState extends State<_KanbanCard> {
  final _focusNode = FocusNode();

  @override
  void dispose() {
    _focusNode.dispose();
    super.dispose();
  }

  void _key(KeyEvent event) {
    if (widget.readOnly ||
        event is! KeyDownEvent ||
        !HardwareKeyboard.instance.isAltPressed) {
      return;
    }
    if (event.logicalKey == LogicalKeyboardKey.arrowLeft) {
      widget.onAdjacent(widget.node, -1);
    } else if (event.logicalKey == LogicalKeyboardKey.arrowRight) {
      widget.onAdjacent(widget.node, 1);
    } else if (event.logicalKey == LogicalKeyboardKey.arrowUp) {
      widget.onDrop(widget.node, widget.index - 1);
    } else if (event.logicalKey == LogicalKeyboardKey.arrowDown) {
      widget.onDrop(widget.node, widget.index + 1);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final card = FleetCard(
      onTap: widget.onTap,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                NodeIcon(
                  iconField: widget.node.icon,
                  fallbackIcon: iconForNode(widget.node),
                  size: 18,
                  fallbackColor: colors.onSurfaceVariant,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    resolveNodeDisplayName(
                      widget.node,
                      dateFormat: widget.dateFormat,
                    ),
                    style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                if (widget.onFavoriteToggle != null)
                  IconButton(
                    icon: Icon(
                      widget.isFavorite ? MdiIcons.star : MdiIcons.starOutline,
                      size: 18,
                      color: widget.isFavorite
                          ? colors.primary
                          : colors.onSurfaceVariant,
                    ),
                    tooltip: widget.isFavorite
                        ? 'Remove favorite'
                        : 'Add favorite',
                    onPressed: () {
                      HapticFeedback.lightImpact();
                      widget.onFavoriteToggle?.call();
                    },
                  ),
              ],
            ),
            if (widget.node.classes.isNotEmpty ||
                widget.node.tags.isNotEmpty) ...[
              const SizedBox(height: 8),
              _CardChips(node: widget.node),
            ],
          ],
        ),
      ),
    );
    final interactive = KeyboardListener(
      focusNode: _focusNode,
      onKeyEvent: _key,
      child: Semantics(
        label:
            '${resolveNodeDisplayName(widget.node)}. Alt arrow keys move this card.',
        child: card,
      ),
    );
    if (widget.readOnly) return interactive;
    return DragTarget<Node>(
      onAcceptWithDetails: (details) =>
          widget.onDrop(details.data, widget.index),
      builder: (context, candidateData, rejectedData) =>
          LongPressDraggable<Node>(
            data: widget.node,
            delay: const Duration(milliseconds: 250),
            feedback: Material(
              color: colors.surfaceContainer,
              borderRadius: BorderRadius.circular(20),
              child: SizedBox(
                width: 236,
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Text(resolveNodeDisplayName(widget.node)),
                ),
              ),
            ),
            childWhenDragging: Opacity(opacity: 0.4, child: interactive),
            child: interactive,
          ),
    );
  }
}

class _CardChips extends StatelessWidget {
  const _CardChips({required this.node});

  final Node node;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final chips = <Widget>[
      if (node.isTask)
        _Chip('Task', colors.primaryContainer, colors.onPrimaryContainer),
      if (node.isJournal)
        _Chip(
          'Journal',
          colors.secondaryContainer,
          colors.onSecondaryContainer,
        ),
      if (node.classes.isNotEmpty)
        _Chip(
          '${node.classes.length}',
          colors.surfaceContainerHighest,
          colors.onSurfaceVariant,
        ),
    ];
    return Wrap(spacing: 6, runSpacing: 6, children: chips);
  }
}

class _Chip extends StatelessWidget {
  const _Chip(this.label, this.backgroundColor, this.foregroundColor);

  final String label;
  final Color backgroundColor;
  final Color foregroundColor;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: backgroundColor,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Text(
        label,
        style: Theme.of(context).textTheme.labelSmall?.copyWith(
          color: foregroundColor,
          fontWeight: FontWeight.w500,
        ),
      ),
    );
  }
}
