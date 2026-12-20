import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../data/models/property.dart';

class AddPropertyRow extends StatelessWidget {
  const AddPropertyRow({
    super.key,
    required this.properties,
    required this.boundClassNames,
    required this.onSelected,
    this.onCreate,
    this.existingNames = const {},
    this.label = 'Add property',
  });

  final List<Property> properties;
  final Map<String, String> boundClassNames;
  final ValueChanged<Property> onSelected;
  final ValueChanged<String>? onCreate;
  final Set<String> existingNames;
  final String label;

  @override
  Widget build(BuildContext context) {
    return ActionChip(
      avatar: Icon(MdiIcons.plus, size: 18),
      label: Text(label),
      onPressed: () => showModalBottomSheet<void>(
        context: context,
        isScrollControlled: true,
        showDragHandle: true,
        builder: (_) => _PropertyPickerSheet(
          properties: properties,
          boundClassNames: boundClassNames,
          onSelected: onSelected,
          onCreate: onCreate,
          existingNames: existingNames,
          label: label,
        ),
      ),
    );
  }
}

class _PropertyPickerSheet extends StatefulWidget {
  const _PropertyPickerSheet({
    required this.properties,
    required this.boundClassNames,
    required this.onSelected,
    required this.onCreate,
    required this.existingNames,
    required this.label,
  });

  final List<Property> properties;
  final Map<String, String> boundClassNames;
  final ValueChanged<Property> onSelected;
  final ValueChanged<String>? onCreate;
  final Set<String> existingNames;
  final String label;

  @override
  State<_PropertyPickerSheet> createState() => _PropertyPickerSheetState();
}

class _PropertyPickerSheetState extends State<_PropertyPickerSheet> {
  String _query = '';

  @override
  Widget build(BuildContext context) {
    final query = _query.trim().toLowerCase();
    final matches = widget.properties
        .where((property) => property.name.toLowerCase().contains(query))
        .toList();
    final showCreate =
        query.isNotEmpty &&
        widget.onCreate != null &&
        !widget.existingNames.any(
          (name) => name.toLowerCase() == query,
        );
    return SafeArea(
      child: SizedBox(
        height: MediaQuery.sizeOf(context).height * 0.7,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    widget.label,
                    style: Theme.of(context).textTheme.titleLarge,
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    autofocus: true,
                    decoration: const InputDecoration(
                      hintText: 'Search properties',
                      prefixIcon: Icon(Icons.search),
                    ),
                    onChanged: (value) => setState(() => _query = value),
                  ),
                ],
              ),
            ),
            if (showCreate)
              ListTile(
                key: const ValueKey('create-named-property'),
                leading: Icon(MdiIcons.plus),
                title: Text('Create property "${_query.trim()}"'),
                onTap: () {
                  final name = _query.trim();
                  Navigator.of(context).pop();
                  widget.onCreate!(name);
                },
              ),
            Expanded(
              child: matches.isEmpty && !showCreate
                  ? const Center(child: Text('No matching properties'))
                  : ListView.builder(
                      keyboardDismissBehavior:
                          ScrollViewKeyboardDismissBehavior.onDrag,
                      itemCount: matches.length,
                      itemBuilder: (context, index) {
                        final property = matches[index];
                        final className =
                            widget.boundClassNames[property.uuid];
                        return ListTile(
                          key: ValueKey('add-property-${property.uuid}'),
                          leading: Icon(MdiIcons.tagOutline),
                          title: Text(property.name),
                          subtitle: Text(
                            className == null
                                ? property.type
                                : 'Realize · from $className',
                          ),
                          onTap: () {
                            Navigator.of(context).pop();
                            widget.onSelected(property);
                          },
                        );
                      },
                    ),
            ),
          ],
        ),
      ),
    );
  }
}
