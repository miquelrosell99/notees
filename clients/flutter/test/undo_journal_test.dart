import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/core/utils/ast_stringifier.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/domain/services/undo_journal.dart';
import 'package:notees/features/editor/widgets/undo_history_sheet.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _a = '0192a000-0000-7000-8000-0000000000a1';
const _b = '0192a000-0000-7000-8000-0000000000a2';
const _child = '0192a000-0000-7000-8000-0000000000a3';
const _workspace = '10000000-0000-4000-8000-000000000001';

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
    await sync.setWorkspaceId(_workspace);
    repository = NodeRepository(dio: Dio(), syncService: sync);
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  Future<void> create(String uuid, String text, {String? parentId}) =>
      sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: uuid,
          parentId: parentId,
          isEmbedded: parentId == null ? false : null,
          contentAst: AstBuilder.parseInline(text),
        ),
        affectedNodeIds: [uuid],
      );

  test(
    'contiguous text updates coalesce and undo/redo through ordinary ops',
    () async {
      await create(_a, 'Original');
      sync.undoJournal.clear();

      await repository.updateNode(
        _a,
        name: AstBuilder.serialize(AstBuilder.parseInline('First')),
      );
      await repository.updateNode(
        _a,
        name: AstBuilder.serialize(AstBuilder.parseInline('Second')),
      );
      expect(sync.undoJournal.history, hasLength(1));
      expect(sync.undoJournal.undoLabel, 'Undo edit text');
      expect(
        sync.undoJournal.history.single.undo.single.payload['contentAst'],
        AstBuilder.parseInline('Original'),
      );

      expect(await sync.undoJournal.undo(), isTrue);
      expect(
        astToPlainText((await sync.cache.getByUuid(_a))!.name),
        'Original',
      );
      expect(sync.undoJournal.canRedo, isTrue);

      expect(await sync.undoJournal.redo(), isTrue);
      expect(astToPlainText((await sync.cache.getByUuid(_a))!.name), 'Second');
      expect(sync.undoJournal.history, hasLength(1));
    },
  );

  test('text merges restore the pre-merge AST through a fresh splice', () async {
    await create(_a, 'Original');
    sync.undoJournal.clear();

    await sync.emitLocal(
      opType: 'object.text.merge',
      payload: {
        'objectId': _a,
        'lamport': 1,
        'edits': const [
          {
            'type': 'insert',
            'after': null,
            'atoms': [
              {'kind': 'text', 'char': 'X'},
            ],
          },
        ],
      },
      affectedNodeIds: [_a],
    );
    expect(astToPlainText((await sync.cache.getByUuid(_a))!.name), 'XOriginal');
    expect(sync.undoJournal.undoLabel, 'Undo edit text');
    expect(await sync.undoJournal.undo(), isTrue);
    expect(astToPlainText((await sync.cache.getByUuid(_a))!.name), 'Original');
    expect(await sync.undoJournal.redo(), isTrue);
    expect(astToPlainText((await sync.cache.getByUuid(_a))!.name), 'XOriginal');

    await repository.updateNode(
      _a,
      name: AstBuilder.serialize(AstBuilder.parseInline('Updated')),
    );
    expect(sync.undoJournal.history, hasLength(1));
    expect(await sync.undoJournal.undo(), isTrue);
    expect(astToPlainText((await sync.cache.getByUuid(_a))!.name), 'Original');
  });

  test(
    'fresh create and soft delete both round-trip without losing the node',
    () async {
      sync.undoJournal.clear();
      final created = await repository.createQuickNote(name: 'Created');
      expect(await sync.undoJournal.undo(), isTrue);
      expect((await sync.cache.getByUuid(created.uuid))!.isArchived, isTrue);

      expect(await sync.undoJournal.redo(), isTrue);
      expect((await sync.cache.getByUuid(created.uuid))!.isArchived, isFalse);

      sync.undoJournal.clear();
      await repository.archiveNode(created.uuid);
      expect((await sync.cache.getByUuid(created.uuid))!.isArchived, isTrue);
      expect(await sync.undoJournal.undo(), isTrue);
      expect((await sync.cache.getByUuid(created.uuid))!.isArchived, isFalse);
      expect(await sync.undoJournal.redo(), isTrue);
      expect((await sync.cache.getByUuid(created.uuid))!.isArchived, isTrue);
    },
  );

  test('move restores the prior parent in both directions', () async {
    await create(_a, 'Parent A');
    await create(_b, 'Parent B');
    await create(_child, 'Child', parentId: _a);
    sync.undoJournal.clear();

    await repository.moveNode(nodeUuid: _child, parentUuid: _b);
    expect((await sync.cache.getByUuid(_child))!.parentUuid, _b);
    expect(await sync.undoJournal.undo(), isTrue);
    expect((await sync.cache.getByUuid(_child))!.parentUuid, _a);
    expect(await sync.undoJournal.redo(), isTrue);
    expect((await sync.cache.getByUuid(_child))!.parentUuid, _b);
  });

  test(
    'class membership and property values restore their captured state',
    () async {
      await create(_a, 'Carrier');
      sync.undoJournal.clear();

      await sync.enqueue(
        type: 'add_class',
        nodeUuid: _a,
        classUuid: SystemClassUuids.quote,
      );
      expect(
        (await sync.cache.getByUuid(_a))!.classesUuid,
        contains(SystemClassUuids.quote),
      );
      expect(await sync.undoJournal.undo(), isTrue);
      expect(
        (await sync.cache.getByUuid(_a))!.classesUuid,
        isNot(contains(SystemClassUuids.quote)),
      );
      expect(await sync.undoJournal.redo(), isTrue);
      expect(
        (await sync.cache.getByUuid(_a))!.classesUuid,
        contains(SystemClassUuids.quote),
      );

      sync.undoJournal.clear();
      await sync.setPropertyValue(
        objectId: _a,
        propertySchemaId: SystemPropertyUuids.taskPriority,
        value: 'High',
      );
      expect(await sync.undoJournal.undo(), isTrue);
      expect(await sync.cache.propertyValuesFor(_a), isEmpty);
      expect(await sync.undoJournal.redo(), isTrue);
      final rows = await sync.cache.propertyValuesFor(_a);
      expect(rows.single.value, 'High');

      await sync.setPropertyValue(
        objectId: _a,
        propertySchemaId: SystemPropertyUuids.taskPriority,
        value: 'Urgent',
      );
      expect(await sync.undoJournal.undo(), isTrue);
      expect((await sync.cache.propertyValuesFor(_a)).single.value, 'High');
      expect(await sync.undoJournal.redo(), isTrue);
      expect((await sync.cache.propertyValuesFor(_a)).single.value, 'Urgent');
    },
  );

  test(
    'property declarations round-trip and redundant writes stay unjournaled',
    () async {
      await create(_a, 'Carrier');
      await sync.setPropertyValue(
        objectId: _a,
        propertySchemaId: SystemPropertyUuids.taskPriority,
        value: 'High',
      );

      await repository.assignNodeProperty(_a, SystemPropertyUuids.taskPriority);
      expect(sync.undoJournal.undoLabel, 'Undo assign property');
      expect(await sync.undoJournal.undo(), isTrue);
      expect(
        await sync.cache.nodePropertyWinner(
          _a,
          SystemPropertyUuids.taskPriority,
        ),
        isNull,
      );
      expect((await sync.cache.propertyValuesFor(_a)).single.value, 'High');

      expect(await sync.undoJournal.redo(), isTrue);
      expect(
        await sync.cache.nodePropertyWinner(
          _a,
          SystemPropertyUuids.taskPriority,
        ),
        isNotNull,
      );

      sync.undoJournal.clear();
      await repository.assignNodeProperty(_a, SystemPropertyUuids.taskPriority);
      expect(sync.undoJournal.canUndo, isFalse);

      await sync.emitLocal(
        opType: 'property.unassign',
        payload: OperationPayloads.propertyUnassign(
          objectId: _a,
          propertySchemaId: SystemPropertyUuids.taskPriority,
        ),
        affectedNodeIds: [_a],
      );
      expect(sync.undoJournal.undoLabel, 'Undo unassign property');
      expect(await sync.undoJournal.undo(), isTrue);
      expect(
        await sync.cache.nodePropertyWinner(
          _a,
          SystemPropertyUuids.taskPriority,
        ),
        isNotNull,
      );
      expect((await sync.cache.propertyValuesFor(_a)).single.value, 'High');
      expect(await sync.undoJournal.redo(), isTrue);
      expect(
        await sync.cache.nodePropertyWinner(
          _a,
          SystemPropertyUuids.taskPriority,
        ),
        isNull,
      );
      expect((await sync.cache.propertyValuesFor(_a)).single.value, 'High');

      sync.undoJournal.clear();
      await sync.emitLocal(
        opType: 'property.unassign',
        payload: OperationPayloads.propertyUnassign(
          objectId: _a,
          propertySchemaId: SystemPropertyUuids.taskPriority,
        ),
        affectedNodeIds: [_a],
      );
      expect(sync.undoJournal.canUndo, isFalse);
    },
  );

  test('empty property restores every captured element and metadata', () async {
    await create(_a, 'Carrier');
    await repository.assignNodeProperty(_a, SystemPropertyUuids.taskPriority);
    await sync.setPropertyValue(
      objectId: _a,
      propertySchemaId: SystemPropertyUuids.taskPriority,
      value: 'High',
    );
    await sync.setPropertyValue(
      objectId: _a,
      propertySchemaId: SystemPropertyUuids.taskPriority,
      value: 'Urgent',
      elementId: _b,
      idx: 1,
      metadata: const {'since': '2020'},
    );

    await repository.emptyNodeProperty(_a, SystemPropertyUuids.taskPriority);
    expect(await sync.cache.propertyValuesFor(_a), isEmpty);
    expect(sync.undoJournal.undoLabel, 'Undo empty property');

    expect(await sync.undoJournal.undo(), isTrue);
    final restored = await sync.cache.propertyValuesFor(_a);
    expect(restored, hasLength(2));
    expect(restored[0].value, 'High');
    expect(restored[1].elementId, _b);
    expect(restored[1].idx, 1);
    expect(restored[1].value, 'Urgent');
    expect(restored[1].metadata, {'since': '2020'});
    expect(
      await sync.cache.nodePropertyWinner(_a, SystemPropertyUuids.taskPriority),
      isNotNull,
    );

    expect(await sync.undoJournal.redo(), isTrue);
    expect(await sync.cache.propertyValuesFor(_a), isEmpty);
    expect(
      await sync.cache.nodePropertyWinner(_a, SystemPropertyUuids.taskPriority),
      isNotNull,
    );

    sync.undoJournal.clear();
    await repository.emptyNodeProperty(_a, SystemPropertyUuids.taskPriority);
    expect(sync.undoJournal.canUndo, isFalse);
  });

  test('class reorder restores the captured effective order', () async {
    await create(_a, 'Classified');
    await sync.enqueue(
      type: 'add_class',
      nodeUuid: _a,
      classUuid: SystemClassUuids.quote,
    );
    await sync.enqueue(
      type: 'add_class',
      nodeUuid: _a,
      classUuid: SystemClassUuids.task,
    );
    final prior = (await sync.cache.getByUuid(_a))!.classesUuid;

    await sync.reorderClasses(
      objectId: _a,
      classIds: [SystemClassUuids.task, SystemClassUuids.quote],
    );
    expect(sync.undoJournal.undoLabel, 'Undo reorder classes');
    expect(await sync.undoJournal.undo(), isTrue);
    expect((await sync.cache.getByUuid(_a))!.classesUuid, prior);

    expect(await sync.undoJournal.redo(), isTrue);
    expect((await sync.cache.getByUuid(_a))!.classesUuid, [
      SystemClassUuids.task,
      SystemClassUuids.quote,
    ]);
  });

  test('extends changes restore the full prior parent set', () async {
    await sync.emitLocal(
      opType: 'class.create',
      payload: OperationPayloads.classCreate(classId: _a),
      affectedNodeIds: [_a],
    );
    await sync.emitLocal(
      opType: 'class.create',
      payload: OperationPayloads.classCreate(classId: _b),
      affectedNodeIds: [_b],
    );
    await sync.emitLocal(
      opType: 'class.create',
      payload: OperationPayloads.classCreate(classId: _child),
      affectedNodeIds: [_child],
    );
    await repository.setClassExtends(_a, [_child]);
    sync.undoJournal.clear();

    await repository.setClassExtends(_a, [_b]);
    expect(
      (await sync.cache.classExtendsEdges())
          .where((edge) => edge.$1 == _a)
          .map((edge) => edge.$2),
      [_b],
    );
    expect(sync.undoJournal.undoLabel, 'Undo change inheritance');
    expect(await sync.undoJournal.undo(), isTrue);
    expect(
      (await sync.cache.classExtendsEdges())
          .where((edge) => edge.$1 == _a)
          .map((edge) => edge.$2),
      [_child],
    );

    expect(await sync.undoJournal.redo(), isTrue);
    expect(
      (await sync.cache.classExtendsEdges())
          .where((edge) => edge.$1 == _a)
          .map((edge) => edge.$2),
      [_b],
    );
  });

  test('collection membership restores both directions and skips redundant writes', () async {
    await create(_a, 'Collection');
    await create(_child, 'Member');
    sync.undoJournal.clear();

    Future<void> add() => sync.emitLocal(
      opType: 'collection.member.add',
      payload: OperationPayloads.collectionMemberAdd(
        collectionId: _a,
        objectId: _child,
      ),
      affectedNodeIds: [_a, _child],
    );
    Future<void> remove() => sync.emitLocal(
      opType: 'collection.member.remove',
      payload: OperationPayloads.collectionMemberRemove(
        collectionId: _a,
        objectId: _child,
      ),
      affectedNodeIds: [_a, _child],
    );

    await add();
    expect(sync.undoJournal.undoLabel, 'Undo add to collection');
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await sync.cache.collectionMembership(_a, _child), isFalse);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await sync.cache.collectionMembership(_a, _child), isTrue);

    sync.undoJournal.clear();
    await add();
    expect(sync.undoJournal.canUndo, isFalse);

    await remove();
    expect(sync.undoJournal.undoLabel, 'Undo remove from collection');
    expect(await sync.cache.collectionMembership(_a, _child), isFalse);
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await sync.cache.collectionMembership(_a, _child), isTrue);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await sync.cache.collectionMembership(_a, _child), isFalse);

    sync.undoJournal.clear();
    await remove();
    expect(sync.undoJournal.canUndo, isFalse);
  });

  test('external references restore their prior carrier and skip redundant writes', () async {
    await create(_a, 'First carrier');
    await create(_b, 'Second carrier');
    const ref = 'audit:item:1';
    sync.undoJournal.clear();

    Future<void> set(String nodeId) => sync.emitLocal(
      opType: 'external_ref.set',
      payload: OperationPayloads.externalRefSet(ref: ref, nodeId: nodeId),
      affectedNodeIds: [nodeId],
    );
    Future<void> delete() => sync.emitLocal(
      opType: 'external_ref.delete',
      payload: OperationPayloads.externalRefDelete(ref: ref),
      affectedNodeIds: const [],
    );

    await set(_a);
    expect(sync.undoJournal.undoLabel, 'Undo set external ref');
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await sync.cache.resolveExternalRef(_workspace, ref), isNull);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await sync.cache.resolveExternalRef(_workspace, ref), _a);

    await set(_b);
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await sync.cache.resolveExternalRef(_workspace, ref), _a);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await sync.cache.resolveExternalRef(_workspace, ref), _b);

    sync.undoJournal.clear();
    await set(_b);
    expect(sync.undoJournal.canUndo, isFalse);

    await delete();
    expect(sync.undoJournal.undoLabel, 'Undo delete external ref');
    expect(await sync.cache.resolveExternalRef(_workspace, ref), isNull);
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await sync.cache.resolveExternalRef(_workspace, ref), _b);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await sync.cache.resolveExternalRef(_workspace, ref), isNull);

    sync.undoJournal.clear();
    await delete();
    expect(sync.undoJournal.canUndo, isFalse);
  });

  test('class creation restores each routed class kind', () async {
    Future<void> createClass(String id, String name) => sync.emitLocal(
      opType: 'class.create',
      payload: OperationPayloads.classCreate(classId: id, name: name),
      affectedNodeIds: [id],
    );

    await createClass(_a, 'User class');
    expect(sync.undoJournal.undoLabel, 'Undo create class');
    expect(await sync.undoJournal.undo(), isTrue);
    expect((await sync.cache.getByUuid(_a))!.isArchived, isTrue);
    expect(await sync.undoJournal.redo(), isTrue);
    expect((await sync.cache.getByUuid(_a))!.isArchived, isFalse);

    sync.undoJournal.clear();
    await createClass(_a, 'User class');
    expect(sync.undoJournal.canUndo, isFalse);

    sync.undoJournal.clear();
    await createClass(SystemClassUuids.quote, 'Quote');
    expect(await sync.undoJournal.undo(), isTrue);
    expect(
      (await sync.cache.getByUuid(SystemClassUuids.quote))!.isArchived,
      isTrue,
    );
    expect(await sync.undoJournal.redo(), isTrue);
    expect(
      (await sync.cache.getByUuid(SystemClassUuids.quote))!.isArchived,
      isFalse,
    );

    sync.undoJournal.clear();
    await createClass(SystemClassUuids.day, 'Day');
    expect(sync.undoJournal.canUndo, isFalse);

    await sync.emitLocal(
      opType: 'workspace.feature.set',
      payload: OperationPayloads.workspaceFeatureSet(
        feature: 'tasks',
        enabled: false,
      ),
      affectedNodeIds: const [],
    );
    sync.undoJournal.clear();
    await createClass(SystemClassUuids.task, 'Task');
    expect(await sync.undoJournal.undo(), isTrue);
    expect(
      (await sync.cache.workspaceFeatureRow(_workspace, 'tasks'))!.enabled,
      isFalse,
    );
    expect(
      (await sync.cache.getByUuid(SystemClassUuids.task))!.isArchived,
      isTrue,
    );
    expect(await sync.undoJournal.redo(), isTrue);
    expect(
      (await sync.cache.getByUuid(SystemClassUuids.task))!.isArchived,
      isFalse,
    );
  });

  test('class updates restore all fields and nullable clears', () async {
    await sync.emitLocal(
      opType: 'class.create',
      payload: OperationPayloads.classCreate(
        classId: _a,
        name: 'Original class',
        icon: 'book',
        color: '#5B7D5B',
        description: 'Original description',
        parentlessRole: 'block',
        displayTemplate: '@{{citekey}}',
      ),
      affectedNodeIds: [_a],
    );
    await sync.emitLocal(
      opType: 'class.update',
      payload: OperationPayloads.classUpdate(
        classId: _a,
        description: 'Original description',
      ),
      affectedNodeIds: [_a],
    );
    sync.undoJournal.clear();

    Future<Map<String, dynamic>> state() async {
      final node = (await sync.cache.getByUuid(_a))!;
      return {
        'name': astToPlainText(node.name),
        'icon': node.icon,
        'color': node.color,
        'description': await sync.cache.classDescription(_a),
        'parentlessRole': await sync.cache.classParentlessRole(_a),
        'displayTemplate': await sync.cache.classDisplayTemplate(_a),
      };
    }

    final original = {
      'name': 'Original class',
      'icon': 'book',
      'color': '#5B7D5B',
      'description': 'Original description',
      'parentlessRole': 'block',
      'displayTemplate': '@{{citekey}}',
    };
    final updated = {
      'name': 'Renamed class',
      'icon': 'star',
      'color': '#000000',
      'description': 'Updated description',
      'parentlessRole': 'page',
      'displayTemplate': '@{{title}}',
    };
    expect(await state(), original);
    await sync.emitLocal(
      opType: 'class.update',
      payload: OperationPayloads.classUpdate(
        classId: _a,
        name: 'Renamed class',
        icon: 'star',
        color: '#000000',
        description: 'Updated description',
        parentlessRole: 'page',
        displayTemplate: '@{{title}}',
      ),
      affectedNodeIds: [_a],
    );
    expect(sync.undoJournal.undoLabel, 'Undo update class');
    expect(await state(), updated);
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await state(), original);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await state(), updated);

    await sync.emitLocal(
      opType: 'class.update',
      payload: {
        'classId': _a,
        'color': null,
        'parentlessRole': null,
        'displayTemplate': null,
      },
      affectedNodeIds: [_a],
    );
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await state(), updated);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await state(), {
      ...updated,
      'color': null,
      'parentlessRole': null,
      'displayTemplate': null,
    });

    await sync.emitLocal(
      opType: 'class.create',
      payload: OperationPayloads.classCreate(classId: _b, name: 'No icon'),
      affectedNodeIds: [_b],
    );
    sync.undoJournal.clear();
    await sync.emitLocal(
      opType: 'class.update',
      payload: OperationPayloads.classUpdate(classId: _b, icon: 'star'),
      affectedNodeIds: [_b],
    );
    expect(sync.undoJournal.canUndo, isFalse);
  });

  test('feature toggles restore settings and exclude redundant writes', () async {
    final firstSettings = {
      'citekeyAuthority': 'derived',
      'nested': {'b': 2, 'a': 1},
    };
    await sync.emitLocal(
      opType: 'workspace.feature.set',
      payload: OperationPayloads.workspaceFeatureSet(
        feature: 'sources',
        enabled: false,
        settings: firstSettings,
      ),
      affectedNodeIds: const [],
    );
    expect(sync.undoJournal.undoLabel, 'Undo toggle feature');
    expect(await sync.undoJournal.undo(), isTrue);
    expect(
      (await sync.cache.workspaceFeatureRow(_workspace, 'sources'))!.enabled,
      isTrue,
    );
    expect(
      (await sync.cache.workspaceFeatureRow(_workspace, 'sources'))!.settings,
      isNull,
    );
    expect(await sync.undoJournal.redo(), isTrue);
    expect(
      (await sync.cache.workspaceFeatureRow(_workspace, 'sources'))!.settings,
      firstSettings,
    );

    final secondSettings = {
      'z': 1,
      'a': {'b': 2, 'a': 1},
    };
    await sync.emitLocal(
      opType: 'workspace.feature.set',
      payload: OperationPayloads.workspaceFeatureSet(
        feature: 'sources',
        enabled: true,
        settings: secondSettings,
      ),
      affectedNodeIds: const [],
    );
    expect(await sync.undoJournal.undo(), isTrue);
    expect(
      (await sync.cache.workspaceFeatureRow(_workspace, 'sources'))!.enabled,
      isFalse,
    );
    expect(
      (await sync.cache.workspaceFeatureRow(_workspace, 'sources'))!.settings,
      firstSettings,
    );
    expect(await sync.undoJournal.redo(), isTrue);
    expect(
      (await sync.cache.workspaceFeatureRow(_workspace, 'sources'))!.settings,
      secondSettings,
    );

    sync.undoJournal.clear();
    await sync.emitLocal(
      opType: 'workspace.feature.set',
      payload: OperationPayloads.workspaceFeatureSet(
        feature: 'sources',
        enabled: true,
        settings: {
          'a': {'a': 1, 'b': 2},
          'z': 1,
        },
      ),
      affectedNodeIds: const [],
    );
    expect(sync.undoJournal.canUndo, isFalse);

    await sync.emitLocal(
      opType: 'workspace.feature.set',
      payload: OperationPayloads.workspaceFeatureSet(
        feature: 'sources',
        enabled: false,
      ),
      affectedNodeIds: const [],
    );
    expect(await sync.undoJournal.undo(), isTrue);
    expect(
      (await sync.cache.workspaceFeatureRow(_workspace, 'sources'))!.enabled,
      isTrue,
    );
    expect(
      (await sync.cache.workspaceFeatureRow(_workspace, 'sources'))!.settings,
      secondSettings,
    );
    expect(await sync.undoJournal.redo(), isTrue);
    expect(
      (await sync.cache.workspaceFeatureRow(_workspace, 'sources'))!.enabled,
      isFalse,
    );
    expect(
      (await sync.cache.workspaceFeatureRow(_workspace, 'sources'))!.settings,
      isNull,
    );
  });

  test('property schema create undo only removes fresh schemas', () async {
    final payload = OperationPayloads.propertySchemaCreate(
      propertySchemaId: _b,
      name: 'Fresh schema',
      type: 'text',
    );
    await sync.emitLocal(
      opType: 'propertySchema.create',
      payload: payload,
      affectedNodeIds: [_b],
    );
    expect(sync.undoJournal.undoLabel, 'Undo create property schema');
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await sync.cache.getPropertySchemaRow(_b), isNull);
    expect(await sync.undoJournal.redo(), isTrue);
    expect((await sync.cache.getPropertySchemaRow(_b))!.name, 'Fresh schema');

    sync.undoJournal.clear();
    await sync.emitLocal(
      opType: 'propertySchema.create',
      payload: payload,
      affectedNodeIds: [_b],
    );
    expect(sync.undoJournal.canUndo, isFalse);
  });

  testWidgets('schema history rows stay available without a node', (
    tester,
  ) async {
    await tester.runAsync(
      () => sync.emitLocal(
        opType: 'propertySchema.create',
        payload: OperationPayloads.propertySchemaCreate(
          propertySchemaId: _b,
          name: 'Schema subject',
          type: 'text',
        ),
        affectedNodeIds: [_b],
      ),
    );
    await tester.runAsync(
      () => sync.emitLocal(
        opType: 'workspace.feature.set',
        payload: OperationPayloads.workspaceFeatureSet(
          feature: 'sources',
          enabled: false,
        ),
        affectedNodeIds: const [],
      ),
    );
    await tester.runAsync(() async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: UndoHistorySheet(sync: sync, onOpenNode: (_) {}),
          ),
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 50));
      await tester.pump();
    });

    final tile = tester.widget<ListTile>(
      find.ancestor(
        of: find.text('Undo create property schema'),
        matching: find.byType(ListTile),
      ),
    );
    expect(tile.enabled, isTrue);
    expect(tile.onTap, isNull);
    final featureTile = tester.widget<ListTile>(
      find.ancestor(
        of: find.text('Undo toggle feature'),
        matching: find.byType(ListTile),
      ),
    );
    expect(featureTile.enabled, isTrue);
    expect(featureTile.onTap, isNull);
    expect(find.text('The affected node no longer exists'), findsNothing);
  });

  test('property schema updates and deletion restore the complete row', () async {
    for (final classId in [_a, _child]) {
      await sync.emitLocal(
        opType: 'class.create',
        payload: OperationPayloads.classCreate(classId: classId),
        affectedNodeIds: [classId],
      );
    }
    await sync.emitLocal(
      opType: 'propertySchema.create',
      payload: OperationPayloads.propertySchemaCreate(
        propertySchemaId: _b,
        name: 'Rating',
        type: 'number',
        multi: true,
        icon: 'star',
        scopeClassIds: [_a],
        options: const [
          {'id': 'a', 'label': 'A'},
        ],
        targetClassFilter: [_a],
        datePrecision: 'day',
        dateQualified: true,
        numberPad: 4,
        numberDecimals: 1,
        numberRounding: 'round',
        display: 'bullet',
        hideWhenEmpty: true,
        defaultValue: 2.5,
      ),
      affectedNodeIds: [_b],
    );
    await sync.emitLocal(
      opType: 'propertySchema.update',
      payload: OperationPayloads.propertySchemaUpdate(
        propertySchemaId: _b,
        validationRules: {'min': 0, 'max': 10},
      ),
      affectedNodeIds: [_b],
    );
    sync.undoJournal.clear();

    Future<Map<String, dynamic>> state() async {
      final row = await sync.cache.getPropertySchemaRow(_b);
      if (row == null) return {'active': false};
      return {
        'active': row.active,
        'name': row.name,
        'type': row.type,
        'multi': row.multi,
        'icon': row.icon,
        'scopeClassIds': row.scopeClassIds,
        'validationRules': row.validationRules,
        'options': row.options,
        'targetClassFilter': row.classFilterUuids,
        'datePrecision': row.datePrecision,
        'dateQualified': row.dateQualified,
        'numberPad': row.numberPad,
        'numberDecimals': row.numberDecimals,
        'numberRounding': row.numberRounding,
        'display': row.display,
        'hideWhenEmpty': row.hideWhenEmpty,
        'defaultValue': row.defaultValue,
      };
    }

    final original = {
      'active': true,
      'name': 'Rating',
      'type': 'number',
      'multi': true,
      'icon': 'star',
      'scopeClassIds': [_a],
      'validationRules': {'min': 0, 'max': 10},
      'options': const [
        {'id': 'a', 'label': 'A'},
      ],
      'targetClassFilter': [_a],
      'datePrecision': 'day',
      'dateQualified': true,
      'numberPad': 4,
      'numberDecimals': 1,
      'numberRounding': 'round',
      'display': 'bullet',
      'hideWhenEmpty': true,
      'defaultValue': 2.5,
    };
    final updated = {
      'active': true,
      'name': 'Score',
      'type': 'number',
      'multi': false,
      'icon': 'starHalf',
      'scopeClassIds': [_child],
      'validationRules': {'min': 1, 'max': 5},
      'options': const [
        {'id': 'b', 'label': 'B'},
      ],
      'targetClassFilter': [_child],
      'datePrecision': 'year',
      'dateQualified': false,
      'numberPad': 8,
      'numberDecimals': 3,
      'numberRounding': 'floor',
      'display': 'inline',
      'hideWhenEmpty': false,
      'defaultValue': 4.0,
    };
    expect(await state(), original);

    await sync.emitLocal(
      opType: 'propertySchema.update',
      payload: OperationPayloads.propertySchemaUpdate(
        propertySchemaId: _b,
        name: 'Score',
        icon: 'starHalf',
        scopeClassIds: [_child],
        targetClassFilter: [_child],
        multi: false,
        validationRules: {'min': 1, 'max': 5},
        options: const [
          {'id': 'b', 'label': 'B'},
        ],
        datePrecision: 'year',
        dateQualified: false,
        numberPad: 8,
        numberDecimals: 3,
        numberRounding: 'floor',
        display: 'inline',
        hideWhenEmpty: false,
        defaultValue: 4.0,
      ),
      affectedNodeIds: [_b],
    );
    expect(sync.undoJournal.undoLabel, 'Undo update property schema');
    expect(await state(), updated);
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await state(), original);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await state(), updated);

    sync.undoJournal.clear();
    await sync.emitLocal(
      opType: 'propertySchema.delete',
      payload: OperationPayloads.propertySchemaDelete(propertySchemaId: _b),
      affectedNodeIds: [_b],
    );
    expect(sync.undoJournal.undoLabel, 'Undo delete property schema');
    expect(await state(), {'active': false});
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await state(), updated);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await state(), {'active': false});

    expect(await sync.undoJournal.undo(), isTrue);
    await sync.emitLocal(
      opType: 'propertySchema.update',
      payload: {
        'propertySchemaId': _b,
        'icon': null,
        'scopeClassIds': null,
        'targetClassFilter': null,
        'multi': null,
        'validationRules': null,
        'numberPad': null,
        'numberDecimals': null,
        'numberRounding': null,
        'display': null,
        'defaultValue': null,
      },
      affectedNodeIds: [_b],
    );
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await state(), updated);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await state(), {
      ...updated,
      'icon': null,
      'scopeClassIds': null,
      'targetClassFilter': <String>[],
      'multi': false,
      'validationRules': null,
      'numberPad': null,
      'numberDecimals': null,
      'numberRounding': null,
      'display': null,
      'defaultValue': null,
    });
  });

  test('class bindings restore their flags and redundant writes stay unjournaled', () async {
    await sync.emitLocal(
      opType: 'class.create',
      payload: OperationPayloads.classCreate(classId: _a),
      affectedNodeIds: [_a],
    );
    await sync.emitLocal(
      opType: 'propertySchema.create',
      payload: OperationPayloads.propertySchemaCreate(
        propertySchemaId: _b,
        name: 'Binding note',
        type: 'text',
      ),
      affectedNodeIds: [_b],
    );
    sync.undoJournal.clear();

    await repository.setClassProperty(
      _a,
      _b,
      active: true,
      pinned: true,
      showInNodeRows: true,
    );
    const enabledSnapshot = (
      active: true,
      pinned: true,
      showInNodeRows: true,
    );
    expect(sync.undoJournal.undoLabel, 'Undo set class property');
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await sync.cache.classPropertyBindingSnapshot(_a, _b), isNull);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(
      await sync.cache.classPropertyBindingSnapshot(_a, _b),
      enabledSnapshot,
    );

    await repository.setClassProperty(_a, _b, pinned: false);
    expect(await sync.undoJournal.undo(), isTrue);
    expect(
      await sync.cache.classPropertyBindingSnapshot(_a, _b),
      enabledSnapshot,
    );
    expect(await sync.undoJournal.redo(), isTrue);
    expect(
      await sync.cache.classPropertyBindingSnapshot(_a, _b),
      (active: true, pinned: false, showInNodeRows: true),
    );

    sync.undoJournal.clear();
    await repository.setClassProperty(_a, _b);
    expect(sync.undoJournal.canUndo, isFalse);

    await repository.setClassProperty(
      _a,
      _b,
      active: false,
      pinned: true,
      showInNodeRows: false,
    );
    sync.undoJournal.clear();
    await repository.unsetClassProperty(_a, _b);
    expect(sync.undoJournal.undoLabel, 'Undo remove class property');
    expect(await sync.cache.classPropertyBindingSnapshot(_a, _b), isNull);
    expect(await sync.undoJournal.undo(), isTrue);
    expect(
      await sync.cache.classPropertyBindingSnapshot(_a, _b),
      (active: false, pinned: true, showInNodeRows: false),
    );
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await sync.cache.classPropertyBindingSnapshot(_a, _b), isNull);

    sync.undoJournal.clear();
    await repository.unsetClassProperty(_a, _b);
    expect(sync.undoJournal.canUndo, isFalse);
  });

  test('asset attach and detach restore exact metadata', () async {
    await create(_a, 'Asset carrier');
    Map<String, dynamic> payload({
      required String hash,
      required String name,
      required String mimeType,
      required int size,
    }) => OperationPayloads.assetAttach(
      objectId: _a,
      assetId: _b,
      hash: hash,
      mimeType: mimeType,
      size: size,
      originalName: name,
    );
    final original = payload(
      hash: 'a' * 64,
      name: 'note.txt',
      mimeType: 'text/plain',
      size: 4,
    );
    final updated = payload(
      hash: 'b' * 64,
      name: 'note.md',
      mimeType: 'text/markdown',
      size: 12,
    );
    final originalSnapshot = (
      hash: 'a' * 64,
      mimeType: 'text/plain',
      size: 4,
      originalName: 'note.txt',
    );
    final updatedSnapshot = (
      hash: 'b' * 64,
      mimeType: 'text/markdown',
      size: 12,
      originalName: 'note.md',
    );

    await sync.emitLocal(
      opType: 'asset.attach',
      payload: original,
      affectedNodeIds: [_a, _b],
    );
    expect(sync.undoJournal.undoLabel, 'Undo attach asset');
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await sync.cache.assetSnapshot(_a, _b), isNull);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await sync.cache.assetSnapshot(_a, _b), originalSnapshot);

    await sync.emitLocal(
      opType: 'asset.attach',
      payload: updated,
      affectedNodeIds: [_a, _b],
    );
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await sync.cache.assetSnapshot(_a, _b), originalSnapshot);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await sync.cache.assetSnapshot(_a, _b), updatedSnapshot);

    await sync.emitLocal(
      opType: 'asset.detach',
      payload: OperationPayloads.assetDetach(objectId: _a, assetId: _b),
      affectedNodeIds: [_a, _b],
    );
    expect(sync.undoJournal.undoLabel, 'Undo detach asset');
    expect(await sync.cache.assetSnapshot(_a, _b), isNull);
    expect(await sync.undoJournal.undo(), isTrue);
    expect(await sync.cache.assetSnapshot(_a, _b), updatedSnapshot);
    expect(await sync.undoJournal.redo(), isTrue);
    expect(await sync.cache.assetSnapshot(_a, _b), isNull);

    sync.undoJournal.clear();
    await sync.emitLocal(
      opType: 'asset.detach',
      payload: OperationPayloads.assetDetach(objectId: _a, assetId: _b),
      affectedNodeIds: [_a, _b],
    );
    expect(sync.undoJournal.canUndo, isFalse);
  });

  test('permanent deletes are excluded from the journal', () async {
    await create(_a, 'Disposable');
    sync.undoJournal.clear();
    await sync.emitLocal(
      opType: 'object.delete',
      payload: OperationPayloads.objectDelete(objectId: _a, permanent: true),
      affectedNodeIds: [_a],
    );
    expect(sync.undoJournal.canUndo, isFalse);
    expect(await sync.cache.getByUuid(_a), isNull);
  });

  test('the journal is bounded and redo clears on a new write', () async {
    final applied = <List<UndoOpSpec>>[];
    final journal = UndoJournal(apply: (specs) async => applied.add(specs));
    for (var i = 0; i < 205; i++) {
      journal.record(
        UndoEntry(
          verb: 'edit $i',
          at: DateTime.now().add(Duration(milliseconds: i * 1500)),
          undo: const [],
          redo: const [],
          affectedNodeIds: [_a],
        ),
      );
    }
    expect(journal.history, hasLength(200));
    expect(journal.history.first.verb, 'edit 5');

    await journal.undo();
    expect(journal.canRedo, isTrue);
    journal.record(
      UndoEntry(
        verb: 'new write',
        at: DateTime.now(),
        undo: const [],
        redo: const [],
        affectedNodeIds: [_a],
      ),
    );
    expect(journal.canRedo, isFalse);
    expect(applied, hasLength(1));
  });
}
