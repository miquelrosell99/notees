import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/page_content.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/editor/widgets/comments_section.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _pageUuid = '0192a000-0000-7000-8000-0000000000a1';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  group('offline comment operations', () {
    late AppDatabase database;
    late SyncV2Service sync;
    late NodeRepository repository;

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
      await sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: _pageUuid,
          isEmbedded: false,
          contentAst: AstBuilder.parseInline('Page'),
        ),
        affectedNodeIds: [_pageUuid],
      );
      repository = NodeRepository(dio: Dio(), syncService: sync);
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test('creates a classed direct child and a nested reply offline', () async {
      final comment = await repository.createComment(
        parentUuid: _pageUuid,
        text: '  Needs review  ',
      );
      final reply = await repository.createComment(
        parentUuid: comment.uuid,
        text: 'I will update it',
      );

      expect(comment.displayName, 'Needs review');
      expect(comment.parentUuid, _pageUuid);
      expect(comment.classesUuid, [SystemClassUuids.comment]);
      expect(comment.isComment, isTrue);
      expect(reply.parentUuid, comment.uuid);
      expect(reply.classesUuid, [SystemClassUuids.comment]);
      expect(
        (await sync.cache.getChildren(_pageUuid)).map((node) => node.uuid),
        [comment.uuid],
      );
      expect(
        (await sync.cache.getChildren(comment.uuid)).single.uuid,
        reply.uuid,
      );
      expect(await sync.pendingOutboxCount(), greaterThanOrEqualTo(3));
    });

    test(
      'rejects empty text and deletes the thread through ordinary ops',
      () async {
        await expectLater(
          () => repository.createComment(parentUuid: _pageUuid, text: '  '),
          throwsArgumentError,
        );
        final comment = await repository.createComment(
          parentUuid: _pageUuid,
          text: 'Temporary',
        );
        await repository.deleteComment(comment.uuid);
        expect(await sync.cache.getChildren(_pageUuid), isEmpty);
        final deletion = (await sync.nodeHistory(comment.uuid)).first;
        expect(deletion.opType, 'object.delete');
        expect(deletion.payload['permanent'], isFalse);
      },
    );
  });

  test(
    'comment-classed children are removed from the editor body partition',
    () {
      final ordinary = _node('block', 'Block');
      final comment = _node('comment', 'Comment', isComment: true);
      expect(editorBodyChildren([ordinary, comment]), [ordinary]);
    },
  );

  testWidgets('an empty thread starts with a working composer', (tester) async {
    final repository = _FakeCommentsRepository();
    await tester.pumpWidget(_commentsApp(repository));
    await tester.pumpAndSettle();

    expect(
      find.text('No comments yet. Start the conversation above.'),
      findsOneWidget,
    );
    await tester.enterText(find.byType(TextField), 'First mobile comment');
    await tester.pump();
    final sendButton = tester.widget<IconButton>(
      find.ancestor(
        of: find.byTooltip('Send comment'),
        matching: find.byType(IconButton),
      ),
    );
    expect(sendButton.onPressed, isNotNull);
    await tester.tap(find.byTooltip('Send comment'));
    await tester.pumpAndSettle();

    expect(find.text('First mobile comment'), findsOneWidget);
    expect(repository.childrenOf(_pageUuid), hasLength(1));
  });

  testWidgets(
    'threads include replies and non-comment children and open nodes',
    (tester) async {
      final repository = _FakeCommentsRepository();
      final parent = repository.seed(
        uuid: 'comment-1',
        parentUuid: _pageUuid,
        text: 'Parent comment',
      );
      repository.seed(
        uuid: 'comment-2',
        parentUuid: parent.uuid,
        text: 'Nested reply',
      );
      repository.seed(
        uuid: 'block-2',
        parentUuid: parent.uuid,
        text: 'Supporting detail',
        isComment: false,
      );
      final opened = <String>[];
      await tester.pumpWidget(_commentsApp(repository, onOpenNode: opened.add));
      await tester.pumpAndSettle();

      expect(find.text('Parent comment'), findsNothing);
      await tester.tap(find.text('Comments'));
      await tester.pumpAndSettle();
      expect(find.text('Parent comment'), findsOneWidget);
      expect(find.text('Nested reply'), findsOneWidget);
      expect(find.text('Supporting detail'), findsOneWidget);

      await tester.tap(find.byTooltip('Reply to Parent comment'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'Another reply');
      await tester.pump();
      await tester.tap(find.byTooltip('Send comment'));
      await tester.pumpAndSettle();
      expect(find.text('Another reply'), findsOneWidget);
      expect(repository.childrenOf(parent.uuid), hasLength(3));

      await tester.tap(find.text('Parent comment'));
      expect(opened, [parent.uuid]);
    },
  );

  testWidgets('deleting a comment confirms and removes it from the page', (
    tester,
  ) async {
    final repository = _FakeCommentsRepository();
    repository.seed(
      uuid: 'comment-1',
      parentUuid: _pageUuid,
      text: 'Delete me',
    );
    await tester.pumpWidget(_commentsApp(repository));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Comments'));
    await tester.pumpAndSettle();

    await tester.tap(find.byTooltip('Delete comment Delete me'));
    await tester.pumpAndSettle();
    expect(find.text('Delete comment?'), findsOneWidget);
    await tester.tap(find.widgetWithText(FilledButton, 'Delete'));
    await tester.pumpAndSettle();

    expect(repository.childrenOf(_pageUuid), isEmpty);
    expect(find.text('Delete me'), findsNothing);
  });
}

Widget _commentsApp(
  _FakeCommentsRepository repository, {
  ValueChanged<String>? onOpenNode,
}) {
  return MaterialApp(
    home: Scaffold(
      body: SingleChildScrollView(
        child: CommentsSection(
          nodeUuid: _pageUuid,
          repository: repository,
          comments: repository.childrenOf(_pageUuid),
          onOpenNode: onOpenNode,
        ),
      ),
    ),
  );
}

Node _node(String uuid, String text, {bool isComment = false}) => Node(
  id: 0,
  uuid: uuid,
  name: AstBuilder.serialize(AstBuilder.parseInline(text)),
  displayName: text,
  isComment: isComment,
  classesUuid: isComment ? const [SystemClassUuids.comment] : const [],
);

class _FakeCommentsRepository extends NodeRepository {
  _FakeCommentsRepository() : super(dio: Dio()) {
    _nodes[_pageUuid] = _node(_pageUuid, 'Page');
    _children[_pageUuid] = [];
  }

  final _nodes = <String, Node>{};
  final _children = <String, List<String>>{};
  var _nextId = 0;

  Node seed({
    required String uuid,
    required String parentUuid,
    required String text,
    bool isComment = true,
  }) {
    final node = Node(
      id: 0,
      uuid: uuid,
      name: AstBuilder.serialize(AstBuilder.parseInline(text)),
      displayName: text,
      parentUuid: parentUuid,
      isComment: isComment,
      classesUuid: isComment ? const [SystemClassUuids.comment] : const [],
    );
    _nodes[uuid] = node;
    _children[uuid] = [];
    _children.putIfAbsent(parentUuid, () => []).add(uuid);
    return node;
  }

  List<Node> childrenOf(String uuid) => (_children[uuid] ?? const [])
      .map((id) => _nodes[id])
      .whereType<Node>()
      .toList();

  @override
  Future<PageContent> fetchPageContent(String uuid) async {
    final node = _nodes[uuid];
    if (node == null) throw StateError('Missing $uuid');
    return PageContent(
      node: Node(
        id: node.id,
        uuid: node.uuid,
        name: node.name,
        displayName: node.displayName,
        parentUuid: node.parentUuid,
        isPage: node.isPage,
        isComment: node.isComment,
        classesUuid: node.classesUuid,
        children: childrenOf(uuid),
      ),
      linkedReferences: const [],
    );
  }

  @override
  Future<Node> createComment({
    required String parentUuid,
    required String text,
  }) async {
    if (text.trim().isEmpty) throw ArgumentError.value(text, 'text');
    _nextId += 1;
    return seed(
      uuid: 'created-$_nextId',
      parentUuid: parentUuid,
      text: text.trim(),
    );
  }

  @override
  Future<void> deleteComment(String uuid) async {
    final parent = _nodes[uuid]?.parentUuid;
    _children[parent]?.remove(uuid);
    _nodes.remove(uuid);
    _children.remove(uuid);
  }
}
