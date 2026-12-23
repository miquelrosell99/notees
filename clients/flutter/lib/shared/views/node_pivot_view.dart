import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../../data/models/node.dart';
import '../../data/models/property.dart';
import '../../domain/services/pivot_model.dart';

class NodePivotView extends StatefulWidget {
  const NodePivotView({
    super.key,
    required this.nodes,
    required this.onNodeTap,
    this.propertySchemas = const {},
    this.nodeIndex = const {},
    this.classIndex = const {},
    this.effectiveValues = const {},
  });

  final List<Node> nodes;
  final ValueChanged<Node> onNodeTap;
  final Map<String, Property> propertySchemas;
  final Map<String, Node> nodeIndex;
  final Map<String, Node> classIndex;
  final Map<String, Map<String, dynamic>> effectiveValues;

  @override
  State<NodePivotView> createState() => _NodePivotViewState();
}

class _NodePivotViewState extends State<NodePivotView> {
  String _rowDimension = 'none';
  String _colDimension = 'none';
  String _measure = 'count';

  List<({String value, String label})> get _dimensionOptions {
    final classes = widget.classIndex.values.toList()
      ..sort((a, b) => a.displayName.compareTo(b.displayName));
    final properties =
        widget.propertySchemas.values
            .where((schema) => !schema.isHiddenSystem)
            .toList()
          ..sort((a, b) => a.name.compareTo(b.name));
    return [
      (value: 'none', label: 'None'),
      (value: 'isClass', label: 'Class bit'),
      (value: 'isEmbedded', label: 'Structural role'),
      for (final cls in classes)
        (value: 'class:${cls.uuid}', label: 'Member of ${cls.displayName}'),
      for (final property in properties)
        (
          value: 'property:${property.uuid}',
          label: 'Property: ${property.name}',
        ),
    ];
  }

  List<({String value, String label})> get _measureOptions {
    final properties =
        widget.propertySchemas.values
            .where((schema) => schema.type == 'number')
            .toList()
          ..sort((a, b) => a.name.compareTo(b.name));
    return [
      (value: 'count', label: 'Count'),
      for (final property in properties) ...[
        (value: 'sum:${property.uuid}', label: 'Sum of ${property.name}'),
        (
          value: 'average:${property.uuid}',
          label: 'Average of ${property.name}',
        ),
      ],
    ];
  }

  PivotDimension _decodeDimension(String value) {
    if (value == 'none') {
      return const PivotDimension(PivotDimensionKind.none);
    }
    if (value == 'isClass') {
      return const PivotDimension(PivotDimensionKind.isClass);
    }
    if (value == 'isEmbedded') {
      return const PivotDimension(PivotDimensionKind.isEmbedded);
    }
    final separator = value.indexOf(':');
    final kind = value.substring(0, separator);
    final id = value.substring(separator + 1);
    return PivotDimension(
      kind == 'class'
          ? PivotDimensionKind.classMembership
          : PivotDimensionKind.property,
      id,
    );
  }

  PivotMeasure _decodeMeasure(String value) {
    if (value == 'count') return const PivotMeasure(PivotMeasureKind.count);
    final separator = value.indexOf(':');
    final kind = value.substring(0, separator);
    final id = value.substring(separator + 1);
    return PivotMeasure(
      kind == 'sum' ? PivotMeasureKind.sum : PivotMeasureKind.average,
      id,
    );
  }

  String _dimensionLabel(String value) {
    if (value == 'none') return '';
    for (final option in _dimensionOptions) {
      if (option.value == value) {
        if (value.startsWith('property:')) {
          return widget.propertySchemas[value.substring(9)]?.name ?? 'Property';
        }
        return option.label;
      }
    }
    return '';
  }

  Widget _picker({
    required String keyPrefix,
    required String label,
    required String value,
    required List<({String value, String label})> options,
    required ValueChanged<String> onChanged,
  }) {
    return DropdownButtonFormField<String>(
      key: ValueKey(keyPrefix),
      initialValue: value,
      isExpanded: true,
      decoration: InputDecoration(
        labelText: label,
        border: const OutlineInputBorder(),
        isDense: true,
      ),
      items: [
        for (final option in options)
          DropdownMenuItem(
            value: option.value,
            child: Text(
              option.label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
      ],
      onChanged: (selected) {
        if (selected == null) return;
        HapticFeedback.selectionClick();
        onChanged(selected);
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final rowDimension = _decodeDimension(_rowDimension);
    final colDimension = _decodeDimension(_colDimension);
    final measure = _decodeMeasure(_measure);
    final grid = computePivotGrid(
      widget.nodes,
      rowDimension,
      colDimension,
      measure,
      widget.propertySchemas,
      widget.nodeIndex,
      widget.effectiveValues,
    );
    final colors = Theme.of(context).colorScheme;

    return Column(
      children: [
        LayoutBuilder(
          builder: (context, constraints) {
            final controls = [
              _picker(
                keyPrefix: 'pivot-rows',
                label: 'Rows',
                value: _rowDimension,
                options: _dimensionOptions,
                onChanged: (value) => setState(() => _rowDimension = value),
              ),
              _picker(
                keyPrefix: 'pivot-columns',
                label: 'Columns',
                value: _colDimension,
                options: _dimensionOptions,
                onChanged: (value) => setState(() => _colDimension = value),
              ),
              _picker(
                keyPrefix: 'pivot-measure',
                label: 'Measure',
                value: _measure,
                options: _measureOptions,
                onChanged: (value) => setState(() => _measure = value),
              ),
            ];
            if (constraints.maxWidth < 600) {
              return Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
                child: Column(
                  children: [
                    for (var index = 0; index < controls.length; index++) ...[
                      if (index > 0) const SizedBox(height: 8),
                      controls[index],
                    ],
                  ],
                ),
              );
            }
            return Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
              child: Row(
                children: [
                  for (var index = 0; index < controls.length; index++) ...[
                    if (index > 0) const SizedBox(width: 12),
                    Expanded(child: controls[index]),
                  ],
                ],
              ),
            );
          },
        ),
        Expanded(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(16),
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: ConstrainedBox(
                constraints: BoxConstraints(
                  minWidth: MediaQuery.of(context).size.width - 32,
                ),
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    border: Border.all(color: colors.outlineVariant),
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: ClipRRect(
                    borderRadius: BorderRadius.circular(12),
                    child: DataTable(
                      key: const ValueKey('pivot-grid'),
                      headingRowColor: WidgetStatePropertyAll(
                        colors.surfaceContainerLow,
                      ),
                      dataRowMinHeight: 48,
                      dataRowMaxHeight: 48,
                      columns: [
                        DataColumn(
                          label: Text(
                            _dimensionLabel(_colDimension),
                            style: const TextStyle(fontWeight: FontWeight.w600),
                          ),
                        ),
                        for (final column in grid.colsAxis.values)
                          DataColumn(
                            label: Text(column.isEmpty ? 'All' : column),
                            numeric: true,
                          ),
                      ],
                      rows: [
                        for (final row in grid.rowsAxis.values)
                          DataRow(
                            cells: [
                              DataCell(
                                Text(
                                  row.isEmpty ? 'All' : row,
                                  style: const TextStyle(
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                              ),
                              for (final column in grid.colsAxis.values)
                                DataCell(
                                  Builder(
                                    builder: (context) {
                                      final cell =
                                          grid.cells['$row\u0000$column'];
                                      if (cell == null) return const Text('—');
                                      final value =
                                          measure.kind ==
                                              PivotMeasureKind.average
                                          ? cell.total / cell.count
                                          : cell.total;
                                      return Text(
                                        formatPivotMeasure(value, measure),
                                        key: ValueKey(
                                          'pivot-cell-$row-$column',
                                        ),
                                      );
                                    },
                                  ),
                                ),
                            ],
                          ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}
