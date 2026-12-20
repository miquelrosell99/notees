import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/utils/uuid7.dart';
import '../../../data/models/property.dart';
import '../../home/providers/open_nodes_provider.dart';
import 'property_create_sheet.dart';

class PropertySettingsDraft {
  const PropertySettingsDraft({required this.name, required this.options});

  final String name;
  final List<PropertyOptionDraft> options;
}

class PropertySettingsSheet extends StatefulWidget {
  const PropertySettingsSheet({
    super.key,
    required this.property,
    required this.existingNames,
  });

  final Property property;
  final Set<String> existingNames;

  static Future<PropertySettingsDraft?> show(
    BuildContext context, {
    required Property property,
    required Set<String> existingNames,
  }) => showModalBottomSheet<PropertySettingsDraft>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (_) => PropertySettingsSheet(
      property: property,
      existingNames: existingNames,
    ),
  );

  @override
  State<PropertySettingsSheet> createState() => _PropertySettingsSheetState();
}

class _PropertySettingsSheetState extends State<PropertySettingsSheet> {
  late final _nameController = TextEditingController(
    text: widget.property.name,
  );
  final _optionController = TextEditingController();
  late final List<PropertyOptionDraft> _options = [
    for (final option in widget.property.options)
      PropertyOptionDraft(id: option.uuid, label: option.name),
  ];

  @override
  void dispose() {
    _nameController.dispose();
    _optionController.dispose();
    super.dispose();
  }

  bool get _duplicate {
    final name = _nameController.text.trim().toLowerCase();
    if (name == widget.property.name.toLowerCase()) return false;
    return widget.existingNames.any(
      (existing) => existing.toLowerCase() == name,
    );
  }

  bool get _canSave => _nameController.text.trim().isNotEmpty && !_duplicate;

  void _addOption() {
    final label = _optionController.text.trim();
    if (label.isEmpty ||
        _options.any(
          (option) => option.label.toLowerCase() == label.toLowerCase(),
        )) {
      return;
    }
    setState(() {
      _options.add(PropertyOptionDraft(id: Uuid7.generate(), label: label));
      _optionController.clear();
    });
  }

  void _save() {
    if (!_canSave) return;
    Navigator.of(context).pop(
      PropertySettingsDraft(
        name: _nameController.text.trim(),
        options: List.unmodifiable(_options),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final openNodes = maybeOpenNodes(context);
    final clearance = openNodes == null || openNodes.entries.isEmpty
        ? 0.0
        : openNodes.expanded
        ? 112.0
        : 40.0;
    final isSelect =
        widget.property.type == 'select' ||
        widget.property.type == 'multi_select' ||
        widget.property.type == 'selection';
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.only(bottom: clearance),
        child: FractionallySizedBox(
          heightFactor: 0.75,
          child: SingleChildScrollView(
            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
            padding: EdgeInsets.fromLTRB(
              16,
              0,
              16,
              16 + MediaQuery.viewInsetsOf(context).bottom,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Property settings',
                  style: Theme.of(context).textTheme.titleLarge,
                ),
                const SizedBox(height: 16),
                TextField(
                  key: const ValueKey('property-settings-name'),
                  controller: _nameController,
                  maxLength: 256,
                  decoration: InputDecoration(
                    labelText: 'Name',
                    errorText: _duplicate
                        ? 'A property with this name already exists'
                        : null,
                  ),
                  onChanged: (_) => setState(() {}),
                ),
                const SizedBox(height: 8),
                Text(
                  '${widget.property.type}${widget.property.multi ? ' · multiple values' : ''}',
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                ),
                if (isSelect) ...[
                  const SizedBox(height: 16),
                  Text('Options', style: Theme.of(context).textTheme.titleSmall),
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          key: const ValueKey('settings-new-option'),
                          controller: _optionController,
                          decoration: const InputDecoration(
                            hintText: 'Option label',
                          ),
                          onSubmitted: (_) => _addOption(),
                        ),
                      ),
                      IconButton(
                        onPressed: _addOption,
                        tooltip: 'Add option',
                        icon: Icon(MdiIcons.plus),
                      ),
                    ],
                  ),
                  for (final option in _options)
                    ListTile(
                      key: ValueKey('settings-option-${option.id}'),
                      contentPadding: EdgeInsets.zero,
                      title: Text(option.label),
                      trailing: IconButton(
                        onPressed: () => setState(
                          () => _options.removeWhere(
                            (candidate) => candidate.id == option.id,
                          ),
                        ),
                        tooltip: 'Remove ${option.label}',
                        icon: Icon(MdiIcons.close),
                      ),
                    ),
                ],
                const SizedBox(height: 20),
                Wrap(
                  alignment: WrapAlignment.end,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    TextButton(
                      onPressed: () => Navigator.of(context).pop(),
                      child: const Text('Cancel'),
                    ),
                    FilledButton(
                      key: const ValueKey('save-property-settings'),
                      onPressed: _canSave ? _save : null,
                      child: const Text('Save settings'),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
