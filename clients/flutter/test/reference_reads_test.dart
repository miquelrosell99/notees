import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/core/utils/uuid7.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

final _ids = <String, String>{};
String id(String name) => _ids.putIfAbsent(name, Uuid7.generate);
String nameOf(String uuid) =>
    _ids.entries.singleWhere((entry) => entry.value == uuid).key;

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late Database ffiDb;
  late AppDatabase database;
  late NodeCacheRepository repo;

  setUp(() async {
    AppDatabase.reset();
    ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    repo = NodeCacheRepository(database);
  });

  tearDown(() async {
    await ffiDb.close();
    AppDatabase.reset();
  });

  Node node(
    String nodeId,
    String title, {
    String? parent,
    bool embedded = false,
    bool page = true,
    bool deleted = false,
    String? aliasTarget,
    Map<String, dynamic> properties = const {},
    List<Map<String, dynamic>> content = const [],
  }) => Node(
    id: nodeId.hashCode,
    uuid: id(nodeId),
    name: jsonEncode(
      content.isEmpty
          ? [
              {'type': 'text', 'text': title},
            ]
          : content,
    ),
    displayName: title,
    parentUuid: parent == null ? null : id(parent),
    isPage: page,
    isEmbedded: embedded,
    isDeleted: deleted,
    aliasedNodeId: aliasTarget == null ? null : id(aliasTarget),
    properties: properties,
  );

  Future<void> insert(Node value) async {
    await repo.upsert(value);
    await repo.rebuildEdges(value.uuid);
    await repo.reindexAll();
  }

  test(
    'linked references include direct and outward containment rows',
    () async {
      await insert(node('owner', 'Owner'));
      await insert(
        node('target', 'Target', parent: 'owner', embedded: true, page: false),
      );
      await insert(node('external', 'External'));
      await insert(
        node(
          'direct-source',
          'Direct source',
          content: [
            {'type': 'mention', 'targetNodeId': id('target')},
          ],
        ),
      );
      await insert(
        node(
          'inside-target',
          'Inside target',
          parent: 'target',
          embedded: true,
          page: false,
          content: [
            {'type': 'mention', 'targetNodeId': id('external')},
          ],
        ),
      );
      await insert(
        node(
          'trashed-source',
          'Trashed source',
          deleted: true,
          content: [
            {'type': 'mention', 'targetNodeId': id('target')},
          ],
        ),
      );

      final result = await repo.getLinkedReferences(id('target'));
      expect(result.references.map((row) => nameOf(row.sourceNode.uuid)), [
        'direct-source',
        'inside-target',
      ]);
      expect(result.references.map((row) => row.linkType), [
        'direct',
        'containment',
      ]);
      expect(result.references.last.sourcePage?.uuid, id('owner'));
      expect(result.totalCount, 2);
      expect(await repo.getBacklinkCount(id('target')), 1);
    },
  );

  test('linked references resolve live page alias chains', () async {
    await insert(node('main', 'Main'));
    await insert(node('alias-b', 'Alias B', aliasTarget: 'main'));
    await insert(node('alias-a', 'Alias A', aliasTarget: 'alias-b'));
    await insert(
      node(
        'source',
        'Source',
        content: [
          {'type': 'mention', 'targetNodeId': id('alias-a')},
        ],
      ),
    );

    final mainRows = await repo.getLinkedReferences(id('main'));
    expect(mainRows.references.single.linkType, 'alias');
    expect(nameOf(mainRows.references.single.sourceNode.uuid), 'source');
    expect(
      (await repo.getLinkedReferences(
        id('alias-a'),
      )).references.single.linkType,
      'direct',
    );
  });

  test(
    'unlinked references search names and aliases minus linked sources',
    () async {
      const aliasProperty = '00000000-0000-0000-0000-000000000028';
      await insert(
        node(
          'main',
          'Project Atlas',
          properties: const {aliasProperty: 'Old Atlas'},
        ),
      );
      final db = await database.database;
      await db.insert('property_value', {
        'id': Uuid7.generate(),
        'node_uuid': id('main'),
        'property_schema_id': aliasProperty,
        'value': jsonEncode('Old Atlas'),
        'idx': 0,
      });
      await insert(node('alias', 'Atlas codename', aliasTarget: 'main'));
      await insert(node('plain', 'Project Atlas planning'));
      await insert(node('alias-name', 'Atlas codename notes'));
      await insert(node('alias-value', 'Old Atlas notes'));
      await insert(
        node(
          'linked',
          'Linked Project Atlas',
          content: [
            {'type': 'mention', 'targetNodeId': id('main')},
          ],
        ),
      );
      await insert(
        node(
          'alias-linked',
          'Atlas codename linked',
          content: [
            {'type': 'mention', 'targetNodeId': id('alias')},
          ],
        ),
      );
      await repo.reindexAll();

      final result = await repo.getUnlinkedReferences(id('main'));
      expect(result.map((row) => nameOf(row.sourceNode.uuid)).toSet(), {
        'plain',
        'alias',
        'alias-name',
        'alias-value',
      });
      expect(result.every((row) => row.linkType == 'direct'), isTrue);
      expect(await repo.getUnlinkedReferenceCount(id('main')), 4);
      expect(await repo.getUnlinkedReferences(id('plain')), isEmpty);
    },
  );
}
