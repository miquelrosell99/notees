import '../../core/utils/date_uuid.dart';
import '../../data/models/node.dart';
import '../../data/models/property.dart';

class GanttInputRow {
  const GanttInputRow({
    required this.id,
    required this.name,
    required this.start,
    this.end,
    this.color,
  });

  final String id;
  final String name;
  final DateTime? start;
  final DateTime? end;
  final String? color;
}

class GanttChart {
  const GanttChart({
    required this.bars,
    required this.unscheduled,
    required this.window,
    required this.ticks,
  });

  final List<GanttInputRow> bars;
  final List<GanttInputRow> unscheduled;
  final ({DateTime from, DateTime to})? window;
  final List<DateTime> ticks;
}

bool hasGanttDateValue(
  List<Node> nodes,
  Map<String, Property> schemas, [
  Map<String, Map<String, dynamic>> effectiveValues = const {},
]) {
  for (final node in nodes) {
    final values = effectiveValues[node.uuid] ?? node.properties;
    for (final entry in values.entries) {
      if (schemas[entry.key]?.type == 'datetime' && entry.value != null) {
        return true;
      }
    }
  }
  return false;
}

int ganttDateOrdinal(DateTime date) =>
    DateTime.utc(date.year, date.month, date.day).millisecondsSinceEpoch ~/
    Duration.millisecondsPerDay;

DateTime? ganttDateOf(dynamic value, {required bool start}) {
  if (value is! Map) {
    if (value is String) {
      return journalDateFromUuid(value) ?? DateTime.tryParse(value);
    }
    return null;
  }
  final side = start && value['start'] is Map
      ? value['start']
      : !start && value['end'] is Map
      ? value['end']
      : start
      ? value
      : value['start'] is Map
      ? value['start']
      : value;
  if (side is! Map) return null;
  final nodeId = side['nodeId'];
  if (nodeId is String) return journalDateFromUuid(nodeId);
  return null;
}

GanttChart buildGanttChart(List<GanttInputRow> rows) {
  final bars = rows.where((row) => row.start != null).toList()
    ..sort((left, right) {
      final start = left.start!.compareTo(right.start!);
      if (start != 0) return start;
      final leftEnd = left.end ?? left.start!;
      final rightEnd = right.end ?? right.start!;
      final end = leftEnd.compareTo(rightEnd);
      if (end != 0) return end;
      return left.name.toLowerCase().compareTo(right.name.toLowerCase());
    });
  final unscheduled = rows.where((row) => row.start == null).toList()
    ..sort(
      (left, right) =>
          left.name.toLowerCase().compareTo(right.name.toLowerCase()),
    );
  if (bars.isEmpty) {
    return GanttChart(
      bars: const [],
      unscheduled: unscheduled,
      window: null,
      ticks: const [],
    );
  }
  var min = bars.first.start!;
  var max = bars.first.end ?? bars.first.start!;
  for (final bar in bars.skip(1)) {
    if (bar.start!.isBefore(min)) min = bar.start!;
    final end = bar.end ?? bar.start!;
    if (end.isAfter(max)) max = end;
  }
  final from = DateTime(min.year, min.month - 1);
  final to = DateTime(max.year, max.month + 2);
  final ticks = <DateTime>[];
  for (
    var month = from;
    month.isBefore(to);
    month = DateTime(month.year, month.month + 1)
  ) {
    ticks.add(month);
  }
  return GanttChart(
    bars: bars,
    unscheduled: unscheduled,
    window: (from: from, to: to),
    ticks: ticks,
  );
}
