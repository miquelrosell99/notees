import 'package:material_ui/material_ui.dart';

import '../../../data/models/property.dart';
import '../../home/providers/open_nodes_provider.dart';
import 'property_create_sheet.dart';

class PropertyConvertSheet extends StatefulWidget {
  const PropertyConvertSheet({
    super.key,
    required this.property,
    required this.usageCount,
    required this.onConvert,
  });

  final Property property;
  final int usageCount;
  final Future<Property> Function(String targetType, bool carryOptions)
  onConvert;

  static Future<Property?> show(
    BuildContext context, {
    required Property property,
    required int usageCount,
    required Future<Property> Function(String targetType, bool carryOptions)
    onConvert,
  }) => showModalBottomSheet<Property>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (_) => PropertyConvertSheet(
      property: property,
      usageCount: usageCount,
      onConvert: onConvert,
    ),
  );

  @override
  State<PropertyConvertSheet> createState() => _PropertyConvertSheetState();
}

class _PropertyConvertSheetState extends State<PropertyConvertSheet> {
  static const _targetTypes = [
    'text',
    'number',
    'boolean',
    'datetime',
    'email',
    'select',
    'multi_select',
    'object',
  ];

  String? _targetType;
  bool _carryOptions = true;
  bool _running = false;
  String? _error;
  Property? _result;

  bool get _blocked => widget.usageCount > 0;
  bool get _sameOptionFamily =>
      (widget.property.type == 'select' ||
          widget.property.type == 'multi_select') &&
      (_targetType == 'select' || _targetType == 'multi_select');

  Future<void> _run() async {
    final targetType = _targetType;
    if (targetType == null || _running) return;
    setState(() {
      _running = true;
      _error = null;
    });
    try {
      final result = await widget.onConvert(targetType, _carryOptions);
      if (!mounted) return;
      setState(() => _result = result);
    } catch (error) {
      if (!mounted) return;
      setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _running = false);
    }
  }

  String _label(String type) =>
      propertyTypeOptions.singleWhere((option) => option.type == type).label;

  @override
  Widget build(BuildContext context) {
    final openNodes = maybeOpenNodes(context);
    final clearance = openNodes == null || openNodes.entries.isEmpty
        ? 0.0
        : openNodes.expanded
        ? 112.0
        : 40.0;
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.only(bottom: clearance),
        child: FractionallySizedBox(
          heightFactor: 0.65,
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Convert “${widget.property.name}”',
                  style: Theme.of(context).textTheme.titleLarge,
                ),
                const SizedBox(height: 16),
                if (_result != null) ...[
                  Icon(
                    Icons.check_circle_outline,
                    color: Theme.of(context).colorScheme.primary,
                    size: 40,
                  ),
                  const SizedBox(height: 12),
                  Text(
                    'Converted ${widget.property.name}: 0 values copied. The old schema was deleted; the new schema has a fresh id.',
                    style: Theme.of(context).textTheme.bodyLarge,
                  ),
                  const SizedBox(height: 8),
                  Text(
                    _result!.uuid,
                    style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: Theme.of(context).colorScheme.onSurfaceVariant,
                    ),
                  ),
                  const SizedBox(height: 20),
                  FilledButton(
                    key: const ValueKey('property-convert-done'),
                    onPressed: () => Navigator.of(context).pop(_result),
                    child: const Text('Done'),
                  ),
                ] else if (_blocked) ...[
                  Icon(
                    Icons.lock_outline,
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                    size: 40,
                  ),
                  const SizedBox(height: 12),
                  Text(
                    '${widget.property.name} has values on ${widget.usageCount} node${widget.usageCount == 1 ? '' : 's'}, so its type can’t change.',
                    style: Theme.of(context).textTheme.bodyLarge,
                  ),
                  const SizedBox(height: 8),
                  const Text(
                    'Create a new property with the type you need and move the values over.',
                  ),
                  const SizedBox(height: 20),
                  OutlinedButton(
                    onPressed: () => Navigator.of(context).pop(),
                    child: const Text('Close'),
                  ),
                ] else ...[
                  Text(
                    'Conversion creates a new ${widget.property.multi ? 'multi ' : ''}${widget.property.type} schema in place of this one. Class bindings re-point, then the old schema is deleted.',
                    style: Theme.of(context).textTheme.bodyMedium,
                  ),
                  const SizedBox(height: 16),
                  Text(
                    'New type',
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                  const SizedBox(height: 8),
                  Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: [
                      for (final type in _targetTypes)
                        ChoiceChip(
                          key: ValueKey('convert-type-$type'),
                          selected: _targetType == type,
                          label: Text(_label(type)),
                          onSelected: _running
                              ? null
                              : (_) => setState(() => _targetType = type),
                        ),
                    ],
                  ),
                  if (_sameOptionFamily)
                    SwitchListTile(
                      key: const ValueKey('convert-carry-options'),
                      contentPadding: EdgeInsets.zero,
                      title: Text(
                        'Carry ${widget.property.options.length} options over',
                      ),
                      subtitle: const Text('Option ids are preserved'),
                      value: _carryOptions,
                      onChanged: _running
                          ? null
                          : (value) => setState(() => _carryOptions = value),
                    ),
                  if (_targetType != null) ...[
                    const SizedBox(height: 12),
                    const Text('0 values will copy to the new schema.'),
                  ],
                  if (_error != null) ...[
                    const SizedBox(height: 12),
                    Text(
                      _error!,
                      style: TextStyle(
                        color: Theme.of(context).colorScheme.error,
                      ),
                    ),
                  ],
                  const SizedBox(height: 20),
                  Wrap(
                    alignment: WrapAlignment.end,
                    spacing: 8,
                    runSpacing: 8,
                    children: [
                      TextButton(
                        onPressed: _running
                            ? null
                            : () => Navigator.of(context).pop(),
                        child: const Text('Cancel'),
                      ),
                      FilledButton(
                        key: const ValueKey('property-convert-submit'),
                        onPressed: _targetType == null || _running
                            ? null
                            : _run,
                        child: Text(_running ? 'Converting…' : 'Convert'),
                      ),
                    ],
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}
