import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/features/peek/services/peek_stack_controller.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/features/editor/widgets/add_property_row.dart';
import 'package:notees/features/editor/widgets/class_extends_field.dart';
import 'package:notees/features/editor/widgets/property_convert_sheet.dart';
import 'package:notees/features/editor/widgets/property_create_sheet.dart';
import 'package:notees/features/editor/widgets/property_settings_sheet.dart';
import 'package:notees/features/editor/widgets/property_value_cell.dart';

Property _property(String uuid, String name) =>
    Property(id: 0, uuid: uuid, name: name, type: 'text');

Node _classNode(String uuid, String name) => Node(
  id: 0,
  uuid: uuid,
  name: name,
  displayName: name,
  isClass: true,
);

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

  testWidgets('an unknown search opens schema creation with its typed name', (
    tester,
  ) async {
    String? requested;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: AddPropertyRow(
            properties: [_property('a', 'Alpha')],
            boundClassNames: const {},
            existingNames: const {'Alpha'},
            onSelected: (_) {},
            onCreate: (name) => requested = name,
          ),
        ),
      ),
    );

    await tester.tap(find.text('Add property'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'Gamma');
    await tester.pump();
    await tester.tap(find.text('Create property "Gamma"'));
    await tester.pumpAndSettle();
    expect(requested, 'Gamma');
  });

  testWidgets('create sheet covers the type register and option drafts', (
    tester,
  ) async {
    PropertySchemaDraft? draft;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => FilledButton(
              onPressed: () async => draft = await PropertyCreateSheet.show(
                context,
                initialName: 'Custom',
                existingNames: const {},
              ),
              child: const Text('Open'),
            ),
          ),
        ),
      ),
    );

    await tester.tap(find.text('Open'));
    await tester.pumpAndSettle();
    for (final label in [
      'Text',
      'Number',
      'Checkbox',
      'Date',
      'Email',
      'Select',
      'Multi-select',
      'Object',
      'Asset',
    ]) {
      expect(find.text(label), findsWidgets);
    }

    await tester.tap(find.byKey(const ValueKey('property-type-select')));
    await tester.pump();
    await tester.enterText(
      find.byKey(const ValueKey('new-option')),
      'First',
    );
    await tester.tap(find.byTooltip('Add option'));
    await tester.enterText(
      find.byKey(const ValueKey('new-option')),
      'Second',
    );
    await tester.tap(find.byTooltip('Add option'));
    await tester.ensureVisible(
      find.byKey(const ValueKey('property-default-value')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('property-default-value')));
    await tester.pumpAndSettle();
    final secondDefault = find.byWidgetPredicate(
      (widget) =>
          widget is ListTile &&
          widget.key is ValueKey<String> &&
          (widget.key as ValueKey<String>).value.startsWith(
            'default-option-',
          ) &&
          widget.title is Text &&
          (widget.title as Text).data == 'Second',
    );
    await tester.ensureVisible(secondDefault);
    await tester.pumpAndSettle();
    await tester.tap(secondDefault);
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.byKey(const ValueKey('create-property')));
    await tester.tap(find.byKey(const ValueKey('create-property')));
    await tester.pumpAndSettle();

    expect(draft?.name, 'Custom');
    expect(draft?.type, 'select');
    expect(draft?.multi, isFalse);
    expect(draft?.options.map((option) => option.label), ['First', 'Second']);
    expect(draft?.defaultValue, draft?.options.last.id);
    expect(draft?.datePrecision, 'day');
    expect(draft?.dateQualified, isFalse);
  });

  testWidgets('property settings saves rename and option drafts', (
    tester,
  ) async {
    PropertySettingsDraft? draft;
    final property = Property(
      id: 0,
      uuid: 'schema',
      name: 'Choice',
      type: 'select',
      defaultValue: 'alpha',
      options: const [SelectionOption(id: 0, uuid: 'alpha', name: 'Alpha')],
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => FilledButton(
              onPressed: () async => draft = await PropertySettingsSheet.show(
                context,
                property: property,
                existingNames: const {'Choice'},
                classes: [
                  for (var index = 0; index < 24; index++)
                    Node(
                      id: index,
                      uuid: 'class-$index',
                      name: 'Class $index',
                      displayName: 'Class $index',
                      classesUuid: const [],
                      tagsUuid: const [],
                      properties: const {},
                      children: const [],
                    ),
                  Node(
                    id: 24,
                    uuid: 'quote',
                    name: 'Quote',
                    displayName: 'Quote',
                    classesUuid: const [],
                    tagsUuid: const [],
                    properties: const {},
                    children: const [],
                  ),
                ],
              ),
              child: const Text('Open settings'),
            ),
          ),
        ),
      ),
    );

    await tester.tap(find.text('Open settings'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('property-settings-name')),
      'Renamed',
    );
    await tester.enterText(
      find.byKey(const ValueKey('settings-new-option')),
      'Second',
    );
    await tester.tap(find.byTooltip('Add option'));
    await tester.ensureVisible(
      find.byKey(const ValueKey('property-default-value')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('property-default-value')));
    await tester.pumpAndSettle();
    final secondDefault = find.byWidgetPredicate(
      (widget) =>
          widget is ListTile &&
          widget.key is ValueKey<String> &&
          (widget.key as ValueKey<String>).value.startsWith(
            'default-option-',
          ) &&
          widget.title is Text &&
          (widget.title as Text).data == 'Second',
    );
    await tester.ensureVisible(secondDefault);
    await tester.pumpAndSettle();
    await tester.tap(secondDefault);
    await tester.pumpAndSettle();
    await tester.ensureVisible(
      find.byKey(const ValueKey('property-scope-local')),
    );
    await tester.tap(find.byKey(const ValueKey('property-scope-local')));
    await tester.pump();
    await tester.ensureVisible(find.text('Add scope class'));
    await tester.tap(find.text('Add scope class'));
    await tester.pumpAndSettle();
    final quoteClass = find.byKey(const ValueKey('class-pick-quote'));
    await tester.scrollUntilVisible(
      quoteClass,
      240,
      scrollable: find.descendant(
        of: find.byKey(const ValueKey('class-pick-list-Add scope class')),
        matching: find.byType(Scrollable),
      ),
    );
    await tester.tap(quoteClass);
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(
      find.byKey(const ValueKey('save-property-settings')),
    );
    await tester.tap(find.byKey(const ValueKey('save-property-settings')));
    await tester.pumpAndSettle();

    expect(draft?.name, 'Renamed');
    expect(draft?.options.map((option) => option.label), ['Alpha', 'Second']);
    expect(draft?.options.first.id, 'alpha');
    expect(draft?.scopeClassIds, ['quote']);
    expect(draft?.targetClassFilter, isEmpty);
    expect(draft?.defaultValue, draft?.options.last.id);
  });

  for (final testCase in [
    (type: 'text', initial: 'Before', next: 'After'),
    (type: 'number', initial: 2, next: 12.5),
    (type: 'boolean', initial: false, next: true),
  ]) {
    testWidgets('${testCase.type} defaults write typed values and clear', (
      tester,
    ) async {
      var property = Property(
        id: 0,
        uuid: 'schema',
        name: 'Default',
        type: testCase.type,
        defaultValue: testCase.initial,
      );
      PropertySettingsDraft? draft;

      Widget buildApp() => MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => FilledButton(
              onPressed: () async => draft = await PropertySettingsSheet.show(
                context,
                property: property,
                existingNames: const {'Default'},
                classes: const [],
              ),
              child: const Text('Open settings'),
            ),
          ),
        ),
      );

      Future<void> saveSettings() async {
        await tester.ensureVisible(
          find.byKey(const ValueKey('save-property-settings')),
        );
        await tester.tap(find.byKey(const ValueKey('save-property-settings')));
        await tester.pumpAndSettle();
      }

      await tester.pumpWidget(buildApp());
      await tester.tap(find.text('Open settings'));
      await tester.pumpAndSettle();
      if (testCase.type == 'boolean') {
        await tester.tap(find.byKey(const ValueKey('property-default-value')));
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.text('True').last);
        await tester.tap(find.text('True').last);
        await tester.pumpAndSettle();
      } else {
        if (testCase.type == 'number') {
          await tester.enterText(
            find.byKey(const ValueKey('property-default-value')),
            'not-a-number',
          );
          await saveSettings();
          expect(find.text('Enter a finite number'), findsOneWidget);
          expect(draft, isNull);
        }
        await tester.enterText(
          find.byKey(const ValueKey('property-default-value')),
          testCase.next.toString(),
        );
      }
      await saveSettings();
      expect(draft?.defaultValue, testCase.next);

      property = Property(
        id: 0,
        uuid: 'schema',
        name: 'Default',
        type: testCase.type,
        defaultValue: draft?.defaultValue,
      );
      draft = null;
      await tester.pumpWidget(buildApp());
      await tester.pumpAndSettle();
      await tester.tap(find.text('Open settings'));
      await tester.pumpAndSettle();
      if (testCase.type == 'boolean') {
        await tester.tap(find.byKey(const ValueKey('property-default-value')));
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.text('None').last);
        await tester.tap(find.text('None').last);
        await tester.pumpAndSettle();
      } else {
        await tester.enterText(
          find.byKey(const ValueKey('property-default-value')),
          '',
        );
      }
      await saveSettings();
      expect(draft?.defaultValue, isNull);
    });
  }

  testWidgets('conversion locks a property with authored values', (tester) async {
    final property = Property(
      id: 0,
      uuid: 'schema',
      name: 'State',
      type: 'select',
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => FilledButton(
              onPressed: () => PropertyConvertSheet.show(
                context,
                property: property,
                usageCount: 1,
                onConvert: (_, _) => throw StateError('must not convert'),
              ),
              child: const Text('Open conversion'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Open conversion'));
    await tester.pumpAndSettle();
    expect(find.textContaining('has values on 1 node'), findsOneWidget);
    expect(find.text('New type'), findsNothing);
    expect(find.byKey(const ValueKey('property-convert-submit')), findsNothing);
    expect(find.text('Close'), findsOneWidget);
  });

  testWidgets('value-free conversion returns a fresh schema and zero copies', (
    tester,
  ) async {
    final property = Property(
      id: 0,
      uuid: 'schema',
      name: 'State',
      type: 'select',
      options: const [SelectionOption(id: 0, uuid: 'alpha', name: 'Alpha')],
    );
    Property? result;
    String? requestedType;
    bool? requestedCarry;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => FilledButton(
              onPressed: () async => result = await PropertyConvertSheet.show(
                context,
                property: property,
                usageCount: 0,
                onConvert: (type, carry) async {
                  requestedType = type;
                  requestedCarry = carry;
                  return Property(
                    id: 0,
                    uuid: 'fresh',
                    name: 'State',
                    type: type,
                  );
                },
              ),
              child: const Text('Open conversion'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Open conversion'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('convert-type-multi_select')));
    await tester.pumpAndSettle();
    expect(find.text('Carry 1 options over'), findsOneWidget);
    await tester.ensureVisible(
      find.byKey(const ValueKey('property-convert-submit')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('property-convert-submit')));
    await tester.pumpAndSettle();
    expect(find.textContaining('0 values copied'), findsOneWidget);
    expect(find.text('fresh'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('property-convert-done')));
    await tester.pumpAndSettle();
    expect(result?.uuid, 'fresh');
    expect(requestedType, 'multi_select');
    expect(requestedCarry, isTrue);
  });

  testWidgets('user classes add parents through the extends picker', (
    tester,
  ) async {
    final current = _classNode('child', 'Child');
    final parent = _classNode('parent', 'Parent');
    final saved = <List<String>>[];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ClassExtendsField(
            currentClass: current,
            classes: [current, parent],
            onSave: (ids) async => saved.add(ids),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Add parent class'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('class-pick-parent')));
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();
    expect(saved, [
      ['parent'],
    ]);
    expect(find.text('Parent'), findsOneWidget);
  });

  testWidgets('system class extends is read-only', (tester) async {
    final current = _classNode(SystemClassUuids.quote, 'Quote');
    final parent = _classNode('parent', 'Parent');
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ClassExtendsField(
            currentClass: current,
            classes: [current, parent],
            onSave: (_) async => fail('a system class must not be edited'),
          ),
        ),
      ),
    );
    expect(find.text('Seeded inheritance is locked'), findsOneWidget);
    expect(find.text('Add parent class'), findsNothing);
  });

  testWidgets('property creation sheet ignores peek stack occupancy', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    Future<double> measureCreateBottom(List<String> peekIds) async {
      SharedPreferences.setMockInitialValues({});
      final prefs = await SharedPreferences.getInstance();
      final peek = PeekStackController(
        prefs: prefs,
        cacheProvider: () => null,
        dateFormatProvider: () => 'YYYY/MM/DD',
      )..setWorkspace('workspace');
      for (final id in peekIds) {
        await peek.peek(id);
      }
      await tester.pumpWidget(
        ChangeNotifierProvider.value(
          value: peek,
          child: MaterialApp(
            home: Builder(
              builder: (context) => Scaffold(
                body: Center(
                  child: ElevatedButton(
                    onPressed: () => showModalBottomSheet<void>(
                      context: context,
                      isScrollControlled: true,
                      builder: (_) => const PropertyCreateSheet(
                        initialName: 'Custom',
                        existingNames: {},
                      ),
                    ),
                    child: const Text('open'),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      final create = find.byKey(const ValueKey('create-property'));
      await tester.ensureVisible(create);
      await tester.pumpAndSettle();
      final bottom = tester.getBottomRight(create).dy;
      await tester.pumpWidget(const SizedBox.shrink());
      peek.dispose();
      return bottom;
    }

    final emptyBottom = await measureCreateBottom(const []);
    final occupiedBottom = await measureCreateBottom(['node-1', 'node-2']);
    expect(occupiedBottom, closeTo(emptyBottom, 0.01));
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
