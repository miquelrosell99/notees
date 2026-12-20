import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/source_entry.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/source_matrix.dart';
import 'package:notees/domain/services/source_resolver_service.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/sources/screens/sources_screen.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

SourceEntry _entry(String id, String title) => SourceEntry(
  node: Node(id: 0, uuid: id, name: title, displayName: title),
  classKey: 'journal_article',
  typeLabel: 'Journal article',
  typeKeys: const {'journal_article'},
  authors: const ['Curie, Marie'],
  year: 2023,
  doi: '10.1/test',
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  group('SourceMatrixService', () {
    late AppDatabase database;
    late SyncV2Service sync;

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
      await sync.setWorkspaceId('10000000-0000-4000-8000-000000000001');
      await LocalWorkspaceSeed(sync).ensureLocalWorkspace();
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test('pools live and authored fields and exports display values', () async {
      final created = await SourceResolverService(sync: sync).create(
        record: ResolvedSourceRecord.fromJson(const {
          'classKey': 'journal_article',
          'title': 'The Test Article',
          'authors': ['Curie, Marie'],
          'editors': <String>[],
          'fields': {'publicationTitle': 'Journal of Testing'},
          'year': 2023,
        }),
      );
      const relatedSchema = '30000000-0000-4000-8000-000000000051';
      await sync.emitLocal(
        opType: 'propertySchema.create',
        payload: const {
          'propertySchemaId': relatedSchema,
          'name': 'Related source',
          'type': 'object',
        },
        affectedNodeIds: const [relatedSchema],
      );
      await sync.setPropertyValue(
        objectId: created.nodeUuid,
        propertySchemaId: relatedSchema,
        value: {'nodeId': created.nodeUuid},
      );
      final service = SourceMatrixService(
        NodeRepository(dio: Dio(), syncService: sync),
      );
      final data = await service.load([created.nodeUuid, 'stale-id']);
      expect(
        data.fields.map((field) => field.name),
        containsAll(['authors', 'Publication title', 'Related source']),
      );
      expect(data.rows, hasLength(1));
      final cells = data.rows.single.cells;
      expect(cells[SystemPropertyUuids.authors], 'Curie, Marie');
      expect(cells[SystemPropertyUuids.publicationTitle], 'Journal of Testing');
      expect(cells[SystemPropertyUuids.publicationDate], '2023');
      expect(cells[relatedSchema], 'The Test Article');

      final fields = data.fields
          .where(
            (field) => [
              SystemPropertyUuids.authors,
              SystemPropertyUuids.publicationTitle,
            ].contains(field.schemaId),
          )
          .toList();
      final csv = matrixCsv(fields, data.rows);
      expect(csv.codeUnitAt(0), 0xFEFF);
      expect(csv, contains('Title,Publication title,authors\r\n'));
      expect(
        csv,
        contains('The Test Article,Journal of Testing,"Curie, Marie"\r\n'),
      );
      expect(
        comparisonTitleFor(['A', 'B', 'C']),
        'Comparison — A vs B (+1 more)',
      );
    });
  });

  testWidgets('matrix deep links, field picks, add/remove, and CSV share', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final entries = [
      _entry('a', 'Alpha'),
      _entry('b', 'Beta'),
      _entry('c', 'Gamma'),
    ];
    final fields = [
      const SourceMatrixField(SystemPropertyUuids.authors, 'Authors'),
      const SourceMatrixField(
        SystemPropertyUuids.publicationTitle,
        'Publication title',
      ),
    ];
    final rows = [
      const SourceMatrixRow('a', 'Alpha', {
        SystemPropertyUuids.authors: 'Curie, Marie',
        SystemPropertyUuids.publicationTitle: 'Journal A',
      }),
      const SourceMatrixRow('b', 'Beta', {
        SystemPropertyUuids.authors: 'Lovelace, Ada',
        SystemPropertyUuids.publicationTitle: 'Journal B',
      }),
    ];
    final uris = <Uri>[];
    String? shared;
    var loads = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: SourcesScreen(
          initialMatrixIds: const ['a', 'b'],
          loader: () async => SourceLibrary(entries: entries, facets: const []),
          matrixLoader: (ids) async {
            loads++;
            return SourceMatrixData(
              fields,
              rows.where((row) => ids.contains(row.id)).toList(),
            );
          },
          matrixShareHandler: (csv) async => shared = csv,
          comparisonLauncher: () async {},
          onQueryChanged: uris.add,
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('matrix-grid')), findsOneWidget);
    expect(loads, 1);
    await tester.tap(
      find.byKey(const ValueKey('matrix-field-${SystemPropertyUuids.authors}')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('matrix-export')));
    await tester.pumpAndSettle();
    expect(shared, contains('"Curie, Marie"'));
    expect(shared, isNot(contains('Publication title')));

    await tester.tap(find.byKey(const ValueKey('matrix-add')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('matrix-pick-c')));
    await tester.pumpAndSettle();
    expect(uris.last.queryParameters['mode'], 'matrix');
    expect(uris.last.queryParameters['ids'], 'a,b,c');
    await tester.tap(find.byKey(const ValueKey('matrix-remove-a')));
    await tester.pumpAndSettle();
    expect(uris.last.queryParameters['ids'], 'b,c');
  });
}
