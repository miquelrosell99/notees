import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/domain/services/template_service.dart';
import 'package:notees/features/editor/widgets/template_variable_sheet.dart';
import 'package:notees/features/editor/widgets/templates_section.dart';

Node _node(String id, String name) =>
    Node(id: 0, uuid: id, name: name, displayName: name, classesUuid: const []);

TemplateBinding _binding(Node node) =>
    TemplateBinding(node: node, idx: 0, elementId: 'element');

void main() {
  testWidgets(
    'template cards open, unbind, and bind through the search sheet',
    (tester) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final existing = _node('existing', 'Existing template');
      final candidate = _node('candidate', 'Candidate template');
      String? opened;
      String? unbound;
      String? bound;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: TemplatesSection(
              bindings: [_binding(existing)],
              onSearchTemplates: (query) async =>
                  query.isEmpty || candidate.displayName.contains(query)
                  ? [candidate]
                  : [],
              onBind: (template) async => bound = template.uuid,
              onUnbind: (_) async => unbound = existing.uuid,
              onApply: (_, _) async => fail('apply was not requested'),
              onOpen: (uuid) => opened = uuid,
            ),
          ),
        ),
      );

      await tester.tap(find.text('Templates'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('template-card-existing')));
      expect(opened, 'existing');
      await tester.tap(find.byKey(const ValueKey('unbind-template-existing')));
      await tester.pumpAndSettle();
      expect(unbound, 'existing');

      await tester.tap(find.text('Bind template'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'Candidate');
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('template-pick-candidate')));
      await tester.pumpAndSettle();
      expect(bound, 'candidate');
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'variable sheet merges static edits with readonly dynamic values',
    (tester) async {
      Map<String, String>? result;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Builder(
              builder: (context) => FilledButton(
                onPressed: () async =>
                    result = await TemplateVariableSheet.show(
                      context,
                      templateName: 'Meeting',
                      variableNames: const ['name', 'today'],
                      dynamicValues: const {'today': '2026-12-20'},
                    ),
                child: const Text('Open variables'),
              ),
            ),
          ),
        ),
      );

      await tester.tap(find.text('Open variables'));
      await tester.pumpAndSettle();
      final dynamicField = tester.widget<TextFormField>(
        find.byKey(const ValueKey('template-dynamic-today')),
      );
      expect(dynamicField.initialValue, '2026-12-20');
      await tester.enterText(
        find.byKey(const ValueKey('template-dynamic-today')),
        'changed',
      );
      await tester.enterText(
        find.byKey(const ValueKey('template-variable-name')),
        'World',
      );
      await tester.tap(find.byKey(const ValueKey('apply-template-variables')));
      await tester.pumpAndSettle();
      expect(result, {'name': 'World', 'today': '2026-12-20'});
    },
  );

  testWidgets('unfilled static variables substitute empty deliberately', (
    tester,
  ) async {
    Map<String, String>? result;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => FilledButton(
              onPressed: () async => result = await TemplateVariableSheet.show(
                context,
                templateName: 'Meeting',
                variableNames: const ['name'],
                dynamicValues: const {},
              ),
              child: const Text('Open variables'),
            ),
          ),
        ),
      ),
    );

    await tester.tap(find.text('Open variables'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('apply-template-variables')));
    await tester.pumpAndSettle();
    expect(result, {'name': ''});
  });
}
