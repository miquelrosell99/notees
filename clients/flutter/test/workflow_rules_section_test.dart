import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/models/workflow_rule.dart';
import 'package:notees/features/settings/widgets/workflow_rules_section.dart';

void main() {
  const propertyId = '00000000-0000-7000-8000-000000000001';
  const classId = '00000000-0000-7000-8000-000000000002';

  WorkflowRule rule({String name = 'Review papers', bool enabled = true}) =>
      WorkflowRule(
        id: 'rule-1',
        workspaceId: 'workspace-1',
        name: name,
        enabled: enabled,
        triggerOpType: 'object.create',
        criteria: const {
          'version': 2,
          'scope': {'type': 'entire_workspace'},
          'root': {'type': 'group', 'logic': 'and', 'children': []},
        },
        actions: [
          WorkflowAction(const {'type': 'class.assign', 'classId': classId}),
        ],
        createdAt: 1000,
        updatedAt: 1000,
      );

  testWidgets('settings creates, edits, pauses, and deletes rules with audit', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });
    var rules = <WorkflowRule>[];
    Map<String, dynamic>? created;
    final patches = <Map<String, dynamic>>[];
    String? deleted;
    final run = WorkflowRun(
      id: 'run-1',
      ruleId: 'rule-1',
      triggerEnvelopeId: 'envelope-1',
      nodeId: 'node-1',
      actionsWritten: const [
        {'opType': 'object.create', 'envelopeId': 'action-1'},
      ],
      outcome: 'actions_written',
      createdAt: 2000,
    );

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: WorkflowRulesSection(
              rulesLoader: () async => rules,
              creator: (body) async {
                created = body;
                final createdRule = rule(name: body['name'] as String);
                rules = [createdRule];
                return createdRule;
              },
              patcher: (id, body) async {
                patches.add(body);
                final patched = rule(
                  name: body['name'] as String? ?? 'Review papers',
                  enabled: body['enabled'] as bool? ?? true,
                );
                rules = [patched];
                return patched;
              },
              deleter: (id) async {
                deleted = id;
                rules = [];
              },
              runsLoader: (_) async => [run],
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('No rules yet.'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('workflow-new-rule')));
    await tester.pumpAndSettle();
    await tester.ensureVisible(
      find.byKey(const ValueKey('workflow-rule-save')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('workflow-rule-save')));
    await tester.pumpAndSettle();
    expect(find.text('Name is required (1–120 characters).'), findsOneWidget);
    expect(created, isNull);

    await tester.enterText(
      find.byKey(const ValueKey('workflow-rule-name')),
      'Review papers',
    );
    await tester.enterText(
      find.byKey(const ValueKey('workflow-action-property-0')),
      propertyId,
    );
    await tester.enterText(
      find.byKey(const ValueKey('workflow-action-value-0')),
      '"review"',
    );
    await tester.ensureVisible(
      find.byKey(const ValueKey('workflow-rule-save')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('workflow-rule-save')));
    await tester.pumpAndSettle();
    expect(created, isNotNull);
    expect(created!['criteria'], isA<Map<String, dynamic>>());
    expect(find.text('Review papers'), findsOneWidget);
    expect(find.textContaining('Last run: actions written'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('workflow-edit-rule-1')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey('workflow-rule-name')),
      'Review research',
    );
    await tester.ensureVisible(
      find.byKey(const ValueKey('workflow-rule-save')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('workflow-rule-save')));
    await tester.pumpAndSettle();
    expect(find.text('Review research'), findsOneWidget);
    expect(patches, hasLength(1));

    await tester.tap(find.byKey(const ValueKey('workflow-enabled-rule-1')));
    await tester.pumpAndSettle();
    expect(find.text('Paused'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('workflow-edit-rule-1')));
    await tester.pumpAndSettle();
    await tester.ensureVisible(
      find.byKey(const ValueKey('workflow-rule-save')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('workflow-rule-save')));
    await tester.pumpAndSettle();
    expect(patches.last['enabled'], isFalse);
    expect(find.text('Paused'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('workflow-delete-rule-1')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('workflow-delete-confirm')));
    await tester.pumpAndSettle();
    expect(deleted, 'rule-1');
    expect(find.text('No rules yet.'), findsOneWidget);
  });

  testWidgets('empty automation fits a narrow settings column', (tester) async {
    tester.view.physicalSize = const Size(310, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: WorkflowRulesSection(
              rulesLoader: () async => const [],
              creator: (_) => throw UnimplementedError(),
              patcher: (_, _) => throw UnimplementedError(),
              deleter: (_) => throw UnimplementedError(),
              runsLoader: (_) async => const [],
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('No rules yet.'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
