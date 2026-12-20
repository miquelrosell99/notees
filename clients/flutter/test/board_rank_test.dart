import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/board_rank.dart';
import 'package:notees/domain/services/collection_group.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

Node node(
  String id, {
  Map<String, dynamic> properties = const {},
  String? created,
}) => Node(
  id: id.hashCode,
  uuid: id,
  name: '[]',
  displayName: id,
  properties: properties,
  createDate: created,
);

SelectionOption option(int index, String id, String label) =>
    SelectionOption(id: index, uuid: id, name: label, sequence: index);

Property status({bool multi = false}) => Property(
  id: 1,
  uuid: 'status',
  name: 'Status',
  type: multi ? 'multi_select' : 'select',
  multi: multi,
  options: [option(0, 'low', 'Low'), option(1, 'high', 'High')],
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  test('midpoints reject equal neighbors and end overflow', () {
    expect(midpointRank(null, null), 1024);
    expect(midpointRank(null, 2048), 1024);
    expect(midpointRank(1024, null), 2048);
    expect(midpointRank(1024, 2048), 1536);
    expect(midpointRank(1024, 1024), isNull);
    expect(midpointRank(2048, 1024), isNull);
    expect(midpointRank(double.maxFinite, null), isNull);
    expect(rebalancedRanks(3), [1024, 2048, 3072]);
  });

  test('rank sorting uses rank, created, and UUID tiebreaks', () {
    final ranked = node('b', properties: {'rank': 1024});
    final equal = node('a', properties: {'rank': 1024});
    final unranked = node('c', created: '2026-01-01');
    final later = node('d', created: '2026-02-01');
    final rows = [later, unranked, ranked, equal]
      ..sort((a, b) => compareBoardNodes(a, b, 'rank'));
    expect(rows.map((row) => row.uuid), ['a', 'b', 'c', 'd']);
    expect(finiteRankOf(double.nan), isNull);
    expect(finiteRankOf(double.infinity), isNull);
  });

  test('same-column insertion takes the neighbor midpoint', () {
    final rows = [
      node('a', properties: {'status': 'low', 'rank': 1024.0}),
      node('b', properties: {'status': 'low', 'rank': 2048.0}),
      node('dragged', properties: {'status': 'low'}),
    ];
    final plan = planBoardMove(
      nodes: rows,
      draggedId: 'dragged',
      groupSchema: status(),
      targetGroupId: 'low',
      targetIndex: 1,
      rankSchemaId: 'rank',
    );
    expect(plan.writes.single.schemaId, 'rank');
    expect(plan.writes.single.value, 1536);
  });

  test('cross-column moves write group and rank while None clears both', () {
    final rows = [
      node('dragged', properties: {'status': 'low'}),
    ];
    final moved = planBoardMove(
      nodes: rows,
      draggedId: 'dragged',
      groupSchema: status(),
      targetGroupId: 'high',
      targetIndex: null,
      rankSchemaId: 'rank',
    );
    expect(moved.writes, hasLength(2));
    expect(moved.writes[0].schemaId, 'status');
    expect(moved.writes[0].value, 'high');
    expect(moved.writes[1].value, 1024);
    final cleared = planBoardMove(
      nodes: rows,
      draggedId: 'dragged',
      groupSchema: status(),
      targetGroupId: null,
      targetIndex: null,
      rankSchemaId: 'rank',
    );
    expect(cleared.writes.every((write) => write.unset), isTrue);
    expect(cleared.writes.map((write) => write.schemaId), ['status', 'rank']);
  });

  test(
    'multi-select merges the target and automatic same-column is honest',
    () {
      final dragged = node(
        'dragged',
        properties: {
          'status': ['low'],
        },
      );
      final plan = planBoardMove(
        nodes: [dragged],
        draggedId: 'dragged',
        groupSchema: status(multi: true),
        targetGroupId: 'high',
        targetIndex: null,
        rankSchemaId: 'rank',
      );
      expect(plan.writes.first.value, ['low', 'high']);
      final automatic = planBoardMove(
        nodes: [dragged],
        draggedId: 'dragged',
        groupSchema: status(multi: true),
        targetGroupId: 'low',
        targetIndex: 0,
        rankSchemaId: null,
      );
      expect(automatic.isNoop, isTrue);
      expect(automatic.notice, contains('Automatic order'));
    },
  );

  test('default select values supply group membership', () {
    final schema = Property(
      id: 1,
      uuid: 'status',
      name: 'Status',
      type: 'select',
      defaultValue: 'low',
      options: [option(0, 'low', 'Low'), option(1, 'high', 'High')],
    );
    expect(boardOptionIdOf(node('default'), schema), 'low');
    final groups = groupCollectionNodes(
      [node('default')],
      (kind: CollectionGroupKind.property, schemaId: 'status', zoom: null),
      propertySchemas: {'status': schema},
    );
    expect(groups.single.label, 'Low');
  });

  test(
    'equal or unranked anchors rebalance the full column in display order',
    () {
      final rows = [
        node('a', properties: {'status': 'low', 'rank': 1024.0}),
        node('b', properties: {'status': 'low', 'rank': 1024.0}),
        node('dragged', properties: {'status': 'low'}),
      ];
      final plan = planBoardMove(
        nodes: rows,
        draggedId: 'dragged',
        groupSchema: status(),
        targetGroupId: 'low',
        targetIndex: 1,
        rankSchemaId: 'rank',
      );
      expect(plan.writes, hasLength(3));
      expect(
        {for (final write in plan.writes) write.objectId: write.value},
        {'a': 1024.0, 'b': 3072.0, 'dragged': 2048.0},
      );
    },
  );

  test('one batched move undoes and redoes group and rank together', () async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    final database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    addTearDown(() async {
      await database.close();
      AppDatabase.reset();
    });
    final sync = SyncV2Service(
      database: database,
      dio: Dio(),
      clientId: '40000000-0000-4000-8000-000000000001',
      serverless: true,
    );
    await sync.setWorkspaceId('10000000-0000-4000-8000-000000000001');
    final repository = NodeRepository(dio: Dio(), syncService: sync);
    const statusId = '00000000-0000-0000-0000-000000000001';
    const rankId = '00000000-0000-0000-0000-000000000002';
    const draggedId = '00000000-0000-0000-0000-000000000003';
    await sync.emitLocal(
      opType: 'propertySchema.create',
      payload: OperationPayloads.propertySchemaCreate(
        propertySchemaId: statusId,
        name: 'Status',
        type: 'select',
        options: [
          {'id': 'low', 'label': 'Low'},
          {'id': 'high', 'label': 'High'},
        ],
      ),
      affectedNodeIds: [statusId],
    );
    await sync.emitLocal(
      opType: 'propertySchema.create',
      payload: OperationPayloads.propertySchemaCreate(
        propertySchemaId: rankId,
        name: 'Board rank',
        type: 'number',
      ),
      affectedNodeIds: [rankId],
    );
    await sync.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(objectId: draggedId),
      affectedNodeIds: [draggedId],
    );
    await sync.setPropertyValue(
      objectId: draggedId,
      propertySchemaId: statusId,
      value: 'low',
    );
    sync.undoJournal.clear();
    final schema = Property(
      id: 1,
      uuid: statusId,
      name: 'Status',
      type: 'select',
      options: [option(0, 'low', 'Low'), option(1, 'high', 'High')],
    );
    final plan = planBoardMove(
      nodes: [
        node(draggedId, properties: {statusId: 'low'}),
      ],
      draggedId: draggedId,
      groupSchema: schema,
      targetGroupId: 'high',
      targetIndex: null,
      rankSchemaId: rankId,
    );
    await repository.moveBoardCard(plan.writes);
    expect(sync.undoJournal.history, hasLength(1));
    expect((await sync.cache.getByUuid(draggedId))!.properties, {
      statusId: 'high',
      rankId: 1024.0,
    });
    expect(await sync.undoJournal.undo(), isTrue);
    expect((await sync.cache.getByUuid(draggedId))!.properties, {
      statusId: 'low',
    });
    expect(await sync.undoJournal.redo(), isTrue);
    expect((await sync.cache.getByUuid(draggedId))!.properties, {
      statusId: 'high',
      rankId: 1024.0,
    });
  });
}
