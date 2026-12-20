import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/store_errors.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _node = '0192a000-0000-7000-8000-0000000000b1';
const _otherNode = '0192a000-0000-7000-8000-0000000000b2';
const _class = '0192a000-0000-7000-8000-0000000000b3';
const _globalSchema = '0192a000-0000-7000-8000-0000000000b4';
const _scopedSchema = '0192a000-0000-7000-8000-0000000000b5';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late SyncV2Service sync;
  late NodeRepository repository;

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
    repository = NodeRepository(dio: Dio(), syncService: sync);
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  Future<void> createNode(
    String uuid, {
    List<String> classIds = const [],
  }) => sync.emitLocal(
    opType: 'object.create',
    payload: OperationPayloads.objectCreate(
      objectId: uuid,
      isEmbedded: false,
      classIds: classIds,
      contentAst: AstBuilder.parseInline(uuid),
    ),
    affectedNodeIds: [uuid],
  );

  Future<void> createSchema(
    String uuid,
    String name, {
    bool multi = false,
    List<String>? scopeClassIds,
  }) => sync.emitLocal(
    opType: 'propertySchema.create',
    payload: OperationPayloads.propertySchemaCreate(
      propertySchemaId: uuid,
      name: name,
      type: 'text',
      multi: multi,
      scopeClassIds: scopeClassIds,
    ),
    affectedNodeIds: [uuid],
  );

  test('assignment, values, empty, and removal compose through ordinary ops', () async {
    await createNode(_node);
    await createSchema(_globalSchema, 'Labels', multi: true);

    await repository.assignNodeProperty(_node, _globalSchema);
    var rows = await repository.fetchNodeProperties(_node);
    expect(rows.single.source, 'assigned');
    expect(rows.single.values, isEmpty);
    expect(rows.single.boundBy, isNull);

    await repository.setNodeProperty(_node, _globalSchema, 'first');
    rows = await repository.fetchNodeProperties(_node);
    expect(rows.single.source, 'authored');
    expect(rows.single.values, ['first']);

    await repository.emptyNodeProperty(_node, _globalSchema);
    rows = await repository.fetchNodeProperties(_node);
    expect(rows.single.source, 'assigned');
    expect(rows.single.values, isEmpty);
    expect(await sync.cache.propertyValuesFor(_node), isEmpty);
    expect(
      await sync.cache.nodePropertyWinner(_node, _globalSchema),
      isNotNull,
    );

    await sync.setPropertyValue(
      objectId: _node,
      propertySchemaId: _globalSchema,
      value: 'first',
    );
    await sync.setPropertyValue(
      objectId: _node,
      propertySchemaId: _globalSchema,
      value: 'second',
      idx: 1,
    );
    await repository.removeNodeProperty(_node, _globalSchema);
    expect(await repository.fetchNodeProperties(_node), isEmpty);
    expect(await sync.cache.propertyValuesFor(_node), isEmpty);
    expect(await sync.cache.nodePropertyWinner(_node, _globalSchema), isNull);
  });

  test('schema creation assigns typed options and rejects duplicate names', () async {
    await createNode(_node);
    final created = await repository.createPropertySchema(
      name: 'Created choice',
      type: 'select',
      multi: true,
      options: const [
        {'id': '0192a000-0000-7000-8000-0000000000c1', 'label': 'Alpha'},
      ],
    );
    expect(created.type, 'select');
    expect(created.multi, isTrue);
    expect(created.options.single.name, 'Alpha');

    await repository.assignNodeProperty(_node, created.uuid);
    final row = (await repository.fetchNodeProperties(_node)).single;
    expect(row.source, 'assigned');
    expect(row.property.uuid, created.uuid);
    expect(row.values, isEmpty);

    await expectLater(
      repository.createPropertySchema(name: 'created choice', type: 'text'),
      throwsStateError,
    );
  });

  test('schema updates rename and replace options with duplicate protection', () async {
    final created = await repository.createPropertySchema(
      name: 'Original choice',
      type: 'select',
      options: const [
        {'id': '0192a000-0000-7000-8000-0000000000c1', 'label': 'Alpha'},
      ],
    );
    final other = await repository.createPropertySchema(
      name: 'Other choice',
      type: 'text',
    );

    final updated = await repository.updatePropertySchema(
      propertySchemaId: created.uuid,
      name: 'Renamed choice',
      options: const [
        {'id': '0192a000-0000-7000-8000-0000000000c1', 'label': 'Alpha'},
        {'id': '0192a000-0000-7000-8000-0000000000c2', 'label': 'Beta'},
      ],
    );
    expect(updated.name, 'Renamed choice');
    expect(updated.options.map((option) => option.name), ['Alpha', 'Beta']);

    await expectLater(
      repository.updatePropertySchema(
        propertySchemaId: created.uuid,
        name: other.name,
      ),
      throwsStateError,
    );
  });

  test(
    'scope and target updates control eligibility and restore global access',
    () async {
      await sync.emitLocal(
        opType: 'class.create',
        payload: OperationPayloads.classCreate(
          classId: _class,
          name: 'Project',
        ),
        affectedNodeIds: [_class],
      );
      await createNode(_node, classIds: [_class]);
      await createNode(_otherNode);
      final created = await repository.createPropertySchema(
        name: 'Linked project',
        type: 'object',
      );

      final scoped = await repository.updatePropertySchema(
        propertySchemaId: created.uuid,
        scopeClassIds: [_class],
        targetClassFilter: [_class],
        updateScope: true,
        updateTarget: true,
      );
      expect(scoped.scopeClassIds, [_class]);
      expect(scoped.classFilters, [_class]);
      expect(
        (await repository.fetchAssignableProperties(
          _node,
        )).map((property) => property.uuid),
        contains(created.uuid),
      );
      expect(
        (await repository.fetchAssignableProperties(
          _otherNode,
        )).map((property) => property.uuid),
        isNot(contains(created.uuid)),
      );
      try {
        await repository.assignNodeProperty(_otherNode, created.uuid);
        fail('an ineligible assignment must fail');
      } catch (error) {
        expect(error, isA<StoreError>());
      }
      await (await database.database).delete('relay_outbox');
      expect(
        await sync.cache.nodePropertyWinner(_otherNode, created.uuid),
        isNull,
      );
      try {
        await repository.setNodeProperty(_node, created.uuid, {
          'nodeId': _otherNode,
        });
      } catch (error) {
        expect(error, isA<StoreError>());
      }
      await (await database.database).delete('relay_outbox');
      expect(await sync.cache.propertyValuesFor(_node), isEmpty);
      await repository.setNodeProperty(_node, created.uuid, {'nodeId': _node});
      expect((await sync.cache.propertyValuesFor(_node)).single.value, {
        'nodeId': _node,
      });

      final global = await repository.updatePropertySchema(
        propertySchemaId: created.uuid,
        scopeClassIds: null,
        targetClassFilter: null,
        updateScope: true,
        updateTarget: true,
      );
      expect(global.scopeClassIds, isNull);
      expect(global.classFilters, isEmpty);
      expect(
        (await repository.fetchAssignableProperties(
          _otherNode,
        )).map((property) => property.uuid),
        contains(created.uuid),
      );
    },
  );

  test('schema defaults derive, shadow, and clear without materializing', () async {
    await sync.emitLocal(
      opType: 'class.create',
      payload: OperationPayloads.classCreate(classId: _class, name: 'Project'),
      affectedNodeIds: [_class],
    );
    await createSchema(_globalSchema, 'Summary');
    await sync.emitLocal(
      opType: 'class.property.set',
      payload: OperationPayloads.classPropertySet(
        classId: _class,
        propertySchemaId: _globalSchema,
      ),
      affectedNodeIds: [_class],
    );
    await createNode(_node, classIds: [_class]);

    final withDefault = await repository.updatePropertySchema(
      propertySchemaId: _globalSchema,
      defaultValue: 'Draft',
      updateDefault: true,
    );
    expect(withDefault.defaultValue, 'Draft');
    expect(await sync.cache.propertyValuesFor(_node), isEmpty);
    var row = (await repository.fetchNodeProperties(_node)).single;
    expect(row.source, 'default');
    expect(row.values, ['Draft']);

    await repository.setNodeProperty(_node, _globalSchema, 'Authored');
    row = (await repository.fetchNodeProperties(_node)).single;
    expect(row.source, 'authored');
    expect(row.values, ['Authored']);

    await repository.emptyNodeProperty(_node, _globalSchema);
    row = (await repository.fetchNodeProperties(_node)).single;
    expect(row.source, 'default');
    expect(row.values, ['Draft']);

    final cleared = await repository.updatePropertySchema(
      propertySchemaId: _globalSchema,
      defaultValue: null,
      updateDefault: true,
    );
    expect(cleared.defaultValue, isNull);
    row = (await repository.fetchNodeProperties(_node)).single;
    expect(row.source, 'bound');
    expect(row.values, isEmpty);
    expect(await sync.cache.propertyValuesFor(_node), isEmpty);
  });

  test('value-free conversion preserves options scope defaults and bindings', () async {
    await sync.emitLocal(
      opType: 'class.create',
      payload: OperationPayloads.classCreate(classId: _class, name: 'Project'),
      affectedNodeIds: [_class],
    );
    const optionId = '0192a000-0000-7000-8000-0000000000c1';
    final original = await repository.createPropertySchema(
      name: 'State',
      type: 'select',
      multi: true,
      options: const [
        {'id': optionId, 'label': 'Alpha'},
      ],
      defaultValue: optionId,
    );
    await repository.updatePropertySchema(
      propertySchemaId: original.uuid,
      scopeClassIds: [_class],
      updateScope: true,
    );
    await sync.emitLocal(
      opType: 'class.property.set',
      payload: OperationPayloads.classPropertySet(
        classId: _class,
        propertySchemaId: original.uuid,
        active: false,
        pinned: true,
        showInNodeRows: true,
      ),
      affectedNodeIds: [_class],
    );

    final converted = await repository.convertPropertySchema(
      propertySchemaId: original.uuid,
      targetType: 'select',
    );
    expect(converted.uuid, isNot(original.uuid));
    expect(converted.type, 'select');
    expect(converted.multi, isTrue);
    expect(converted.defaultValue, optionId);
    expect(converted.scopeClassIds, [_class]);
    expect(converted.options.single.uuid, optionId);
    expect(await sync.cache.getPropertySchema(original.uuid), isNull);
    expect(
      await repository.fetchClassPropertyBindingActive(_class, original.uuid),
      isNull,
    );
    expect(
      await repository.fetchClassPropertyBindingActive(_class, converted.uuid),
      isFalse,
    );
    final binding = (await sync.cache.classPropertyBindingsForSchema(
      converted.uuid,
    )).single;
    expect(binding.pinned, isTrue);
    expect(binding.showInNodeRows, isTrue);
    expect(await repository.countPropertyReferences(converted.uuid), 0);
  });

  test('authored usage blocks conversion and incompatible defaults drop', () async {
    await createNode(_node);
    final original = await repository.createPropertySchema(
      name: 'Measure',
      type: 'number',
      defaultValue: 4,
    );
    await repository.setNodeProperty(_node, original.uuid, 8);
    expect(await repository.countPropertyReferences(original.uuid), 1);
    await expectLater(
      repository.convertPropertySchema(
        propertySchemaId: original.uuid,
        targetType: 'text',
      ),
      throwsA(isA<StateError>()),
    );
    expect((await sync.cache.getPropertySchema(original.uuid))?.type, 'number');

    await repository.emptyNodeProperty(_node, original.uuid);
    expect(await repository.countPropertyReferences(original.uuid), 0);
    final converted = await repository.convertPropertySchema(
      propertySchemaId: original.uuid,
      targetType: 'text',
    );
    expect(converted.uuid, isNot(original.uuid));
    expect(converted.type, 'text');
    expect(converted.defaultValue, isNull);
    expect(await sync.cache.getPropertySchema(original.uuid), isNull);
  });

  test('class extends writes the full replacement parent set', () async {
    const parentA = '0192a000-0000-7000-8000-0000000000c2';
    const parentB = '0192a000-0000-7000-8000-0000000000c3';
    for (final entry in [
      (_class, 'Child'),
      (parentA, 'Parent A'),
      (parentB, 'Parent B'),
    ]) {
      await sync.emitLocal(
        opType: 'class.create',
        payload: OperationPayloads.classCreate(
          classId: entry.$1,
          name: entry.$2,
        ),
        affectedNodeIds: [entry.$1],
      );
    }
    await repository.setClassExtends(_class, [parentA, parentB]);
    expect(
      (await repository.fetchClasses())
          .singleWhere((cls) => cls.uuid == _class)
          .extendsUuid,
      [parentA, parentB],
    );
    await repository.setClassExtends(_class, [parentB]);
    expect(
      (await repository.fetchClasses())
          .singleWhere((cls) => cls.uuid == _class)
          .extendsUuid,
      [parentB],
    );
  });

  test('wire option labels decode for typed editors', () async {
    await createNode(_node);
    await sync.emitLocal(
      opType: 'propertySchema.create',
      payload: OperationPayloads.propertySchemaCreate(
        propertySchemaId: _globalSchema,
        name: 'Choice',
        type: 'select',
        options: const [
          {'id': '0192a000-0000-7000-8000-0000000000c1', 'label': 'Alpha'},
        ],
      ),
      affectedNodeIds: const [],
    );

    final properties = await repository.fetchAssignableProperties(_node);
    expect(properties.single.options.single.name, 'Alpha');
    expect(
      properties.single.options.single.uuid,
      '0192a000-0000-7000-8000-0000000000c1',
    );
  });

  test('scoped candidates follow class eligibility and bound rows realize', () async {
    await sync.emitLocal(
      opType: 'class.create',
      payload: OperationPayloads.classCreate(classId: _class, name: 'Project'),
      affectedNodeIds: [_class],
    );
    await createSchema(_globalSchema, 'Global note');
    await createSchema(_scopedSchema, 'Project note', scopeClassIds: [_class]);
    await sync.emitLocal(
      opType: 'class.property.set',
      payload: OperationPayloads.classPropertySet(
        classId: _class,
        propertySchemaId: _scopedSchema,
      ),
      affectedNodeIds: [_class],
    );
    await createNode(_node, classIds: [_class]);
    await createNode(_otherNode);

    expect(
      (await repository.fetchAssignableProperties(_node))
          .map((property) => property.uuid),
      containsAll([_globalSchema, _scopedSchema]),
    );
    expect(
      (await repository.fetchAssignableProperties(_otherNode))
          .map((property) => property.uuid),
      [_globalSchema],
    );

    var rows = await repository.fetchNodeProperties(_node);
    final bound = rows.singleWhere(
      (row) => row.property.uuid == _scopedSchema,
    );
    expect(bound.source, 'bound');
    expect(bound.boundBy, _class);
    expect(bound.values, isEmpty);

    await repository.assignNodeProperty(_node, _scopedSchema);
    rows = await repository.fetchNodeProperties(_node);
    final realized = rows.singleWhere(
      (row) => row.property.uuid == _scopedSchema,
    );
    expect(realized.source, 'assigned');
    expect(realized.boundBy, _class);
    expect(realized.values, isEmpty);
  });

  test('node delete and restore round-trip through soft trash operations', () async {
    await createNode(_node);
    await repository.deleteNode(_node);
    expect(
      (await repository.fetchTrash()).map((node) => node.uuid),
      contains(_node),
    );
    await repository.restoreNode(_node);
    expect(await repository.fetchTrash(), isEmpty);
    expect((await sync.cache.getByUuid(_node))!.isArchived, isFalse);

    final db = await database.database;
    final operations = await db.query(
      'relay_operations',
      where: 'op_type IN (?, ?)',
      whereArgs: ['object.delete', 'object.restore'],
      orderBy: 'id ASC',
    );
    expect(operations, hasLength(2));
    expect(
      jsonDecode(operations[0]['payload'] as String),
      {'objectId': _node, 'permanent': false},
    );
    expect(
      jsonDecode(operations[1]['payload'] as String),
      {'objectId': _node},
    );
  });

  test('repeat edits preserve occurrence metadata and clearing unsets the value', () async {
    await createNode(_node);
    await createNode(_otherNode);
    expect(
      await repository.resolveRepeatText({'nodeId': _otherNode}),
      _otherNode,
    );
    await createSchema(SystemPropertyUuids.repeat, 'Repeat');
    await sync.setPropertyValue(
      objectId: _node,
      propertySchemaId: SystemPropertyUuids.repeat,
      value: 'RRULE:FREQ=DAILY',
      metadata: const {
        'exdates': ['2026-12-21'],
        'completedOccurrences': ['2026-12-20'],
      },
    );

    await repository.setNodeRepeatRule(
      _node,
      'RRULE:FREQ=WEEKLY;BYDAY=MO,FR',
    );
    var row = (await repository.fetchEffectiveProperties(_node)).singleWhere(
      (entry) => entry.propertySchemaId == SystemPropertyUuids.repeat,
    );
    expect(row.value, 'RRULE:FREQ=WEEKLY;BYDAY=MO,FR');
    expect(row.metadata, {
      'exdates': ['2026-12-21'],
      'completedOccurrences': ['2026-12-20'],
    });

    await repository.setNodeRepeatRule(_node, null);
    expect(
      (await repository.fetchEffectiveProperties(_node)).where(
        (entry) =>
            entry.propertySchemaId == SystemPropertyUuids.repeat &&
            entry.source == 'authored',
      ),
      isEmpty,
    );
  });
}
