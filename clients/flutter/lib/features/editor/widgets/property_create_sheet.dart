import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/utils/uuid7.dart';
import '../../../data/models/property.dart';
import '../../home/providers/open_nodes_provider.dart';
import 'default_value_field.dart';

class PropertyTypeOption {
  const PropertyTypeOption({
    required this.type,
    required this.label,
    required this.description,
    this.supportsMulti = false,
  });

  final String type;
  final String label;
  final String description;
  final bool supportsMulti;
}

const propertyTypeOptions = [
  PropertyTypeOption(
    type: 'text',
    label: 'Text',
    description: 'Rich text, mentions, and links',
    supportsMulti: true,
  ),
  PropertyTypeOption(
    type: 'number',
    label: 'Number',
    description: 'Numbers with validation and formatting',
  ),
  PropertyTypeOption(
    type: 'boolean',
    label: 'Checkbox',
    description: 'A clear checked or unchecked state',
  ),
  PropertyTypeOption(
    type: 'datetime',
    label: 'Date',
    description: 'A day, month, year, time, or range',
  ),
  PropertyTypeOption(
    type: 'email',
    label: 'Email',
    description: 'A validated address with a mail link',
  ),
  PropertyTypeOption(
    type: 'select',
    label: 'Select',
    description: 'One option from a customizable list',
    supportsMulti: true,
  ),
  PropertyTypeOption(
    type: 'multi_select',
    label: 'Multi-select',
    description: 'Several options from one list',
  ),
  PropertyTypeOption(
    type: 'object',
    label: 'Object',
    description: 'Links to pages and typed objects',
    supportsMulti: true,
  ),
  PropertyTypeOption(
    type: 'asset',
    label: 'Asset',
    description: 'Files and images with previews',
    supportsMulti: true,
  ),
];

class PropertyOptionDraft {
  const PropertyOptionDraft({required this.id, required this.label});

  final String id;
  final String label;

  Map<String, dynamic> toJson() => {'id': id, 'label': label};
}

class PropertySchemaDraft {
  const PropertySchemaDraft({
    required this.name,
    required this.type,
    required this.multi,
    required this.options,
    required this.datePrecision,
    required this.dateQualified,
    required this.defaultValue,
  });

  final String name;
  final String type;
  final bool multi;
  final List<PropertyOptionDraft> options;
  final String datePrecision;
  final bool dateQualified;
  final dynamic defaultValue;
}

class PropertyCreateSheet extends StatefulWidget {
  const PropertyCreateSheet({
    super.key,
    required this.initialName,
    required this.existingNames,
  });

  final String initialName;
  final Set<String> existingNames;

  static Future<PropertySchemaDraft?> show(
    BuildContext context, {
    required String initialName,
    required Set<String> existingNames,
  }) => showModalBottomSheet<PropertySchemaDraft>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (_) => PropertyCreateSheet(
      initialName: initialName,
      existingNames: existingNames,
    ),
  );

  @override
  State<PropertyCreateSheet> createState() => _PropertyCreateSheetState();
}

class _PropertyCreateSheetState extends State<PropertyCreateSheet> {
  final _formKey = GlobalKey<FormState>();
  late final _nameController = TextEditingController(
    text: widget.initialName,
  );
  final _optionController = TextEditingController();
  String _type = 'text';
  bool _multi = false;
  String _datePrecision = 'day';
  bool _dateQualified = false;
  dynamic _defaultValue;
  final List<PropertyOptionDraft> _options = [];

  @override
  void dispose() {
    _nameController.dispose();
    _optionController.dispose();
    super.dispose();
  }

  bool get _duplicate {
    final name = _nameController.text.trim().toLowerCase();
    return name.isNotEmpty &&
        widget.existingNames.any(
          (existing) => existing.toLowerCase() == name,
        );
  }

  bool get _canCreate => _nameController.text.trim().isNotEmpty && !_duplicate;

  void _addOption() {
    final label = _optionController.text.trim();
    if (label.isEmpty) return;
    if (_options.any(
      (option) => option.label.toLowerCase() == label.toLowerCase(),
    )) {
      return;
    }
    setState(() {
      _options.add(PropertyOptionDraft(id: Uuid7.generate(), label: label));
      _optionController.clear();
    });
  }

  void _create() {
    if (!_canCreate || _formKey.currentState?.validate() != true) return;
    Navigator.of(context).pop(
      PropertySchemaDraft(
        name: _nameController.text.trim(),
        type: _type,
        multi: _multi,
        options: List.unmodifiable(_options),
        datePrecision: _datePrecision,
        dateQualified: _dateQualified,
        defaultValue: _defaultValue,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final type = propertyTypeOptions.singleWhere(
      (option) => option.type == _type,
    );
    final openNodes = maybeOpenNodes(context);
    final shelveClearance = openNodes == null || openNodes.entries.isEmpty
        ? 0.0
        : openNodes.expanded
        ? 112.0
        : 40.0;
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.only(bottom: shelveClearance),
        child: FractionallySizedBox(
          heightFactor: 0.9,
          child: Form(
            key: _formKey,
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
                'Create property',
                style: Theme.of(context).textTheme.titleLarge,
              ),
              const SizedBox(height: 16),
              TextField(
                key: const ValueKey('property-name'),
                controller: _nameController,
                autofocus: true,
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
              Text('Type', style: Theme.of(context).textTheme.titleSmall),
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  for (final option in propertyTypeOptions)
                    ChoiceChip(
                      key: ValueKey('property-type-${option.type}'),
                      selected: option.type == _type,
                      label: Text(option.label),
                      tooltip: option.description,
                      onSelected: (_) => setState(() {
                        _type = option.type;
                        _multi = false;
                        _defaultValue = null;
                      }),
                    ),
                ],
              ),
              if (type.supportsMulti)
                SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Multiple values'),
                  value: _multi,
                  onChanged: (value) => setState(() => _multi = value),
                ),
              if (_type == 'select' || _type == 'multi_select') ...[
                const SizedBox(height: 12),
                Text('Options', style: Theme.of(context).textTheme.titleSmall),
                Row(
                  children: [
                    Expanded(
                      child: TextField(
                        key: const ValueKey('new-option'),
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
                    key: ValueKey('option-${option.id}'),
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
              if (DefaultValueField.supports(_type)) ...[
                const SizedBox(height: 12),
                DefaultValueField(
                  type: _type,
                  value: _defaultValue,
                  options: [
                    for (final option in _options)
                      SelectionOption(
                        id: 0,
                        uuid: option.id,
                        name: option.label,
                      ),
                  ],
                  onChanged: (value) =>
                      setState(() => _defaultValue = value),
                ),
              ],
              if (_type == 'datetime') ...[
                const SizedBox(height: 12),
                DropdownButtonFormField<String>(
                  initialValue: _datePrecision,
                  decoration: const InputDecoration(
                    labelText: 'Date precision',
                  ),
                  items: const [
                    DropdownMenuItem(value: 'day', child: Text('Day')),
                    DropdownMenuItem(value: 'month', child: Text('Month')),
                    DropdownMenuItem(value: 'year', child: Text('Year')),
                  ],
                  onChanged: (value) {
                    if (value != null) {
                      setState(() => _datePrecision = value);
                    }
                  },
                ),
                SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Allow start/end qualifiers'),
                  value: _dateQualified,
                  onChanged: (value) => setState(() => _dateQualified = value),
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
                    key: const ValueKey('create-property'),
                    onPressed: _canCreate ? _create : null,
                    child: const Text('Create Property'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
      ),
      ),
    );
  }
}
