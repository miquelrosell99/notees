import 'dart:convert';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/services/export_document.dart';
import 'package:notees/domain/services/export_docx.dart';

ExportNode _page(
  String id,
  String title, {
  List<Map<String, dynamic>>? content,
  List<String> classIds = const [],
  List<ExportPropertyValue> properties = const [],
  bool embedded = false,
  String? parentId,
}) => ExportNode(
  id: id,
  isClass: 0,
  isEmbedded: embedded ? 1 : 0,
  parentId: parentId,
  name: null,
  contentAst:
      content ??
      [
        {'type': 'text', 'text': title},
      ],
  classIds: classIds,
  properties: properties,
);

({Uint8List bytes, Map<String, String> files}) _docx(
  ExportNode node,
  ExportContext context, [
  ExportOptions options = const ExportOptions(),
]) {
  final bytes = renderExportDocumentToDocx(
    buildExportDocument(node, context, options),
    options,
  );
  final archive = ZipDecoder().decodeBytes(bytes);
  return (
    bytes: bytes,
    files: {
      for (final file in archive)
        file.name: utf8.decode(file.content as List<int>),
    },
  );
}

void main() {
  test('emits a valid OOXML package with title, metadata, and A4 section', () {
    final result = _docx(
      _page('page-id', 'My <Page>'),
      const ExportContext(nameOf: _noName),
    );
    expect(result.bytes.sublist(0, 2), [0x50, 0x4b]);
    for (final path in [
      '[Content_Types].xml',
      '_rels/.rels',
      'docProps/core.xml',
      'word/document.xml',
      'word/styles.xml',
      'word/numbering.xml',
      'word/_rels/document.xml.rels',
    ]) {
      expect(result.files, contains(path));
    }
    final document = result.files['word/document.xml']!;
    expect(document, contains('<w:pStyle w:val="Title"/>'));
    expect(document, contains('My &lt;Page&gt;'));
    expect(document, contains('<w:pgSz w:w="11906" w:h="16838"/>'));
    expect(result.files['docProps/core.xml'], contains('My &lt;Page&gt;'));
    expect(result.files['docProps/core.xml'], contains('Notees'));
    expect(result.files['word/styles.xml'], contains('w:ascii="Calibri"'));
    expect(result.files['word/numbering.xml'], contains('w:val="bullet"'));
  });

  test('maps rich spans and blocks to native Word runs and layouts', () {
    final result = _docx(
      _page(
        'inline',
        '',
        embedded: true,
        parentId: 'parent',
        content: [
          {'type': 'text', 'text': 'a < b & c '},
          {
            'type': 'text',
            'text': 'all',
            'marks': ['bold', 'italic', 'strike', 'highlight', 'code'],
          },
          {'type': 'hard_break'},
          {'type': 'text', 'text': '[site](https://example.com?a=1&b=2)'},
          {
            'type': 'typed_link',
            'verb': 'authored',
            'text': 'Le Guin',
            'metadata': {'locator': 'p. 42'},
          },
          {'type': 'math', 'expression': 'a<b'},
          {
            'type': 'quote',
            'children': [
              {'type': 'text', 'text': 'quoted'},
            ],
          },
          {'type': 'asset_ref', 'assetId': 'asset-id'},
          {
            'type': 'query',
            'queryAst': {'field': 'tag'},
          },
        ],
      ),
      const ExportContext(nameOf: _noName),
      const ExportOptions(layout: 'academic'),
    );
    final document = result.files['word/document.xml']!;
    expect(document, isNot(contains('<w:pStyle w:val="Title"/>')));
    expect(document, contains('a &lt; b &amp; c'));
    expect(document, contains('<w:b/>'));
    expect(document, contains('<w:i/>'));
    expect(document, contains('<w:strike/>'));
    expect(document, contains('<w:highlight w:val="yellow"/>'));
    expect(document, contains('w:ascii="Courier New"'));
    expect(document, contains('<w:br/>'));
    expect(document, contains('[site](https://example.com?a=1&amp;b=2)'));
    expect(document, contains(' (p. 42)'));
    expect(document, contains('\$a&lt;b\$'));
    expect(document, contains('<w:pStyle w:val="Quote"/>'));
    expect(document, contains('<w:pBdr>'));
    expect(document, contains('&quot;field&quot;: &quot;tag&quot;'));
    expect(result.files['word/styles.xml'], contains('w:ascii="Georgia"'));
    expect(
      result.files['word/styles.xml'],
      contains('<w:spacing w:line="360" w:lineRule="auto"/>'),
    );
  });

  test('renders borderless properties and nested visible outline cuts', () {
    const childId = 'child-id';
    final child = _page(childId, 'child body');
    final result = _docx(
      _page(
        'root',
        'props',
        classIds: ['class-id'],
        properties: [
          const ExportPropertyValue(
            schemaId: 'label-id',
            schemaName: 'label',
            value: 'x',
          ),
          const ExportPropertyValue(
            schemaId: 'label-id',
            schemaName: 'label',
            value: 'y',
            metadata: {'since': 1962},
          ),
          const ExportPropertyValue(
            schemaId: 'empty-id',
            schemaName: 'empty',
            value: '',
          ),
        ],
      ),
      ExportContext(
        nameOf: (id) => id == 'class-id' ? 'person' : null,
        childrenOf: (id) => switch (id) {
          'root' => [child],
          childId => [child],
          _ => const [],
        },
      ),
      const ExportOptions(showTypeLabels: true),
    );
    final document = result.files['word/document.xml']!;
    expect(document, contains('<w:tbl>'));
    expect(document, contains('<w:insideH w:val="none"/>'));
    expect(document, contains('classNames'));
    expect(document, contains('person'));
    expect(document, contains('y (since 1962)'));
    expect(document, isNot(contains('>empty</w:t>')));
    expect(document, contains('<w:ilvl w:val="0"/>'));
    expect(document, contains('<w:ilvl w:val="1"/>'));
    expect(document, contains('![[child-id]]'));
  });
}

String? _noName(String id) => null;
