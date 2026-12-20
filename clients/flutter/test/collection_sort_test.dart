import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/secure/secure_storage.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/data/repositories/server_repository.dart';
import 'package:notees/domain/services/collection_sort.dart';
import 'package:notees/features/auth/providers/auth_provider.dart';
import 'package:notees/shared/views/node_collection.dart';
import 'package:notees/shared/views/node_list_view.dart';
import 'package:notees/shared/views/node_view_mode.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

Node node(
  String id,
  String title, {
  String? parentId,
  String? pageId,
  String? created,
  String? edited,
  Map<String, dynamic> properties = const {},
}) => Node(
  id: id.hashCode,
  uuid: id,
  name: '[{"type":"text","text":"$title"}]',
  displayName: title,
  parentUuid: parentId,
  pageUuid: pageId,
  createDate: created,
  writeDate: edited,
  properties: properties,
);

SelectionOption option(int index, String id, String label) =>
    SelectionOption(id: index, uuid: id, name: label, sequence: index);

Property schema(
  String id,
  String name,
  String type, {
  List<SelectionOption> options = const [],
}) => Property(
  id: id.hashCode,
  uuid: id,
  name: name,
  type: type,
  options: options,
);

void main() {
  test(
    'name sorting folds case, collates numbers, and keeps equal rows stable',
    () {
      final first = node('first', 'a');
      final second = node('second', 'A2');
      final third = node('third', 'A10');
      final fourth = node('fourth', 'B');
      final duplicate = node('duplicate', 'a');
      final sorted = sortCollectionNodes(
        [fourth, third, second, first, duplicate],
        const [
          CollectionSortSpec(
            field: (kind: CollectionSortFieldKind.name, schemaId: null),
          ),
        ],
      );
      expect(sorted.map((row) => row.uuid), [
        'first',
        'duplicate',
        'second',
        'third',
        'fourth',
      ]);
    },
  );

  test('multi-level priority and empty values follow the web comparator', () {
    final lowZ = node('low-z', 'Zulu', properties: {'rank': 1});
    final highA = node('high-a', 'Alpha', properties: {'rank': 2});
    final highB = node('high-b', 'Beta', properties: {'rank': 2});
    final missing = node('missing', 'A first but empty');
    final schemas = {'rank': schema('rank', 'Rank', 'number')};
    const rank = CollectionSortSpec(
      field: (kind: CollectionSortFieldKind.property, schemaId: 'rank'),
    );
    const name = CollectionSortSpec(
      field: (kind: CollectionSortFieldKind.name, schemaId: null),
    );
    expect(
      sortCollectionNodes(
        [missing, highB, lowZ, highA],
        [rank, name],
        propertySchemas: schemas,
      ).map((row) => row.uuid),
      ['low-z', 'high-a', 'high-b', 'missing'],
    );
    expect(
      sortCollectionNodes(
        [missing, highB, lowZ, highA],
        [name, rank],
        propertySchemas: schemas,
      ).map((row) => row.uuid),
      ['missing', 'high-a', 'high-b', 'low-z'],
    );
    const descending = CollectionSortSpec(
      field: (kind: CollectionSortFieldKind.name, schemaId: null),
      direction: CollectionSortDirection.desc,
    );
    expect(
      sortCollectionNodes(
        [missing, highB, highA],
        [descending],
      ).map((row) => row.uuid),
      ['high-b', 'high-a', 'missing'],
    );
  });

  test(
    'selects use option order and other property types keep their semantics',
    () {
      final schemas = {
        'status': schema(
          'status',
          'Status',
          'select',
          options: [option(0, 'low', 'Low'), option(1, 'high', 'High')],
        ),
        'done': schema('done', 'Done', 'boolean'),
        'due': schema('due', 'Due', 'datetime'),
        'owner': schema('owner', 'Owner', 'object'),
        'score': schema('score', 'Score', 'number'),
      };
      final owner = node('owner-id', 'Zed owner');
      final earlyOwner = node('owner-early', 'Ada owner');
      final rows = [
        node(
          'later',
          'Later',
          properties: {
            'status': 'high',
            'done': true,
            'due': '20261221',
            'owner': {'nodeId': 'owner-id'},
            'score': 10,
          },
        ),
        node(
          'earlier',
          'Earlier',
          properties: {
            'status': 'low',
            'done': false,
            'due': '2026-12-20T12:00:00Z',
            'owner': {'nodeId': 'owner-early'},
            'score': 2,
          },
        ),
      ];
      for (final entry in schemas.entries) {
        final sorted = sortCollectionNodes(
          rows,
          [
            CollectionSortSpec(
              field: (
                kind: CollectionSortFieldKind.property,
                schemaId: entry.key,
              ),
            ),
          ],
          propertySchemas: schemas,
          nodeIndex: {'owner-id': owner, 'owner-early': earlyOwner},
        );
        expect(sorted.first.uuid, 'earlier', reason: entry.value.type);
      }
      final descending = sortCollectionNodes(rows, [
        const CollectionSortSpec(
          field: (kind: CollectionSortFieldKind.property, schemaId: 'score'),
          direction: CollectionSortDirection.desc,
        ),
      ], propertySchemas: schemas);
      expect(descending.first.uuid, 'later');
    },
  );

  test('available fields exclude text and un-carried schemas', () {
    final schemas = {
      'status': schema('status', 'Status', 'select'),
      'body': schema('body', 'Body', 'text'),
      'score': schema('score', 'Score', 'number'),
    };
    final fields = availableCollectionSortFields([
      node('one', 'One', properties: {'status': 'low'}),
    ], schemas);
    expect(fields, hasLength(structuralSortFields.length + 1));
    expect(fields.last.kind, CollectionSortFieldKind.property);
    expect(fields.last.schemaId, 'status');
    expect(collectionSortFieldLabel(fields.last, schemas), 'Status');
  });

  testWidgets(
    'sort sheet changes rendered order and supports full level editing',
    (tester) async {
      final nodes = [node('beta', 'beta'), node('alpha', 'Alpha')];
      SharedPreferences.setMockInitialValues({});
      final prefs = await SharedPreferences.getInstance();
      await tester.pumpWidget(
        ChangeNotifierProvider<AuthProvider>(
          create: (_) => AuthProvider(
            serverRepository: ServerRepository(prefs: prefs),
            secureStorage: const SecureStorage(),
            prefs: prefs,
          ),
          child: MaterialApp(
            home: Scaffold(
              body: NodeCollection(
                mode: NodeViewMode.list,
                nodes: nodes,
                onNodeTap: (_) {},
              ),
            ),
          ),
        ),
      );
      expect(
        tester.getTopLeft(find.text('beta')).dy,
        lessThan(tester.getTopLeft(find.text('Alpha')).dy),
      );
      await tester.tap(find.byKey(const ValueKey('collection-sort')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('sort-add-Name')));
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('sort-add-Created')));
      await tester.pump();
      expect(find.text('1. Name'), findsOneWidget);
      expect(find.text('2. Created'), findsOneWidget);
      await tester.tap(find.byTooltip('Move Name down'));
      await tester.pump();
      expect(find.text('1. Created'), findsOneWidget);
      expect(find.text('2. Name'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('sort-direction-Name')));
      await tester.pump();
      await tester.enterText(find.byKey(const ValueKey('sort-search')), 'zzz');
      await tester.pump();
      expect(find.text('No matching fields.'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('sort-reset')));
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('sort-done')));
      await tester.pumpAndSettle();
      expect(
        tester.getTopLeft(find.text('beta')).dy,
        lessThan(tester.getTopLeft(find.text('Alpha')).dy),
      );

      await tester.tap(find.byKey(const ValueKey('collection-sort')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('sort-add-Name')));
      await tester.pump();
      expect(find.text('1. Name'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('sort-done')));
      await tester.pumpAndSettle();
      expect(find.text('Sort · 1'), findsOneWidget);
      expect(
        tester.widget<NodeListView>(find.byType(NodeListView)).nodes.map(
          (row) => row.uuid,
        ),
        ['alpha', 'beta'],
      );
      expect(
        tester.getTopLeft(find.text('Alpha')).dy,
        lessThan(tester.getTopLeft(find.text('beta')).dy),
      );
    },
  );

  testWidgets('kanban keeps its own order and has no collection sort button', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: NodeCollection(
            mode: NodeViewMode.kanban,
            nodes: [node('one', 'One')],
            onNodeTap: (_) {},
          ),
        ),
      ),
    );
    expect(find.byKey(const ValueKey('collection-sort')), findsNothing);
  });
}
