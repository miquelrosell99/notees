import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/shared_space_repository.dart';
import 'package:notees/domain/services/shared_space_runtime.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/shares/widgets/live_shared_space_section.dart';

const sourceWorkspace = '10000000-0000-4000-8000-000000000001';
const targetWorkspace = '10000000-0000-4000-8000-000000000002';
const rootNode = '20000000-0000-4000-8000-000000000001';
const owner = '30000000-0000-4000-8000-000000000001';
const sharedSpace = '40000000-0000-4000-8000-000000000001';

SharedSpaceRecord record() => SharedSpaceRecord(
  id: sharedSpace,
  sourceWorkspaceId: sourceWorkspace,
  rootNodeId: rootNode,
  sharedWorkspaceId: targetWorkspace,
  ownerUserId: owner,
  createdAt: 10,
);

class _Sync extends SyncV2Service {
  _Sync()
    : super(
        database: AppDatabase(),
        dio: Dio(),
        clientId: '50000000-0000-4000-8000-000000000001',
        serverless: true,
      );
}

class _Runtime extends SharedSpaceRuntime {
  _Runtime(this.records)
    : super(source: _Sync(), dio: Dio(), ownerUserId: owner);

  final List<SharedSpaceRecord> records;
  String? createdMode;
  var revoked = false;

  @override
  List<SharedSpaceRecord> get spaces => records;

  @override
  Future<void> refresh() async {}

  @override
  SharedSpaceMirrorStatus? status(String sharedSpaceId) =>
      const SharedSpaceMirrorStatus(
        leader: true,
        mode: 'read-write',
        lastError: null,
      );

  @override
  Future<SharedSpaceRecord> create(String rootNodeId, String mode) async {
    createdMode = mode;
    final created = record();
    records.add(created);
    notifyListeners();
    return created;
  }

  @override
  Future<void> revoke(String sharedSpaceId) async {
    revoked = true;
    records.clear();
    notifyListeners();
  }
}

Future<_Runtime> _pumpSection(
  WidgetTester tester,
  List<SharedSpaceRecord> records,
  Future<void> Function(String) onOpen,
) async {
  final runtime = _Runtime(records);
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: LiveSharedSpaceSection(
          runtime: runtime,
          nodeUuid: rootNode,
          onOpenTarget: onOpen,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
  return runtime;
}

void main() {
  testWidgets('creates an Editor shared space', (tester) async {
    final runtime = await _pumpSection(tester, [], (_) async {});
    expect(find.text('Reader'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('shared-space-mode')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Editor').last);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Create shared space'));
    await tester.pumpAndSettle();
    expect(runtime.createdMode, 'read-write');
    expect(find.text('Open target'), findsOneWidget);
  });

  testWidgets('opens the target and confirms revocation', (tester) async {
    String? opened;
    final runtime = await _pumpSection(tester, [
      record(),
    ], (target) async => opened = target);
    expect(find.text('Editor · Leading live mirror'), findsOneWidget);
    await tester.tap(find.text('Open target'));
    await tester.pumpAndSettle();
    expect(opened, targetWorkspace);
    await tester.tap(find.text('Revoke'));
    await tester.pumpAndSettle();
    expect(find.text('Revoke shared space?'), findsOneWidget);
    await tester.tap(find.text('Revoke').last);
    await tester.pumpAndSettle();
    expect(runtime.revoked, isTrue);
    expect(find.text('Create shared space'), findsOneWidget);
  });
}
