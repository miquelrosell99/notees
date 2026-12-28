import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/page_content.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/features/peek/services/peek_stack_controller.dart';
import 'package:shared_preferences/shared_preferences.dart';

class ScriptedCache extends NodeCacheRepository {
  ScriptedCache(Map<String, Node> nodes)
    : nodes = Map.of(nodes),
      super(AppDatabase.inMemory());

  final Map<String, Node> nodes;
  final Map<String, String> aliasTargets = {};
  Future<void> Function(List<String> ids)? beforeGetByUuids;
  Future<void> Function()? beforeResolveAlias;

  @override
  Future<List<Node>> getByUuids(List<String> uuids) async {
    if (beforeGetByUuids != null) await beforeGetByUuids!(uuids);
    return [
      for (final id in uuids)
        if (nodes[id] != null) nodes[id]!,
    ];
  }

  @override
  Future<String> resolveAlias(String nodeId) async {
    if (beforeResolveAlias != null) await beforeResolveAlias!();
    var current = nodeId;
    final seen = <String>{};
    while (aliasTargets[current] != null && seen.add(current)) {
      current = aliasTargets[current]!;
    }
    return current;
  }

  @override
  Future<PageContent> getPageContent(String uuid) async {
    final node = nodes[uuid];
    if (node == null) throw StateError('missing $uuid');
    return PageContent(node: node, linkedReferences: const []);
  }
}

Node makeNode(
  String id,
  String title, {
  String? parentUuid,
  String? icon,
  bool isPage = true,
  bool isDeleted = false,
  bool isArchived = false,
  List<Node> children = const [],
}) {
  return Node(
    id: 0,
    uuid: id,
    name: jsonEncode([
      {'type': 'text', 'text': title},
    ]),
    displayName: title,
    icon: icon,
    parentUuid: parentUuid,
    isPage: isPage,
    isDeleted: isDeleted,
    isArchived: isArchived,
    children: children,
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const ws1 = 'workspace-1';
  const ws2 = 'workspace-2';
  const idsKey1 = '${PeekStackController.keyPrefix}$ws1.ids';
  const idsKey2 = '${PeekStackController.keyPrefix}$ws2.ids';

  late StreamController<void> bus;
  late SharedPreferences prefs;

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    prefs = await SharedPreferences.getInstance();
    bus = StreamController<void>.broadcast();
  });

  tearDown(() async {
    await bus.close();
  });

  PeekStackController buildController(ScriptedCache cache) {
    final c = PeekStackController(
      prefs: prefs,
      cacheProvider: () => cache,
      dateFormatProvider: () => 'YYYY/MM/DD',
      storeChanges: bus.stream,
      refreshDebounce: Duration.zero,
    )..setWorkspace(ws1);
    addTearDown(c.dispose);
    return c;
  }

  test(
    'per-workspace persistence restores deduped ids and removes legacy keys',
    () async {
      await prefs.setStringList(idsKey1, ['b', 'a', 'b', '']);
      await prefs.setBool('${PeekStackController.keyPrefix}$ws1.open', true);
      await prefs.setString('notees.open-nodes.v1.$ws1', '[{"uuid":"legacy"}]');
      await prefs.setBool('notees.open-nodes.v1.expanded.$ws1', true);

      final cache = ScriptedCache({
        'a': makeNode('a', 'A'),
        'b': makeNode('b', 'B'),
      });
      final c = buildController(cache);
      await Future<void>.delayed(Duration.zero);
      expect(c.state.nodeIds, ['b', 'a']);
      expect(c.state.isOpen, isTrue);
      expect(prefs.containsKey('notees.open-nodes.v1.$ws1'), isFalse);
      expect(prefs.containsKey('notees.open-nodes.v1.expanded.$ws1'), isFalse);

      c.close('b');
      await c.pendingWrites;
      expect(prefs.getStringList(idsKey1), ['a']);
      expect(prefs.getStringList(idsKey2), isNull);

      c.setWorkspace(ws2);
      expect(c.state.nodeIds, isEmpty);
      expect(c.state.isOpen, isFalse);
    },
  );

  test(
    'peek resolves alias terminal before adding and deduplicating',
    () async {
      final cache = ScriptedCache({
        'terminal': makeNode('terminal', 'Main page'),
        'alias': makeNode('alias', 'Alias page'),
      })..aliasTargets['alias'] = 'terminal';
      final c = buildController(cache);

      await c.peek('alias');
      expect(c.state.nodeIds, ['terminal']);
      expect(c.cards.map((m) => m.uuid), ['terminal']);
      expect(c.cards.single.title, 'Main page');

      await c.peek('terminal');
      expect(c.state.nodeIds, ['terminal']);
    },
  );

  test(
    'store changes refresh titles and prune deleted or archived nodes, never absent ones',
    () async {
      final cache = ScriptedCache({
        'a': makeNode('a', 'Original'),
        'b': makeNode('b', 'Trashed'),
        'arch': makeNode('arch', 'Archived'),
      });
      final c = buildController(cache);

      await c.peek('a');
      await c.peek('b');
      await c.peek('arch');
      await c.peek('not-synced-yet');
      expect(
        c.state.nodeIds,
        containsAll(['a', 'b', 'arch', 'not-synced-yet']),
      );

      cache.nodes['a'] = makeNode('a', 'Renamed', icon: 'book');
      bus.add(null);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(c.cards.map((m) => m.title), contains('Renamed'));

      cache.nodes['b'] = makeNode('b', 'Trashed', isDeleted: true);
      cache.nodes['arch'] = makeNode('arch', 'Archived', isArchived: true);
      bus.add(null);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await c.pendingWrites;

      expect(c.cards.map((m) => m.uuid), isNot(contains('b')));
      expect(c.cards.map((m) => m.uuid), isNot(contains('arch')));
      expect(c.state.nodeIds, isNot(contains('b')));
      expect(c.state.nodeIds, isNot(contains('arch')));
      expect(c.state.nodeIds, containsAll(['a', 'not-synced-yet']));
      expect(prefs.getStringList(idsKey1), contains('not-synced-yet'));
    },
  );

  test(
    'a stale in-flight read from a previous workspace cannot overwrite or prune the new scope',
    () async {
      final gate = Completer<void>();
      final cache = ScriptedCache({
        'old-node': makeNode('old-node', 'Old workspace node'),
        'new-node': makeNode('new-node', 'New workspace node'),
      });
      var calls = 0;
      cache.beforeGetByUuids = (_) async {
        calls++;
        if (calls == 1) await gate.future;
      };
      await prefs.setStringList(idsKey1, ['old-node']);
      await prefs.setStringList(idsKey2, ['new-node']);

      final c = buildController(cache);
      await Future<void>.delayed(Duration.zero);
      expect(calls, 1);

      c.setWorkspace(ws2);
      await Future<void>.delayed(Duration.zero);
      gate.complete();
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(c.workspaceId, ws2);
      expect(c.state.nodeIds, ['new-node']);
      expect(c.cards.map((m) => m.uuid), ['new-node']);
      expect(prefs.getStringList(idsKey1), ['old-node']);
      expect(prefs.getStringList(idsKey2), ['new-node']);
    },
  );

  test(
    'close all during an unresolved alias peek wins over the late completion',
    () async {
      final gate = Completer<void>();
      final cache = ScriptedCache({'terminal': makeNode('terminal', 'T')})
        ..beforeResolveAlias = () => gate.future;
      final c = buildController(cache);

      final peekFuture = c.peek('alias');
      c.closeAll();
      gate.complete();
      await peekFuture;

      expect(c.state.nodeIds, isEmpty);
      expect(c.state.isOpen, isFalse);
    },
  );
}
