import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/utils/date_uuid.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/domain/services/gantt_model.dart';
import 'package:notees/domain/services/pivot_model.dart';

Node node(
  String id,
  String title, {
  Map<String, dynamic> properties = const {},
}) => Node(
  id: id.hashCode,
  uuid: id,
  name: title,
  displayName: title,
  properties: properties,
);

void main() {
  test('pivot groups two axes and computes count, sum, and average', () {
    final schemas = <String, Property>{
      'status': Property(
        id: 1,
        uuid: 'status',
        name: 'Status',
        type: 'select',
        options: const [
          SelectionOption(id: 1, uuid: 'alpha', name: 'Alpha'),
          SelectionOption(id: 2, uuid: 'beta', name: 'Beta'),
        ],
      ),
      'score': Property(id: 2, uuid: 'score', name: 'Score', type: 'number'),
    };
    final rows = [
      node('a', 'A', properties: {'status': 'alpha', 'score': 2}),
      node('b', 'B', properties: {'status': 'beta', 'score': 4}),
      node('c', 'C', properties: {'status': 'alpha', 'score': 6}),
    ];
    final count = computePivotGrid(
      rows,
      const PivotDimension(PivotDimensionKind.property, 'status'),
      const PivotDimension(PivotDimensionKind.isEmbedded),
      const PivotMeasure(PivotMeasureKind.count),
      schemas,
      const {},
    );
    expect(count.rowsAxis.values, ['alpha', 'beta']);
    expect(count.cells['alpha\u0000Page']?.count, 2);
    expect(count.cells['beta\u0000Page']?.count, 1);

    final sum = computePivotGrid(
      rows,
      const PivotDimension(PivotDimensionKind.property, 'status'),
      const PivotDimension(PivotDimensionKind.none),
      const PivotMeasure(PivotMeasureKind.sum, 'score'),
      schemas,
      const {},
    );
    expect(sum.cells['alpha\u0000']?.total, 8);
    expect(sum.cells['beta\u0000']?.total, 4);

    final average = computePivotGrid(
      rows,
      const PivotDimension(PivotDimensionKind.property, 'status'),
      const PivotDimension(PivotDimensionKind.none),
      const PivotMeasure(PivotMeasureKind.average, 'score'),
      schemas,
      const {},
    );
    expect(average.cells['alpha\u0000']?.total, 8);
    expect(average.cells['alpha\u0000']?.count, 2);
    expect(average.cells['beta\u0000']?.total, 4);
    expect(
      formatPivotMeasure(
        4,
        const PivotMeasure(PivotMeasureKind.average, 'score'),
      ),
      '4',
    );
  });

  test('pivot effective defaults replace missing authored values', () {
    final rows = [
      node('a', 'A'),
      node('b', 'B', properties: {'score': 6}),
    ];
    final schemas = <String, Property>{
      'score': Property(id: 2, uuid: 'score', name: 'Score', type: 'number'),
    };
    final grid = computePivotGrid(
      rows,
      const PivotDimension(PivotDimensionKind.property, 'score'),
      const PivotDimension(PivotDimensionKind.none),
      const PivotMeasure(PivotMeasureKind.sum, 'score'),
      schemas,
      const {},
      const {
        'a': {'score': 2},
        'b': {'score': 6},
      },
    );
    expect(grid.cells['2\u0000']?.total, 2);
    expect(grid.cells['6\u0000']?.total, 6);
  });

  test('pivot collapses the 21st distinct value into Other', () {
    final rows = [
      for (var index = 0; index < 21; index++)
        node('n$index', 'Node $index', properties: {'group': 'Group $index'}),
    ];
    final grid = computePivotGrid(
      rows,
      const PivotDimension(PivotDimensionKind.property, 'group'),
      const PivotDimension(PivotDimensionKind.none),
      const PivotMeasure(PivotMeasureKind.count),
      const {},
      const {},
    );
    expect(grid.rowsAxis.values, hasLength(21));
    expect(grid.rowsAxis.values.last, pivotOther);
    expect(grid.cells['Other\u0000']?.count, 1);
  });

  test(
    'gantt orders bars, derives the padded month window, and keeps unscheduled',
    () {
      final rows = [
        GanttInputRow(
          id: 'later',
          name: 'Later',
          start: DateTime(2026, 2, 10),
          end: DateTime(2026, 3, 2),
        ),
        GanttInputRow(id: 'point', name: 'Point', start: DateTime(2026)),
        const GanttInputRow(id: 'open', name: 'Open', start: null),
      ];
      final chart = buildGanttChart(rows);
      expect(chart.bars.map((bar) => bar.id), ['point', 'later']);
      expect(chart.unscheduled.single.id, 'open');
      expect(chart.window?.from, DateTime(2025, 12));
      expect(chart.window?.to, DateTime(2026, 5));
      expect(chart.ticks, contains(DateTime(2026, 4)));
    },
  );

  test('gantt availability requires a valued datetime effective property', () {
    final rows = [node('a', 'A'), node('b', 'B')];
    final schemas = <String, Property>{
      'date': Property(id: 1, uuid: 'date', name: 'Date', type: 'datetime'),
      'text': Property(id: 2, uuid: 'text', name: 'Text', type: 'text'),
    };
    expect(hasGanttDateValue(rows, schemas), isFalse);
    expect(
      hasGanttDateValue(rows, schemas, const {
        'a': {'date': null},
        'b': {'text': 'Not a date'},
      }),
      isFalse,
    );
    expect(
      hasGanttDateValue(rows, schemas, const {
        'a': {
          'date': {'nodeId': 'date-node'},
        },
      }),
      isTrue,
    );
  });

  test('gantt ordinals count calendar days across DST transitions', () {
    expect(
      ganttDateOrdinal(DateTime(2026, 3, 30)) -
          ganttDateOrdinal(DateTime(2026, 3, 29)),
      1,
    );
    expect(
      ganttDateOrdinal(DateTime(2026, 10, 26)) -
          ganttDateOrdinal(DateTime(2026, 10, 25)),
      1,
    );
  });

  test('gantt date slots resolve point refs and range ends', () {
    final start = {'nodeId': dayUuidFromIsoDate('2026-01-02')};
    final end = {'nodeId': dayUuidFromIsoDate('2026-01-04')};
    expect(ganttDateOf(start, start: true), DateTime(2026, 1, 2));
    expect(
      ganttDateOf({'start': start, 'end': end}, start: false),
      DateTime(2026, 1, 4),
    );
    expect(ganttDateOf({'start': start}, start: false), DateTime(2026, 1, 2));
    expect(ganttDateOf(null, start: true), isNull);
  });
}
