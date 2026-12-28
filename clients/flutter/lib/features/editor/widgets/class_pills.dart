import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:flutter/services.dart';

import '../../../core/constants/system.dart';
import '../../../core/utils/class_icon_resolver.dart';
import '../../../core/utils/class_links.dart';
import '../../../core/utils/node_icon.dart';

bool isClassNonRemovable(String classId) => const {
  SystemClassUuids.year,
  SystemClassUuids.month,
  SystemClassUuids.day,
}.contains(classId);

class ClassPills extends StatelessWidget {
  const ClassPills({
    super.key,
    required this.classIds,
    required this.names,
    required this.styles,
    this.source,
    this.onOpen,
    this.onPeek,
    this.onEdit,
    this.onAdd,
    this.onRemove,
    this.onReorder,
    this.overflow = false,
    this.compact = false,
    this.readOnly = false,
  });

  final List<String> classIds;
  final Map<String, String> names;
  final Map<String, ResolvedClassStyle> styles;
  final Object? source;
  final ValueChanged<String>? onOpen;
  final ValueChanged<String>? onPeek;
  final ValueChanged<String>? onEdit;
  final VoidCallback? onAdd;
  final ValueChanged<String>? onRemove;
  final void Function(String draggedId, String targetId)? onReorder;
  final bool overflow;
  final bool compact;
  final bool readOnly;

  @override
  Widget build(BuildContext context) {
    final inlineIds = inlineLinkedClassIds(source);
    final displayed = [
      for (final id in classIds)
        if (!inlineIds.contains(id)) id,
    ];
    final visible = overflow && displayed.length > 1
        ? displayed.take(1).toList()
        : displayed;
    final extraCount = displayed.length - visible.length;
    return Wrap(
      spacing: compact ? 6 : 8,
      runSpacing: compact ? 6 : 8,
      children: [
        for (final id in visible) _sortablePill(context, id),
        if (extraCount > 0)
          ActionChip(
            avatar: Icon(MdiIcons.dotsHorizontal, size: 16),
            label: Text('+$extraCount'),
            tooltip: 'Show $extraCount more classes',
            visualDensity: VisualDensity.compact,
            onPressed: () => _showAll(context),
          ),
        if (!readOnly && onAdd != null)
          ActionChip(
            avatar: Icon(MdiIcons.plus, size: compact ? 14 : 16),
            label: Text(classIds.isEmpty ? 'Add class' : ''),
            tooltip: 'Add class',
            visualDensity: VisualDensity.compact,
            onPressed: onAdd,
          ),
      ],
    );
  }

  Widget _sortablePill(BuildContext context, String id) {
    final pill = GestureDetector(
      onLongPress: onPeek == null && onEdit == null
          ? null
          : () => _ManagementPill(
              id: id,
              name: names[id] ?? 'Deleted class',
              style: styles[id],
              readOnly: readOnly,
              onOpen: onOpen,
              onPeek: onPeek,
              onEdit: onEdit,
              onRemove: onRemove,
            )._options(context),
      child: _pill(context, id),
    );
    if (readOnly || onReorder == null) return pill;
    return DragTarget<String>(
      onWillAcceptWithDetails: (details) => details.data != id,
      onAcceptWithDetails: (details) => onReorder!(details.data, id),
      builder: (context, candidateData, rejectedData) => AnimatedContainer(
        duration: const Duration(milliseconds: 120),
        decoration: BoxDecoration(
          color: candidateData.isEmpty
              ? null
              : Theme.of(context).colorScheme.primaryContainer,
          borderRadius: BorderRadius.circular(12),
        ),
        child: LongPressDraggable<String>(
          data: id,
          feedback: Material(color: Colors.transparent, child: pill),
          childWhenDragging: Opacity(opacity: 0.35, child: pill),
          child: pill,
        ),
      ),
    );
  }

  Widget _pill(BuildContext context, String id) {
    final colors = Theme.of(context).colorScheme;
    final color = styles[id]?.color ?? colors.primary;
    final name = names[id] ?? 'Deleted class';
    final locked = isClassNonRemovable(id);
    return InputChip(
      avatar: NodeIcon(
        iconField: styles[id]?.iconField,
        size: compact ? 13 : 16,
        fallbackIcon: MdiIcons.shapeOutline,
        fallbackColor: color,
      ),
      label: Text(name),
      labelStyle: TextStyle(color: color),
      backgroundColor: color.withAlpha((0.10 * 255).round()),
      side: BorderSide(color: color.withAlpha((0.30 * 255).round())),
      padding: EdgeInsets.zero,
      visualDensity: VisualDensity.compact,
      onPressed: onOpen == null && onPeek == null
          ? null
          : () {
              if (HardwareKeyboard.instance.isShiftPressed && onPeek != null) {
                onPeek!(id);
              } else {
                onOpen?.call(id);
              }
            },
      onDeleted: readOnly || onRemove == null
          ? null
          : () {
              if (locked) {
                ScaffoldMessenger.of(context).showSnackBar(
                  const SnackBar(
                    content: Text(
                      "Journal classes are identity-bearing — they can't be removed.",
                    ),
                  ),
                );
              } else {
                onRemove!(id);
              }
            },
      deleteIcon: Icon(
        locked ? MdiIcons.lockOutline : MdiIcons.close,
        size: 14,
      ),
      deleteButtonTooltipMessage: locked
          ? "$name can't be removed"
          : 'Remove class $name',
    );
  }

  void _showAll(BuildContext context) {
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                'All classes',
                style: Theme.of(context).textTheme.titleLarge,
              ),
              const SizedBox(height: 12),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  for (final id in classIds)
                    _ManagementPill(
                      id: id,
                      name: names[id] ?? 'Deleted class',
                      style: styles[id],
                      readOnly: readOnly,
                      onOpen: onOpen,
                      onPeek: onPeek,
                      onEdit: onEdit,
                      onRemove: onRemove,
                      onReorder: onReorder,
                    ),
                ],
              ),
              if (!readOnly && onAdd != null) ...[
                const SizedBox(height: 16),
                OutlinedButton.icon(
                  onPressed: () {
                    Navigator.of(sheetContext).pop();
                    onAdd!();
                  },
                  icon: Icon(MdiIcons.plus),
                  label: const Text('Add class'),
                ),
              ],
              const SizedBox(height: 8),
              Text(
                'Drag to reorder. The first class rides the block row.',
                style: Theme.of(context).textTheme.bodySmall,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ManagementPill extends StatelessWidget {
  const _ManagementPill({
    required this.id,
    required this.name,
    required this.style,
    required this.readOnly,
    this.onOpen,
    this.onPeek,
    this.onEdit,
    this.onRemove,
    this.onReorder,
  });

  final String id;
  final String name;
  final ResolvedClassStyle? style;
  final bool readOnly;
  final ValueChanged<String>? onOpen;
  final ValueChanged<String>? onPeek;
  final ValueChanged<String>? onEdit;
  final ValueChanged<String>? onRemove;
  final void Function(String draggedId, String targetId)? onReorder;

  @override
  Widget build(BuildContext context) {
    final color = style?.color ?? Theme.of(context).colorScheme.primary;
    final locked = isClassNonRemovable(id);
    return DragTarget<String>(
      onWillAcceptWithDetails: (details) => !readOnly && details.data != id,
      onAcceptWithDetails: (details) => onReorder?.call(details.data, id),
      builder: (context, candidateData, rejectedData) => LongPressDraggable<String>(
        data: id,
        maxSimultaneousDrags: readOnly || onReorder == null ? 0 : 1,
        feedback: Material(
          color: Colors.transparent,
          child: Chip(label: Text(name)),
        ),
        child: InputChip(
          avatar: NodeIcon(
            iconField: style?.iconField,
            size: 16,
            fallbackIcon: MdiIcons.shapeOutline,
            fallbackColor: color,
          ),
          label: Text(name),
          onPressed: () => _options(context),
          onDeleted: readOnly || onRemove == null
              ? null
              : () {
                  if (locked) {
                    ScaffoldMessenger.of(context).showSnackBar(
                      const SnackBar(
                        content: Text(
                          "Journal classes are identity-bearing — they can't be removed.",
                        ),
                      ),
                    );
                  } else {
                    onRemove!(id);
                  }
                },
          deleteIcon: Icon(
            locked ? MdiIcons.lockOutline : MdiIcons.close,
            size: 14,
          ),
        ),
      ),
    );
  }

  void _options(BuildContext context) {
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(title: Text(name), subtitle: const Text('Class')),
            if (onOpen != null)
              ListTile(
                leading: Icon(MdiIcons.openInApp),
                title: const Text('Open'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onOpen!(id);
                },
              ),
            if (onPeek != null)
              ListTile(
                leading: Icon(MdiIcons.dockRight),
                title: const Text('Peek'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onPeek!(id);
                },
              ),
            if (!readOnly && onEdit != null)
              ListTile(
                leading: Icon(MdiIcons.pencilOutline),
                title: const Text('Edit class'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onEdit!(id);
                },
              ),
          ],
        ),
      ),
    );
  }
}
