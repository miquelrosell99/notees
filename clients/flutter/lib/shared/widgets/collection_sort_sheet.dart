import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../data/models/property.dart';
import '../../domain/services/collection_sort.dart';

class CollectionSortSheet extends StatefulWidget {
  const CollectionSortSheet({
    super.key,
    required this.initialSpecs,
    required this.fields,
    required this.propertySchemas,
    required this.onChanged,
  });

  final List<CollectionSortSpec> initialSpecs;
  final List<CollectionSortField> fields;
  final Map<String, Property> propertySchemas;
  final ValueChanged<List<CollectionSortSpec>> onChanged;

  static Future<void> show(
    BuildContext context, {
    required List<CollectionSortSpec> initialSpecs,
    required List<CollectionSortField> fields,
    required Map<String, Property> propertySchemas,
    required ValueChanged<List<CollectionSortSpec>> onChanged,
  }) => showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (_) => FractionallySizedBox(
      heightFactor: 0.75,
      child: CollectionSortSheet(
        initialSpecs: initialSpecs,
        fields: fields,
        propertySchemas: propertySchemas,
        onChanged: onChanged,
      ),
    ),
  );

  @override
  State<CollectionSortSheet> createState() => _CollectionSortSheetState();
}

class _CollectionSortSheetState extends State<CollectionSortSheet> {
  final _searchController = TextEditingController();
  late List<CollectionSortSpec> _specs;

  @override
  void initState() {
    super.initState();
    _specs = List.of(widget.initialSpecs);
  }

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  void _update(List<CollectionSortSpec> next) {
    HapticFeedback.lightImpact();
    setState(() => _specs = next);
    widget.onChanged(List.unmodifiable(next));
  }

  @override
  Widget build(BuildContext context) {
    final unused = widget.fields
        .where((field) => !_specs.any((spec) => spec.field == field))
        .toList();
    final query = _searchController.text.trim().toLowerCase();
    final filtered = unused.where((field) {
      final label = collectionSortFieldLabel(field, widget.propertySchemas);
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
                'Sort by',
                style: Theme.of(context).textTheme.titleLarge,
              ),
            ),
          ),
          Expanded(
            child: ListView(
              padding: const EdgeInsets.symmetric(horizontal: 12),
              children: [
                if (_specs.isEmpty)
                  const ListTile(
                    title: Text("No sort — the collection's own order."),
                  ),
                for (var index = 0; index < _specs.length; index++)
                  _SortLevelRow(
                    key: ValueKey(
                      'sort-level-${collectionSortFieldLabel(_specs[index].field, widget.propertySchemas)}',
                    ),
                    spec: _specs[index],
                    propertySchemas: widget.propertySchemas,
                    index: index,
                    count: _specs.length,
                    onDirection: () {
                      final next = List<CollectionSortSpec>.of(_specs);
                      final current = next[index];
                      next[index] = CollectionSortSpec(
                        field: current.field,
                        direction:
                            current.direction == CollectionSortDirection.asc
                            ? CollectionSortDirection.desc
                            : CollectionSortDirection.asc,
                      );
                      _update(next);
                    },
                    onMove: (delta) {
                      final target = index + delta;
                      if (target < 0 || target >= _specs.length) return;
                      final next = List<CollectionSortSpec>.of(_specs);
                      final moved = next.removeAt(index);
                      next.insert(target, moved);
                      _update(next);
                    },
                    onRemove: () {
                      final next = List<CollectionSortSpec>.of(_specs)
                        ..removeAt(index);
                      _update(next);
                    },
                  ),
                if (unused.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    child: TextField(
                      key: const ValueKey('sort-search'),
                      controller: _searchController,
                      decoration: const InputDecoration(
                        hintText: 'Search fields…',
                        prefixIcon: Icon(Icons.search),
                      ),
                      onChanged: (_) => setState(() {}),
                    ),
                  ),
                  for (final field in filtered)
                    ListTile(
                      key: ValueKey(
                        'sort-add-${collectionSortFieldLabel(field, widget.propertySchemas)}',
                      ),
                      leading: const Icon(Icons.add),
                      title: Text(
                        collectionSortFieldLabel(field, widget.propertySchemas),
                      ),
                      onTap: () {
                        _searchController.clear();
                        _update([..._specs, CollectionSortSpec(field: field)]);
                      },
                    ),
                  if (filtered.isEmpty)
                    const ListTile(title: Text('No matching fields.')),
                ],
                if (_specs.isNotEmpty)
                  TextButton.icon(
                    key: const ValueKey('sort-reset'),
                    onPressed: () => _update(const []),
                    icon: Icon(MdiIcons.refresh),
                    label: const Text('Reset'),
                  ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 16),
            child: SizedBox(
              width: double.infinity,
              child: FilledButton(
                key: const ValueKey('sort-done'),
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

class _SortLevelRow extends StatelessWidget {
  const _SortLevelRow({
    super.key,
    required this.spec,
    required this.propertySchemas,
    required this.index,
    required this.count,
    required this.onDirection,
    required this.onMove,
    required this.onRemove,
  });

  final CollectionSortSpec spec;
  final Map<String, Property> propertySchemas;
  final int index;
  final int count;
  final VoidCallback onDirection;
  final ValueChanged<int> onMove;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    final label = collectionSortFieldLabel(spec.field, propertySchemas);
    final ascending = spec.direction == CollectionSortDirection.asc;
    return Row(
      children: [
        Expanded(
          child: Text(
            '${index + 1}. $label',
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
          ),
        ),
        IconButton(
          key: ValueKey('sort-direction-$label'),
          tooltip: '$label: ${ascending ? 'ascending' : 'descending'} — toggle',
          icon: Icon(ascending ? MdiIcons.arrowUp : MdiIcons.arrowDown),
          onPressed: onDirection,
        ),
        IconButton(
          tooltip: 'Move $label up',
          icon: Icon(MdiIcons.chevronUp),
          onPressed: index == 0 ? null : () => onMove(-1),
        ),
        IconButton(
          tooltip: 'Move $label down',
          icon: Icon(MdiIcons.chevronDown),
          onPressed: index == count - 1 ? null : () => onMove(1),
        ),
        IconButton(
          tooltip: 'Remove $label sort',
          icon: Icon(MdiIcons.close),
          onPressed: onRemove,
        ),
      ],
    );
  }
}
