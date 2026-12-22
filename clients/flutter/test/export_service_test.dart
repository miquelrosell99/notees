import 'dart:convert';

import 'package:archive/archive.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/utils/date_uuid.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/services/export_document.dart';
import 'package:notees/domain/services/export_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const rootId = '10000000-0000-4000-8000-000000000001';
const bodyId = '10000000-0000-4000-8000-000000000002';
const pageId = '10000000-0000-4000-8000-000000000003';
const carrierId = '10000000-0000-4000-8000-000000000004';
const externalId = '10000000-0000-4000-8000-000000000005';
const classId = '20000000-0000-4000-8000-000000000001';
const selectSchemaId = '30000000-0000-4000-8000-000000000001';
const datetimeSchemaId = '30000000-0000-4000-8000-000000000002';
const relatedSchemaId = '30000000-0000-4000-8000-000000000003';
const assetId = '40000000-0000-4000-8000-000000000001';

Node node(
  String id,
  String title, {
  String? parentId,
  String? position,
  bool embedded = false,
  bool isClass = false,
  List<String> classIds = const [],
  List<Map<String, dynamic>>? extraContent,
  List<String> titleMarks = const [],
}) => Node(
  id: 0,
  uuid: id,
  name: jsonEncode([
    {
      'type': 'text',
      'text': title,
      if (titleMarks.isNotEmpty) 'marks': titleMarks,
    },
    ...?extraContent,
  ]),
  displayName: title,
  parentUuid: parentId,
  position: position,
  isClass: isClass,
  isEmbedded: embedded,
  classesUuid: classIds,
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late NodeCacheRepository cache;
  late ExportService service;

  setUp(() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    cache = NodeCacheRepository(database);
    service = ExportService(cache);
    await cache.upsert(node(classId, 'Research class', isClass: true));
    await cache.upsert(
      node(
        rootId,
        'Research <Plan>',
        classIds: [classId],
        extraContent: [
          {
            'type': 'heading',
            'children': [
              {'type': 'mention', 'targetNodeId': externalId},
            ],
          },
          {
            'type': 'text',
            'text': '[safe](https://example.com) and [x](javascript:alert(1))',
          },
          {'type': 'code_block', 'text': 'return 1;', 'language': 'dart'},
          {'type': 'asset_ref', 'assetId': assetId, 'mimeType': 'image/png'},
          {'type': 'embed_ref', 'nodeId': externalId},
          {
            'type': 'query',
            'queryAst': {
              'version': 2,
              'scope': {'type': 'entire_workspace'},
              'root': {'type': 'group', 'logic': 'and', 'children': []},
            },
          },
          {
            'type': 'whiteboard',
            'layout': {'cards': <String, dynamic>{}},
          },
        ],
      ),
    );
    await cache.upsert(
      node(
        bodyId,
        'Body',
        parentId: rootId,
        position: 'a',
        embedded: true,
        titleMarks: ['bold'],
      ),
    );
    await cache.upsert(
      node(pageId, 'Child page', parentId: rootId, position: 'b'),
    );
    await cache.upsert(
      node(
        carrierId,
        'Carrier body',
        parentId: rootId,
        position: 'c',
        embedded: true,
      ),
    );
    await cache.upsert(node(externalId, 'External & Name'));
    final db = await database.database;
    await db.insert('property_schema', {
      'uuid': selectSchemaId,
      'workspace_id': 'workspace',
      'name': 'Status',
      'type': 'select',
      'multi': 0,
      'options': jsonEncode([
        {'id': 'alpha', 'label': 'Alpha'},
        {'id': 'beta', 'label': 'Beta'},
      ]),
    });
    await db.insert('property_schema', {
      'uuid': datetimeSchemaId,
      'workspace_id': 'workspace',
      'name': 'When',
      'type': 'datetime',
      'multi': 0,
      'date_qualified': 1,
    });
    await db.insert('property_schema', {
      'uuid': relatedSchemaId,
      'workspace_id': 'workspace',
      'name': 'Related',
      'type': 'object',
      'multi': 0,
    });
    await db.insert('property_value', {
      'id': '50000000-0000-4000-8000-000000000003',
      'node_uuid': rootId,
      'property_schema_id': relatedSchemaId,
      'value': jsonEncode({'nodeId': carrierId}),
      'idx': 0,
    });
    await db.insert('property_value', {
      'id': '50000000-0000-4000-8000-000000000001',
      'node_uuid': rootId,
      'property_schema_id': selectSchemaId,
      'value': jsonEncode('beta'),
      'idx': 0,
    });
    await db.insert('property_value', {
      'id': '50000000-0000-4000-8000-000000000002',
      'node_uuid': rootId,
      'property_schema_id': datetimeSchemaId,
      'value': jsonEncode({
        'start': {'nodeId': dateToDayUuid(DateTime(2026, 1, 2))},
        'end': {'nodeId': dateToDayUuid(DateTime(2026, 2, 3))},
      }),
      'idx': 0,
      'metadata': jsonEncode({
        'startDate': {'nodeId': dateToDayUuid(DateTime(2026, 1, 2))},
      }),
    });
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  test(
    'exports Markdown with properties, outline, embeds, and escaping',
    () async {
      final exported = await service.exportMarkdown(
        rootId,
        options: const ExportOptions(
          includeEmbedded: true,
          showTypeLabels: true,
        ),
      );
      expect(exported.filename, endsWith('.md'));
      expect(exported.mimeType, 'text/markdown');
      expect(
        exported.text,
        contains('name: "Research <Plan> [safe](https://example.com)'),
      );
      expect(exported.text, contains('classNames:\n  - Research class'));
      expect(exported.text, contains('Status: Beta'));
      expect(
        exported.text,
        contains('start: 00000000-0000-0000-00dd-202601020000'),
      );
      expect(exported.text, contains('## [[External & Name]]'));
      expect(exported.text, contains('[safe](https://example.com)'));
      expect(exported.text, contains('`return 1;`'));
      expect(exported.text, contains('![asset](<$assetId>)'));
      expect(exported.text, contains('```query'));
      expect(exported.text, contains('```json'));
      expect(exported.text, contains('- **Body**'));
      expect(exported.text, contains('## Pages\n\n- [[Child page]]'));
      expect(exported.text, isNot(contains('- Carrier body')));
      expect(exported.text, isNot(contains('<a href="javascript:')));
    },
  );

  test('exports standalone HTML from the same resolved document', () async {
    final exported = await service.exportHtml(
      rootId,
      options: const ExportOptions(includeEmbedded: true, showTypeLabels: true),
    );
    expect(exported.filename, endsWith('.html'));
    expect(exported.mimeType, 'text/html');
    expect(exported.text, contains('<h1>Research &lt;Plan&gt;'));
    expect(exported.text, contains('<dt>classNames</dt>'));
    expect(exported.text, contains('<dd>Research class</dd>'));
    expect(exported.text, contains('<dt>Status</dt>'));
    expect(exported.text, contains('<dd>Beta</dd>'));
    expect(exported.text, contains('startDate 2026-01-02'));
    expect(exported.text, contains('<a href="https://example.com">safe</a>'));
    expect(exported.text, contains('<code>return 1;</code>'));
    expect(exported.text, contains('<div class="embed">'));
    expect(exported.text, contains('<pre class="query">'));
    expect(exported.text, contains('<pre class="whiteboard">'));
    expect(exported.text, contains('<h2>Outline</h2>'));
    expect(exported.text, contains('<h2>Pages</h2>'));
    expect(exported.text, isNot(contains('<p>Carrier body</p>')));
    expect(exported.text, isNot(contains('<a href="javascript:')));
  });

  test('exports a linked Markdown bundle with manifest and asset bytes', () async {
    final bundleService = ExportService(
      cache,
      assetBytes: (id) async => base64Decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      ),
      assetName: (id) async => 'photo.png',
    );
    final exported = await bundleService.exportMarkdownBundle(
      rootId,
      includeAssets: true,
      now: DateTime.utc(2026, 12, 22, 12),
      options: const ExportOptions(includeEmbedded: true, showTypeLabels: true),
    );
    expect(exported.filename, endsWith('.zip'));
    expect(exported.mimeType, 'application/zip');
    final manifest = jsonDecode(exported.text) as Map<String, dynamic>;
    expect(manifest['format'], 'notees-markdown');
    expect(manifest['version'], 2);
    expect(manifest['generatedAt'], '2026-12-22T12:00:00.000Z');
    expect(manifest['nodes'], hasLength(2));
    final rootPath = manifest['nodes'][0]['path'] as String;
    final childPath = manifest['nodes'][1]['path'] as String;
    final archive = ZipDecoder().decodeBytes(exported.bytes);
    final files = {
      for (final file in archive) file.name: file.content as List<int>,
    };
    expect(files, contains(rootPath));
    expect(files, contains(childPath));
    expect(files, contains('$rootId.whiteboard.json'));
    final rootMarkdown = utf8.decode(files[rootPath]!);
    expect(rootMarkdown, contains(childPath));
    expect(rootMarkdown, contains('assets/photo-'));
    final assetEntry = files.entries.singleWhere(
      (entry) => entry.key.startsWith('assets/photo-'),
    );
    expect(
      assetEntry.value,
      base64Decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      ),
    );
  });

  test('exports a real PDF with resolved image assets', () async {
    final requested = <String>[];
    final pdfService = ExportService(
      cache,
      assetBytes: (id) async {
        requested.add(id);
        return base64Decode(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        );
      },
    );
    final exported = await pdfService.exportPdf(
      rootId,
      options: const ExportOptions(
        includeEmbedded: true,
        showTypeLabels: true,
        layout: 'academic',
        pageFormat: 'letter',
      ),
    );
    expect(exported.filename, endsWith('.pdf'));
    expect(exported.mimeType, 'application/pdf');
    expect(exported.text, isEmpty);
    expect(exported.bytes.sublist(0, 5), [0x25, 0x50, 0x44, 0x46, 0x2d]);
    expect(exported.bytes.length, greaterThan(1000));
    expect(requested, [assetId]);
  });

  test('exports the resolved document as a structural Word package', () async {
    final exported = await service.exportDocx(
      rootId,
      options: const ExportOptions(
        includeEmbedded: true,
        showTypeLabels: true,
        layout: 'academic',
      ),
    );
    expect(exported.filename, endsWith('.docx'));
    expect(
      exported.mimeType,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(exported.text, isEmpty);
    expect(exported.bytes, exported.binaryBytes);
    final archive = ZipDecoder().decodeBytes(exported.bytes);
    final files = {
      for (final file in archive)
        file.name: utf8.decode(file.content as List<int>),
    };
    final document = files['word/document.xml']!;
    expect(document, contains('<w:pStyle w:val="Title"/>'));
    expect(document, contains('classNames'));
    expect(document, contains('Research class'));
    expect(document, contains('External &amp; Name'));
    expect(document, contains(assetId));
    expect(document, contains('<w:numPr>'));
    expect(files['word/styles.xml'], contains('w:ascii="Georgia"'));
    expect(files['word/styles.xml'], contains('w:line="360"'));
    expect(files['word/_rels/document.xml.rels'], contains('numbering.xml'));
  });

  test('exports complete LaTeX from the resolved document', () async {
    final exported = await service.exportLatex(
      rootId,
      options: const ExportOptions(
        includeEmbedded: true,
        showTypeLabels: true,
        layout: 'academic',
      ),
    );
    expect(exported.filename, endsWith('.tex'));
    expect(exported.mimeType, 'application/x-latex');
    expect(
      exported.text,
      startsWith(r'\documentclass[11pt,twocolumn]{article}'),
    );
    expect(exported.text, contains(r'\paragraph*{classNames} Research class'));
    expect(exported.text, contains(r'\paragraph*{Status} Beta'));
    expect(exported.text, contains(r'\subsection*{External \& Name}'));
    expect(exported.text, contains(r'\href{https://example.com}{safe}'));
    expect(exported.text, contains(r'\texttt{return 1;}'));
    expect(exported.text, contains('Asset: \\texttt{$assetId}'));
    expect(exported.text, contains(r'\begin{verbatim}'));
    expect(exported.text, contains(r'\section*{Outline}'));
    expect(exported.text, contains(r'\item \textbf{Body}'));
    expect(exported.text, isNot(contains(r'\item Carrier body')));
    expect(exported.text, isNot(contains(r'\href{javascript:')));
    expect(exported.text, endsWith('\\end{document}\n'));
  });

  test(
    'exports the versioned JSON archive with raw graph data and edges',
    () async {
      final exported = await service.exportJsonArchive(
        rootId,
        now: DateTime.utc(2026, 12, 21, 12),
      );
      final archive = jsonDecode(exported.text) as Map<String, dynamic>;
      expect(exported.filename, endsWith('.json'));
      expect(exported.mimeType, 'application/json');
      expect(archive['format'], 'notees-json-archive');
      expect(archive['version'], 2);
      expect(archive['generatedAt'], '2026-12-21T12:00:00.000Z');
      final nodes = (archive['nodes'] as List).cast<Map<String, dynamic>>();
      expect(nodes.map((node) => node['id']), [
        rootId,
        bodyId,
        pageId,
        carrierId,
      ]);
      final root = nodes.first;
      expect(root['displayName'], startsWith('Research <Plan>'));
      expect(root['contentAst'], isA<List>());
      expect(root['classIds'], [classId]);
      expect(root['children'], [bodyId, pageId, carrierId]);
      expect(root['coverAssetId'], isNull);
      expect(root['bannerAssetId'], isNull);
      expect(root['aliasedNodeId'], isNull);
      final properties = root['properties'] as List;
      expect(
        properties.any(
          (property) =>
              property['schemaName'] == 'Status' && property['value'] == 'beta',
        ),
        isTrue,
      );
      expect(
        properties.any(
          (property) =>
              property['schemaName'] == 'Related' &&
              property['value']['nodeId'] == carrierId,
        ),
        isTrue,
      );
      final edges = root['edges'] as List;
      expect(
        edges.any(
          (edge) =>
              edge['kind'] == 'mention' && edge['targetNodeId'] == externalId,
        ),
        isTrue,
      );
      expect(
        edges.any(
          (edge) =>
              edge['kind'] == 'embed' && edge['targetNodeId'] == externalId,
        ),
        isTrue,
      );
      expect(
        edges.any(
          (edge) => edge['kind'] == 'asset' && edge['assetId'] == assetId,
        ),
        isTrue,
      );
      expect(
        edges.any(
          (edge) =>
              edge['kind'] == 'property' &&
              edge['schemaId'] == relatedSchemaId &&
              edge['targetNodeId'] == carrierId,
        ),
        isTrue,
      );
    },
  );

  test('honors child-page and embedded-content toggles', () async {
    final withoutPages = await service.exportMarkdown(
      rootId,
      includeChildPages: false,
    );
    expect(withoutPages.text, isNot(contains('## Pages')));
    expect(withoutPages.text, contains('- **Body**'));
    expect(withoutPages.text, contains('![[$externalId]]'));
    final withoutEmbed = await service.exportHtml(rootId);
    expect(withoutEmbed.text, contains('![[$externalId]]'));
    expect(withoutEmbed.text, isNot(contains('<div class="embed">')));
  });
}
