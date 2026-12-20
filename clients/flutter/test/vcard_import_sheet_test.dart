import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/domain/models/contact_entry.dart';
import 'package:notees/domain/services/vcard_import.dart';
import 'package:notees/features/contacts/screens/contacts_screen.dart';

VCardImportPlan _plan(String resolution, {bool changes = true}) =>
    VCardImportPlan(
      creates: [
        VCardPlannedCreate(
          'new-person',
          'Ada Lovelace',
          ContactKind.person,
          null,
        ),
      ],
      fills: const [],
      conflicts: [
        VCardPlannedConflict(
          'person-1',
          'Ada Lovelace',
          'title',
          'Ada Local',
          'Ada Source',
          resolution,
          null,
        ),
      ],
      duplicates: const [],
      losses: const [],
      vanished: const [],
      malformed: const [],
      ops: changes
          ? [const VCardPlanOp.updateTitle('person-1', 'Ada Source')]
          : const [],
    );

void main() {
  testWidgets(
    'preview recomputes source-wins and applies only on confirmation',
    (tester) async {
      VCardImportPlan? applied;
      await tester.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (context) => Scaffold(
              body: FilledButton(
                onPressed: () async {
                  applied = await showModalBottomSheet<VCardImportPlan>(
                    context: context,
                    builder: (_) => VCardImportSheet(
                      initialPlan: _plan('kept'),
                      sourceText: 'source-vcf',
                      planner: (text, {sourceWins = false}) async {
                        expect(text, 'source-vcf');
                        expect(sourceWins, isTrue);
                        return _plan('replaced');
                      },
                    ),
                  );
                },
                child: const Text('Open preview'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('Open preview'));
      await tester.pumpAndSettle();
      expect(find.text('New contacts (1)'), findsOneWidget);
      expect(find.textContaining('kept'), findsWidgets);

      await tester.tap(find.byKey(const ValueKey('import-source-wins')));
      await tester.pumpAndSettle();
      expect(find.textContaining('replaced'), findsWidgets);
      await tester.tap(find.byKey(const ValueKey('import-apply')));
      await tester.pumpAndSettle();
      expect(applied?.conflicts.single.resolution, 'replaced');
    },
  );

  testWidgets('an identical plan offers no write action', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: VCardImportSheet(
            initialPlan: _plan('kept', changes: false),
            sourceText: 'same-vcf',
            planner: (text, {sourceWins = false}) async =>
                _plan('kept', changes: false),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final button = tester.widget<FilledButton>(
      find.byKey(const ValueKey('import-apply')),
    );
    expect(button.onPressed, isNull);
    expect(find.text('No changes'), findsOneWidget);
  });
}
