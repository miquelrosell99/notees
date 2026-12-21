import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/shared_space_local_store.dart';
import 'package:notees/data/repositories/shared_space_projection_repository.dart';
import 'package:notees/domain/services/shared_space_mirror.dart';
import 'package:notees/domain/services/shared_space_runner.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  test('runner and creation records round-trip through sync_state', () async {
    final database = AppDatabase.fromDatabase(
      await databaseFactoryFfi.openDatabase(
        ':memory:',
        options: OpenDatabaseOptions(singleInstance: false),
      ),
    );
    addTearDown(database.close);
    await database.initializeSchema();
    const sourceId = '10000000-0000-4000-8000-000000000001';
    const targetId = '10000000-0000-4000-8000-000000000002';
    const rootId = '20000000-0000-4000-8000-000000000001';
    const sharedSpaceId = '30000000-0000-4000-8000-000000000001';
    const scope = SharedSpaceMirrorScope(
      sharedNodeIds: [rootId],
      supportClassIds: [],
      supportPropertySchemaIds: [],
      supportCollectionIds: [],
    );
    final store = SharedSpaceLocalStore(database, sourceId);
    await store.saveRunner(
      sharedSpaceId,
      SharedSpaceMirrorPersistedState(
        mirror: SharedSpaceMirrorState(),
        scope: scope,
        cursors: const {'source': 7, 'shared': 9},
        incoming: [],
        outgoing: [],
        rejected: {},
        nextSequence: 1,
        bootstrapped: true,
        mode: 'read-write',
      ),
    );
    final runner = await store.loadRunner(sharedSpaceId);
    expect(runner?.bootstrapped, isTrue);
    expect(runner?.cursors, {'source': 7, 'shared': 9});
    expect(runner?.mode, 'read-write');
    final creation = SharedSpaceCreationRecord(
      projection: const SharedSpaceAuthoredProjection(
        nodes: [],
        sourceNodeIds: [],
        assets: {},
        propertyValueTypes: {},
      ),
      scope: scope,
      sourceCursor: 7,
      projectedAt: 100,
      targetWorkspaceId: targetId,
      targetCreated: true,
      wrappedKey: 'master-wrapped-target-key',
      ownerUserId: '40000000-0000-4000-8000-000000000001',
      mode: 'read-write',
      assetUploads: const {},
    );
    await store.saveCreation(rootId, creation);
    final restored = await store.loadCreation(rootId);
    expect(restored?.targetWorkspaceId, targetId);
    expect(restored?.sourceCursor, 7);
    expect(restored?.targetCreated, isTrue);
    expect(restored?.wrappedKey, 'master-wrapped-target-key');
    await store.deleteCreation(rootId);
    expect(await store.loadCreation(rootId), isNull);
  });
}
