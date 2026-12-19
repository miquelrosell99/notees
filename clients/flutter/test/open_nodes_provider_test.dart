import 'package:flutter_test/flutter_test.dart';
import 'package:notees/features/home/providers/open_nodes_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late SharedPreferences prefs;
  late OpenNodesProvider provider;

  OpenNodeEntry entry(String id) =>
      OpenNodeEntry(uuid: id, title: 'Page $id', icon: 'book');

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    prefs = await SharedPreferences.getInstance();
    provider = OpenNodesProvider(prefs);
  });

  test('reopen deduplicates and restores the per-workspace recency order', () {
    provider.recordOpen(entry('a'), workspaceId: 'w1');
    provider.recordOpen(entry('b'), workspaceId: 'w1');
    provider.recordOpen(entry('a'), workspaceId: 'w1');

    expect(provider.entries.map((e) => e.uuid), ['a', 'b']);
    expect(provider.activeUuid, 'a');

    final restored = OpenNodesProvider(prefs)..setScope('w1');
    expect(restored.entries.map((e) => e.uuid), ['a', 'b']);
    restored.setScope('w2');
    expect(restored.entries, isEmpty);
  });

  test('close operations preserve the intended stack and active node', () {
    for (final id in ['a', 'b', 'c']) {
      provider.recordOpen(entry(id), workspaceId: 'w1');
    }
    provider.closeOthers('b');
    expect(provider.entries.map((e) => e.uuid), ['b']);
    expect(provider.activeUuid, 'b');

    provider.recordOpen(entry('c'), workspaceId: 'w1');
    provider.close('c');
    expect(provider.activeUuid, isNull);
    expect(provider.entries.map((e) => e.uuid), ['b']);

    provider.closeAll();
    expect(provider.entries, isEmpty);
  });

  test('stale ids are pruned and expansion persists per workspace', () async {
    provider.recordOpen(entry('a'), workspaceId: 'w1');
    provider.recordOpen(entry('b'), workspaceId: 'w1');
    await provider.pruneMissing(() async => {'a'});
    expect(provider.entries.map((e) => e.uuid), ['a']);
    expect(provider.activeUuid, isNull);

    provider.toggleExpanded();
    expect(provider.expanded, isFalse);
    final restored = OpenNodesProvider(prefs)..setScope('w1');
    expect(restored.expanded, isFalse);
  });

  test('the stack is bounded to twenty unique nodes', () {
    for (var i = 0; i < 24; i++) {
      provider.recordOpen(entry('$i'), workspaceId: 'w1');
    }
    expect(provider.entries, hasLength(20));
    expect(provider.entries.first.uuid, '23');
    expect(provider.entries.last.uuid, '4');
  });
}
