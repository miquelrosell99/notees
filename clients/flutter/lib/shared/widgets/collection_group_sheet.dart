import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../data/models/property.dart';
import '../../domain/services/collection_group.dart';

class CollectionGroupSheet extends StatefulWidget {
  const CollectionGroupSheet({
    super.key,
    required this.initialSpec,
    required this.fields,
    required this.propertySchemas,
    required this.onChanged,
  });

  final CollectionGroupSpec? initialSpec;
  final List<CollectionGroupSpec> fields;
  final Map<String, Property> propertySchemas;
  final ValueChanged<CollectionGroupSpec?> onChanged;

  static Future<void> show(
    BuildContext context, {
    required CollectionGroupSpec? initialSpec,
    required List<CollectionGroupSpec> fields,
    required Map<String, Property> propertySchemas,
    required ValueChanged<CollectionGroupSpec?> onChanged,
  }) => showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (_) => FractionallySizedBox(
      heightFactor: 0.7,
      child: CollectionGroupSheet(
        initialSpec: initialSpec,
        fields: fields,
        propertySchemas: propertySchemas,
        onChanged: onChanged,
      ),
    ),
  );

  @override
  State<CollectionGroupSheet> createState() => _CollectionGroupSheetState();
}

class _CollectionGroupSheetState extends State<CollectionGroupSheet> {
  final _searchController = TextEditingController();
  CollectionGroupSpec? _spec;
  CollectionGroupSpec? _zoomAxis;

  @override
  void initState() {
    super.initState();
    _spec = widget.initialSpec;
    if (_spec != null &&
        collectionGroupIsDateAxis(_spec!, widget.propertySchemas)) {
      _zoomAxis = _spec;
    }
  }

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  void _select(CollectionGroupSpec? spec) {
    HapticFeedback.lightImpact();
    setState(() => _spec = spec);
    widget.onChanged(spec);
  }

  @override
  Widget build(BuildContext context) {
    final query = _searchController.text.trim().toLowerCase();
    final filtered = widget.fields.where((field) {
      final label = collectionGroupFieldLabel(field, widget.propertySchemas);
      return query.isEmpty || label.toLowerCase().contains(query);
    }).toList();
    return SafeArea(
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 20, 8),
            child: Align(
              alignment: Alignment.centerLeft,
              child: Text(
                'Group by',
                style: Theme.of(context).textTheme.titleLarge,
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 20),
            child: TextField(
              key: const ValueKey('group-search'),
              controller: _searchController,
              decoration: const InputDecoration(
                hintText: 'Search properties…',
                prefixIcon: Icon(Icons.search),
              ),
              onChanged: (_) => setState(() {}),
            ),
          ),
          Expanded(
            child: ListView(
              padding: const EdgeInsets.symmetric(horizontal: 12),
              children: [
                ListTile(
                  key: const ValueKey('group-none'),
                  title: const Text('None'),
                  trailing: _spec == null ? Icon(MdiIcons.check) : null,
                  onTap: () => _select(null),
                ),
                for (final field in filtered) ...[
                  Builder(
                    builder: (context) {
                      final label = collectionGroupFieldLabel(
                        field,
                        widget.propertySchemas,
                      );
                      final active =
                          _spec?.kind == field.kind &&
                          _spec?.schemaId == field.schemaId;
                      final isDate = collectionGroupIsDateAxis(
                        field,
                        widget.propertySchemas,
                      );
                      final zoomOpen =
                          isDate &&
                          (_zoomAxis?.kind == field.kind &&
                              _zoomAxis?.schemaId == field.schemaId);
                      return Column(
                        children: [
                          ListTile(
                            key: ValueKey('group-add-$label'),
                            title: Text(label),
                            trailing: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                if (active) Icon(MdiIcons.check),
                                if (isDate)
                                  IconButton(
                                    tooltip:
                                        '${zoomOpen ? 'Hide' : 'Choose'} the $label grouping zoom',
                                    icon: Icon(
                                      zoomOpen
                                          ? MdiIcons.chevronDown
                                          : MdiIcons.chevronRight,
                                    ),
                                    onPressed: () => setState(() {
                                      _zoomAxis = zoomOpen ? null : field;
                                    }),
                                  ),
                              ],
                            ),
                            onTap: () {
                              if (isDate) {
                                _select((
                                  kind: field.kind,
                                  schemaId: field.schemaId,
                                  zoom: active
                                      ? _spec?.zoom ?? CollectionDateZoom.month
                                      : CollectionDateZoom.month,
                                ));
                              } else {
                                _select(field);
                              }
                            },
                          ),
                          if (zoomOpen)
                            Padding(
                              padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                              child: Wrap(
                                spacing: 8,
                                runSpacing: 4,
                                children: [
                                  for (final zoom in CollectionDateZoom.values)
                                    ChoiceChip(
                                      key: ValueKey(
                                        'group-zoom-${collectionDateZoomLabel(zoom)}',
                                      ),
                                      label: Text(
                                        collectionDateZoomLabel(zoom),
                                      ),
                                      selected:
                                          active &&
                                          (_spec?.zoom ??
                                                  CollectionDateZoom.month) ==
                                              zoom,
                                      onSelected: (_) => _select((
                                        kind: field.kind,
                                        schemaId: field.schemaId,
                                        zoom: zoom,
                                      )),
                                    ),
                                ],
                              ),
                            ),
                        ],
                      );
                    },
                  ),
                ],
                if (filtered.isEmpty)
                  const ListTile(title: Text('No matching properties.')),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 16),
            child: SizedBox(
              width: double.infinity,
              child: FilledButton(
                key: const ValueKey('group-done'),
                onPressed: () => Navigator.of(context).pop(),
                child: const Text('Done'),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
