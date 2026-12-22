import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/domain/services/table_csv.dart';
import 'package:notees/domain/services/table_import_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const existingId = '10000000-0000-4000-8000-000000000001';
const classId = '20000000-0000-4000-8000-000000000001';
const statusId = '30000000-0000-4000-8000-000000000001';
const countId = '30000000-0000-4000-8000-000000000002';
const whenId = '30000000-0000-4000-8000-000000000003';
const noteId = '30000000-0000-4000-8000-000000000004';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  test('CSV round trip preserves BOM, quotes, commas, and CRLF fields', () {
    final text = renderCsv(
      ['Name', 'Notes'],
      [
        ['Plain', 'comma,value'],
        ['"Quoted"', 'line one\r\nline two'],
      ],
    );
    expect(text, startsWith('\uFEFFName,Notes\r\n'));
    expect(text, contains('"comma,value"'));
    expect(text, contains('"""Quoted"""'));
    expect(text, endsWith('\r\n'));
    expect(parseCsvTable(text), [
      ['Name', 'Notes'],
      ['Plain', 'comma,value'],
      ['"Quoted"', 'line one\r\nline two'],
    ]);
  });

  group('table import', () {
    late AppDatabase database;
    late SyncV2Service sync;
    late NodeCacheRepository cache;
    late TableImportService service;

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
      await sync.setWorkspaceId('workspace');
      cache = NodeCacheRepository(database);
      service = TableImportService(sync, cache);
      await cache.upsertClass(uuid: classId, name: 'Research');
      for (final schema in [
        PropertySchemaRow(
          uuid: statusId,
          workspaceId: 'workspace',
          name: 'Status',
          type: 'select',
          options: const [
            {'id': 'alpha', 'label': 'Alpha'},
            {'id': 'beta', 'label': 'Beta'},
          ],
        ),
        PropertySchemaRow(
          uuid: countId,
          workspaceId: 'workspace',
          name: 'Count',
          type: 'number',
        ),
        PropertySchemaRow(
          uuid: whenId,
          workspaceId: 'workspace',
          name: 'When',
          type: 'datetime',
        ),
        PropertySchemaRow(
          uuid: noteId,
          workspaceId: 'workspace',
          name: 'Note',
          type: 'text',
        ),
      ]) {
        await cache.upsertPropertySchema(schema);
      }
      await sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: existingId,
          name: 'Old title',
        ),
        affectedNodeIds: [existingId],
      );
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test(
      'dry run writes nothing, then one batch creates and updates typed rows',
      () async {
        final csv =
            'uuid,title,class,Status,Count,When,Note,Ignored\n'
            '$existingId,Updated title,Research,beta,42,2026-01-02,"Hello, world",x\n'
            ',New node,Research,alpha,nope,2026-02-03,New note,y\n'
            ',,,,,,,\n';
        final before = await (await database.database).query(
          'relay_operations',
        );
        final preview = await service.planImport(parseCsvTable(csv));
        expect(preview.updateCount, 1);
        expect(preview.createCount, 1);
        expect(preview.skipCount, 1);
        expect(preview.ignoredHeaders, ['Ignored']);
        expect(
          await (await database.database).query('relay_operations'),
          before,
        );

        final report = await service.applyImport(preview);
        expect(report.updated, 1);
        expect(report.created, 1);
        expect(report.skipped, 1);
        expect(report.failures, hasLength(1));
        expect(report.failures.single.column, 'Count');
        expect(report.ignoredHeaders, ['Ignored']);

        final updated = await cache.getByUuid(existingId);
        expect(updated!.displayName, 'Updated title');
        expect(updated.classesUuid, contains(classId));
        expect(await cache.propertyValuesOnSchema(existingId, statusId), [
          'beta',
        ]);
        expect(await cache.propertyValuesOnSchema(existingId, countId), [42]);
        final dates = await cache.propertyValuesOnSchema(existingId, whenId);
        expect(dates.single['nodeId'], isA<String>());
        final notes = await cache.propertyValuesOnSchema(existingId, noteId);
        final carrier = await cache.getByUuid(notes.single['nodeId']);
        expect(carrier!.displayName, 'Hello, world');

        final created = (await cache.searchNodes(
          'New node',
        )).where((node) => node.displayName == 'New node').toList();
        expect(created, hasLength(1));
        expect(created.single.classesUuid, contains(classId));
        expect(
          await cache.propertyValuesOnSchema(created.single.uuid, statusId),
          ['alpha'],
        );
      },
    );
  });
}
