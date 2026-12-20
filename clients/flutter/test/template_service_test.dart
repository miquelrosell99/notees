import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/core/utils/uuid7.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/relay_appliers.dart';
import 'package:notees/domain/services/template_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const classId = '0192a000-0000-7000-8000-00000000a001';
const templateId = '0192a000-0000-7000-8000-00000000a002';
const childA = '0192a000-0000-7000-8000-00000000a003';
const childB = '0192a000-0000-7000-8000-00000000a004';
const grandchild = '0192a000-0000-7000-8000-00000000a005';
const targetId = '0192a000-0000-7000-8000-00000000a006';
const tagId = '0192a000-0000-7000-8000-00000000a007';
const textSchema = '0192a000-0000-7000-8000-00000000a008';
const customClass = '0192a000-0000-7000-8000-00000000a009';
const assignedSchema = '0192a000-0000-7000-8000-00000000a010';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late NodeCacheRepository cache;
  late RelayAppliers appliers;
  late TemplateService service;
  var clock = 1727200000000;

  setUp(() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    cache = NodeCacheRepository(database);
    appliers = RelayAppliers(cache);
    service = TemplateService(
      cache: cache,
      emit: (opType, payload, affectedNodeIds) => appliers.apply(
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
      ),
    );

    Future<void> seed(
      String opType,
      Map<String, dynamic> payload,
      List<String> affected,
    ) => service.emit(opType, payload, affected);

    await seed(
      'class.create',
      OperationPayloads.classCreate(
        classId: SystemClassUuids.template,
        name: 'Template',
        parentlessRole: 'block',
      ),
      [SystemClassUuids.template],
    );
    await seed(
      'class.create',
      OperationPayloads.classCreate(classId: customClass, name: 'Custom class'),
      [customClass],
    );
    await seed(
      'class.create',
      OperationPayloads.classCreate(classId: classId, name: 'Bound class'),
      [classId],
    );
    await seed(
      'propertySchema.create',
      OperationPayloads.propertySchemaCreate(
        propertySchemaId: SystemPropertyUuids.hasTemplate,
        name: 'Templates',
        type: 'object',
        multi: true,
        targetClassFilter: [SystemClassUuids.template],
      ),
      [SystemPropertyUuids.hasTemplate],
    );
    await seed(
      'propertySchema.create',
      OperationPayloads.propertySchemaCreate(
        propertySchemaId: SystemPropertyUuids.generatedFrom,
        name: 'Generated from',
        type: 'object',
        targetClassFilter: [SystemClassUuids.template],
      ),
      [SystemPropertyUuids.generatedFrom],
    );
    await seed(
      'propertySchema.create',
      OperationPayloads.propertySchemaCreate(
        propertySchemaId: textSchema,
        name: 'Note',
        type: 'text',
      ),
      [textSchema],
    );
    await seed(
      'propertySchema.create',
      OperationPayloads.propertySchemaCreate(
        propertySchemaId: assignedSchema,
        name: 'Assigned only',
        type: 'text',
      ),
      [assignedSchema],
    );
    await seed(
      'object.create',
      OperationPayloads.objectCreate(
        objectId: templateId,
        contentAst: [
          {'type': 'text', 'text': 'Template {{name}}'},
        ],
        classIds: [SystemClassUuids.template, customClass],
        tagIds: [tagId],
      ),
      [templateId],
    );
    await seed(
      'object.create',
      OperationPayloads.objectCreate(
        objectId: childA,
        parentId: templateId,
        contentAst: [
          {'type': 'text', 'text': 'First {{name}} {{today}}'},
        ],
        classIds: [SystemClassUuids.template],
        tagIds: [tagId],
      ),
      [childA, templateId],
    );
    await seed(
      'object.create',
      OperationPayloads.objectCreate(
        objectId: childB,
        parentId: templateId,
        afterId: childA,
        contentAst: [
          {
            'type': 'whiteboard',
            'layout': {
              'cards': {
                grandchild: {'x': 10, 'y': 20},
              },
            },
          },
        ],
        classIds: [SystemClassUuids.template],
      ),
      [childB, templateId],
    );
    await seed(
      'object.create',
      OperationPayloads.objectCreate(
        objectId: grandchild,
        parentId: childB,
        contentAst: [
          {'type': 'text', 'text': 'Grandchild'},
        ],
      ),
      [grandchild, childB],
    );
    await seed(
      'property.assign',
      OperationPayloads.propertyAssign(
        objectId: templateId,
        propertySchemaId: assignedSchema,
      ),
      [templateId],
    );
    await seed(
      'property.set',
      OperationPayloads.propertySet(
        objectId: templateId,
        propertySchemaId: textSchema,
        value: 'root-value',
      ),
      [templateId],
    );
    await seed(
      'property.set',
      OperationPayloads.propertySet(
        objectId: childA,
        propertySchemaId: textSchema,
        value: 'child-value',
      ),
      [childA],
    );
    await seed(
      'object.create',
      OperationPayloads.objectCreate(
        objectId: targetId,
        contentAst: [
          {'type': 'text', 'text': 'Keep me'},
        ],
        isEmbedded: false,
      ),
      [targetId],
    );
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  test(
    'binding appends, resolves only live templates, and unbinds its element',
    () async {
      expect(await service.listBindings(classId), isEmpty);
      await service.bind(classId, templateId);
      final db = await database.database;
      await db.insert('property_value', {
        'id': Uuid7.generate(),
        'node_uuid': classId,
        'property_schema_id': SystemPropertyUuids.hasTemplate,
        'value': jsonEncode({'nodeId': targetId}),
        'idx': 1,
        'hlc_physical': ++clock,
        'hlc_logical': 0,
      });
      final bindings = await service.listBindings(classId);
      expect(bindings.map((row) => row.node.uuid), [templateId]);
      expect(bindings.single.idx, 0);
      expect((await service.listTemplates('template')).map((n) => n.uuid), [
        templateId,
      ]);
      expect(await service.listTemplates('missing'), isEmpty);

      await service.unbind(classId, bindings.single);
      expect(await service.listBindings(classId), isEmpty);
      final remaining = await cache.getEffectiveProperties(classId);
      expect(
        remaining.where(
          (row) =>
              row.propertySchemaId == SystemPropertyUuids.hasTemplate &&
              row.source == 'authored' &&
              (row.value as Map)['nodeId'] == targetId,
        ),
        hasLength(1),
        reason: 'unbinding targets the selected element, not every binding',
      );
    },
  );

  test(
    'apply preserves target content, clones ordered subtrees, and is idempotent',
    () async {
      final ids = [
        '0192a000-0000-7000-8000-00000000c001',
        '0192a000-0000-7000-8000-00000000c002',
        '0192a000-0000-7000-8000-00000000c003',
      ];
      var next = 0;
      final outcome = await service.applyToExisting(
        templateId,
        targetId,
        variables: {'name': 'World', 'today': '2026-12-20'},
        newId: () => ids[next++],
      );
      expect(outcome, TemplateApplyOutcome.applied);
      final target = await cache.getByUuid(targetId);
      expect(target!.displayName, 'Keep me');
      expect(target.classesUuid, [customClass]);
      expect(target.tagsUuid, [tagId]);
      expect(await service.generatedFromOf(targetId), templateId);

      final children = await cache.getChildren(targetId);
      expect(children.map((node) => node.uuid), [ids[0], ids[1]]);
      expect(children.first.name, contains('First World 2026-12-20'));
      expect(children.first.classesUuid, isEmpty);
      expect(children.first.tagsUuid, [tagId]);
      expect(await cache.getChildren(ids[1]), hasLength(1));
      final clonedGrandchild = await cache.getByUuid(ids[2]);
      expect(clonedGrandchild!.parentUuid, ids[1]);
      final board = children.last.name;
      expect(board, contains(ids[2]));
      expect(board, isNot(contains(grandchild)));

      final rootProperties = await cache.getEffectiveProperties(targetId);
      expect(
        rootProperties
            .singleWhere((row) => row.propertySchemaId == textSchema)
            .value,
        'root-value',
      );
      final clonedProperties = await cache.getEffectiveProperties(ids[0]);
      expect(
        clonedProperties
            .singleWhere((row) => row.propertySchemaId == textSchema)
            .value,
        'child-value',
      );

      expect(
        await service.applyToExisting(
          templateId,
          targetId,
          newId: () => ids[0],
        ),
        TemplateApplyOutcome.alreadyApplied,
      );
      expect(await cache.getChildren(targetId), hasLength(2));
    },
  );

  test(
    'an empty target receives root content and authored assignments',
    () async {
      const emptyTarget = '0192a000-0000-7000-8000-00000000a011';
      await service.emit(
        'object.create',
        OperationPayloads.objectCreate(
          objectId: emptyTarget,
          isEmbedded: false,
        ),
        [emptyTarget],
      );
      var next = 0;
      final ids = [
        '0192a000-0000-7000-8000-00000000c011',
        '0192a000-0000-7000-8000-00000000c012',
        '0192a000-0000-7000-8000-00000000c013',
      ];
      await service.applyToExisting(
        templateId,
        emptyTarget,
        variables: {'name': 'Empty'},
        newId: () => ids[next++],
      );
      expect(
        (await cache.getByUuid(emptyTarget))!.displayName,
        'Template Empty',
      );
      final properties = await cache.getEffectiveProperties(emptyTarget);
      expect(
        properties
            .singleWhere((row) => row.propertySchemaId == assignedSchema)
            .source,
        anyOf('assigned', 'authored'),
      );
    },
  );

  test('fresh-page instantiation writes root content and provenance', () async {
    final ids = [
      '0192a000-0000-7000-8000-00000000d000',
      '0192a000-0000-7000-8000-00000000d001',
      '0192a000-0000-7000-8000-00000000d002',
      '0192a000-0000-7000-8000-00000000d003',
    ];
    var next = 0;
    final objectId = await service.instantiateToNewPage(
      templateId,
      variables: {'name': 'Fresh', 'today': '2026-12-20'},
      classIds: [classId],
      newId: () => ids[next++],
    );
    expect(objectId, ids[0]);
    final root = await cache.getByUuid(objectId);
    expect(root!.name, contains('Template Fresh'));
    expect(root.classesUuid, containsAll([classId, customClass]));
    expect(root.classesUuid, isNot(contains(SystemClassUuids.template)));
    expect(root.tagsUuid, [tagId]);
    expect(await service.generatedFromOf(objectId), templateId);
    final children = await cache.getChildren(objectId);
    expect(children.map((node) => node.uuid), [ids[1], ids[2]]);
    expect(children.first.name, contains('First Fresh 2026-12-20'));
    expect((await cache.getChildren(ids[2])).single.uuid, ids[3]);
  });

  test(
    'variables extract once and dynamic values use local apply time',
    () async {
      expect(await service.extractVariables(templateId), ['name', 'today']);
      expect(variablesInText('{{name}} {{ name }} {{other}}'), [
        'name',
        'other',
      ]);
      expect(
        substituteVariablesInText('{{known}} {{unknown}}', {'known': 'yes'}),
        'yes {{unknown}}',
      );
      final now = DateTime(2026, 12, 20, 9, 8);
      final values = computeDynamicTemplateVariables(
        ['today', 'time', 'datetime', 'current_page'],
        currentPageName: 'Current class',
        now: now,
      );
      expect(values['today'], '2026-12-20');
      expect(values['time'], '09:08');
      expect(values['datetime'], startsWith('2026-12-20T09:08:00'));
      expect(values['current_page'], 'Current class');
    },
  );
}
