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

  Future<void> addClass(String id, String name, {bool active = true}) =>
      db.insert('class_cache', {
        'uuid': id,
        'name': name,
        'active': active ? 1 : 0,
      });

  Future<void> addExtends(String child, String parent) => db.insert(
    'class_extends',
    {'class_id': child, 'parent_class_id': parent},
  );

  test(
    'direct children nest recursively and every sibling level sorts by name',
    () async {
      for (final entry in [
        ('root', 'Root'),
        ('zeta', 'Zeta'),
        ('alpha', 'Alpha'),
        ('grandchild', 'Grandchild'),
        ('great', 'Great-grandchild'),
      ]) {
        await addClass(entry.$1, entry.$2);
      }
      await addExtends('zeta', 'root');
      await addExtends('alpha', 'root');
      await addExtends('grandchild', 'alpha');
      await addExtends('great', 'grandchild');

      final roots = await cache.getClassExtenders('root');
      expect(roots.map((row) => row.node.uuid), ['alpha', 'zeta']);
      expect(roots.first.children.single.node.uuid, 'grandchild');
      expect(roots.first.children.single.children.single.node.uuid, 'great');
      expect(roots.last.children, isEmpty);
      expect(
        roots.any((row) => row.node.uuid == 'grandchild'),
        isFalse,
        reason: 'a transitive descendant must not become a top-level row',
      );
    },
  );

  test(
    'diamond descendants repeat per direct parent and archived classes remain',
    () async {
      for (final id in ['root', 'left', 'right', 'leaf']) {
        await addClass(id, id, active: id != 'left');
      }
      await addExtends('left', 'root');
      await addExtends('right', 'root');
      await addExtends('leaf', 'left');
      await addExtends('leaf', 'right');

      final roots = await cache.getClassExtenders('root');
      expect(roots.map((row) => row.node.uuid), ['left', 'right']);
        expect(roots.map((row) => row.children.single.node.uuid), [
        'leaf',
        'leaf',
      ]);
    },
  );

  test(
    'path-local cycle protection terminates without dropping the direct child',
    () async {
      await addClass('root', 'Root');
      await addClass('child', 'Child');
      await addExtends('child', 'root');
      await addExtends('root', 'child');

      final roots = await cache.getClassExtenders('root');
      expect(roots.single.node.uuid, 'child');
      expect(roots.single.children, isEmpty);
    },
  );
}
