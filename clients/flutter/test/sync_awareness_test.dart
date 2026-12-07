import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/features/home/providers/sync_status_provider.dart';
import 'package:notees/features/home/widgets/sync_badges.dart';
import 'package:notees/shared/widgets/sync_status.dart';
import 'package:provider/provider.dart';

Widget _wrap(SyncStatusProvider status, Widget child) {
  return ChangeNotifierProvider<SyncStatusProvider>.value(
    value: status,
    child: MaterialApp(home: child),
  );
}

void main() {
  group('SettingsSyncBadge (nav awareness dot)', () {
    testWidgets('hidden when up to date', (tester) async {
      final status = SyncStatusProvider();
      addTearDown(status.dispose);

      await tester.pumpWidget(_wrap(
        status,
        const SettingsSyncBadge(icon: Icon(Icons.settings)),
      ));
      expect(find.byType(Container), findsNothing);
    });

    testWidgets('shows for waiting, syncing, and attention; hides again '
        'after completion', (tester) async {
      final status = SyncStatusProvider();
      addTearDown(status.dispose);

      await tester.pumpWidget(_wrap(
        status,
        const SettingsSyncBadge(icon: Icon(Icons.settings)),
      ));

      status.setPendingCount(2);
      await tester.pump();
      expect(find.byType(Container), findsOneWidget);

      status.syncStarted();
      await tester.pump();
      expect(find.byType(Container), findsOneWidget);

      status.syncFailed('boom');
      await tester.pump();
      expect(find.byType(Container), findsOneWidget);

      status.dismissError();
      status.syncCompleted();
      await tester.pump();
      expect(find.byType(Container), findsNothing);
    });
  });

  group('SyncStatusTile (Settings → Sync first tile)', () {
    testWidgets('renders the web hero words and opens the sheet',
        (tester) async {
      final status = SyncStatusProvider();
      addTearDown(status.dispose);
      status.setPendingCount(3);

      await tester.pumpWidget(_wrap(
        status,
        const Scaffold(body: SyncStatusTile()),
      ));

      expect(find.text('3 changes waiting to send'), findsOneWidget);
      expect(
        find.text('They send automatically when you are back online'),
        findsOneWidget,
      );

      await tester.tap(find.text('3 changes waiting to send'));
      await tester.pumpAndSettle();
      expect(find.byType(SyncStatusSheet), findsOneWidget);
    });
  });
}
