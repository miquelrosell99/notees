import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/services/export_document.dart';
import 'package:notees/domain/services/export_pdf.dart';

ExportDocument _document() => ExportDocument(
  nodeId: 'root',
  title: 'Real Render',
  rendersDocumentChrome: true,
  isClass: false,
  isEmbedded: false,
  parentId: null,
  blocks: [
    const ExportBlock(
      kind: 'paragraph',
      spans: [
        ExportSpan(kind: 'text', text: 'Body with '),
        ExportSpan(kind: 'text', text: 'bold', marks: ['bold']),
        ExportSpan(kind: 'text', text: ' italic', marks: ['italic']),
        ExportSpan(kind: 'text', text: ' code', marks: ['code']),
        ExportSpan(kind: 'mention', name: 'Mention', icon: 'note'),
        ExportSpan(kind: 'classLink', name: 'chip'),
        ExportSpan(
          kind: 'typedLink',
          verb: 'by',
          text: 'Author',
          locator: 'p. 1',
        ),
        ExportSpan(kind: 'math', text: 'x^2'),
      ],
    ),
    const ExportBlock(
      kind: 'quote',
      spans: [ExportSpan(kind: 'text', text: 'quoted')],
    ),
    const ExportBlock(kind: 'asset', assetId: 'image'),
    const ExportBlock(
      kind: 'query',
      queryAst: {'op': 'and', 'args': <dynamic>[]},
    ),
    const ExportBlock(kind: 'whiteboard', layout: {'nodes': <dynamic>[]}),
  ],
  properties: const [
    ExportDocumentProperty(
      schemaId: 'done',
      schemaName: 'Done',
      schemaType: 'boolean',
      value: true,
      display: '☑',
    ),
  ],
  classIds: ['research'],
  classNames: ['Research'],
  classColors: ['#aabbcc'],
  children: const [
    ExportDocumentChild(
      id: 'inline',
      title: 'Inline',
      isEmbedded: true,
      classIds: [],
      classNames: [],
      properties: [],
      blocks: [
        ExportBlock(
          kind: 'paragraph',
          spans: [ExportSpan(kind: 'text', text: 'inline body')],
        ),
      ],
      children: [],
    ),
    ExportDocumentChild(
      id: 'page',
      title: 'Child page',
      isEmbedded: false,
      classIds: [],
      classNames: [],
      properties: [],
      blocks: [
        ExportBlock(
          kind: 'paragraph',
          spans: [ExportSpan(kind: 'text', text: 'child body')],
        ),
      ],
      children: [],
    ),
  ],
  assetRefs: ['image'],
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final image = base64Decode(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  );

  for (final layout in ['notes', 'essay', 'academic']) {
    test(
      'renders a real PDF with the $layout theme and embedded assets',
      () async {
        final bytes = await renderExportDocumentToPdf(
          _document(),
          ExportOptions(
            layout: layout,
            pageFormat: layout == 'essay' ? 'letter' : 'a4',
            showTypeLabels: true,
          ),
          assetBytes: {'image': Uint8List.fromList(image)},
        );
        expect(utf8.decode(bytes.sublist(0, 5)), '%PDF-');
        expect(bytes.length, greaterThan(1000));
      },
    );
  }
}
