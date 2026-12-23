import '../../data/models/node.dart';
import '../../data/models/property.dart';

const pivotUnset = '—';
const pivotOther = 'Other';
const pivotMaxDistinct = 20;

enum PivotDimensionKind { none, isClass, isEmbedded, classMembership, property }

class PivotDimension {
  const PivotDimension(this.kind, [this.id]);

  final PivotDimensionKind kind;
  final String? id;
}

enum PivotMeasureKind { count, sum, average }

class PivotMeasure {
  const PivotMeasure(this.kind, [this.propertyId]);

  final PivotMeasureKind kind;
  final String? propertyId;
}

class PivotAxis {
  const PivotAxis(this.values, this.map);

  final List<String> values;
  final Map<String, String> map;
}

class PivotCell {
  const PivotCell(this.total, this.count);

  final double total;
  final int count;
}

class PivotGridData {
  const PivotGridData(this.rowsAxis, this.colsAxis, this.cells);

  final PivotAxis rowsAxis;
  final PivotAxis colsAxis;
  final Map<String, PivotCell> cells;
}

String pivotDimensionValue(
  Node node,
  PivotDimension dimension,
  Map<String, Property> schemas,
  Map<String, Node> nodeIndex, [
  Map<String, Map<String, dynamic>> effectiveValues = const {},
]) {
  switch (dimension.kind) {
    case PivotDimensionKind.none:
      return '';
    case PivotDimensionKind.isClass:
      return node.isClass ? 'Class' : 'Not a class';
    case PivotDimensionKind.isEmbedded:
      return node.isEmbedded == true ? 'Block' : 'Page';
    case PivotDimensionKind.classMembership:
      return node.classesUuid.contains(dimension.id) ? 'Yes' : 'No';
    case PivotDimensionKind.property:
      final effective = effectiveValues[node.uuid];
      final value = effective?.containsKey(dimension.id) == true
          ? effective![dimension.id]
          : node.properties[dimension.id];
      return _formatValue(value, schemas[dimension.id], nodeIndex);
  }
}

String _formatValue(
  dynamic value,
  Property? schema,
  Map<String, Node> nodeIndex,
) {
  String one(dynamic single) {
    if (single == null) return pivotUnset;
    if (single is bool) return single ? 'Yes' : 'No';
    if (single is num || single is String) return '$single';
    if (single is Map) {
      final nodeId = single['nodeId'] ?? single['targetNodeId'];
      if (nodeId is String) {
        return nodeIndex[nodeId]?.displayName ?? nodeId;
      }
      final label = single['label'];
      if (label is String) return label;
      final id = single['id'];
      if (id is String) {
        for (final option in schema?.options ?? const <SelectionOption>[]) {
          if (option.uuid == id) return option.name;
        }
        return id;
      }
      return '$single';
    }
    return '$single';
  }

  if (value is List) {
    final parts = value.map(one).where((part) => part != pivotUnset).toList();
    return parts.isEmpty ? pivotUnset : parts.join(', ');
  }
  return one(value);
}

double? pivotMeasureContribution(
  Node node,
  PivotMeasure measure, [
  Map<String, Map<String, dynamic>> effectiveValues = const {},
]) {
  if (measure.kind == PivotMeasureKind.count) return 1;
  final effective = effectiveValues[node.uuid];
  final raw = effective?.containsKey(measure.propertyId) == true
      ? effective![measure.propertyId]
      : node.properties[measure.propertyId];
  final values = raw is List ? raw : [raw];
  var total = 0.0;
  var seen = 0;
  for (final value in values) {
    if (value is num) {
      total += value;
      seen++;
    }
  }
  if (seen == 0) return null;
  return measure.kind == PivotMeasureKind.sum ? total : total / seen;
}

String formatPivotMeasure(double value, PivotMeasure measure) {
  if (measure.kind == PivotMeasureKind.count) return '${value.toInt()}';
  final rounded = double.parse(value.toStringAsFixed(2));
  if (rounded == rounded.roundToDouble()) return '${rounded.toInt()}';
  return '$rounded';
}

PivotAxis _bucketize(List<String> input) {
  final distinct = input.toSet().toList()
    ..sort((left, right) {
      if (left == pivotUnset) return 1;
      if (right == pivotUnset) return -1;
      final leftNumber = num.tryParse(left);
      final rightNumber = num.tryParse(right);
      if (leftNumber != null && rightNumber != null) {
        return leftNumber.compareTo(rightNumber);
      }
      return left.toLowerCase().compareTo(right.toLowerCase());
    });
  final kept = distinct.take(pivotMaxDistinct).toList();
  return PivotAxis(
    distinct.length > pivotMaxDistinct ? [...kept, pivotOther] : kept,
    {
      for (final value in distinct)
        value: kept.contains(value) ? value : pivotOther,
    },
  );
}

PivotGridData computePivotGrid(
  List<Node> nodes,
  PivotDimension rowDimension,
  PivotDimension colDimension,
  PivotMeasure measure,
  Map<String, Property> schemas,
  Map<String, Node> nodeIndex, [
  Map<String, Map<String, dynamic>> effectiveValues = const {},
]) {
  final rowKeys = [
    for (final node in nodes)
      pivotDimensionValue(
        node,
        rowDimension,
        schemas,
        nodeIndex,
        effectiveValues,
      ),
  ];
  final colKeys = [
    for (final node in nodes)
      pivotDimensionValue(
        node,
        colDimension,
        schemas,
        nodeIndex,
        effectiveValues,
      ),
  ];
  final rowsAxis = _bucketize(rowKeys);
  final colsAxis = _bucketize(colKeys);
  final cells = <String, PivotCell>{};
  for (var index = 0; index < nodes.length; index++) {
    final contribution = pivotMeasureContribution(
      nodes[index],
      measure,
      effectiveValues,
    );
    if (contribution == null) continue;
    final key =
        '${rowsAxis.map[rowKeys[index]]!}\u0000${colsAxis.map[colKeys[index]]!}';
    final current = cells[key] ?? const PivotCell(0, 0);
    cells[key] = PivotCell(current.total + contribution, current.count + 1);
  }
  return PivotGridData(rowsAxis, colsAxis, cells);
}
