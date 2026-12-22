import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:pdf/pdf.dart';
import 'package:pdf/widgets.dart' as pw;

import 'export_document.dart';

class _PdfFonts {
  const _PdfFonts({
    required this.regular,
    required this.bold,
    required this.italic,
    required this.boldItalic,
    required this.mdi,
  });

  final pw.Font regular;
  final pw.Font bold;
  final pw.Font italic;
  final pw.Font boldItalic;
  final pw.Font mdi;
}

Future<_PdfFonts>? _fontFuture;

Future<_PdfFonts> _loadFonts() => _fontFuture ??= _readFonts();

Future<_PdfFonts> _readFonts() async {
  Future<pw.Font> font(String name) async =>
      pw.Font.ttf(await rootBundle.load('assets/fonts/$name'));
  final regular = await font('Gentium-Regular.ttf');
  final bold = await font('Gentium-Bold.ttf');
  final italic = await font('Gentium-Italic.ttf');
  final boldItalic = await font('Gentium-BoldItalic.ttf');
  final mdi = pw.Font.ttf(
    await rootBundle.load(
      'packages/material_design_icons_flutter/lib/fonts/materialdesignicons-webfont.ttf',
    ),
  );
  return _PdfFonts(
    regular: regular,
    bold: bold,
    italic: italic,
    boldItalic: boldItalic,
    mdi: mdi,
  );
}

class _PdfTheme {
  const _PdfTheme({
    required this.fonts,
    required this.margin,
    required this.bodySize,
    required this.lineHeight,
    required this.titleSize,
    required this.text,
    required this.muted,
    required this.accent,
    required this.paper,
    required this.surfaceVariant,
    required this.pill,
    required this.pillText,
    required this.rule,
    required this.highlight,
    required this.bullets,
    required this.twoColumns,
    required this.numbered,
    required this.sansTitle,
    required this.columnGap,
  });

  final _PdfFonts fonts;
  final pw.EdgeInsets margin;
  final double bodySize;
  final double lineHeight;
  final double titleSize;
  final PdfColor text;
  final PdfColor muted;
  final PdfColor accent;
  final PdfColor paper;
  final PdfColor surfaceVariant;
  final PdfColor pill;
  final PdfColor pillText;
  final PdfColor rule;
  final PdfColor highlight;
  final bool bullets;
  final bool twoColumns;
  final bool numbered;
  final bool sansTitle;
  final double columnGap;
}

_PdfTheme _theme(String layout, _PdfFonts fonts) {
  final notes = layout == 'notes';
  final academic = layout == 'academic';
  return _PdfTheme(
    fonts: fonts,
    margin: notes
        ? const pw.EdgeInsets.all(56)
        : academic
        ? const pw.EdgeInsets.only(top: 48, bottom: 48, left: 46, right: 46)
        : const pw.EdgeInsets.all(72),
    bodySize: notes
        ? 10.5
        : academic
        ? 9.5
        : 11,
    lineHeight: notes
        ? 1.6
        : academic
        ? 1.5
        : 1.75,
    titleSize: notes
        ? 22
        : academic
        ? 18
        : 24,
    text: notes ? PdfColor.fromHex('#221a13') : PdfColor.fromHex('#1a1a1a'),
    muted: notes ? PdfColor.fromHex('#5c544c') : PdfColor.fromHex('#5c5c5c'),
    accent: PdfColor.fromHex(
      notes
          ? '#404040'
          : academic
          ? '#1a1a1a'
          : '#404040',
    ),
    paper: notes ? PdfColor.fromHex('#f7f4ec') : PdfColors.white,
    surfaceVariant: notes
        ? PdfColor.fromHex('#edeae2')
        : PdfColor.fromHex('#f5f5f5'),
    pill: notes ? PdfColor.fromHex('#edeae2') : PdfColor.fromHex('#f5f5f5'),
    pillText: notes ? PdfColor.fromHex('#5c544c') : PdfColor.fromHex('#5c5c5c'),
    rule: notes
        ? PdfColor.fromHex('#e8e6e3')
        : PdfColor.fromHex(academic ? '#dcdcdc' : '#e3e3e3'),
    highlight: PdfColor.fromHex('#ece4b8'),
    bullets: notes,
    twoColumns: academic,
    numbered: academic,
    sansTitle: notes,
    columnGap: academic ? 16 : 18,
  );
}

pw.TextStyle _style(
  _PdfTheme theme, {
  double? size,
  PdfColor? color,
  bool bold = false,
  bool italic = false,
  bool strike = false,
  bool underline = false,
  bool code = false,
  PdfColor? background,
  bool sans = false,
  bool mdi = false,
}) {
  final decoration = <pw.TextDecoration>[
    if (strike) pw.TextDecoration.lineThrough,
    if (underline) pw.TextDecoration.underline,
  ];
  return pw.TextStyle(
    fontNormal: mdi
        ? theme.fonts.mdi
        : code
        ? pw.Font.courier()
        : sans
        ? pw.Font.helvetica()
        : theme.fonts.regular,
    fontBold: mdi
        ? theme.fonts.mdi
        : code
        ? pw.Font.courierBold()
        : sans
        ? pw.Font.helveticaBold()
        : theme.fonts.bold,
    fontItalic: mdi
        ? theme.fonts.mdi
        : code
        ? pw.Font.courierOblique()
        : sans
        ? pw.Font.helveticaOblique()
        : theme.fonts.italic,
    fontBoldItalic: mdi
        ? theme.fonts.mdi
        : code
        ? pw.Font.courierBoldOblique()
        : sans
        ? pw.Font.helveticaBoldOblique()
        : theme.fonts.boldItalic,
    fontFallback: [theme.fonts.regular],
    fontSize: size ?? theme.bodySize,
    height: theme.lineHeight,
    color: color ?? theme.text,
    fontWeight: bold ? pw.FontWeight.bold : pw.FontWeight.normal,
    fontStyle: italic ? pw.FontStyle.italic : pw.FontStyle.normal,
    decoration: decoration.isEmpty
        ? pw.TextDecoration.none
        : pw.TextDecoration.combine(decoration),
    background: background == null ? null : pw.BoxDecoration(color: background),
  );
}

pw.TextSpan _span(ExportSpan span, _PdfTheme theme) {
  if (span.kind == 'text') {
    return pw.TextSpan(
      text: span.text,
      style: _style(
        theme,
        bold: span.marks.contains('bold'),
        italic: span.marks.contains('italic'),
        strike: span.marks.contains('strike'),
        code: span.marks.contains('code'),
        background: span.marks.contains('highlight')
            ? theme.highlight
            : span.marks.contains('code')
            ? theme.surfaceVariant
            : null,
        size: span.marks.contains('code') ? theme.bodySize - 1.5 : null,
      ),
    );
  }
  switch (span.kind) {
    case 'hardBreak':
      return const pw.TextSpan(text: '\n');
    case 'mention':
      final icon = span.icon == null ? null : MdiIcons.fromString(span.icon!);
      return pw.TextSpan(
        style: _style(theme, color: theme.accent, underline: true),
        children: [
          if (icon != null)
            pw.TextSpan(
              text: '${String.fromCharCode(icon.codePoint)} ',
              style: _style(theme, color: theme.accent, mdi: true),
            ),
          pw.TextSpan(text: span.name),
        ],
      );
    case 'classLink':
      return pw.TextSpan(
        text: '#${span.name}',
        style: _style(
          theme,
          color: theme.pillText,
          background: theme.pill,
          size: theme.bodySize - 1.5,
        ),
      );
    case 'typedLink':
      return pw.TextSpan(
        children: [
          pw.TextSpan(
            text: span.verb,
            style: _style(theme, bold: true, color: theme.accent),
          ),
          pw.TextSpan(text: ' ${span.text}'),
          if (span.locator != null) pw.TextSpan(text: ' (${span.locator})'),
        ],
      );
    case 'math':
      return pw.TextSpan(
        text: '\$${span.text}\$',
        style: _style(theme, code: true, size: theme.bodySize - 1.5),
      );
    default:
      throw ArgumentError('unknown export span ${span.kind}');
  }
}

pw.RichText _richText(List<ExportSpan> spans, _PdfTheme theme) => pw.RichText(
  text: pw.TextSpan(children: [for (final span in spans) _span(span, theme)]),
);

pw.Widget _textRow(List<ExportSpan> spans, _PdfTheme theme) {
  final text = _richText(spans, theme);
  if (!theme.bullets) return text;
  return pw.Row(
    crossAxisAlignment: pw.CrossAxisAlignment.start,
    children: [
      pw.SizedBox(width: 12, child: pw.Text('•', style: _style(theme))),
      pw.Expanded(child: text),
    ],
  );
}

pw.Widget _boxed(String text, _PdfTheme theme, {bool mono = false}) =>
    pw.Container(
      margin: const pw.EdgeInsets.only(bottom: 10),
      padding: const pw.EdgeInsets.all(10),
      decoration: pw.BoxDecoration(
        color: theme.surfaceVariant,
        border: pw.Border.all(color: theme.rule),
      ),
      child: pw.Text(
        text,
        style: _style(
          theme,
          code: mono,
          size: mono ? theme.bodySize - 2.5 : null,
        ),
      ),
    );

List<pw.Widget> _blocks(
  List<ExportBlock> blocks,
  _PdfTheme theme, [
  Map<String, Uint8List> assetBytes = const {},
]) => [
  for (final block in blocks)
    switch (block.kind) {
      'paragraph' => pw.Padding(
        padding: const pw.EdgeInsets.only(bottom: 8),
        child: _textRow(block.spans, theme),
      ),
      'quote' => pw.Container(
        margin: const pw.EdgeInsets.only(bottom: 8),
        padding: const pw.EdgeInsets.only(left: 10),
        decoration: pw.BoxDecoration(
          border: pw.Border(left: pw.BorderSide(color: theme.rule, width: 2)),
        ),
        child: _richText(block.spans, theme),
      ),
      'heading' => pw.Padding(
        padding: const pw.EdgeInsets.only(top: 6, bottom: 2),
        child: _richText(block.spans, theme),
      ),
      'asset' => _assetBlock(block, theme, assetBytes),
      'embed' =>
        block.inlined != null
            ? pw.Container(
                margin: const pw.EdgeInsets.only(bottom: 8),
                padding: const pw.EdgeInsets.only(left: 10),
                decoration: pw.BoxDecoration(
                  border: pw.Border(
                    left: pw.BorderSide(color: theme.rule, width: 2),
                  ),
                ),
                child: pw.Column(
                  children: _blocks(block.inlined!.blocks, theme, assetBytes),
                ),
              )
            : _textRow([
                ExportSpan(
                  kind: 'text',
                  text:
                      block.redactedLabel ??
                      (block.linkName != null
                          ? '→ ${block.linkName} (${block.linkPath})'
                          : '![[${block.nodeId}]]'),
                ),
              ], theme),
      'query' => _boxed(
        const JsonEncoder.withIndent('  ').convert(block.queryAst),
        theme,
        mono: true,
      ),
      'whiteboard' => _boxed(
        const JsonEncoder.withIndent('  ').convert(block.layout),
        theme,
        mono: true,
      ),
      'rule' => pw.Container(
        margin: const pw.EdgeInsets.only(top: 6, bottom: 10),
        decoration: pw.BoxDecoration(
          border: pw.Border(top: pw.BorderSide(color: theme.rule)),
        ),
      ),
      _ => throw ArgumentError('unknown export block ${block.kind}'),
    },
];

pw.Widget _assetBlock(
  ExportBlock block,
  _PdfTheme theme,
  Map<String, Uint8List> assetBytes,
) {
  final bytes = assetBytes[block.assetId];
  if (bytes != null) {
    return pw.Center(
      child: pw.Padding(
        padding: const pw.EdgeInsets.only(bottom: 10),
        child: pw.Image(
          pw.MemoryImage(bytes),
          height: 340,
          fit: pw.BoxFit.contain,
        ),
      ),
    );
  }
  final shortId = block.assetId.length > 8
      ? block.assetId.substring(0, 8)
      : block.assetId;
  return _boxed('asset · $shortId', theme);
}

pw.Widget _pills(List<String> names, List<String?>? colors, _PdfTheme theme) {
  if (names.isEmpty) return pw.SizedBox();
  return pw.Wrap(
    spacing: 3,
    runSpacing: 3,
    children: [
      _pill(names.first, colors?.firstOrNull, theme),
      if (names.length > 1)
        pw.Text(
          '+${names.length - 1}',
          style: _style(theme, color: theme.muted, size: theme.bodySize - 3),
        ),
    ],
  );
}

pw.Widget _pill(String name, String? color, _PdfTheme theme) {
  final background = color == null ? theme.pill : PdfColor.fromHex(color);
  final number = color == null
      ? 0
      : int.tryParse(color.replaceFirst('#', ''), radix: 16) ?? 0;
  final luminance = color == null
      ? 0
      : (0.299 * ((number >> 16) & 255) +
                0.587 * ((number >> 8) & 255) +
                0.114 * (number & 255)) /
            255;
  return pw.Container(
    height: theme.bodySize + 2,
    padding: const pw.EdgeInsets.symmetric(horizontal: 5),
    decoration: pw.BoxDecoration(
      color: background,
      borderRadius: pw.BorderRadius.circular(4),
    ),
    child: pw.Text(
      name,
      style: _style(
        theme,
        size: theme.bodySize - 3,
        color: color == null
            ? theme.pillText
            : luminance > 0.45
            ? PdfColor.fromHex('#221a13')
            : PdfColors.white,
      ),
    ),
  );
}

pw.Widget _checkbox(bool checked, _PdfTheme theme) => pw.SizedBox(
  width: 11,
  height: 11,
  child: pw.Stack(
    children: [
      pw.Container(
        width: 11,
        height: 11,
        decoration: pw.BoxDecoration(border: pw.Border.all(color: theme.text)),
      ),
      if (checked) ...[
        pw.Positioned(
          left: 2,
          bottom: 3,
          child: pw.Transform.rotate(
            angle: -0.65,
            child: pw.Container(width: 4, height: 1.4, color: theme.text),
          ),
        ),
        pw.Positioned(
          left: 4,
          bottom: 4,
          child: pw.Transform.rotate(
            angle: 0.75,
            child: pw.Container(width: 7, height: 1.4, color: theme.text),
          ),
        ),
      ],
    ],
  ),
);

pw.Widget _header(
  ExportDocument document,
  ExportOptions options,
  _PdfTheme theme,
) {
  final rows = <pw.TableRow>[];
  void row(String label, pw.Widget value) {
    rows.add(
      pw.TableRow(
        children: [
          pw.Padding(
            padding: const pw.EdgeInsets.only(bottom: 3),
            child: pw.Text(
              label,
              style: _style(
                theme,
                size: theme.bodySize - 2,
                color: theme.muted,
              ),
            ),
          ),
          pw.Padding(
            padding: const pw.EdgeInsets.only(bottom: 3),
            child: value,
          ),
        ],
      ),
    );
  }

  if (options.showTypeLabels && document.classNames.isNotEmpty) {
    row('Classes', _pills(document.classNames, document.classColors, theme));
  }
  for (final property in document.properties) {
    if (options.hideEmptyProperties && isEmptyPropertyValue(property.value)) {
      continue;
    }
    if (property.schemaType == 'boolean' && property.value is bool) {
      row(property.schemaName, _checkbox(property.value == true, theme));
    } else {
      var display = property.display;
      if (display.isEmpty && property.value == null) display = 'null';
      row(
        property.schemaName,
        pw.Text(
          '$display${qualifierTail(property)}',
          style: _style(theme, size: theme.bodySize - 1),
        ),
      );
    }
  }
  return pw.Column(
    crossAxisAlignment: pw.CrossAxisAlignment.start,
    children: [
      if (document.rendersDocumentChrome)
        pw.Padding(
          padding: const pw.EdgeInsets.only(bottom: 10),
          child: pw.Text(
            document.title.isEmpty ? document.nodeId : document.title,
            style: _style(
              theme,
              size: theme.titleSize,
              bold: !theme.sansTitle,
              sans: theme.sansTitle,
            ),
          ),
        ),
      if (rows.isNotEmpty)
        pw.Container(
          margin: const pw.EdgeInsets.only(bottom: 14),
          padding: const pw.EdgeInsets.only(top: 8),
          decoration: pw.BoxDecoration(
            border: pw.Border(top: pw.BorderSide(color: theme.rule)),
          ),
          child: pw.Table(
            columnWidths: const {
              0: pw.FlexColumnWidth(0.32),
              1: pw.FlexColumnWidth(0.68),
            },
            children: rows,
          ),
        ),
    ],
  );
}

List<ExportDocumentChild> _childPagesOf(List<ExportDocumentChild> children) {
  final out = <ExportDocumentChild>[];
  void walk(List<ExportDocumentChild> rows) {
    for (final row in rows) {
      if (!row.isEmbedded) {
        out.add(row);
      } else {
        walk(row.children);
      }
    }
  }

  walk(children);
  return out;
}

pw.Widget _inlineChildren(
  List<ExportDocumentChild> children,
  ExportOptions options,
  _PdfTheme theme, [
  Map<String, Uint8List> assetBytes = const {},
]) {
  final inline = children.where((child) => child.isEmbedded).toList();
  if (inline.isEmpty) return pw.SizedBox();
  return pw.Padding(
    padding: const pw.EdgeInsets.only(left: 14, bottom: 8),
    child: pw.Column(
      children: [
        for (final child in inline)
          if (child.cut != null)
            pw.Text(
              '![[${child.id}]]',
              style: _style(
                theme,
                code: true,
                color: theme.muted,
                size: theme.bodySize - 2,
              ),
            )
          else
            pw.Row(
              crossAxisAlignment: pw.CrossAxisAlignment.start,
              children: [
                pw.Expanded(
                  child: pw.Column(
                    children: [
                      ..._blocks(child.blocks, theme, assetBytes),
                      _inlineChildren(
                        child.children,
                        options,
                        theme,
                        assetBytes,
                      ),
                    ],
                  ),
                ),
                if (options.showTypeLabels)
                  _pills(child.classNames, child.classColors, theme),
              ],
            ),
      ],
    ),
  );
}

pw.Widget _outlineChild(
  ExportDocumentChild child,
  List<String> numbering,
  ExportOptions options,
  _PdfTheme theme, [
  Map<String, Uint8List> assetBytes = const {},
]) {
  if (child.cut != null) {
    return pw.Text(
      '![[${child.id}]]',
      style: _style(
        theme,
        code: true,
        color: theme.muted,
        size: theme.bodySize - 2,
      ),
    );
  }
  final number = theme.numbered && numbering.isNotEmpty
      ? '${numbering.join('.')}. '
      : '';
  final childPages = _childPagesOf(child.children);
  return pw.Container(
    margin: const pw.EdgeInsets.only(bottom: 6),
    child: pw.Column(
      children: [
        pw.Row(
          crossAxisAlignment: pw.CrossAxisAlignment.start,
          children: [
            pw.Expanded(
              child: pw.RichText(
                text: pw.TextSpan(
                  children: [
                    if (number.isNotEmpty)
                      pw.TextSpan(
                        text: number,
                        style: _style(theme, color: theme.muted),
                      ),
                    pw.TextSpan(
                      text: child.title.isEmpty ? child.id : child.title,
                      style: _style(
                        theme,
                        size: theme.bodySize + 1,
                        bold: true,
                      ),
                    ),
                  ],
                ),
              ),
            ),
            if (options.showTypeLabels)
              _pills(child.classNames, child.classColors, theme),
          ],
        ),
        ..._blocks(
          withoutLeadingTitleBlocks(child.title, child.blocks),
          theme,
          assetBytes,
        ),
        _inlineChildren(child.children, options, theme, assetBytes),
        if (childPages.isNotEmpty)
          pw.Padding(
            padding: const pw.EdgeInsets.only(top: 2, left: 10),
            child: pw.Column(
              children: [
                for (var index = 0; index < childPages.length; index++)
                  _outlineChild(
                    childPages[index],
                    [...numbering, '${index + 1}'],
                    options,
                    theme,
                    assetBytes,
                  ),
              ],
            ),
          ),
      ],
    ),
  );
}

pw.Widget _outline(
  List<ExportDocumentChild> children,
  ExportOptions options,
  _PdfTheme theme, [
  Map<String, Uint8List> assetBytes = const {},
]) {
  final pages = _childPagesOf(children);
  if (pages.isEmpty) return pw.SizedBox();
  return pw.Padding(
    padding: const pw.EdgeInsets.only(top: 10),
    child: pw.Column(
      children: [
        for (var index = 0; index < pages.length; index++)
          _outlineChild(
            pages[index],
            theme.numbered ? ['${index + 1}'] : const [],
            options,
            theme,
            assetBytes,
          ),
      ],
    ),
  );
}

Future<Uint8List> renderExportDocumentToPdf(
  ExportDocument document,
  ExportOptions options, {
  Map<String, Uint8List> assetBytes = const {},
}) async {
  final theme = _theme(options.layout, await _loadFonts());
  final body = withoutLeadingTitle(document);
  final midpoint = (body.length / 2).ceil();
  final pageFormat = options.pageFormat == 'letter'
      ? PdfPageFormat.letter
      : PdfPageFormat.a4;
  final pdf = pw.Document(
    title: document.title.isEmpty ? document.nodeId : document.title,
    author: 'Notees',
  );
  pdf.addPage(
    pw.MultiPage(
      pageTheme: pw.PageTheme(
        pageFormat: pageFormat,
        margin: theme.margin,
        buildBackground: (_) => pw.FullPage(
          ignoreMargins: true,
          child: pw.Container(color: theme.paper),
        ),
      ),
      build: (_) => [
        _header(document, options, theme),
        if (theme.twoColumns)
          pw.Row(
            crossAxisAlignment: pw.CrossAxisAlignment.start,
            children: [
              pw.Expanded(
                child: pw.Column(
                  children: _blocks(
                    body.take(midpoint).toList(),
                    theme,
                    assetBytes,
                  ),
                ),
              ),
              pw.SizedBox(width: theme.columnGap),
              pw.Expanded(
                child: pw.Column(
                  children: _blocks(
                    body.skip(midpoint).toList(),
                    theme,
                    assetBytes,
                  ),
                ),
              ),
            ],
          )
        else
          ..._blocks(body, theme, assetBytes),
        _inlineChildren(document.children, options, theme, assetBytes),
        _outline(document.children, options, theme, assetBytes),
      ],
    ),
  );
  return pdf.save();
}
