import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/node_history_entry.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/editor/widgets/property_history_sheet.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _node = '0192a000-0000-7000-8000-0000000000d1';
const _schema = '0192a000-0000-7000-8000-0000000000d2';
const _otherSchema = '0192a000-0000-7000-8000-0000000000d3';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  test('property history filters schema and lifecycle ops newest first', () async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    final database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    final sync = SyncV2Service(
      database: database,
      dio: Dio(),
      clientId: '40000000-0000-4000-8000-000000000001',
      serverless: true,
    );
    await sync.setWorkspaceId('10000000-0000-4000-8000-000000000001');
    final repository = NodeRepository(dio: Dio(), syncService: sync);
    addTearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    await sync.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: _node,
        isEmbedded: false,
        contentAst: AstBuilder.parseInline('Page'),
      ),
      affectedNodeIds: [_node],
    );
    for (final schema in [_schema, _otherSchema]) {
      await sync.emitLocal(
        opType: 'propertySchema.create',
        payload: OperationPayloads.propertySchemaCreate(
          propertySchemaId: schema,
          name: schema,
          type: 'text',
        ),
        affectedNodeIds: [schema],
      );
    }
    await repository.assignNodeProperty(_node, _schema);
    await repository.setNodeProperty(_node, _schema, 'First');
    await repository.setNodeProperty(_node, _otherSchema, 'Unrelated');
    await repository.emptyNodeProperty(_node, _schema);
    await repository.setNodeProperty(_node, _schema, 'Second');
    await repository.removeNodeProperty(_node, _schema);

    final history = await sync.propertyHistory(_node, _schema);
    expect(
      history.map((entry) => entry.opType),
      [
        'property.unassign',
        'property.unset',
        'property.set',
        'property.empty',
        'property.set',
        'property.assign',
      ],
    );
    expect(history.last.payload['value'], isNull);
    expect(history[1].payload['value'], isNull);
    expect(history[2].payload['value'], 'Second');
    expect(history[3].payload['value'], isNull);
    expect(history[4].payload['value'], 'First');
    expect(history.every((entry) => entry.isLocal), isTrue);
  });

  testWidgets('history renders value previews, slots, and lifecycle labels', (
    tester,
  ) async {
    final entries = [
      NodeHistoryEntry(
        id: 'set',
        sequence: 2,
        actorId: 'actor-device',
        opType: 'property.set',
        payload: const {'value': 'Second', 'idx': 1},
        hlc: const Hlc(physical: 2, logical: 0),
        timestamp: DateTime.utc(2026, 12, 20, 12),
        isLocal: true,
      ),
      NodeHistoryEntry(
        id: 'unassign',
        sequence: 1,
        actorId: 'actor-device',
        opType: 'property.unassign',
        payload: const {},
        hlc: const Hlc(physical: 1, logical: 0),
        timestamp: DateTime.utc(2026, 12, 20, 11),
        isLocal: true,
      ),
    ];
    var loads = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: PropertyHistorySheet(
            nodeUuid: _node,
            property: const Property(
              id: 0,
              uuid: _schema,
              name: 'Choice',
              type: 'select',
            ),
            historyLoader: (node, schema) async {
              loads += 1;
              expect(node, _node);
              expect(schema, _schema);
              return entries;
            },
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(loads, 1);
    expect(find.text('Value history — Choice'), findsOneWidget);
    expect(find.text('set'), findsOneWidget);
    expect(find.text('unassign'), findsOneWidget);
    expect(find.textContaining('"Second"'), findsOneWidget);
    expect(find.textContaining('slot 1'), findsOneWidget);
  });
}
