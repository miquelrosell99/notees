import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late NodeCacheRepository cache;
  late Database db;

  setUp(() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    cache = NodeCacheRepository(database);
    db = await database.database;
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  Future<void> addClass(String uuid, String name) =>
      db.insert('class_cache', {'uuid': uuid, 'name': name});

  Future<void> addSchema(
    String uuid,
    String name, {
    bool system = false,
    bool active = true,
    List<String>? scopeClassIds,
  }) => db.insert('property_schema', {
    'uuid': uuid,
    'workspace_id': 'workspace',
    'name': name,
    'type': 'text',
    'is_system': system ? 1 : 0,
    'active': active ? 1 : 0,
    'scope_class_ids': scopeClassIds == null ? null : jsonEncode(scopeClassIds),
  });

  Future<void> addBinding(
    String classId,
    String schemaId, {
    bool active = true,
    bool pinned = false,
    bool showInNodeRows = false,
  }) => db.insert('class_property', {
    'class_id': classId,
    'property_schema_id': schemaId,
    'active': active ? 1 : 0,
    'pinned': pinned ? 1 : 0,
    'show_in_node_rows': showInNodeRows ? 1 : 0,
  });

  Future<void> addExtends(String classId, String parentId) async {
    await db.insert('class_extends', {
      'class_id': classId,
      'parent_class_id': parentId,
    });
    await db.insert('class_hierarchy', {
      'class_id': classId,
      'ancestor_id': parentId,
    });
  }

  test(
    'nearest ancestors own inherited rows and both groups use pin tiers',
    () async {
      for (final entry in [
        ('child', 'Child'),
        ('parent', 'Parent'),
        ('grandparent', 'Grandparent'),
      ]) {
        await addClass(entry.$1, entry.$2);
      }
      await addExtends('child', 'parent');
      await addExtends('parent', 'grandparent');
      await db.insert('class_hierarchy', {
        'class_id': 'child',
        'ancestor_id': 'grandparent',
      });

      for (final name in ['zulu', 'Alpha', 'Beta', 'Middle', 'Zed']) {
        await addSchema(name, name);
      }
      await addBinding('child', 'zulu');
      await addBinding('child', 'Alpha');
      await addBinding('child', 'Middle', pinned: true);
      await addBinding('parent', 'Beta');
      await addBinding('parent', 'Zed', pinned: true);
      await addBinding(
        'parent',
        'zulu',
        active: false,
        pinned: true,
        showInNodeRows: true,
      );
      await addBinding('grandparent', 'zulu');

      final result = await cache.getClassBindingDefinitions('child');
      expect(result.direct.map((row) => row.propertyName), [
        'Middle',
        'Alpha',
        'zulu',
      ]);
      expect(result.inherited.map((row) => row.propertyName), ['Zed', 'Beta']);
      final inherited = result.inherited.singleWhere(
        (row) => row.propertyName == 'Beta',
      );
      expect(inherited.classNodeUuid, 'child');
      expect(inherited.classNodeName, 'Child');
      expect(inherited.inheritedFromClassUuid, 'parent');
      expect(inherited.inheritedFromClassName, 'Parent');

      final withoutDirectOverride = await cache.getClassBindingDefinitions(
        'parent',
      );
      expect(
        withoutDirectOverride.inherited.map((row) => row.propertyUuid),
        isEmpty,
      );
    },
  );

  test(
    'direct reads expose every binding flag and the system marker',
    () async {
      await addClass('class', 'Class');
      await addSchema('schema', 'Schema', system: true);
      await addBinding(
        'class',
        'schema',
        active: false,
        pinned: true,
        showInNodeRows: true,
      );

      final row = (await cache.getClassBindings('class')).single;
      expect(row.isSystem, isTrue);
      expect(row.active, isFalse);
      expect(row.pinned, isTrue);
      expect(row.showInNodeRows, isTrue);
    },
  );

  test(
    'nearest duplicate attribution survives multiple inheritance levels',
    () async {
      for (final id in ['child', 'parent', 'grandparent']) {
        await addClass(id, id);
        await addBinding(id, 'shared');
      }
      await addSchema('shared', 'Shared');
      await addExtends('child', 'parent');
      await addExtends('parent', 'grandparent');

      final result = await cache.getClassBindingDefinitions('child');
      expect(result.direct.single.propertyUuid, 'shared');
      expect(result.inherited, isEmpty);

      await db.delete(
        'class_property',
        where: 'class_id = ? AND property_schema_id = ?',
        whereArgs: ['child', 'shared'],
      );
      final inherited = (await cache.getClassBindingDefinitions(
        'child',
      )).inherited.single;
      expect(inherited.classNodeUuid, 'child');
      expect(inherited.inheritedFromClassUuid, 'parent');
      expect(inherited.inheritedFromClassName, 'parent');
    },
  );

  test(
    'bindable candidates honor extends-aware scope and exclude only direct rows',
    () async {
      for (final id in ['child', 'parent', 'other']) {
        await addClass(id, id);
      }
      await addExtends('child', 'parent');
      await addSchema('global', 'Global');
      await addSchema('child-scope', 'Child scope', scopeClassIds: ['child']);
      await addSchema(
        'parent-scope',
        'Parent scope',
        scopeClassIds: ['parent'],
      );
      await addSchema('other-scope', 'Other scope', scopeClassIds: ['other']);
      await addSchema('inactive', 'Inactive', active: false);
      await addSchema('direct', 'Direct');
      await addSchema('inherited', 'Inherited');
      await addBinding('child', 'direct');
      await addBinding('parent', 'inherited');

      final candidates = await cache.getBindableProperties('child');
      expect(candidates.map((property) => property.uuid), [
        'child-scope',
        'global',
        'inherited',
        'parent-scope',
      ]);
    },
  );
}
