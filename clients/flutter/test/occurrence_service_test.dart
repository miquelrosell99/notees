import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/core/utils/date_uuid.dart';
import 'package:notees/core/utils/uuid7.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/occurrence_service.dart';
import 'package:notees/domain/services/recurrence_rr5.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late SyncV2Service sync;
  late NodeRepository repo;
  late OccurrenceService service;

  setUp(() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    sync = SyncV2Service(
      database: database,
      dio: Dio(),
      clientId: '40000000-0000-4000-8000-000000000001',
      serverless: true,
    );
    await sync.setWorkspaceId('10000000-0000-4000-8000-000000000001');
    await LocalWorkspaceSeed(sync).ensureLocalWorkspace();
    repo = NodeRepository(dio: Dio(), syncService: sync);
    service = OccurrenceService(repo);
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  Future<String> recurringTask({bool repeating = true}) async {
    final id = Uuid7.generate();
    await sync.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: id,
        classIds: const [SystemClassUuids.task],
        name: 'Daily task',
      ),
      affectedNodeIds: [id],
    );
    await repo.ensureDateChain(DateTime(2026));
    if (repeating) {
      await sync.setPropertyValue(
        objectId: id,
        propertySchemaId: SystemPropertyUuids.taskScheduled,
        value: {'nodeId': dateToDayUuid(DateTime(2026))},
      );
      await sync.setPropertyValue(
        objectId: id,
        propertySchemaId: SystemPropertyUuids.repeat,
        value: 'RRULE:FREQ=DAILY',
        metadata: const {
          'completedOccurrences': ['2026-01-02'],
        },
      );
    }
    return id;
  }

  Future<dynamic> repeatMetadata(String id) async {
    final rows = await repo.fetchEffectiveProperties(id);
    return rows
        .singleWhere(
          (row) => row.propertySchemaId == SystemPropertyUuids.repeat,
        )
        .metadata;
  }

  test('only this event adds an exdate and preserves other occurrence metadata', () async {
    final id = await recurringTask();
    final result = await service.delete(id, '2026-01-03', OccurrenceScope.one);
    expect(result, OccurrenceDeleteResult.excluded);
    final metadata = await repeatMetadata(id);
    expect(exdatesOf(metadata), ['2026-01-03']);
    expect(completedOccurrencesOf(metadata), ['2026-01-02']);
    expect((await sync.getCachedNode(id))!.isDeleted, isFalse);
  });

  test('following truncates at the previous occurrence and preserves completions', () async {
    final id = await recurringTask();
    final result = await service.delete(
      id,
      '2026-01-03',
      OccurrenceScope.following,
    );
    expect(result, OccurrenceDeleteResult.truncated);
    final metadata = await repeatMetadata(id);
    expect(recurrenceUntilOf(metadata), '2026-01-02');
    expect(completedOccurrencesOf(metadata), ['2026-01-02']);
  });

  test('following at the anchor and all scope delete the series', () async {
    final anchor = await recurringTask();
    expect(
      await service.delete(anchor, '2026-01-01', OccurrenceScope.following),
      OccurrenceDeleteResult.deleted,
    );
    expect((await sync.getCachedNode(anchor))!.isArchived, isTrue);

    final all = await recurringTask();
    expect(
      await service.delete(all, '2026-01-03', OccurrenceScope.all),
      OccurrenceDeleteResult.deleted,
    );
    expect((await sync.getCachedNode(all))!.isArchived, isTrue);
  });

  test('a non-recurring task uses ordinary deletion', () async {
    final id = await recurringTask(repeating: false);
    expect(
      await service.delete(id, '2026-01-03', OccurrenceScope.one),
      OccurrenceDeleteResult.deleted,
    );
    expect((await sync.getCachedNode(id))!.isArchived, isTrue);
  });
}
