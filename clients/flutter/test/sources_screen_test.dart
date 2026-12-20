import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/contact_entry.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/source_entry.dart';
import 'package:notees/domain/services/contact_service.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/source_resolver_service.dart';
import 'package:notees/domain/services/source_service.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/sources/screens/sources_screen.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

SourceEntry _source(
  String id,
  String title,
  String type, {
  String authors = '',
  int? year,
  String venue = '',
  String citekey = '',
  int attachments = 0,
}) => SourceEntry(
  node: Node(
    id: 0,
    uuid: id,
    name: title,
    displayName: title,
    classesUuid: const [],
  ),
  classKey: type,
  typeLabel: type == 'book' ? 'Book' : 'Journal article',
  typeKeys: {type},
  authors: authors.isEmpty ? const [] : authors.split('; '),
  year: year,
  venue: venue,
  citekey: citekey,
  attachmentCount: attachments,
);

SourceLibrary _library(List<SourceEntry> entries, {bool hidden = false}) =>
    SourceLibrary(
      entries: entries,
      facets: [
        SourceFacet(
          classKey: 'book',
          label: 'Book',
          count: entries
              .where((entry) => entry.typeKeys.contains('book'))
              .length,
          archived: false,
        ),
        SourceFacet(
          classKey: 'journal_article',
          label: 'Journal article',
          count: entries
              .where((entry) => entry.typeKeys.contains('journal_article'))
              .length,
          archived: hidden,
        ),
      ],
    );

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  group('SourceService', () {
    late AppDatabase database;
    late SyncV2Service sync;
    late SourceService service;
    late SourceResolverService resolver;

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
      service = SourceService(NodeRepository(dio: Dio(), syncService: sync));
      resolver = SourceResolverService(sync: sync);
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test(
      'projects authors, linked agents, dates, venues, and attachments',
      () async {
        final created = await resolver.create(
          record: ResolvedSourceRecord.fromJson(const {
            'classKey': 'journal_article',
            'title': 'The Test Article',
            'authors': ['Curie, Marie'],
            'editors': <String>[],
            'fields': {'publicationTitle': 'Journal of Testing'},
            'doi': '10.5555/flutter-one',
            'year': 2023,
          }),
        );
        final assetId = '30000000-0000-4000-8000-0000000000aa';
        await sync.emitLocal(
          opType: 'object.create',
          payload: OperationPayloads.objectCreate(
            objectId: assetId,
            classIds: const [SystemClassUuids.asset],
            name: 'article.pdf',
          ),
          affectedNodeIds: [assetId],
        );
        await sync.setPropertyValue(
          objectId: created.nodeUuid,
          propertySchemaId: SystemPropertyUuids.attachments,
          value: {'nodeId': assetId},
        );

        final repo = NodeRepository(dio: Dio(), syncService: sync);
        final personId = await ContactService(
          repo,
        ).createContact(title: 'Ada Lovelace', kind: ContactKind.person);
        await sync.setPropertyValue(
          objectId: personId,
          propertySchemaId: SystemPropertyUuids.givenName,
          value: 'Ada',
        );
        await sync.setPropertyValue(
          objectId: personId,
          propertySchemaId: SystemPropertyUuids.familyName,
          value: 'Lovelace',
        );
        final bookResult = await resolver.create(
          record: ResolvedSourceRecord.fromJson(const {
            'classKey': 'book',
            'title': 'Notes on the Analytical Engine',
            'authors': <String>[],
            'editors': <String>[],
            'fields': <String, String>{},
          }),
        );
        await sync.setPropertyValue(
          objectId: bookResult.nodeUuid,
          propertySchemaId: SystemPropertyUuids.linkedAuthors,
          value: {'nodeId': personId},
        );

        final library = await service.load();
        final article = library.entries.singleWhere(
          (entry) => entry.id == created.nodeUuid,
        );
        expect(article.classKey, 'journal_article');
        expect(article.typeLabel, 'Journal article');
        expect(article.authors, ['Curie, Marie']);
        expect(article.year, 2023);
        expect(article.venue, 'Journal of Testing');
        expect(article.fields[SystemPropertyUuids.publicationTitle], [
          'Journal of Testing',
        ]);
        expect(article.fields[SystemPropertyUuids.doi], [
          '10.5555/flutter-one',
        ]);
        expect(article.citekey, 'curie2023thetestarticle');
        expect(article.doi, '10.5555/flutter-one');
        expect(article.attachmentCount, 1);
        final book = library.entries.singleWhere(
          (entry) => entry.id == bookResult.nodeUuid,
        );
        expect(book.authors, ['Lovelace, Ada']);
        expect(
          library.facets.singleWhere((facet) => facet.classKey == 'book').count,
          1,
        );

        await sync.emitLocal(
          opType: 'workspace.feature.set',
          payload: OperationPayloads.workspaceFeatureSet(
            feature: 'sources',
            enabled: true,
            settings: const {
              'citekeyAuthority': 'derived',
              'citekeyPattern': '[auth:lower][year]',
            },
          ),
          affectedNodeIds: const [],
        );
        final derived = await service.load();
        expect(
          derived.entries
              .singleWhere((entry) => entry.id == created.nodeUuid)
              .citekey,
          'curie2023',
        );
      },
    );

    test('hidden types re-enable through the ordinary object write', () async {
      await resolver.create(
        record: ResolvedSourceRecord.fromJson(const {
          'classKey': 'journal_article',
          'title': 'Archived type',
          'authors': <String>[],
          'editors': <String>[],
          'fields': <String, String>{},
        }),
      );
      final repo = NodeRepository(dio: Dio(), syncService: sync);
      await repo.archiveNode(SystemClassUuids.journalArticle);
      var library = await service.load();
      expect(
        library.facets
            .singleWhere((facet) => facet.classKey == 'journal_article')
            .archived,
        isTrue,
      );
      await service.enableType('journal_article');
      library = await service.load();
      expect(
        library.facets
            .singleWhere((facet) => facet.classKey == 'journal_article')
            .archived,
        isFalse,
      );
    });
  });

  group('SourcesScreen', () {
    testWidgets('compact filters, search, sort links, add, and open', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final entries = [
        _source(
          'article',
          'The Test Article',
          'journal_article',
          authors: 'Curie, Marie',
          year: 2023,
          venue: 'Journal of Testing',
          citekey: 'curie2023thetestarticle',
          attachments: 2,
        ),
        _source('book', 'Analytical Engine', 'book', authors: 'Lovelace, Ada'),
      ];
      final uris = <Uri>[];
      String? opened;
      var added = 0;
      await tester.pumpWidget(
        MaterialApp(
          home: SourcesScreen(
            loader: () async => _library(entries),
            detailLauncher: (source) async => opened = source.id,
            adder: () async => added++,
            onQueryChanged: uris.add,
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('The Test Article'), findsOneWidget);
      expect(find.text('Analytical Engine'), findsOneWidget);

      await tester.enterText(
        find.byKey(const ValueKey('source-search')),
        'lovelace',
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('source-card-article')), findsNothing);
      expect(find.byKey(const ValueKey('source-card-book')), findsOneWidget);
      expect(uris.last.queryParameters['q'], 'lovelace');
      await tester.tap(find.byTooltip('Clear source search'));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('source-type-book')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('source-card-article')), findsNothing);
      expect(uris.last.queryParameters['type'], 'book');
      await tester.tap(find.byKey(const ValueKey('source-card-book')));
      await tester.pumpAndSettle();
      expect(opened, 'book');

      await tester.tap(find.byKey(const ValueKey('source-sort')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Year').last);
      await tester.pumpAndSettle();
      expect(uris.last.queryParameters['sort'], 'year:asc');
      await tester.tap(find.byKey(const ValueKey('source-add')));
      await tester.pumpAndSettle();
      expect(added, 1);
    });

    testWidgets('desktop table sorts and hidden facets enable', (tester) async {
      tester.view.physicalSize = const Size(1440, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final entries = [
        _source('article', 'Zebra', 'journal_article', year: 2023),
        _source('book', 'Alpha', 'book'),
      ];
      String? enabled;
      String? opened;
      await tester.pumpWidget(
        MaterialApp(
          home: SourcesScreen(
            loader: () async => _library(entries, hidden: true),
            typeEnabler: (type) async => enabled = type,
            detailLauncher: (source) async => opened = source.id,
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('source-table')), findsOneWidget);
      expect(find.text('Hidden types'), findsOneWidget);
      await tester.tap(find.text('Hidden types'));
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey('source-enable-journal_article')),
      );
      await tester.pumpAndSettle();
      expect(enabled, 'journal_article');

      await tester.tap(find.text('Year'));
      await tester.pumpAndSettle();
      final rows = tester.widget<DataTable>(find.byType(DataTable)).rows;
      expect(rows.first.key, const ValueKey('source-row-article'));
      await tester.tap(find.text('Year'));
      await tester.pumpAndSettle();
      final descending = tester.widget<DataTable>(find.byType(DataTable)).rows;
      expect(descending.first.key, const ValueKey('source-row-article'));
      expect(descending.last.key, const ValueKey('source-row-book'));

      await tester.tap(find.text('Zebra'));
      await tester.pumpAndSettle();
      expect(opened, 'article');
    });

    testWidgets('deep links initialize state and 200% text stays usable', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final entries = [
        _source('article', 'The Test Article', 'journal_article', year: 2023),
        _source('book', 'Analytical Engine', 'book'),
      ];
      await tester.pumpWidget(
        MaterialApp(
          home: MediaQuery(
            data: const MediaQueryData(textScaler: TextScaler.linear(2)),
            child: SourcesScreen(
              initialQuery: 'test',
              initialType: 'journal_article',
              initialSort: const SourceSort(
                SourceSortField.year,
                SourceSortDirection.desc,
              ),
              loader: () async => _library(entries),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('source-card-article')), findsOneWidget);
      expect(find.byKey(const ValueKey('source-card-book')), findsNothing);
      expect(tester.takeException(), isNull);
    });
  });
}
