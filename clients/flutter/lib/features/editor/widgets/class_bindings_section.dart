import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../data/models/property.dart';
import '../../home/providers/open_nodes_provider.dart';
import 'add_property_row.dart';
import 'page_context_section.dart';

class ClassBindingsSection extends StatefulWidget {
  const ClassBindingsSection({
    super.key,
    required this.direct,
    required this.inherited,
    required this.candidates,
    required this.onUpdate,
    required this.onBind,
    required this.onCreate,
    required this.onRemove,
    required this.onOpenDefinition,
  });

  final List<ClassBinding> direct;
  final List<ClassBinding> inherited;
  final List<Property> candidates;
  final Future<void> Function(
    ClassBinding binding, {
    bool? active,
    bool? pinned,
    bool? showInNodeRows,
  })
  onUpdate;
  final Future<void> Function(Property property) onBind;
  final Future<void> Function(String initialName) onCreate;
  final Future<void> Function(ClassBinding binding) onRemove;
  final Future<void> Function(ClassBinding binding) onOpenDefinition;

  @override
  State<ClassBindingsSection> createState() => _ClassBindingsSectionState();
}

class _ClassBindingsSectionState extends State<ClassBindingsSection> {
  String? _busy;

  Future<void> _run(String key, Future<void> Function() action) async {
    if (_busy != null) return;
    HapticFeedback.lightImpact();
    setState(() => _busy = key);
    try {
      await action();
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Could not update binding: $error')),
      );
    } finally {
      if (mounted) setState(() => _busy = null);
    }
  }

  void _showOptions(ClassBinding binding) {
    final openNodes = maybeOpenNodes(context);
    final clearance = openNodes == null || openNodes.entries.isEmpty
        ? 0.0
        : openNodes.expanded
        ? 112.0
        : 40.0;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: Padding(
          padding: EdgeInsets.only(bottom: clearance),
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                ListTile(
                  leading: Icon(_propertyIcon(binding.propertyType)),
                  title: Text(binding.propertyName),
                  subtitle: Text(binding.propertyType),
                ),
                SwitchListTile(
                  key: ValueKey('binding-active-${binding.propertyUuid}'),
                  title: const Text('Active binding'),
                  subtitle: const Text('Offer this property on class members'),
                  value: binding.active,
                  onChanged: (value) {
                    Navigator.of(sheetContext).pop();
                    _run(
                      'active-${binding.propertyUuid}',
                      () => widget.onUpdate(binding, active: value),
                    );
                  },
                ),
                SwitchListTile(
                  key: ValueKey('binding-pinned-${binding.propertyUuid}'),
                  title: const Text('Pinned'),
                  subtitle: const Text('Place this property in the first tier'),
                  value: binding.pinned,
                  onChanged: (value) {
                    Navigator.of(sheetContext).pop();
                    _run(
                      'pinned-${binding.propertyUuid}',
                      () => widget.onUpdate(binding, pinned: value),
                    );
                  },
                ),
                SwitchListTile(
                  key: ValueKey('binding-preview-${binding.propertyUuid}'),
                  title: const Text('Show in node rows'),
                  subtitle: const Text(
                    'Preview values in picker and search rows',
                  ),
                  value: binding.showInNodeRows,
                  onChanged: (value) {
                    Navigator.of(sheetContext).pop();
                    _run(
                      'preview-${binding.propertyUuid}',
                      () => widget.onUpdate(binding, showInNodeRows: value),
                    );
                  },
                ),
                ListTile(
                  key: ValueKey('binding-settings-${binding.propertyUuid}'),
                  leading: Icon(MdiIcons.cogOutline),
                  title: const Text('Property settings'),
                  subtitle: const Text('Edit the shared property definition'),
                  onTap: () {
                    Navigator.of(sheetContext).pop();
                    _run(
                      'definition-${binding.propertyUuid}',
                      () => widget.onOpenDefinition(binding),
                    );
                  },
                ),
                if (!binding.isSystem)
                  ListTile(
                    key: ValueKey('binding-remove-${binding.propertyUuid}'),
                    leading: Icon(
                      MdiIcons.closeCircleOutline,
                      color: Theme.of(context).colorScheme.error,
                    ),
                    title: Text(
                      'Remove from class',
                      style: TextStyle(
                        color: Theme.of(context).colorScheme.error,
                      ),
                    ),
                    subtitle: const Text('Nodes keep their authored values'),
                    onTap: () {
                      Navigator.of(sheetContext).pop();
                      _confirmRemove(binding);
                    },
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Future<void> _confirmRemove(ClassBinding binding) async {
    HapticFeedback.mediumImpact();
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Remove from class'),
        content: Text(
          'Remove "${binding.propertyName}" from this class? Nodes keep their authored values; the property stops being offered here.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            key: const ValueKey('confirm-remove-binding'),
            style: FilledButton.styleFrom(
              backgroundColor: Theme.of(context).colorScheme.errorContainer,
              foregroundColor: Theme.of(context).colorScheme.onErrorContainer,
            ),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('Remove from class'),
          ),
        ],
      ),
    );
    if (confirmed == true && mounted) {
      await _run(
        'remove-${binding.propertyUuid}',
        () => widget.onRemove(binding),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        PageContextSection(
          title: 'Class properties',
          icon: MdiIcons.formatListBulletedSquare,
          count: widget.direct.length,
          initiallyExpanded: true,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (widget.direct.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  child: Text(
                    'No property bindings.',
                    style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                      color: Theme.of(context).colorScheme.onSurfaceVariant,
                    ),
                  ),
                ),
              for (final binding in widget.direct)
                _BindingRow(
                  binding: binding,
                  enabled: _busy == null,
                  onUpdate: widget.onUpdate,
                  onRun: _run,
                  onOptions: () => _showOptions(binding),
                  onRemove: () => _confirmRemove(binding),
                ),
              const SizedBox(height: 8),
              AddPropertyRow(
                label: 'Bind property',
                properties: widget.candidates,
                boundClassNames: const {},
                existingNames: {
                  for (final binding in widget.direct) binding.propertyName,
                  for (final binding in widget.inherited) binding.propertyName,
                  for (final property in widget.candidates) property.name,
                },
                onSelected: (property) => _run(
                  'bind-${property.uuid}',
                  () => widget.onBind(property),
                ),
                onCreate: (name) =>
                    _run('create-binding', () => widget.onCreate(name)),
              ),
            ],
          ),
        ),
        if (_busy != null)
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 4),
            child: LinearProgressIndicator(minHeight: 2),
          ),
        if (widget.inherited.isNotEmpty) ...[
          const SizedBox(height: 8),
          PageContextSection(
            title: 'Inherited',
            icon: MdiIcons.familyTree,
            count: widget.inherited.length,
            child: Column(
              children: [
                for (final binding in widget.inherited)
                  _InheritedBindingRow(
                    binding: binding,
                    enabled: _busy == null,
                    onOpenDefinition: () => _run(
                      'definition-${binding.propertyUuid}',
                      () => widget.onOpenDefinition(binding),
                    ),
                  ),
              ],
            ),
          ),
        ],
      ],
    );
  }
}

class _BindingRow extends StatelessWidget {
  const _BindingRow({
    required this.binding,
    required this.enabled,
    required this.onUpdate,
    required this.onRun,
    required this.onOptions,
    required this.onRemove,
  });

  final ClassBinding binding;
  final bool enabled;
  final Future<void> Function(
    ClassBinding binding, {
    bool? active,
    bool? pinned,
    bool? showInNodeRows,
  })
  onUpdate;
  final Future<void> Function(String key, Future<void> Function() action) onRun;
  final VoidCallback onOptions;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        final compact = constraints.maxWidth < 520;
        final colors = Theme.of(context).colorScheme;
        return Padding(
          key: ValueKey('class-binding-${binding.propertyUuid}'),
          padding: const EdgeInsets.symmetric(vertical: 2),
          child: Row(
            children: [
              Opacity(
                opacity: binding.active ? 1 : 0.48,
                child: Icon(
                  _propertyIcon(binding.propertyType),
                  size: 20,
                  color: colors.onSurfaceVariant,
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Opacity(
                  opacity: binding.active ? 1 : 0.48,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        binding.propertyName,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: Theme.of(context).textTheme.bodyMedium,
                      ),
                      Text(
                        [
                          binding.propertyType,
                          if (!binding.active) 'Inactive',
                          if (binding.pinned) 'Pinned',
                          if (binding.showInNodeRows) 'Node rows',
                        ].join(' · '),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: Theme.of(context).textTheme.bodySmall?.copyWith(
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              if (!compact) ...[
                IconButton(
                  onPressed: enabled
                      ? () => onRun(
                          'preview-${binding.propertyUuid}',
                          () => onUpdate(
                            binding,
                            showInNodeRows: !binding.showInNodeRows,
                          ),
                        )
                      : null,
                  tooltip: binding.showInNodeRows
                      ? 'Hide ${binding.propertyName} from node rows'
                      : 'Show ${binding.propertyName} in node rows',
                  icon: Icon(
                    binding.showInNodeRows ? MdiIcons.eye : MdiIcons.eyeOutline,
                  ),
                ),
                IconButton(
                  onPressed: enabled
                      ? () => onRun(
                          'pinned-${binding.propertyUuid}',
                          () => onUpdate(binding, pinned: !binding.pinned),
                        )
                      : null,
                  tooltip: binding.pinned
                      ? 'Unpin ${binding.propertyName}'
                      : 'Pin ${binding.propertyName}',
                  icon: Icon(
                    binding.pinned ? MdiIcons.pin : MdiIcons.pinOutline,
                  ),
                ),
              ],
              IconButton(
                key: ValueKey('binding-options-${binding.propertyUuid}'),
                onPressed: enabled ? onOptions : null,
                tooltip: '${binding.propertyName} binding options',
                icon: Icon(MdiIcons.dotsHorizontal),
              ),
              if (!compact && !binding.isSystem)
                IconButton(
                  key: ValueKey('binding-remove-${binding.propertyUuid}'),
                  onPressed: enabled ? onRemove : null,
                  tooltip: 'Remove ${binding.propertyName} from class',
                  icon: Icon(MdiIcons.close, color: colors.error),
                ),
            ],
          ),
        );
      },
    );
  }
}

class _InheritedBindingRow extends StatelessWidget {
  const _InheritedBindingRow({
    required this.binding,
    required this.enabled,
    required this.onOpenDefinition,
  });

  final ClassBinding binding;
  final bool enabled;
  final VoidCallback onOpenDefinition;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Padding(
      key: ValueKey('inherited-binding-${binding.propertyUuid}'),
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        children: [
          Icon(
            _propertyIcon(binding.propertyType),
            size: 20,
            color: colors.onSurfaceVariant,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  binding.propertyName,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.bodyMedium,
                ),
                Text(
                  'Inherited from ${binding.inheritedFromClassName ?? binding.classNodeName}',
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ],
            ),
          ),
          IconButton(
            onPressed: enabled ? onOpenDefinition : null,
            tooltip:
                'Definition settings for ${binding.propertyName} (inherited from ${binding.inheritedFromClassName})',
            icon: Icon(MdiIcons.cogOutline),
          ),
        ],
      ),
    );
  }
}

IconData _propertyIcon(String type) => switch (type) {
  'number' => MdiIcons.pound,
  'boolean' => MdiIcons.checkCircleOutline,
  'datetime' => MdiIcons.calendar,
  'email' => MdiIcons.emailOutline,
  'select' || 'multi_select' => MdiIcons.formSelect,
  'object' => MdiIcons.target,
  'asset' => MdiIcons.imageOutline,
  _ => MdiIcons.formatLetterCase,
};
