import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/domain/services/workflow_service.dart';
import 'package:notees/features/settings/widgets/workflows_settings_section.dart';

void main() {
  Future<void> pumpSection(
    WidgetTester tester,
    WorkflowState Function() readState,
    List<String> writes,
    int Function() readInstances,
    void Function(String target) transition,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: WorkflowsSettingsSection(
              stateLoader: () async => readState(),
              materialize: (target) async {
                writes.add(target);
                transition(target);
              },
              instanceCount: () async => readInstances(),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('settings offers the action for every anchor state', (
    tester,
  ) async {
    var state = WorkflowState.available;
    final writes = <String>[];
    await pumpSection(
      tester,
      () => state,
      writes,
      () => 0,
      (target) => state = target == 'enabled'
          ? WorkflowState.installed
          : WorkflowState.disabled,
    );
    expect(find.text('Available'), findsOneWidget);
    expect(find.text('Enable'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('research-workflow-toggle')));
    await tester.pumpAndSettle();
    expect(writes, ['enabled']);
    expect(find.text('Installed'), findsOneWidget);
    expect(find.text('Disable'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('research-workflow-toggle')));
    await tester.pumpAndSettle();
    expect(writes, ['enabled', 'disabled']);
    expect(find.text('Disabled'), findsOneWidget);
    expect(find.text('Re-enable'), findsOneWidget);
    expect(find.byType(BottomSheet), findsNothing);

    await tester.tap(find.byKey(const ValueKey('research-workflow-toggle')));
    await tester.pumpAndSettle();
    expect(writes, ['enabled', 'disabled', 'enabled']);
    expect(find.text('Installed'), findsOneWidget);
  });

  testWidgets('disable with instances requires explicit confirmation', (
    tester,
  ) async {
    var state = WorkflowState.installed;
    final writes = <String>[];
    await pumpSection(
      tester,
      () => state,
      writes,
      () => 1,
      (target) => state = target == 'enabled'
          ? WorkflowState.installed
          : WorkflowState.disabled,
    );

    await tester.tap(find.byKey(const ValueKey('research-workflow-toggle')));
    await tester.pumpAndSettle();
    expect(
      find.text(
        '1 node carries this vocabulary; they keep it — the vocabulary hides from pickers.',
      ),
      findsOneWidget,
    );
    expect(writes, isEmpty);

    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(writes, isEmpty);

    await tester.tap(find.byKey(const ValueKey('research-workflow-toggle')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('research-disable-confirm')));
    await tester.pumpAndSettle();

    expect(writes, ['disabled']);
    expect(find.text('Disabled'), findsOneWidget);
  });
}
