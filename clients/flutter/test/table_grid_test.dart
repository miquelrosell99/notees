import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/core/utils/uuid7.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/relay_appliers.dart';
import 'package:notees/domain/services/table_grid.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const parentId = '0192a000-0000-7000-8000-00000000b001';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late NodeCacheRepository cache;
  late RelayAppliers appliers;
  late TableGridService service;
  late List<({String opType, Map<String, dynamic> payload})> writes;
  var clock = 1727200000000;

  Future<void> emit(
    String opType,
    Map<String, dynamic> payload,
    List<String> affectedNodeIds,
  ) async {
    writes.add((opType: opType, payload: payload));
    await appliers.apply(
      OperationEnvelope(
        id: Uuid7.generate(),
        workspaceId: '0192a000-0000-7000-8000-000000000001',
        actorId: '0192a000-0000-7000-8000-000000000002',
        deviceId: 'test-device',
        hlc: Hlc(physical: ++clock, logical: 0),
        affectedNodeIds: affectedNodeIds,
        opType: opType,
        payload: payload,
        timestamp: '2026-09-24T12:00:00.000Z',
      ),
    );
  }

  setUp(() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    cache = NodeCacheRepository(database);
    appliers = RelayAppliers(cache);
    writes = [];
    service = TableGridService(cache: cache, emit: emit);
    await emit(
      'object.create',
      OperationPayloads.objectCreate(objectId: parentId, isEmbedded: false),
      [parentId],
    );
    writes.clear();
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  test(
    'typed column counts default when absent and clamp to the web range',
    () {
      expect(parseTableColumnCount(''), isNull);
      expect(parseTableColumnCount('columns'), isNull);
      expect(parseTableColumnCount('5'), 5);
      expect(parseTableColumnCount('5 columns'), 5);
      expect(parseTableColumnCount('3.9'), 3);
      expect(parseTableColumnCount('-4'), 1);
      expect(parseTableColumnCount('0'), 1);
      expect(parseTableColumnCount('500'), 20);
      expect(tableColumnCount(const []), 1);
      expect(tableColumnCount(const [0, 4]), 1);
      expect(tableColumnCount(const [3, 1]), 3);
    },
  );

  test('ensuring the reserved table class is idempotent', () async {
    expect(await service.ensureFamily(), SystemClassUuids.table);
    expect(await service.ensureFamily(), SystemClassUuids.table);
    expect(writes, hasLength(1));
    expect(writes.single.opType, 'class.create');
    expect(writes.single.payload['parentlessRole'], 'block');
    expect(writes.single.payload['icon'], 'mdiTable');
    expect((await cache.getByUuid(SystemClassUuids.table))?.isClass, isTrue);
  });

  test(
    'creation writes one ordered row of addressable empty cell nodes',
    () async {
      final ids = List.generate(
        5,
        (index) => '0192a000-0000-7000-8000-00000000c00$index',
      );
      var cursor = 0;
      final created = await service.createTable(
        parentId,
        newId: () => ids[cursor++],
      );
      expect(created.containerId, ids[0]);
      expect(created.rowId, ids[1]);
      expect(created.firstCellId, ids[2]);
      expect(writes.map((write) => write.opType), [
        'class.create',
        'object.create',
        'object.create',
        'object.create',
        'object.create',
        'object.create',
      ]);
      final container = (await cache.getChildren(parentId)).single;
      expect(container.classesUuid, contains(SystemClassUuids.table));
      expect(container.isEmbedded, isTrue);
      final row = (await cache.getChildren(container.uuid)).single;
      expect(row.isEmbedded, isTrue);
      final cells = await cache.getChildren(row.uuid);
      expect(cells.every((cell) => cell.isEmbedded == true), isTrue);
      expect(cells.map((cell) => cell.uuid), ids.skip(2));
      expect(cells.every((cell) => cell.name == '[]'), isTrue);
      expect(cells.map((cell) => cell.uuid).toSet(), hasLength(3));
    },
  );

  test(
    'creation clamps direct counts and adding a row uses the first row',
    () async {
      final one = await service.createTable(parentId, columnCount: -5);
      expect(await cache.getChildren(one.rowId), hasLength(1));
      final many = await service.createTable(parentId, columnCount: 50);
      expect(await cache.getChildren(many.rowId), hasLength(20));
      final rowId = await service.addRow(one.containerId);
      expect(await cache.getChildren(rowId), hasLength(1));
    },
  );

  test(
    'row and column additions preserve existing cell identities and order',
    () async {
      final created = await service.createTable(parentId, columnCount: 2);
      final originalCells = await cache.getChildren(created.rowId);
      final secondRowId = await service.addRow(created.containerId);
      await service.addColumn(created.containerId);
      final firstCells = await cache.getChildren(created.rowId);
      final secondCells = await cache.getChildren(secondRowId);
      expect(
        firstCells.take(2).map((cell) => cell.uuid),
        originalCells.map((cell) => cell.uuid),
      );
      expect(firstCells, hasLength(3));
      expect(secondCells, hasLength(3));
      expect(firstCells.last.uuid, isNot(secondCells.last.uuid));
    },
  );

  test(
    'deleting the last row trashes its cells through subtree deletion',
    () async {
      final created = await service.createTable(parentId);
      final secondRowId = await service.addRow(created.containerId);
      final secondCells = await cache.getChildren(secondRowId);
      await service.deleteLastRow(created.containerId);
      expect(
        (await cache.getChildren(created.containerId)).map((row) => row.uuid),
        [created.rowId],
      );
      expect(
        await cache.trashRootIds([
          secondRowId,
          ...secondCells.map((cell) => cell.uuid),
        ]),
        {secondRowId},
      );
    },
  );

  test('deleting the rightmost column skips ragged rows', () async {
    final created = await service.createTable(parentId, columnCount: 2);
    final secondRowId = await service.addRow(created.containerId);
    await service.addColumn(created.containerId);
    final secondCells = await cache.getChildren(secondRowId);
    await emit(
      'object.delete',
      OperationPayloads.objectDelete(objectId: secondCells.last.uuid),
      [secondCells.last.uuid, secondRowId],
    );
    final firstCells = await cache.getChildren(created.rowId);
    await service.deleteLastColumn(created.containerId);
    expect(await cache.trashRootIds([firstCells.last.uuid]), {
      firstCells.last.uuid,
    });
    expect(await cache.getChildren(created.rowId), hasLength(2));
    expect(
      (await cache.getChildren(secondRowId)).map((cell) => cell.uuid),
      secondCells.take(2).map((cell) => cell.uuid),
    );
  });
}
