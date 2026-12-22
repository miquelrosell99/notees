import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/core/utils/uuid7.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/agenda_service.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late SyncV2Service sync;
  late NodeRepository repo;
  late AgendaService service;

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
    service = AgendaService(repo);
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  Future<String> event({required bool recurring, bool range = false}) async {
    final id = Uuid7.generate();
    await sync.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: id,
        classIds: const [SystemClassUuids.event],
        name: 'Daily event',
      ),
      affectedNodeIds: [id],
    );
    final day = await repo.ensureDateChain(DateTime(2026));
    final nextDay = await repo.ensureDateChain(DateTime(2026, 1, 3));
    await sync.setPropertyValue(
      objectId: id,
      propertySchemaId: SystemPropertyUuids.eventDate,
      value: range
          ? {
              'start': {'nodeId': day.day, 'time': '09:00'},
              'end': {'nodeId': nextDay.day, 'time': '11:00'},
            }
          : {'nodeId': day.day, 'time': '09:00'},
    );
    if (recurring) {
      await sync.setPropertyValue(
        objectId: id,
        propertySchemaId: SystemPropertyUuids.repeat,
        value: 'RRULE:FREQ=DAILY',
        metadata: const {
          'exdates': ['2026-01-03'],
          'completedOccurrences': ['2026-01-02'],
        },
      );
    }
    return id;
  }

  test(
    'RRULE occurrences expand on read with exclusions and completion',
    () async {
      final id = await event(recurring: true);
      final db = await database.database;
      final before = (await db.query('relay_operations')).length;
      final days = await service.load(
        from: DateTime(2026),
        to: DateTime(2026, 1, 3),
      );
      expect(days, hasLength(2));
      expect(days[0].iso, '2026-01-01');
      expect(days[0].occurrences.single.completed, isFalse);
      expect(days[0].occurrences.single.time, '09:00');
      expect(days[0].occurrences.single.endTime, isNull);
      expect(days[1].iso, '2026-01-02');
      expect(days[1].occurrences.single.completed, isTrue);
      expect(
        days.every((day) => day.occurrences.single.node.uuid == id),
        isTrue,
      );
      expect((await db.query('relay_operations')).length, before);
    },
  );

  test('a timed range expands each covered day without recurrence', () async {
    await event(recurring: false, range: true);
    final days = await service.load(
      from: DateTime(2026),
      to: DateTime(2026, 1, 4),
    );
    expect(days.map((day) => day.iso), [
      '2026-01-01',
      '2026-01-02',
      '2026-01-03',
    ]);
    for (final day in days) {
      expect(day.occurrences.single.time, '09:00');
      expect(day.occurrences.single.endTime, '11:00');
      expect(day.occurrences.single.completed, isFalse);
    }
  });
}
