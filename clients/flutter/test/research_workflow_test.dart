import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/utils/ast_stringifier.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/page_content.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/source_matrix.dart';
import 'package:notees/domain/services/undo_journal.dart';
import 'package:notees/domain/services/source_resolver_service.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/domain/services/workflow_service.dart';
import 'package:notees/features/editor/widgets/block_tree_editor.dart';
import 'package:notees/features/editor/widgets/embed_ref_view.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';
import 'package:uuid/uuid.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late SyncV2Service sync;
  late WorkflowService workflows;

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
    workflows = WorkflowService(sync);
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  test(
    'Research installs the complete vocabulary once and converges',
    () async {
      expect(comparisonClassId, 'a1bfbf36-b734-5345-97aa-3c638b09b094');
      expect(researchAnchorId, '004138e7-4033-55fa-9cca-aba337b1f741');
      expect(await workflows.state(), WorkflowState.available);
      final first = await workflows.materialize('enabled');
      expect(first.applied, greaterThan(40));
      expect(await workflows.state(), WorkflowState.installed);
      expect(await sync.getCachedNode(comparisonClassId), isNotNull);
      expect(
        await sync.getCachedNode(workflowEntityId('template', 'comparison')),
        isNotNull,
      );
      expect(
        await sync.getCachedNode(workflowEntityId('template', 'writingPlan')),
        isNotNull,
      );
      final matrix = await SourceMatrixService(
        NodeRepository(dio: Dio(), syncService: sync),
      ).load(const []);
      expect(matrix.fields.map((field) => field.name), contains('Objective'));

      final history = sync.undoJournal.history.length;
      final second = await workflows.materialize('enabled');
      expect(second.applied, 0);
      expect(second.skipped, planWorkflowToggle('enabled').length);
      expect(sync.undoJournal.history.length, history);

      await workflows.materialize('disabled');
      expect(await workflows.state(), WorkflowState.disabled);
    },
  );

  test(
    'comparison creation authors a classed node with ordered live embeds',
    () async {
      await workflows.materialize('enabled');
      final resolver = SourceResolverService(sync: sync);
      final first = await resolver.create(
        record: ResolvedSourceRecord.fromJson(const {
          'classKey': 'book',
          'title': 'Alpha',
          'authors': <String>[],
          'editors': <String>[],
          'fields': <String, String>{},
        }),
      );
      final second = await resolver.create(
        record: ResolvedSourceRecord.fromJson(const {
          'classKey': 'book',
          'title': 'Beta',
          'authors': <String>[],
          'editors': <String>[],
          'fields': <String, String>{},
        }),
      );
      final history = sync.undoJournal.history.length;
      final id = await workflows.createComparison([
        second.nodeUuid,
        first.nodeUuid,
        'stale-id',
      ]);
      expect(sync.undoJournal.history.length, history + 1);
      expect(sync.undoJournal.history.last.verb, 'create comparison');
      final comparison = await sync.getCachedNode(id);
      expect(comparison!.displayName, 'Comparison — Beta vs Alpha');
      expect(comparison.classesUuid, contains(comparisonClassId));
      final children = await sync.cache.getChildren(id);
      expect(children, hasLength(2));
      expect(
        contentTokensFromSource(children[0].name).single['nodeId'],
        second.nodeUuid,
      );
      expect(
        contentTokensFromSource(children[1].name).single['nodeId'],
        first.nodeUuid,
      );
    },
  );

  test(
    'instance counts exclude templates and disable preserves memberships',
    () async {
      await workflows.materialize('enabled');
      expect(await workflows.instanceCount(), 0);
      final synthesisId = workflowEntityId('class', 'synthesis');
      final nodeId = const Uuid().v7();
      await sync.emitLocalBatch(
        verb: 'seed workflow instance',
        ops: [
          UndoOpSpec(
            opType: 'object.create',
            payload: {
              'objectId': nodeId,
              'classIds': [synthesisId],
              'contentAst': [
                {'type': 'text', 'text': 'A synthesis'},
              ],
            },
            affectedNodeIds: [nodeId],
          ),
        ],
      );
      expect(await workflows.instanceCount(), 1);

      await workflows.materialize('disabled');
      final disabled = await sync.getCachedNode(nodeId);
      expect(disabled!.isArchived, isFalse);
      expect(disabled.classesUuid, contains(synthesisId));

      await workflows.materialize('enabled');
      final reenabled = await sync.getCachedNode(nodeId);
      expect(reenabled!.isArchived, isFalse);
      expect(reenabled.classesUuid, contains(synthesisId));
    },
  );

  testWidgets('comparison children mount live embeds in prose mode', (
    tester,
  ) async {
    final cache = _FakeCache({
      'source': PageContent(
        node: Node(
          id: 1,
          uuid: 'source',
          name: 'Live source',
          displayName: 'Live source',
        ),
        linkedReferences: const [],
      ),
    });
    final roots = [
      BlockNode(
        node: Node(
          id: 2,
          uuid: 'embed',
          name: '[{"type":"embed_ref","nodeId":"source"}]',
          displayName: '',
        ),
        controller: TextEditingController(text: '[embed_ref]'),
      ),
    ];
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: BlockTreeEditor(
            roots: roots,
            classNames: const {},
            dio: Dio(),
            syncService: _FakeSync(cache),
            bodyMode: EditorBodyMode.prose,
            focusedNode: null,
            onFocus: (_) {},
            onDelete: (_) {},
            onMove: (_, _, _) {},
            onAddSibling: () {},
            onAddChild: (_) {},
            onIndent: (_) {},
            onOutdent: (_) {},
            onToggleCollapse: (_) {},
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    expect(find.byType(EmbedRefView), findsOneWidget);
    expect(find.text('Live source'), findsOneWidget);
  });
}

class _FakeCache extends NodeCacheRepository {
  _FakeCache(this.pages) : super(AppDatabase());

  final Map<String, PageContent> pages;

  @override
  Future<PageContent> getPageContent(String uuid) async => pages[uuid]!;
}

class _FakeSync extends SyncV2Service {
  _FakeSync(this.cache)
    : super(
        database: AppDatabase(),
        dio: Dio(),
        clientId: 'render-test',
        serverless: true,
      );

  @override
  final NodeCacheRepository cache;
}
