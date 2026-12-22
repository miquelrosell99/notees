import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/markdown_ast.dart';
import 'package:notees/domain/services/markdown_import.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const importedId = '10000000-0000-4000-8000-000000000001';
const classId = '20000000-0000-4000-8000-000000000001';
const existingTagId = '20000000-0000-4000-8000-000000000002';
const statusId = '30000000-0000-4000-8000-000000000001';
const countId = '30000000-0000-4000-8000-000000000002';
const whenId = '30000000-0000-4000-8000-000000000003';
const noteId = '30000000-0000-4000-8000-000000000004';
const ratingId = '30000000-0000-4000-8000-000000000005';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  test('frontmatter normalizes keys and markdown preserves rich structure', () {
    final parsed = parseMarkdownFrontmatter(
      '+++\nTitle: Frontmatter title\nTags: [One]\n+++\n'
      '# Heading **bold**\n'
      'Plain *italic* and [external](https://example.com)\n'
      'second ~~strike~~\n\n'
      '==highlight== and `code`\n',
    );
    expect(parsed.metadata['title'], 'Frontmatter title');
    expect(parsed.metadata['tags'], ['One']);
    expect(
      extractMarkdownTitle(parsed.metadata, parsed.body),
      'Frontmatter title',
    );
    final ast = markdownBlockAst(parsed.body);
    expect(ast.first['type'], 'heading');
    expect(ast.first['children'][1]['marks'], ['bold']);
    expect(ast.any((token) => token['type'] == 'hard_break'), isTrue);
    expect(
      ast.any(
        (token) =>
            '${token['text']}'.contains('[external](https://example.com)'),
      ),
      isTrue,
    );
    expect(
      ast.any((token) => (token['marks'] as List?)?.contains('strike') == true),
      isTrue,
    );
    expect(
      ast.any(
        (token) => (token['marks'] as List?)?.contains('highlight') == true,
      ),
      isTrue,
    );
    expect(
      ast.any((token) => (token['marks'] as List?)?.contains('code') == true),
      isTrue,
    );
  });

  test('title fallback and invalid YAML stay explicit', () {
    expect(
      extractMarkdownTitle(const {}, '# First heading\nbody'),
      'First heading',
    );
    expect(
      extractMarkdownTitle(const {'name': 'Metadata name'}, '# Heading'),
      'Metadata name',
    );
    expect(extractMarkdownTitle(const {}, 'plain body'), 'Untitled');
    expect(
      () => parseMarkdownFrontmatter('---\n[broken\n---\nbody'),
      throwsFormatException,
    );
  });

  group('Markdown file import', () {
    late AppDatabase database;
    late SyncV2Service sync;
    late NodeCacheRepository cache;
    late MarkdownImportService service;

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
      await sync.setWorkspaceId('workspace');
      cache = NodeCacheRepository(database);
      service = MarkdownImportService(sync, cache);
      await cache.upsertClass(uuid: classId, name: 'Research');
      await sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: existingTagId,
          name: 'Existing Tag',
          isEmbedded: false,
        ),
        affectedNodeIds: [existingTagId],
      );
      for (final schema in [
        PropertySchemaRow(
          uuid: statusId,
          workspaceId: 'workspace',
          name: 'Status',
          type: 'select',
          options: const [
            {'id': 'alpha', 'label': 'Alpha'},
            {'id': 'beta', 'label': 'Beta'},
          ],
        ),
        PropertySchemaRow(
          uuid: countId,
          workspaceId: 'workspace',
          name: 'Count',
          type: 'number',
        ),
        PropertySchemaRow(
          uuid: whenId,
          workspaceId: 'workspace',
          name: 'When',
          type: 'datetime',
        ),
        PropertySchemaRow(
          uuid: noteId,
          workspaceId: 'workspace',
          name: 'Note',
          type: 'text',
        ),
        PropertySchemaRow(
          uuid: ratingId,
          workspaceId: 'workspace',
          name: 'Rating',
          type: 'number',
        ),
      ]) {
        await cache.upsertPropertySchema(schema);
      }
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test(
      'one batch preserves identity, classes, tags, fields, properties, and body',
      () async {
        final report = await service.importFile(
          '---\n'
          'title: Imported report\n'
          'uuid: $importedId\n'
          'classes: [{name: Research}]\n'
          'tags: [Existing Tag, New Tag]\n'
          'icon: mdi-book\n'
          'color: "#aabbcc"\n'
          'properties:\n'
          '  Status: beta\n'
          '  Count: 42\n'
          '  When: 2026-01-02\n'
          '  Note: Hello\n'
          '  Rating: nope\n'
          '  Missing: skipped\n'
          '---\n'
          '# Heading\n'
          'A **bold** paragraph\n'
          'with a hard break\n',
        );
        expect(report.created.single.id, importedId);
        expect(report.warnings, hasLength(2));
        final node = (await cache.getByUuid(importedId))!;
        expect(node.displayName, 'Imported report');
        expect(node.classesUuid, contains(classId));
        expect(node.tagsUuid, contains(existingTagId));
        expect(node.tagsUuid, hasLength(2));
        expect(node.icon, 'mdi-book');
        expect(node.color, '#aabbcc');
        expect(node.isPage, isTrue);
        expect(await cache.propertyValuesOnSchema(importedId, statusId), [
          'beta',
        ]);
        expect(await cache.propertyValuesOnSchema(importedId, countId), [42]);
        final dates = await cache.propertyValuesOnSchema(importedId, whenId);
        expect(dates.single['nodeId'], isA<String>());
        final notes = await cache.propertyValuesOnSchema(importedId, noteId);
        final carrier = await cache.getByUuid(notes.single['nodeId']);
        expect(carrier!.displayName, 'Hello');
        expect(
          await cache.propertyValuesOnSchema(importedId, ratingId),
          isEmpty,
        );
        final children = await cache.getChildren(importedId);
        expect(children, hasLength(2));
        expect(
          children.any((child) => child.name.contains('hard_break')),
          isTrue,
        );
        expect(children.any((child) => child.name.contains('bold')), isTrue);
      },
    );

    test('UUID block and return_existing never write a duplicate', () async {
      final report = await service.importFile(
        '---\nuuid: $importedId\ntitle: Original\n---\nbody',
      );
      expect(report.created.single.id, importedId);
      final before = await (await database.database).query('relay_operations');
      await expectLater(
        service.importFile(
          '---\nuuid: $importedId\ntitle: Duplicate\n---\nbody',
        ),
        throwsStateError,
      );
      expect(await (await database.database).query('relay_operations'), before);
      final existing = await service.importFile(
        '---\nuuid: $importedId\ntitle: Duplicate\n---\nbody',
        uuidConflictMode: 'return_existing',
      );
      expect(existing.existing.single.id, importedId);
      expect(existing.existing.single.title, 'Original');
      expect(existing.created, isEmpty);
      expect(await (await database.database).query('relay_operations'), before);
    });

    test('unknown classes fail before any import write', () async {
      final before = await (await database.database).query('relay_operations');
      await expectLater(
        service.importFile(
          '---\ntitle: Invalid\nclasses: [Does not exist]\ntags: [Would be created]\n---\nbody',
        ),
        throwsStateError,
      );
      expect(await (await database.database).query('relay_operations'), before);
      expect(await cache.searchNodes('Would be created'), isEmpty);
    });
  });
}
