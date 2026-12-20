import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/features/editor/widgets/property_value_cell.dart';

const _alpha = '0192a000-0000-7000-8000-0000000000a1';
const _beta = '0192a000-0000-7000-8000-0000000000a2';
const _target = '0192a000-0000-7000-8000-0000000000a3';
const _day = '00000000-0000-0000-00dd-202612200000';

Property _property(
  String type, {
  List<SelectionOption> options = const [],
}) => Property(
  id: 0,
  uuid: '0192a000-0000-7000-8000-0000000000b1',
  name: 'Typed value',
  type: type,
  options: options,
);

List<SelectionOption> get _options => [
  const SelectionOption(id: 0, uuid: _alpha, name: 'Alpha'),
  const SelectionOption(id: 1, uuid: _beta, name: 'Beta'),
];

Future<void> _pumpCell(
  WidgetTester tester,
  Property property,
  List<dynamic> values, {
  ValueChanged<dynamic>? onChanged,
  Future<String> Function(DateTime date)? onPickDate,
  String? Function(dynamic value)? displayNameResolver,
  bool readOnly = false,
  DateTime? anchorDate,
}) => tester.pumpWidget(
  MaterialApp(
    home: Scaffold(
      body: PropertyValueCell(
        property: property,
        values: values,
        onChanged: onChanged,
        onPickDate: onPickDate,
        displayNameResolver: displayNameResolver,
        readOnly: readOnly,
        anchorDate: anchorDate,
      ),
    ),
  ),
);

void main() {
  const repeatProperty = Property(
    id: 0,
    uuid: SystemPropertyUuids.repeat,
    name: 'Repeat',
    type: 'text',
    isSystem: true,
  );

  testWidgets('select edits by option UUID and preserves the selected label', (
    tester,
  ) async {
    dynamic changed;
    await _pumpCell(
      tester,
      _property('select', options: _options),
      const [_alpha],
      onChanged: (value) => changed = value,
    );

    expect(find.text('Alpha'), findsOneWidget);
    await tester.tap(find.byType(DropdownButtonFormField<String>));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Beta').last);
    await tester.pumpAndSettle();
    expect(changed, _beta);
    expect(find.text('Beta'), findsOneWidget);
  });

  testWidgets('retired option ids stay readable without breaking the dropdown', (
    tester,
  ) async {
    await _pumpCell(
      tester,
      _property('select', options: _options),
      const ['0192a000-0000-7000-8000-0000000000ff'],
    );

    expect(find.text('Unavailable option'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('multi_select edits the complete option UUID array', (
    tester,
  ) async {
    dynamic changed;
    await _pumpCell(
      tester,
      _property('multi_select', options: _options),
      const [
        [_alpha],
      ],
      onChanged: (value) => changed = value,
    );

    await tester.tap(find.text('1 selected'));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(CheckboxListTile, 'Beta'));
    await tester.pump();
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();
    expect(changed, [_alpha, _beta]);
  });

  testWidgets('object refs resolve their canonical nodeId for display', (
    tester,
  ) async {
    await _pumpCell(
      tester,
      _property('object'),
      const [
        {'nodeId': _target},
      ],
      displayNameResolver: (value) => value == _target ? 'Reading list' : null,
    );

    expect(find.text('Reading list'), findsOneWidget);
    expect(find.text(_target), findsNothing);
  });

  testWidgets('datetime commits a canonical day-node reference', (
    tester,
  ) async {
    dynamic changed;
    await _pumpCell(
      tester,
      _property('datetime'),
      const [],
      onChanged: (value) => changed = value,
      onPickDate: (_) async => _day,
    );

    await tester.tap(find.text('Select date'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('OK'));
    await tester.pumpAndSettle();
    expect(changed, {'nodeId': _day});
  });

  testWidgets('datetime ranges render canonical slot refs', (tester) async {
    await _pumpCell(
      tester,
      _property('datetime'),
      const [
        {
          'start': {'nodeId': '00000000-0000-0000-00dd-202601020000'},
          'end': {'nodeId': '00000000-0000-0000-00dd-202601050000'},
        },
      ],
      readOnly: true,
    );

    expect(find.textContaining('2026-01-02'), findsOneWidget);
    expect(find.textContaining('2026-01-05'), findsOneWidget);
  });

  testWidgets('repeat requires a driving date before it can be enabled', (
    tester,
  ) async {
    dynamic changed = 'unchanged';
    await _pumpCell(
      tester,
      repeatProperty,
      const [],
      onChanged: (value) => changed = value,
    );

    expect(find.text('Set a date first'), findsOneWidget);
    final toggle = tester.widget<Switch>(find.byKey(const ValueKey('repeat-enabled')));
    expect(toggle.onChanged, isNull);
    expect(changed, 'unchanged');
  });

  testWidgets('repeat writes canonical weekly RRULE and occurrence bounds', (
    tester,
  ) async {
    final changes = <String?>[];
    await _pumpCell(
      tester,
      repeatProperty,
      const [],
      anchorDate: DateTime.utc(2026, 12, 20),
      onChanged: (value) => changes.add(value as String?),
    );

    await tester.tap(find.byKey(const ValueKey('repeat-enabled')));
    await tester.pumpAndSettle();
    expect(changes.last, 'RRULE:FREQ=DAILY');
    await tester.tap(find.byKey(const ValueKey('repeat-frequency')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('weeks').last);
    await tester.pumpAndSettle();
    expect(changes.last, 'RRULE:FREQ=WEEKLY;BYDAY=SU');

    await tester.tap(find.byKey(const ValueKey('repeat-end')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('After occurrences').last);
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('repeat-count')), '12');
    await tester.pumpAndSettle();
    expect(
      changes.last,
      'RRULE:FREQ=WEEKLY;BYDAY=SU;COUNT=12',
    );
    expect(
      find.text('Weekly on Sun · ends after 12 occurrences'),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const ValueKey('repeat-clear')));
    await tester.pumpAndSettle();
    expect(changes.last, isNull);
  });
}
