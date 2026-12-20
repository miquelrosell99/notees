import 'package:material_ui/material_ui.dart';

import '../../../data/models/property.dart';

class DefaultValueField extends StatelessWidget {
  const DefaultValueField({
    super.key,
    required this.type,
    required this.value,
    required this.options,
    required this.onChanged,
  });

  final String type;
  final dynamic value;
  final List<SelectionOption> options;
  final ValueChanged<dynamic> onChanged;

  static bool supports(String type) =>
      type == 'text' ||
      type == 'number' ||
      type == 'boolean' ||
      type == 'select';

  @override
  Widget build(BuildContext context) {
    const decoration = InputDecoration(
      labelText: 'Default value',
      hintText: 'None',
    );
    if (type == 'boolean') {
      return DropdownButtonFormField<String>(
        key: const ValueKey('property-default-value'),
        initialValue: value is bool ? value.toString() : 'none',
        decoration: decoration,
        items: const [
          DropdownMenuItem(value: 'none', child: Text('None')),
          DropdownMenuItem(value: 'true', child: Text('True')),
          DropdownMenuItem(value: 'false', child: Text('False')),
        ],
        onChanged: (next) => onChanged(switch (next) {
          'true' => true,
          'false' => false,
          _ => null,
        }),
      );
    }
    if (type == 'select') {
      final storedId = value is String ? value as String : null;
      final selected = options.where((option) => option.uuid == storedId).firstOrNull;
      return ListTile(
        key: const ValueKey('property-default-value'),
        contentPadding: EdgeInsets.zero,
        title: const Text('Default value'),
        subtitle: Text(selected?.name ?? 'None'),
        trailing: const Icon(Icons.arrow_drop_down),
        onTap: () async {
          final next = await showModalBottomSheet<String>(
            context: context,
            showDragHandle: true,
            builder: (sheetContext) => SafeArea(
              child: FractionallySizedBox(
                heightFactor: 0.6,
                child: ListView(
                  children: [
                    ListTile(
                      key: const ValueKey('default-option-none'),
                      title: const Text('None'),
                      trailing: storedId == null
                          ? const Icon(Icons.check)
                          : null,
                      onTap: () => Navigator.of(sheetContext).pop('none'),
                    ),
                    for (final option in options)
                      ListTile(
                        key: ValueKey('default-option-${option.uuid}'),
                        title: Text(option.name),
                        trailing: option.uuid == storedId
                            ? const Icon(Icons.check)
                            : null,
                        onTap: () =>
                            Navigator.of(sheetContext).pop(option.uuid),
                      ),
                  ],
                ),
              ),
            ),
          );
          if (next != null) onChanged(next == 'none' ? null : next);
        },
      );
    }
    if (type == 'number') {
      return TextFormField(
        key: const ValueKey('property-default-value'),
        initialValue: value is num ? value.toString() : '',
        keyboardType: const TextInputType.numberWithOptions(
          decimal: true,
          signed: true,
        ),
        decoration: decoration,
        validator: (raw) {
          if (raw == null || raw.trim().isEmpty) return null;
          final parsed = num.tryParse(raw.trim());
          return parsed == null || !parsed.isFinite
              ? 'Enter a finite number'
              : null;
        },
        onChanged: (raw) {
          final text = raw.trim();
          if (text.isEmpty) {
            onChanged(null);
            return;
          }
          final parsed = num.tryParse(text);
          if (parsed != null && parsed.isFinite) onChanged(parsed);
        },
      );
    }
    return TextFormField(
      key: const ValueKey('property-default-value'),
      initialValue: value is String ? value as String : '',
      decoration: decoration,
      onChanged: (raw) => onChanged(raw.isEmpty ? null : raw),
    );
  }
}
