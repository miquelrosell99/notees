import 'dart:convert';
import 'dart:typed_data';

import 'package:archive/archive.dart';

import 'export_document.dart';

const _wordNamespace =
    'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const _codeFont = 'Courier New';

String _xml(String value) => value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

String _run(
  String text, {
  bool bold = false,
  bool italic = false,
  bool strike = false,
  bool highlight = false,
  bool code = false,
  bool lineBreakBefore = false,
  int? size,
}) {
  final properties = <String>[
    if (code)
      '<w:rFonts w:ascii="$_codeFont" w:hAnsi="$_codeFont" w:cs="$_codeFont"/>',
    if (bold) '<w:b/><w:bCs/>',
    if (italic) '<w:i/><w:iCs/>',
    if (strike) '<w:strike/>',
    if (highlight) '<w:highlight w:val="yellow"/>',
    if (size != null) '<w:sz w:val="$size"/><w:szCs w:val="$size"/>',
  ];
  return '<w:r>'
      '${properties.isEmpty ? '' : '<w:rPr>${properties.join()}</w:rPr>'}'
      '${lineBreakBefore ? '<w:br/>' : ''}'
      '${text.isEmpty ? '' : '<w:t xml:space="preserve">${_xml(text)}</w:t>'}'
      '</w:r>';
}

List<String> _renderSpan(ExportSpan span) {
  switch (span.kind) {
    case 'text':
      return [
        _run(
          span.text,
          bold: span.marks.contains('bold'),
          italic: span.marks.contains('italic'),
          strike: span.marks.contains('strike'),
          highlight: span.marks.contains('highlight'),
          code: span.marks.contains('code'),
        ),
      ];
    case 'hardBreak':
      return [_run('', lineBreakBefore: true)];
    case 'mention':
      return [_run(span.name)];
    case 'classLink':
      return [_run('#${span.name}')];
    case 'typedLink':
      return [
        _run(span.verb, bold: true),
        _run(' ${span.text}'),
        if (span.locator != null) _run(' (${span.locator})'),
      ];
    case 'math':
      return [_run('\$${span.text}\$')];
    default:
      throw ArgumentError('unknown export span ${span.kind}');
  }
}

List<String> _renderSpans(List<ExportSpan> spans) =>
    spans.expand(_renderSpan).toList();

String _paragraph(
  List<String> runs, {
  String? style,
  int? bullet,
  bool bordered = false,
}) {
  final properties = <String>[
    if (style != null) '<w:pStyle w:val="$style"/>',
    if (bordered)
      '<w:pBdr><w:top w:val="single" w:sz="4" w:color="999999"/>'
          '<w:left w:val="single" w:sz="4" w:color="999999"/>'
          '<w:bottom w:val="single" w:sz="4" w:color="999999"/>'
          '<w:right w:val="single" w:sz="4" w:color="999999"/></w:pBdr>',
    if (bullet != null)
      '<w:numPr><w:ilvl w:val="$bullet"/><w:numId w:val="1"/></w:numPr>',
  ];
  return '<w:p>'
      '${properties.isEmpty ? '' : '<w:pPr>${properties.join()}</w:pPr>'}'
      '${runs.join()}'
      '</w:p>';
}

List<String> _jsonRuns(dynamic payload) {
  final lines = const JsonEncoder.withIndent('  ').convert(payload).split('\n');
  return [
    for (var index = 0; index < lines.length; index++)
      _run(lines[index], code: true, size: 18, lineBreakBefore: index > 0),
  ];
}

List<String> _renderBlocks(List<ExportBlock> blocks, [int? bullet]) =>
    blocks.expand((block) {
      switch (block.kind) {
        case 'paragraph':
          return [_paragraph(_renderSpans(block.spans), bullet: bullet)];
        case 'quote':
          return [
            _paragraph(
              _renderSpans(block.spans),
              style: 'Quote',
              bullet: bullet,
            ),
          ];
        case 'heading':
          return [
            _paragraph(
              _renderSpans(block.spans),
              style: 'Heading2',
              bullet: bullet,
            ),
          ];
        case 'asset':
          return [
            _paragraph(
              [
                _run('Asset: ', bold: true),
                _run(block.assetId),
                if (block.assetPath != null)
                  _run(block.assetPath!, code: true, lineBreakBefore: true),
              ],
              bullet: bullet,
              bordered: true,
            ),
          ];
        case 'embed':
          if (block.inlined != null) {
            return _renderBlocks(block.inlined!.blocks, bullet);
          }
          final text =
              block.redactedLabel ??
              (block.linkName != null
                  ? '${block.linkName} (${block.linkPath})'
                  : '![[${block.nodeId}]]');
          return [
            _paragraph([_run(text)], bullet: bullet),
          ];
        case 'query':
          return [_paragraph(_jsonRuns(block.queryAst), bullet: bullet)];
        case 'whiteboard':
          return [_paragraph(_jsonRuns(block.layout), bullet: bullet)];
        case 'rule':
          return [
            _paragraph([_run('---')], bullet: bullet),
          ];
        default:
          throw ArgumentError('unknown export block ${block.kind}');
      }
    }).toList();

String _renderPropertyText(ExportDocumentProperty property) {
  var base = property.display;
  if (base.isEmpty && property.value == null) base = 'null';
  return '$base${qualifierTail(property)}';
}

String? _renderPropertiesTable(ExportDocument document, ExportOptions options) {
  final rows = <({String label, List<String> values})>[];
  if (options.showTypeLabels && document.classNames.isNotEmpty) {
    rows.add((label: 'classNames', values: document.classNames));
  }
  final visible = document.properties.where(
    (property) =>
        !options.hideEmptyProperties || !isEmptyPropertyValue(property.value),
  );
  final bySchema = <String, List<ExportDocumentProperty>>{};
  for (final property in visible) {
    (bySchema[property.schemaName] ??= []).add(property);
  }
  for (final entry in bySchema.entries) {
    rows.add((
      label: entry.key,
      values: entry.value.map(_renderPropertyText).toList(),
    ));
  }
  if (rows.isEmpty) return null;
  const noBorders =
      '<w:tblBorders><w:top w:val="none"/><w:left w:val="none"/>'
      '<w:bottom w:val="none"/><w:right w:val="none"/>'
      '<w:insideH w:val="none"/><w:insideV w:val="none"/></w:tblBorders>';
  final tableRows = rows.map((row) {
    final labelCell =
        '<w:tc><w:tcPr><w:tcW w:w="1250" w:type="pct"/></w:tcPr>'
        '${_paragraph([_run(row.label, bold: true)])}</w:tc>';
    final valueCell =
        '<w:tc><w:tcPr><w:tcW w:w="3750" w:type="pct"/></w:tcPr>'
        '${row.values.map((value) => _paragraph([_run(value)])).join()}</w:tc>';
    return '<w:tr>$labelCell$valueCell</w:tr>';
  });
  return '<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/>$noBorders</w:tblPr>'
      '<w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="7200"/></w:tblGrid>'
      '${tableRows.join()}</w:tbl>';
}

List<String> _renderOutline(List<ExportDocumentChild> children, int level) =>
    children.expand((child) {
      if (child.cut != null) {
        return [
          _paragraph([_run('![[${child.id}]]')], bullet: level),
        ];
      }
      return [
        ..._renderBlocks(child.blocks, level),
        ..._renderOutline(child.children, level + 1),
      ];
    }).toList();

String _styles(ExportOptions options) {
  final font = options.layout == 'notes' ? 'Calibri' : 'Georgia';
  final spacing = options.layout == 'notes' ? 276 : 360;
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      '<w:styles xmlns:w="$_wordNamespace">'
      '<w:docDefaults><w:rPrDefault><w:rPr>'
      '<w:rFonts w:ascii="$font" w:hAnsi="$font" w:cs="$font"/>'
      '<w:sz w:val="22"/><w:szCs w:val="22"/>'
      '</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>'
      '<w:spacing w:line="$spacing" w:lineRule="auto"/>'
      '</w:pPr></w:pPrDefault></w:docDefaults>'
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
      '<w:name w:val="Normal"/></w:style>'
      '<w:style w:type="paragraph" w:styleId="Title">'
      '<w:name w:val="Title"/><w:basedOn w:val="Normal"/>'
      '<w:next w:val="Normal"/><w:pPr><w:spacing w:after="240"/>'
      '<w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:bCs/>'
      '<w:sz w:val="52"/><w:szCs w:val="52"/></w:rPr></w:style>'
      '<w:style w:type="paragraph" w:styleId="Heading2">'
      '<w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>'
      '<w:next w:val="Normal"/><w:pPr><w:keepNext/>'
      '<w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="1"/>'
      '</w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="32"/>'
      '<w:szCs w:val="32"/></w:rPr></w:style>'
      '<w:style w:type="paragraph" w:styleId="Quote">'
      '<w:name w:val="Quote"/><w:basedOn w:val="Normal"/>'
      '<w:next w:val="Normal"/><w:pPr><w:ind w:left="480"/></w:pPr>'
      '<w:rPr><w:i/><w:iCs/></w:rPr></w:style></w:styles>';
}

String _numbering() {
  final levels = List.generate(
    9,
    (level) =>
        '<w:lvl w:ilvl="$level"><w:start w:val="1"/>'
        '<w:numFmt w:val="bullet"/><w:lvlText w:val="•"/>'
        '<w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (level + 1)}" w:hanging="360"/>'
        '</w:pPr></w:lvl>',
  );
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      '<w:numbering xmlns:w="$_wordNamespace">'
      '<w:abstractNum w:abstractNumId="0">${levels.join()}</w:abstractNum>'
      '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
      '</w:numbering>';
}

String _contentTypes() =>
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
    '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>'
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
    '</Types>';

const _rootRelationships =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
    '</Relationships>';

const _documentRelationships =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>'
    '</Relationships>';

Uint8List renderExportDocumentToDocx(
  ExportDocument document,
  ExportOptions options,
) {
  final children = <String>[];
  if (document.rendersDocumentChrome) {
    final title = document.title.isEmpty ? document.nodeId : document.title;
    children.add(_paragraph([_run(title)], style: 'Title'));
  }
  final properties = _renderPropertiesTable(document, options);
  if (properties != null) children.add(properties);
  children.addAll(_renderBlocks(withoutLeadingTitle(document)));
  children.addAll(_renderOutline(document.children, 0));
  final body =
      '${children.join()}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
      '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" '
      'w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>';
  final documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      '<w:document xmlns:w="$_wordNamespace"><w:body>$body</w:body></w:document>';
  final title = _xml(document.title.isEmpty ? document.nodeId : document.title);
  final coreXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      '<cp:coreProperties '
      'xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
      'xmlns:dc="http://purl.org/dc/elements/1.1/">'
      '<dc:title>$title</dc:title><dc:creator>Notees</dc:creator>'
      '</cp:coreProperties>';
  final archive = Archive();
  void add(String name, String content) {
    final bytes = utf8.encode(content);
    archive.addFile(ArchiveFile(name, bytes.length, bytes));
  }

  add('[Content_Types].xml', _contentTypes());
  add('_rels/.rels', _rootRelationships);
  add('docProps/core.xml', coreXml);
  add('word/document.xml', documentXml);
  add('word/styles.xml', _styles(options));
  add('word/numbering.xml', _numbering());
  add('word/_rels/document.xml.rels', _documentRelationships);
  return Uint8List.fromList(ZipEncoder().encode(archive)!);
}
