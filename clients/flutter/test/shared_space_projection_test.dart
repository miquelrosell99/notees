import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/data/repositories/shared_space_projection_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/services/relay_appliers.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const workspaceId = '10000000-0000-4000-8000-000000000001';
const rootId = '20000000-0000-4000-8000-000000000001';
const firstId = '20000000-0000-4000-8000-000000000002';
const secondId = '20000000-0000-4000-8000-000000000003';
const baseClassId = '30000000-0000-4000-8000-000000000001';
const classId = '30000000-0000-4000-8000-000000000002';
const collectionId = '30000000-0000-4000-8000-000000000003';
const outsideId = '30000000-0000-4000-8000-000000000004';
const assetNodeId = '30000000-0000-4000-8000-000000000005';
const numberSchemaId = '40000000-0000-4000-8000-000000000001';
const assetSchemaId = '40000000-0000-4000-8000-000000000002';
const firstAssetId = '50000000-0000-4000-8000-000000000001';
const secondAssetId = '50000000-0000-4000-8000-000000000002';
const elementId = '60000000-0000-4000-8000-000000000001';

Node node(
  String id, {
  String? parentId,
  String? position,
  List<String> classIds = const [],
  List<String> tagIds = const [],
  List<Map<String, dynamic>>? content,
  bool isClass = false,
  String? coverAssetId,
  String? bannerAssetId,
}) => Node(
  id: 0,
  uuid: id,
  name: jsonEncode(
    content ??
        [
          {'type': 'text', 'text': 'Node $id'},
        ],
  ),
  displayName: 'Node $id',
  parentUuid: parentId,
  position: position,
  isClass: isClass,
  isEmbedded: parentId != null,
  classesUuid: classIds,
  tagsUuid: tagIds,
  icon: 'file',
  color: 'green',
  description: 'Authored description',
  listStyle: 'numbered',
  coverAssetId: coverAssetId,
  bannerAssetId: bannerAssetId,
);

OperationEnvelope assetEnvelope(
  String id,
  String type,
  Map<String, dynamic> payload,
) => OperationEnvelope(
  id: id,
  workspaceId: workspaceId,
  actorId: '70000000-0000-4000-8000-000000000001',
  deviceId: 'test-device',
  client: 'test',
  hlc: const Hlc(physical: 1, logical: 0),
  affectedNodeIds: [payload['objectId'] as String],
  opType: type,
  timestamp: '2026-12-21T12:00:00.000Z',
  payload: payload,
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();
  final tempDir = Directory.systemTemp.createTempSync(
    'shared_space_projection',
  );
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(
        const MethodChannel('plugins.flutter.io/path_provider'),
        (call) async => tempDir.path,
      );

  late AppDatabase database;
  late NodeCacheRepository cache;
  late SharedSpaceProjectionRepository repository;
  final snapshotDbOpener = NodeCacheRepository.snapshotDbOpener;

  setUp(() async {
    NodeCacheRepository.snapshotDbOpener = (path) =>
        databaseFactoryFfi.openDatabase(path);
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    cache = NodeCacheRepository(database);
    repository = SharedSpaceProjectionRepository(database);
  });

  tearDown(() async {
    NodeCacheRepository.snapshotDbOpener = snapshotDbOpener;
    await database.close();
    AppDatabase.reset();
  });

  Future<void> seedAuthoredGraph() async {
    await cache.upsert(
      node(rootId, coverAssetId: firstAssetId, bannerAssetId: secondAssetId),
    );
    await cache.upsert(
      node(
        firstId,
        parentId: rootId,
        position: 'a',
        classIds: [classId],
        content: [
          {'type': 'text', 'text': 'First'},
          {
            'type': 'asset_ref',
            'assetId': firstAssetId,
            'mimeType': 'image/png',
          },
        ],
      ),
    );
    await cache.upsert(
      node(secondId, parentId: rootId, position: 'b', tagIds: [baseClassId]),
    );
    await cache.upsert(node(baseClassId, isClass: true));
    await cache.upsert(node(classId, isClass: true));
    await cache.upsert(node(collectionId));
    await cache.upsert(node(outsideId));
    await cache.upsert(node(assetNodeId));
    final db = await database.database;
    await db.insert('class_cache', {
      'uuid': baseClassId,
      'name': 'Base class',
      'icon': 'folder',
      'parentless_role': 'block',
      'display_template': '{title}',
    });
    await db.insert('class_cache', {
      'uuid': classId,
      'name': 'Special class',
      'icon': 'star',
      'color': 'teal',
      'description': 'Support class',
    });
    await db.insert('class_extends', {
      'class_id': classId,
      'parent_class_id': baseClassId,
    });
    await db.insert('class_property', {
      'class_id': classId,
      'property_schema_id': numberSchemaId,
      'active': 1,
      'pinned': 1,
      'show_in_node_rows': 1,
    });
    await db.insert('property_schema', {
      'uuid': numberSchemaId,
      'workspace_id': workspaceId,
      'name': 'Amount',
      'icon': 'hash',
      'type': 'number',
      'multi': 1,
      'scope_class_ids': jsonEncode([classId]),
      'options': jsonEncode([
        {'id': 'unused'},
      ]),
      'class_filter_uuids': jsonEncode([classId]),
      'date_precision': 'day',
      'date_qualified': 1,
      'number_pad': 3,
      'number_decimals': 2,
      'number_rounding': 'half-up',
      'display': 'inline',
      'hide_when_empty': 1,
      'default_value': jsonEncode(4.5),
      'validation_rules': jsonEncode({'min': 0}),
    });
    await db.insert('property_schema', {
      'uuid': assetSchemaId,
      'workspace_id': workspaceId,
      'name': 'Attachment',
      'type': 'asset',
      'multi': 0,
    });
    await db.insert('node_property', {
      'node_uuid': firstId,
      'property_schema_id': numberSchemaId,
    });
    await db.insert('property_value', {
      'id': elementId,
      'node_uuid': firstId,
      'property_schema_id': numberSchemaId,
      'value': jsonEncode(12.5),
      'idx': 2,
      'metadata': jsonEncode({'source': 'test'}),
    });
    await db.insert('property_value', {
      'id': '60000000-0000-4000-8000-000000000002',
      'node_uuid': firstId,
      'property_schema_id': assetSchemaId,
      'value': jsonEncode({'nodeId': assetNodeId}),
      'idx': 0,
    });
    await db.insert('collection_member', {
      'collection_id': collectionId,
      'object_id': firstId,
      'present': 1,
    });
    await db.insert('collection_member', {
      'collection_id': collectionId,
      'object_id': outsideId,
      'present': 1,
    });
    await cache.attachAsset('2026-12-21T12:00:00.000Z', {
      'objectId': firstId,
      'assetId': firstAssetId,
      'hash': 'a' * 64,
      'mimeType': 'image/png',
      'size': 12,
      'originalName': 'first.png',
    });
    await cache.attachAsset('2026-12-21T12:00:00.000Z', {
      'objectId': assetNodeId,
      'assetId': secondAssetId,
      'hash': 'b' * 64,
      'mimeType': 'application/pdf',
      'size': 34,
      'originalName': 'second.pdf',
    });
  }

  test(
    'projects the complete authored graph with dependencies and order',
    () async {
      await seedAuthoredGraph();
      final projection = await repository.authoredProjection(
        workspaceId,
        rootId,
      );
      expect(projection.nodes.map((node) => node.create['objectId']), [
        rootId,
        firstId,
        secondId,
      ]);
      expect(projection.nodes[2].create['afterId'], firstId);
      final first = projection.nodes[1];
      expect(first.create['classIds'], [classId]);
      expect(first.operations.map((operation) => operation.opType), [
        'object.update',
        'property.assign',
        'property.set',
        'property.set',
        'asset.attach',
      ]);
      final value = first.operations.singleWhere(
        (operation) =>
            operation.opType == 'property.set' &&
            operation.payload['propertySchemaId'] == numberSchemaId,
      );
      expect(value.payload, {
        'propertySchemaId': numberSchemaId,
        'elementId': elementId,
        'value': 12.5,
        'idx': 2,
        'metadata': {'source': 'test'},
      });
      expect(projection.classes.map((support) => support.create['classId']), [
        baseClassId,
        classId,
      ]);
      expect(projection.classes.first.create['parentlessRole'], 'block');
      expect(projection.classes.last.parentClassIds, [baseClassId]);
      expect(projection.classes.last.bindings.single, {
        'propertySchemaId': numberSchemaId,
        'active': true,
        'pinned': true,
        'showInNodeRows': true,
      });
      final schema = projection.propertySchemas.singleWhere(
        (schema) => schema['propertySchemaId'] == numberSchemaId,
      );
      expect(schema, {
        'propertySchemaId': numberSchemaId,
        'name': 'Amount',
        'type': 'number',
        'multi': true,
        'icon': 'hash',
        'scopeClassIds': [classId],
        'options': [
          {'id': 'unused'},
        ],
        'targetClassFilter': [classId],
        'datePrecision': 'day',
        'dateQualified': true,
        'numberPad': 3,
        'numberDecimals': 2,
        'numberRounding': 'half-up',
        'display': 'inline',
        'hideWhenEmpty': true,
        'defaultValue': 4.5,
        'validationRules': {'min': 0},
      });
      expect(projection.collections.single.memberIds, [firstId]);
      expect(projection.assets.keys, {firstAssetId, secondAssetId});
      expect(
        projection.nodes.first.operations
            .where((operation) => operation.opType == 'asset.attach')
            .single
            .payload['assetId'],
        secondAssetId,
      );
      expect(projection.propertyValueTypes, {
        numberSchemaId: 'scalar',
        assetSchemaId: 'asset',
      });
      expect(projection.sourceNodeIds, containsAll([outsideId, assetNodeId]));
      final restored = SharedSpaceAuthoredProjection.fromJson(
        jsonDecode(jsonEncode(projection.toJson())) as Map<String, dynamic>,
      );
      expect(restored.toJson(), projection.toJson());
    },
  );

  test(
    'rejects a missing root or asset instead of leaking a dangling copy',
    () async {
      expect(
        () => repository.authoredProjection(workspaceId, rootId),
        throwsStateError,
      );
      await seedAuthoredGraph();
      await cache.detachAsset(assetNodeId, secondAssetId);
      expect(
        () => repository.authoredProjection(workspaceId, rootId),
        throwsStateError,
      );
    },
  );

  test(
    'asset appliers and snapshot restore preserve attachment metadata',
    () async {
      final appliers = RelayAppliers(cache);
      await cache.upsert(node(rootId));
      final payload = {
        'objectId': rootId,
        'assetId': firstAssetId,
        'hash': 'a' * 64,
        'mimeType': 'image/png',
        'size': 12,
        'originalName': 'first.png',
      };
      expect(
        await appliers.apply(
          assetEnvelope(
            '80000000-0000-4000-8000-000000000001',
            'asset.attach',
            payload,
          ),
        ),
        isTrue,
      );
      final snapshot = await cache.buildV2SnapshotBytes(workspaceId);
      await cache.clear();
      await cache.restoreFromSnapshot(snapshot!, workspaceId);
      final projection = await repository.authoredProjection(
        workspaceId,
        rootId,
      );
      expect(
        projection.nodes.single.operations.map((operation) => operation.opType),
        ['object.update', 'asset.attach'],
      );
      expect(projection.assets.keys, {firstAssetId});
      final db = await database.database;
      expect(await db.query('node_asset'), hasLength(1));
      expect(
        await appliers.apply(
          assetEnvelope(
            '80000000-0000-4000-8000-000000000002',
            'asset.detach',
            {'objectId': rootId, 'assetId': firstAssetId},
          ),
        ),
        isTrue,
      );
      expect(await db.query('node_asset'), isEmpty);
    },
  );
}
