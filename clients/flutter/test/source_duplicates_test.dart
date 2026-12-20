import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/source_entry.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/node_merge_service.dart';
import 'package:notees/domain/services/source_duplicates.dart';
import 'package:notees/domain/services/source_resolver_service.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/sources/screens/sources_screen.dart';
import 'package:notees/features/sources/widgets/source_duplicates_view.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

SourceEntry _source(
  String id, {
  String title = 'A Study',
  String authors = 'Lovelace, Ada',
  int? year = 1843,
  String doi = '',
  String isbn = '',
  String citekey = '',
}) => SourceEntry(
  node: Node(id: 0, uuid: id, name: title, displayName: title),
  classKey: 'book',
  typeLabel: 'Book',
  typeKeys: const {'book'},
  authors: authors.isEmpty ? const [] : authors.split('; '),
  year: year,
  doi: doi,
  isbn: isbn,
  citekey: citekey,
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  group('duplicate detection', () {
    test('identifier and fuzzy edges union transitively in stable order', () {
      final rows = [
        _source('c', title: 'Ánalytical Engine!', doi: '10.1/SAME'),
        _source('a', title: 'Analytical Engine', doi: '10.1/same'),
        _source('b', title: '  analytical—engine  ', authors: 'lovelace!'),
        _source('d', title: 'Unrelated', doi: '10.1/other'),
      ];
      final groups = groupSourceDuplicates(rows.reversed);
      expect(groups, hasLength(1));
      expect(groups.single.members.map((row) => row.id), ['a', 'b', 'c']);
      expect(groups.single.basis.label, 'Similar title');
      expect(
        normalizeSourceTitleText('  Ánalytical—Engine! '),
        'analytical engine',
      );
    });

    test('empty fuzzy keys and nonmatching rows stay apart', () {
      final groups = groupSourceDuplicates([
        _source('a', title: 'Same', authors: '', year: null),
        _source('b', title: 'Same', authors: '', year: null),
        _source('c', title: 'Other', isbn: '978-0-123-45678-9'),
        _source('d', title: 'Different', isbn: '9780123456789'),
      ]);
      expect(groups.single.members.map((row) => row.id), ['c', 'd']);
      expect(groups.single.basis.label, 'Matching ISBN');
    });
  });

  group('NodeMergeService', () {
    late AppDatabase database;
    late SyncV2Service sync;
    late SourceResolverService resolver;
    late NodeMergeService merges;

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
      resolver = SourceResolverService(sync: sync);
      merges = NodeMergeService(sync);
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    Future<SourceCreateResult> create(
      String title,
      String author,
      String venue,
    ) => resolver.create(
      record: ResolvedSourceRecord.fromJson({
        'classKey': 'journal_article',
        'title': title,
        'authors': [author],
        'editors': <String>[],
        'fields': {'publicationTitle': venue},
        'doi': '10.5555/duplicate',
        'publisher': '$venue Press',
        'year': 2023,
      }),
    );

    test('preview applies every merge leg as one undoable batch', () async {
      final target = await create('Target', 'Curie, Marie', 'Target Journal');
      final loser = await create('Loser', 'Lovelace, Ada', 'Loser Journal');
      const childId = '30000000-0000-4000-8000-0000000000c1';
      await sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: childId,
          parentId: loser.nodeUuid,
          isEmbedded: true,
          name: 'A reading note',
        ),
        affectedNodeIds: const [childId],
      );
      const relatedSchema = '30000000-0000-4000-8000-000000000051';
      await sync.emitLocal(
        opType: 'propertySchema.create',
        payload: OperationPayloads.propertySchemaCreate(
          propertySchemaId: relatedSchema,
          name: 'Related source',
          type: 'object',
        ),
        affectedNodeIds: const [relatedSchema],
      );
      const referrerId = '30000000-0000-4000-8000-0000000000c2';
      await sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: referrerId,
          parentId: SystemPageUuids.inbox,
          isEmbedded: true,
          contentAst: [
            {'type': 'mention', 'targetNodeId': loser.nodeUuid},
          ],
        ),
        affectedNodeIds: const [referrerId],
      );
      await sync.setPropertyValue(
        objectId: referrerId,
        propertySchemaId: relatedSchema,
        value: {'nodeId': loser.nodeUuid},
      );
      const aliasId = '30000000-0000-4000-8000-0000000000c3';
      await sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: aliasId,
          name: 'Alias',
        ),
        affectedNodeIds: const [aliasId],
      );
      await sync.emitLocal(
        opType: 'object.update',
        payload: OperationPayloads.objectUpdate(
          objectId: aliasId,
          aliasedNodeId: loser.nodeUuid,
        ),
        affectedNodeIds: const [aliasId],
      );
      const collectionId = '30000000-0000-4000-8000-0000000000c4';
      await sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: collectionId,
          classIds: const ['00000000-0000-0000-0001-000000000032'],
          name: 'Reading collection',
        ),
        affectedNodeIds: const [collectionId],
      );
      await sync.emitLocal(
        opType: 'collection.member.add',
        payload: OperationPayloads.collectionMemberAdd(
          collectionId: collectionId,
          objectId: loser.nodeUuid,
        ),
        affectedNodeIds: const [collectionId],
      );
      await sync.emitLocal(
        opType: 'object.update',
        payload: OperationPayloads.objectUpdate(
          objectId: loser.nodeUuid,
          description: 'Loser subtitle',
        ),
        affectedNodeIds: [loser.nodeUuid],
      );

      final preview = await merges.preview(loser.nodeUuid, target.nodeUuid);
      expect(preview.summary.childrenMoved, 1);
      expect(preview.summary.classesRemapped, 1);
      expect(preview.summary.propertiesCopied, greaterThan(0));
      expect(preview.summary.propertiesSkipped, greaterThan(0));
      expect(preview.summary.contentLinksRewritten, 1);
      expect(preview.summary.propertyValuesRewritten, 1);
      expect(preview.summary.aliasesRepointed, 1);
      expect(preview.summary.collectionsRemapped, 1);
      expect(preview.summary.fieldsCopied, 1);
      expect(preview.ops.last.opType, 'object.delete');
      final undoBefore = sync.undoJournal.history.length;
      await merges.apply(preview);

      expect(sync.undoJournal.history.length, undoBefore + 1);
      expect(sync.undoJournal.history.last.verb, 'merge sources');
      final trashed = await sync.getCachedNode(loser.nodeUuid);
      expect(trashed!.isArchived || trashed.isDeleted, isTrue);
      expect((await sync.getCachedNode(childId))!.parentUuid, target.nodeUuid);
      expect(
        (await sync.getCachedNode(aliasId))!.aliasedNodeId,
        target.nodeUuid,
      );
      expect(
        (await sync.getCachedNode(target.nodeUuid))!.description,
        'Loser subtitle',
      );
      final publisher = await sync.cache.propertyValuesOnSchema(
        target.nodeUuid,
        '00000000-0000-0000-0000-000000000016',
      );
      expect(publisher, ['Target Journal Press']);
      final related = await sync.cache.propertyValuesOnSchema(
        referrerId,
        relatedSchema,
      );
      expect(related.single, {'nodeId': target.nodeUuid});
      final db = await database.database;
      final membership = await db.query(
        'collection_member',
        where: 'collection_id = ? AND object_id = ? AND present = 1',
        whereArgs: [collectionId, target.nodeUuid],
      );
      expect(membership, hasLength(1));

      await sync.undoJournal.undo();
      final restored = await sync.getCachedNode(loser.nodeUuid);
      expect(restored!.isArchived || restored.isDeleted, isFalse);
    });

    test('a changed preview refuses before any operation applies', () async {
      final target = await create('Target', 'Curie, Marie', 'Target Journal');
      final loser = await create('Loser', 'Lovelace, Ada', 'Loser Journal');
      final preview = await merges.preview(loser.nodeUuid, target.nodeUuid);
      const childId = '30000000-0000-4000-8000-0000000000c5';
      await sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: childId,
          parentId: loser.nodeUuid,
          isEmbedded: true,
          name: 'Arrived after preview',
        ),
        affectedNodeIds: const [childId],
      );
      expect(
        () => merges.apply(preview),
        throwsA(isA<MergeStalePreviewError>()),
      );
      await Future<void>.delayed(Duration.zero);
      final unchanged = await sync.getCachedNode(loser.nodeUuid);
      expect(unchanged!.isArchived || unchanged.isDeleted, isFalse);
      expect((await sync.getCachedNode(childId))!.parentUuid, loser.nodeUuid);
    });
  });

  group('duplicate review UI', () {
    testWidgets('Duplicates mode launches the matching cluster', (
      tester,
    ) async {
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final rows = [
        _source('a', doi: '10.1/same'),
        _source('b', doi: '10.1/same'),
        _source('c', title: 'Unique', doi: '10.1/unique'),
      ];
      SourceDuplicateGroup? launched;
      await tester.pumpWidget(
        MaterialApp(
          home: SourcesScreen(
            loader: () async => SourceLibrary(entries: rows, facets: const []),
            mergeLauncher: (group) async => launched = group,
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('source-view-options')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('source-duplicates')));
      await tester.pumpAndSettle();
      expect(find.text('Matching DOI'), findsOneWidget);
      expect(find.byKey(const ValueKey('duplicate-a')), findsOneWidget);
      expect(find.byKey(const ValueKey('duplicate-b')), findsOneWidget);
      expect(find.byKey(const ValueKey('duplicate-c')), findsNothing);
      await tester.tap(find.byKey(const ValueKey('merge-group-a')));
      await tester.pumpAndSettle();
      expect(launched?.members.map((row) => row.id), ['a', 'b']);
    });

    testWidgets('the merge sheet applies the displayed plan on confirmation', (
      tester,
    ) async {
      final group = SourceDuplicateGroup([
        _source('a', doi: '10.1/same'),
        _source('b', doi: '10.1/same'),
      ]);
      final applied = <MergePlan>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SourceMergeSheet(
              group: group,
              preview: (sourceId, targetId) async => MergePlan(
                sourceId,
                targetId,
                const [],
                MergePlanSummary(
                  childrenMoved: 1,
                  propertiesCopied: 2,
                  propertiesSkipped: 1,
                ),
              ),
              apply: (plan) async => applied.add(plan),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('merge-summary')), findsOneWidget);
      expect(find.textContaining('1 child moved'), findsOneWidget);
      expect(find.textContaining('2 properties copied'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('merge-preview-confirm')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('merge-confirm')));
      await tester.pumpAndSettle();
      expect(applied, hasLength(1));
      expect(applied.single.sourceId, 'b');
      expect(applied.single.targetId, 'a');
    });
  });
}
