import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/features/editor/widgets/class_bindings_section.dart';
import 'package:notees/features/home/providers/open_nodes_provider.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

ClassBinding _binding(
  String id,
  String name, {
  bool system = false,
  bool active = true,
  bool pinned = false,
  bool preview = false,
  String? inheritedFrom,
}) => ClassBinding(
  classNodeUuid: 'child',
  classNodeName: 'Child',
  propertyUuid: id,
  propertyName: name,
  propertyType: 'text',
  isSystem: system,
  active: active,
  pinned: pinned,
  showInNodeRows: preview,
  inheritedFromClassUuid: inheritedFrom,
  inheritedFromClassName: inheritedFrom,
);

Property _property(String id, String name) =>
    Property(id: 0, uuid: id, name: name, type: 'text');

void main() {
  testWidgets('compact binding options expose all flags and schema settings', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final updates = <String>[];
    var openedDefinition = false;
    SharedPreferences.setMockInitialValues({});
    final prefs = await SharedPreferences.getInstance();
    final openNodes = OpenNodesProvider(prefs)
      ..recordOpen(
        const OpenNodeEntry(uuid: 'node', title: 'Node'),
        workspaceId: 'workspace',
      );
    await tester.pumpWidget(
      MaterialApp(
        home: ChangeNotifierProvider.value(
          value: openNodes,
          child: Scaffold(
            body: ClassBindingsSection(
              direct: [_binding('user', 'User property', active: false)],
              inherited: const [],
              candidates: const [],
              onUpdate: (binding, {active, pinned, showInNodeRows}) async {
                updates.add(
                  '${binding.propertyUuid}:$active:$pinned:$showInNodeRows',
                );
              },
              onBind: (_) async {},
              onCreate: (_) async {},
              onRemove: (_) async => fail('removal was not requested'),
              onOpenDefinition: (_) async => openedDefinition = true,
            ),
          ),
        ),
      ),
    );

    Future<void> toggle(String key) async {
      await tester.tap(find.byKey(const ValueKey('binding-options-user')));
      await tester.pumpAndSettle();
      expect(
        tester
            .getBottomRight(find.byKey(const ValueKey('binding-settings-user')))
            .dy,
        lessThanOrEqualTo(844 - 112),
      );
      await tester.tap(find.byKey(ValueKey(key)));
      await tester.pumpAndSettle();
    }

    await toggle('binding-active-user');
    await toggle('binding-pinned-user');
    await toggle('binding-preview-user');
    expect(updates, [
      'user:true:null:null',
      'user:null:true:null',
      'user:null:null:true',
    ]);

    await tester.tap(find.byKey(const ValueKey('binding-options-user')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('binding-settings-user')));
    await tester.pumpAndSettle();
    expect(openedDefinition, isTrue);
  });

  testWidgets('inherited rows attribute the ancestor without binding toggles', (
    tester,
  ) async {
    var openedDefinition = false;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ClassBindingsSection(
            direct: const [],
            inherited: [_binding('shared', 'Shared', inheritedFrom: 'Parent')],
            candidates: const [],
            onUpdate: (_, {active, pinned, showInNodeRows}) async =>
                fail('inherited binding flags must be read-only'),
            onBind: (_) async {},
            onCreate: (_) async {},
            onRemove: (_) async =>
                fail('inherited rows cannot be removed here'),
            onOpenDefinition: (_) async => openedDefinition = true,
          ),
        ),
      ),
    );

    await tester.tap(find.text('Inherited'));
    await tester.pumpAndSettle();
    expect(find.text('Inherited from Parent'), findsOneWidget);
    expect(find.byTooltip('Pin Shared'), findsNothing);
    expect(find.byTooltip('Show Shared in node rows'), findsNothing);
    expect(find.byTooltip('Remove Shared from class'), findsNothing);
    await tester.tap(
      find.byTooltip('Definition settings for Shared (inherited from Parent)'),
    );
    await tester.pumpAndSettle();
    expect(openedDefinition, isTrue);
  });

  testWidgets('wide rows toggle flags and hide system-schema removal', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1000, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final updates = <String>[];
    var removed = false;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ClassBindingsSection(
            direct: [
              _binding('user', 'User property'),
              _binding('system', 'System property', system: true),
            ],
            inherited: const [],
            candidates: const [],
            onUpdate: (binding, {active, pinned, showInNodeRows}) async {
              updates.add(
                '${binding.propertyUuid}:$active:$pinned:$showInNodeRows',
              );
            },
            onBind: (_) async {},
            onCreate: (_) async {},
            onRemove: (_) async => removed = true,
            onOpenDefinition: (_) async {},
          ),
        ),
      ),
    );

    await tester.tap(find.byTooltip('Pin User property'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Show User property in node rows'));
    await tester.pumpAndSettle();
    expect(updates, ['user:null:true:null', 'user:null:null:true']);
    expect(find.byTooltip('Remove System property from class'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('binding-options-system')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('binding-remove-system')), findsNothing);
    Navigator.of(tester.element(find.byType(BottomSheet))).pop();
    await tester.pumpAndSettle();

    await tester.tap(find.byTooltip('Remove User property from class'));
    await tester.pumpAndSettle();
    expect(removed, isFalse);
    await tester.tap(find.byKey(const ValueKey('confirm-remove-binding')));
    await tester.pumpAndSettle();
    expect(removed, isTrue);
  });

  testWidgets('binding picker uses the domain label and returns a candidate', (
    tester,
  ) async {
    String? bound;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ClassBindingsSection(
            direct: const [],
            inherited: const [],
            candidates: [_property('candidate', 'Candidate')],
            onUpdate: (_, {active, pinned, showInNodeRows}) async {},
            onBind: (property) async => bound = property.uuid,
            onCreate: (_) async {},
            onRemove: (_) async {},
            onOpenDefinition: (_) async {},
          ),
        ),
      ),
    );

    await tester.tap(find.text('Bind property'));
    await tester.pumpAndSettle();
    expect(find.text('Bind property'), findsNWidgets(2));
    await tester.tap(find.text('Candidate'));
    await tester.pumpAndSettle();
    expect(bound, 'candidate');
  });
}
