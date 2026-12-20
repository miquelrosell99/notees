import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/core/utils/ast_stringifier.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/editor/widgets/activity_section.dart';
import 'package:notees/features/editor/widgets/ast_rich_text.dart';
import 'package:notees/features/editor/widgets/block_tree_editor.dart';
import 'package:notees/features/editor/widgets/table_of_contents_section.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  test(
    'editor Markdown preserves explicit heading content and inline marks',
    () {
      final ast = AstBuilder.parseInlinePreservingQuery(
        '# **Roadmap** for today',
        const [],
      );
      expect(ast, hasLength(1));
      expect(ast.single['type'], 'heading');
      expect(astToPlainText(ast), 'Roadmap for today');

      final markdown = AstBuilder.toMarkdown(ast);
      expect(markdown, '# **Roadmap** for today');
      expect(AstBuilder.parseInlinePreservingQuery(markdown, const []), ast);
    },
  );

  test('TOC includes only headings and nests through heading ancestry', () {
    final nested = _block('nested', _heading('Nested heading'));
    final throughPlainText = _block('through', _heading('Through plain text'));
    final plainParent = _block('plain-parent', _text('Not a heading'), [
      throughPlainText,
    ]);
    final deeper = _block('deeper', _heading('Still one level'));
    final top = _block('top', _heading('Top heading'), [
      nested,
      _block('plain-child', _text('Prose'), [deeper]),
    ]);
    final entries = tocEntriesOf([top, plainParent]);

    expect(entries.map((entry) => entry.label), [
      'Top heading',
      'Nested heading',
      'Still one level',
      'Through plain text',
    ]);
    expect(entries.map((entry) => entry.depth), [0, 1, 1, 0]);
    expect(entries.map((entry) => entry.block), [
      top,
      nested,
      deeper,
      throughPlainText,
    ]);
  });

  test('derived page reads resolve nested headings for the TOC', () async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    final database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    final sync = SyncV2Service(
      database: database,
      dio: Dio(),
      clientId: '40000000-0000-4000-8000-000000000001',
      serverless: true,
    );
    await sync.setWorkspaceId('10000000-0000-4000-8000-000000000001');
    try {
      const pageId = '0192a000-0000-7000-8000-0000000000a1';
      const headingId = '0192a000-0000-7000-8000-0000000000a2';
      const nestedId = '0192a000-0000-7000-8000-0000000000a3';
      for (final entry in [
        (pageId, null, 'Page', false),
        (headingId, pageId, 'Daily outline', true),
        (nestedId, headingId, 'Capture and review', true),
      ]) {
        await sync.emitLocal(
          opType: 'object.create',
          payload: OperationPayloads.objectCreate(
            objectId: entry.$1,
            parentId: entry.$2,
            isEmbedded: entry.$2 == null ? false : null,
            contentAst: entry.$4
                ? [
                    {
                      'type': 'heading',
                      'children': AstBuilder.parseInline(entry.$3),
                    },
                  ]
                : AstBuilder.parseInline(entry.$3),
          ),
          affectedNodeIds: [entry.$1],
        );
      }

      final content = await sync.cache.getPageContent(pageId);
      final top = content.node.children.single;
      expect(top.children.single.displayName, 'Capture and review');
      final entries = tocEntriesOf(_blockTree([top]));
      expect(entries.map((entry) => entry.label), [
        'Daily outline',
        'Capture and review',
      ]);
      expect(entries.map((entry) => entry.depth), [0, 1]);
    } finally {
      await database.close();
      AppDatabase.reset();
    }
  });

  testWidgets('heading tokens render visible rich text in the block body', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(home: AstRichText(source: _heading('Visible heading'))),
    );
    expect(
      find.byWidgetPredicate(
        (widget) =>
            widget is RichText &&
            widget.text.toPlainText().contains('Visible heading'),
      ),
      findsOneWidget,
    );
  });

  testWidgets('TOC starts collapsed and jumps to the selected block', (
    tester,
  ) async {
    final heading = _block('heading', _heading('Jump target'));
    BlockNode? jumped;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: TableOfContentsSection(
            roots: [heading],
            onJumpToBlock: (block) => jumped = block,
          ),
        ),
      ),
    );

    expect(find.text('Jump target'), findsNothing);
    await tester.tap(find.text('Table of content'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Jump target'));
    expect(jumped, same(heading));
  });

  testWidgets('TOC hides when no block is an explicit heading', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: TableOfContentsSection(
            roots: [_block('plain', _text('Short prose'))],
            onJumpToBlock: (_) {},
          ),
        ),
      ),
    );
    expect(find.text('Table of content'), findsNothing);
  });

  test('Activity only shows an edit later than creation', () {
    final created = DateTime.utc(2026, 12, 20, 10).toIso8601String();
    final unchanged = _activityNode(created: created, updated: created);
    expect(showEditedActivity(unchanged), isFalse);

    final edited = _activityNode(
      created: created,
      updated: DateTime.utc(2026, 12, 20, 11).toIso8601String(),
    );
    expect(showEditedActivity(edited), isTrue);
  });

  test('Activity relative stamps cover minutes, hours, days, and dates', () {
    final now = DateTime.utc(2026, 12, 20, 12);
    expect(
      activityTimeLabel(
        now.subtract(const Duration(seconds: 30)).toIso8601String(),
        now: now,
      ),
      'Just now',
    );
    expect(
      activityTimeLabel(
        now.subtract(const Duration(minutes: 5)).toIso8601String(),
        now: now,
      ),
      '5m ago',
    );
    expect(
      activityTimeLabel(
        now.subtract(const Duration(hours: 3)).toIso8601String(),
        now: now,
      ),
      '3h ago',
    );
    expect(
      activityTimeLabel(
        now.subtract(const Duration(days: 2)).toIso8601String(),
        now: now,
      ),
      '2d ago',
    );
  });

  testWidgets('Activity expands to Created and Edited with its scope note', (
    tester,
  ) async {
    final node = _activityNode(
      created: DateTime.now()
          .subtract(const Duration(days: 2))
          .toIso8601String(),
      updated: DateTime.now()
          .subtract(const Duration(hours: 1))
          .toIso8601String(),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(body: ActivitySection(node: node)),
      ),
    );

    expect(find.text('Created'), findsNothing);
    await tester.tap(find.text('Activity'));
    await tester.pumpAndSettle();
    expect(find.text('Created'), findsOneWidget);
    expect(find.text('Edited'), findsOneWidget);
    expect(
      find.text(
        "This page's own events; a block's edit time surfaces on its page.",
      ),
      findsOneWidget,
    );
  });
}

String _heading(String text) => AstBuilder.serialize([
  {'type': 'heading', 'children': AstBuilder.parseInline(text)},
]);

String _text(String text) => AstBuilder.serialize(AstBuilder.parseInline(text));

BlockNode _block(
  String uuid,
  String source, [
  List<BlockNode> children = const [],
]) {
  return BlockNode(
    node: Node(
      id: 0,
      uuid: uuid,
      name: source,
      displayName: astToPlainText(source),
    ),
    controller: TextEditingController(
      text: AstBuilder.toMarkdown(contentTokensFromSource(source)),
    ),
    children: children,
  );
}

List<BlockNode> _blockTree(List<Node> nodes) => nodes
    .map((node) => _block(node.uuid, node.name, _blockTree(node.children)))
    .toList();

Node _activityNode({required String created, required String updated}) {
  return Node(
    id: 0,
    uuid: 'page',
    name: _text('Page'),
    displayName: 'Page',
    createDate: created,
    writeDate: updated,
  );
}
