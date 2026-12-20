import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/secure/secure_storage.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/data/repositories/server_repository.dart';
import 'package:notees/domain/services/collection_group.dart';
import 'package:notees/features/auth/providers/auth_provider.dart';
import 'package:notees/shared/views/node_card_view.dart';
import 'package:notees/shared/views/node_collection.dart';
import 'package:notees/shared/views/node_table_view.dart';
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
  List<String> classes = const [],
  List<String> tags = const [],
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
  classesUuid: classes,
  tagsUuid: tags,
  properties: properties,
);

SelectionOption option(int index, String id, String label) =>
    SelectionOption(id: index, uuid: id, name: label, sequence: index);

Property schema(
  String id,
  String name,
  String type, {
  bool multi = false,
  List<SelectionOption> options = const [],
}) => Property(
  id: id.hashCode,
  uuid: id,
  name: name,
  type: type,
  multi: multi,
  options: options,
);

void main() {
  test('select groups follow option order and multi membership', () {
    final status = schema(
      'status',
      'Status',
      'multi_select',
      multi: true,
      options: [
        option(0, 'low', 'Low'),
        option(1, 'high', 'High'),
        option(2, 'unused', 'Unused'),
      ],
    );
    final rows = [
      node(
        'a',
        'A',
        properties: {
          'status': ['low'],
        },
      ),
      node(
        'b',
        'B',
        properties: {
          'status': ['high'],
        },
      ),
      node(
        'c',
        'C',
        properties: {
          'status': ['low', 'high'],
        },
      ),
      node('d', 'D'),
    ];
    final groups = groupCollectionNodes(
      rows,
      (kind: CollectionGroupKind.property, schemaId: 'status', zoom: null),
      propertySchemas: {'status': status},
    );
    expect(groups.map((group) => group.label), ['Low', 'High', 'No Status']);
    expect(groups[0].items.map((node) => node.uuid), ['a', 'c']);
    expect(groups[1].items.map((node) => node.uuid), ['b', 'c']);
    expect(groups.fold<int>(0, (sum, group) => sum + group.items.length), 5);
    final kept = groupCollectionNodes(
      rows,
      (kind: CollectionGroupKind.property, schemaId: 'status', zoom: null),
      propertySchemas: {'status': status},
      keepEmpty: true,
    );
    expect(kept.map((group) => group.label), contains('Unused'));
  });

  test(
    'boolean and numeric groups sort semantically with no value trailing',
    () {
      final done = schema('done', 'Done', 'boolean');
      final score = schema('score', 'Score', 'number');
      final rows = [
        node('ten', 'Ten', properties: {'done': true, 'score': 10}),
        node('two', 'Two', properties: {'done': false, 'score': 2}),
        node('none', 'None'),
      ];
      final schemas = {'done': done, 'score': score};
      expect(
        groupCollectionNodes(rows, (
          kind: CollectionGroupKind.property,
          schemaId: 'done',
          zoom: null,
        ), propertySchemas: schemas).map((group) => group.label),
        ['True', 'False', 'No Done'],
      );
      expect(
        groupCollectionNodes(rows, (
          kind: CollectionGroupKind.property,
          schemaId: 'score',
          zoom: null,
        ), propertySchemas: schemas).map((group) => group.label),
        ['2', '10', 'No Score'],
      );
    },
  );

  test('created and property dates bucket at every zoom', () {
    final rows = [
      node(
        'old',
        'Old',
        created: '2025-12-31T12:00:00Z',
        properties: {'due': '20251231'},
      ),
      node(
        'new',
        'New',
        created: '2026-01-01T12:00:00Z',
        properties: {'due': '20260101'},
      ),
    ];
    final schemas = {'due': schema('due', 'Due', 'datetime')};
    final years = groupCollectionNodes(rows, (
      kind: CollectionGroupKind.created,
      schemaId: null,
      zoom: CollectionDateZoom.year,
    ));
    expect(years.map((group) => group.label), ['2025', '2026']);
    final weeks = groupCollectionNodes(rows, (
      kind: CollectionGroupKind.property,
      schemaId: 'due',
      zoom: CollectionDateZoom.week,
    ), propertySchemas: schemas);
    expect(weeks.map((group) => group.label), ['Week 1, 2026']);
    expect(weeks.single.items, hasLength(2));
    final days = groupCollectionNodes(rows, (
      kind: CollectionGroupKind.property,
      schemaId: 'due',
      zoom: CollectionDateZoom.day,
    ), propertySchemas: schemas);
    expect(days.map((group) => group.label), ['2025-12-31', '2026-01-01']);
  });

  test('structural groups resolve titles and support tag/class membership', () {
    final parent = node('parent', 'Parent page');
    final tag = node('tag', 'Tag name');
    final rows = [
      node(
        'a',
        'A',
        parentId: 'parent',
        pageId: 'parent',
        classes: ['tag'],
        tags: ['tag'],
      ),
      node('b', 'B', classes: ['tag']),
      node('c', 'C'),
    ];
    final index = {'parent': parent, 'tag': tag};
    final parents = groupCollectionNodes(rows, (
      kind: CollectionGroupKind.parent,
      schemaId: null,
      zoom: null,
    ), nodeIndex: index);
    expect(parents.map((group) => group.label), ['Parent page', 'No parent']);
    final classes = groupCollectionNodes(rows, (
      kind: CollectionGroupKind.class_,
      schemaId: null,
      zoom: null,
    ), nodeIndex: index);
    expect(classes.first.label, 'Tag name');
    expect(classes.first.items.map((node) => node.uuid), ['a', 'b']);
    final tags = groupCollectionNodes(rows, (
      kind: CollectionGroupKind.tag,
      schemaId: null,
      zoom: null,
    ), nodeIndex: index);
    expect(tags.first.items.single.uuid, 'a');
  });

  test(
    'available group fields exclude text and date axes expose zoom labels',
    () {
      final schemas = {
        'due': schema('due', 'Due', 'datetime'),
        'body': schema('body', 'Body', 'text'),
      };
      final fields = availableCollectionGroupFields([
        node('one', 'One', properties: {'due': '20260101'}),
      ], schemas);
      expect(fields.last.schemaId, 'due');
      expect(collectionGroupIsDateAxis(fields.last, schemas), isTrue);
      expect(collectionGroupFieldLabel(fields.last, schemas), 'Due');
      expect(collectionDateZoomLabel(CollectionDateZoom.week), 'Week');
    },
  );

  Future<void> pumpCollection(
    WidgetTester tester,
    NodeViewMode mode,
    List<Node> nodes,
  ) async {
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
            body: NodeCollection(mode: mode, nodes: nodes, onNodeTap: (_) {}),
          ),
        ),
      ),
    );
  }

  testWidgets('group sheet applies date zoom and collapses grouped list rows', (
    tester,
  ) async {
    final rows = [
      node('old', 'Old', created: '2025-01-01T12:00:00Z'),
      node('new', 'New', created: '2026-01-01T12:00:00Z'),
    ];
    await pumpCollection(tester, NodeViewMode.list, rows);
    await tester.tap(find.byKey(const ValueKey('collection-group')));
    await tester.pumpAndSettle();
    await tester.scrollUntilVisible(
      find.byKey(const ValueKey('group-add-Created')),
      100,
      scrollable: find
          .descendant(
            of: find.byType(BottomSheet),
            matching: find.byType(Scrollable),
          )
          .last,
    );
    await tester.tap(find.byKey(const ValueKey('group-add-Created')));
    await tester.pump();
    await tester.tap(find.byTooltip('Choose the Created grouping zoom'));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('group-zoom-Year')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('group-done')));
    await tester.pumpAndSettle();
    expect(find.text('2025'), findsOneWidget);
    expect(find.text('2026'), findsOneWidget);
    expect(find.text('Created · Year'), findsOneWidget);
    await tester.tap(find.text('2025'));
    await tester.pump();
    expect(find.text('Old'), findsNothing);
    expect(find.text('New'), findsOneWidget);
  });

  testWidgets('grouped card and table bodies shrink without unbounded layout', (
    tester,
  ) async {
    final rows = [node('one', 'One', created: '2026-01-01T12:00:00Z')];
    for (final mode in [NodeViewMode.card, NodeViewMode.table]) {
      await pumpCollection(tester, mode, rows);
      await tester.tap(find.byKey(const ValueKey('collection-group')));
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(
        find.byKey(const ValueKey('group-add-Created')),
        100,
        scrollable: find
            .descendant(
              of: find.byType(BottomSheet),
              matching: find.byType(Scrollable),
            )
            .last,
      );
      await tester.tap(find.byKey(const ValueKey('group-add-Created')));
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('group-done')));
      await tester.pumpAndSettle();
      expect(find.text('2026-01'), findsOneWidget);
      expect(tester.takeException(), isNull);
      if (mode == NodeViewMode.card) {
        expect(find.byType(NodeCardView), findsOneWidget);
      } else {
        expect(find.byType(NodeTableView), findsOneWidget);
      }
    }
  });
}
