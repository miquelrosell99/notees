import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/features/editor/widgets/add_property_row.dart';
import 'package:notees/features/editor/widgets/property_value_cell.dart';

Property _property(String uuid, String name) =>
    Property(id: 0, uuid: uuid, name: name, type: 'text');

void main() {
  testWidgets('property picker filters and returns the selected schema', (
    tester,
  ) async {
    String? selected;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: AddPropertyRow(
            properties: [_property('a', 'Alpha'), _property('b', 'Beta')],
            boundClassNames: const {'b': 'Project'},
            onSelected: (property) => selected = property.uuid,
          ),
        ),
      ),
    );

    await tester.tap(find.text('Add property'));
    await tester.pumpAndSettle();
    expect(find.text('Alpha'), findsOneWidget);
    expect(find.text('Realize · from Project'), findsOneWidget);

    await tester.enterText(find.byType(TextField), 'alp');
    await tester.pump();
    expect(find.text('Alpha'), findsOneWidget);
    expect(find.text('Beta'), findsNothing);

    await tester.enterText(find.byType(TextField), 'missing');
    await tester.pump();
    expect(find.text('No matching properties'), findsOneWidget);

    await tester.enterText(find.byType(TextField), 'alpha');
    await tester.pump();
    await tester.tap(find.text('Alpha'));
    await tester.pumpAndSettle();
    expect(selected, 'a');
    expect(find.byType(BottomSheet), findsNothing);
  });

  testWidgets('property rows expose class context and their action affordance', (
    tester,
  ) async {
    var opened = false;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: PropertyValueCell(
            property: _property('a', 'Alpha'),
            values: const [],
            fromClass: true,
            onMenu: () => opened = true,
          ),
        ),
      ),
    );

    expect(find.text(' · C'), findsOneWidget);
    await tester.tap(find.byTooltip('Alpha actions'));
    expect(opened, isTrue);
  });
}
