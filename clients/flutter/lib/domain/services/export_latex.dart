import 'dart:convert';

import '../../core/constants/system.dart';
import '../models/content/markdown_links.dart';
import 'export_document.dart';
import 'source_service.dart';

const _latexEscapes = <String, String>{
  '\\': r'\textbackslash{}',
  '%': r'\%',
  '&': r'\&',
  '_': r'\_',
  '#': r'\#',
  r'$': r'\$',
  '{': r'\{',
  '}': r'\}',
  '~': r'\textasciitilde{}',
  '^': r'\textasciicircum{}',
};

String escapeLatex(String text) => text.replaceAllMapped(
  RegExp(r'[\\%&_#$~^{}]'),
  (match) => _latexEscapes[match[0]!]!,
);

String _renderPreamble(ExportOptions options) => [
  options.layout == 'academic'
      ? r'\documentclass[11pt,twocolumn]{article}'
      : r'\documentclass[11pt]{article}',
  r'\usepackage[T1]{fontenc}',
  r'\usepackage[a4paper,margin=2.5cm]{geometry}',
  r'\usepackage{amsmath}',
  r'\usepackage{xcolor}',
  r'\definecolor{noteeshighlight}{HTML}{ECE4B8}',
  r'\usepackage[normalem]{ulem}',
  r'\usepackage[hidelinks]{hyperref}',
  '',
  r'\setlength{\parindent}{0pt}',
  r'\setlength{\parskip}{6pt plus 2pt}',
].join('\n');

String _renderMarkedText(String text, List<String> marks) {
  var out = marks.contains('code')
      ? '\\texttt{${escapeLatex(text)}}'
      : escapeLatex(text);
  if (marks.contains('highlight')) {
    out = '\\colorbox{noteeshighlight}{$out}';
  }
  if (marks.contains('strike')) out = '\\sout{$out}';
  if (marks.contains('italic')) out = '\\emph{$out}';
  if (marks.contains('bold')) out = '\\textbf{$out}';
  return out;
}

String _renderSpan(ExportSpan span) {
  switch (span.kind) {
    case 'text':
      final segments = splitMarkdownLinks(span.text);
      if (segments.length == 1 && segments.first is MarkdownPlainText) {
        return _renderMarkedText(span.text, span.marks);
      }
      return segments
          .map(
            (segment) => segment is MarkdownLink
                ? '\\href{${escapeLatex(segment.href)}}{${_renderMarkedText(segment.text, span.marks)}}'
                : _renderMarkedText(segment.text, span.marks),
          )
          .join();
    case 'hardBreak':
      return '\\\\\n';
    case 'mention':
      return span.linkPath != null
          ? '[${escapeLatex(span.name)}](${escapeLatex(span.linkPath!)})'
          : escapeLatex(span.name);
    case 'classLink':
      return '#${escapeLatex(span.name)}';
    case 'typedLink':
      final locator = span.locator == null
          ? ''
          : ' (${escapeLatex(span.locator!)})';
      return '\\textbf{${escapeLatex(span.verb)}} ${escapeLatex(span.text)}$locator';
    case 'math':
      return '\$${span.text}\$';
    default:
      throw ArgumentError('unknown export span ${span.kind}');
  }
}

String _renderSpans(List<ExportSpan> spans) => spans.map(_renderSpan).join();

String _renderBlocks(List<ExportBlock> blocks) => blocks
    .map((block) {
      switch (block.kind) {
        case 'paragraph':
          return _renderSpans(block.spans);
        case 'quote':
          return '\\begin{quote}\n${_renderSpans(block.spans)}\n\\end{quote}';
        case 'heading':
          return '\\subsection*{${_renderSpans(block.spans)}}';
        case 'asset':
          final label = 'Asset: \\texttt{${escapeLatex(block.assetId)}}';
          final inner = block.assetPath == null
              ? label
              : '$label\\\\\n\\texttt{${escapeLatex(block.assetPath!)}}';
          return '\\fbox{\\parbox{0.9\\linewidth}{$inner}}';
        case 'embed':
          if (block.inlined != null) {
            return _renderBlocks(block.inlined!.blocks);
          }
          if (block.redactedLabel != null) {
            return escapeLatex(block.redactedLabel!);
          }
          if (block.linkName != null) {
            return '[${escapeLatex(block.linkName!)}](${escapeLatex(block.linkPath!)})';
          }
          return '![[${block.nodeId}]]';
        case 'query':
          return '\\begin{verbatim}\n${const JsonEncoder.withIndent('  ').convert(block.queryAst)}\n\\end{verbatim}';
        case 'whiteboard':
          return '\\begin{verbatim}\n${const JsonEncoder.withIndent('  ').convert(block.layout)}\n\\end{verbatim}';
        case 'rule':
          return '---';
        default:
          throw ArgumentError('unknown export block ${block.kind}');
      }
    })
    .join('\n\n');

String _renderPropertyText(ExportDocumentProperty property) {
  var base = property.display;
  if (base.isEmpty && property.value == null) base = 'null';
  return '$base${qualifierTail(property)}';
}

String _renderProperties(ExportDocument document, ExportOptions options) {
  final rows = <String>[];
  if (options.showTypeLabels && document.classNames.isNotEmpty) {
    rows.add(
      '\\paragraph*{classNames} ${document.classNames.map(escapeLatex).join(', ')}',
    );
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
    rows.add(
      '\\paragraph*{${escapeLatex(entry.key)}} ${entry.value.map((value) => escapeLatex(_renderPropertyText(value))).join('; ')}',
    );
  }
  return rows.join('\n\n');
}

String _renderOutline(List<ExportDocumentChild> children) {
  final items = children.map((child) {
    if (child.cut != null) return '\\item ![[${child.id}]]';
    final parts = <String>[
      if (child.blocks.isNotEmpty) _renderBlocks(child.blocks),
      if (child.children.isNotEmpty) _renderOutline(child.children),
    ];
    return '\\item ${parts.join('\n\n')}';
  });
  return '\\begin{itemize}\n${items.join('\n')}\n\\end{itemize}';
}

class _LatexSource {
  const _LatexSource({
    required this.key,
    required this.title,
    required this.authors,
    required this.year,
  });

  final String key;
  final String title;
  final String authors;
  final int? year;
}

final _sourceClassById = <String, String>{
  for (final entry in sourceTypeClassUuids.entries) entry.value: entry.key,
};

String _formatCitationName(String literal) {
  final name = literal.trim().replaceAll(RegExp(r'\s+'), ' ');
  if (name.isEmpty) return '';
  final comma = name.indexOf(',');
  if (comma >= 0) {
    final family = name.substring(0, comma).trim();
    final given = name.substring(comma + 1).trim();
    return given.isEmpty ? family : '$family, $given';
  }
  final words = name.split(' ');
  if (words.length == 1) return name;
  return '${words.last}, ${words.take(words.length - 1).join(' ')}';
}

List<String> _textLiterals(
  List<ExportDocumentProperty> properties,
  String schemaId,
) => [
  for (final property in properties)
    if (property.schemaId == schemaId)
      for (final value
          in property.value is List ? property.value as List : [property.value])
        if (value is String && value.trim().isNotEmpty) value,
];

List<String> _linkedAuthorNames(List<ExportDocumentProperty> properties) {
  final names = <String>[];
  for (final property in properties) {
    if (property.schemaId != SystemPropertyUuids.linkedAuthors) continue;
    final values = property.value is List
        ? property.value as List
        : [property.value];
    for (var index = 0; index < values.length; index++) {
      final value = values[index];
      if (value is! Map || value['nodeId'] is! String) continue;
      final entries = property.displayEntries;
      final label = values.length > 1 && entries != null
          ? entries[index]
          : property.display;
      if (label != null && label.trim().isNotEmpty) names.add(label);
    }
  }
  return names;
}

int? _publicationYear(List<ExportDocumentProperty> properties) {
  for (final property in properties) {
    if (property.schemaId != SystemPropertyUuids.publicationDate) continue;
    final value = property.value;
    final text = value is String
        ? value
        : value is Map && value['nodeId'] is String
        ? property.display
        : null;
    if (text == null) return null;
    return int.tryParse(RegExp(r'(\d{4})').firstMatch(text)?[1] ?? '');
  }
  return null;
}

_LatexSource? _sourceOf(
  String id,
  String title,
  List<String> classIds,
  List<ExportDocumentProperty> properties,
) {
  final isSource = classIds.any(_sourceClassById.containsKey);
  if (!isSource) return null;
  final authors = _textLiterals(properties, SystemPropertyUuids.authors);
  if (authors.isEmpty) authors.addAll(_linkedAuthorNames(properties));
  final citekey = _textLiterals(
    properties,
    SystemPropertyUuids.citekey,
  ).firstOrNull;
  return _LatexSource(
    key: citekey ?? id,
    title: title.trim(),
    authors: authors
        .map(_formatCitationName)
        .where((name) => name.isNotEmpty)
        .join(' and '),
    year: _publicationYear(properties),
  );
}

List<_LatexSource> _collectSources(ExportDocument document) {
  final seen = <String>{};
  final sources = <_LatexSource>[];

  void consider(
    String id,
    String title,
    List<String> classIds,
    List<ExportDocumentProperty> properties,
  ) {
    if (!seen.add(id)) return;
    final source = _sourceOf(id, title, classIds, properties);
    if (source != null) sources.add(source);
  }

  void visit(
    String id,
    String title,
    List<String> classIds,
    List<ExportDocumentProperty> properties,
    List<ExportBlock> blocks,
    List<ExportDocumentChild> children,
  ) {
    consider(id, title, classIds, properties);
    for (final block in blocks) {
      final inlined = block.inlined;
      if (inlined != null) {
        visit(
          inlined.nodeId,
          inlined.title,
          inlined.classIds,
          inlined.properties,
          inlined.blocks,
          inlined.children,
        );
      }
    }
    for (final child in children) {
      if (child.cut != null) continue;
      visit(
        child.id,
        child.title,
        child.classIds,
        child.properties,
        child.blocks,
        child.children,
      );
    }
  }

  visit(
    document.nodeId,
    document.title,
    document.classIds,
    document.properties,
    document.blocks,
    document.children,
  );
  return sources;
}

String _renderSourceText(_LatexSource source) {
  final authors = source.authors.isEmpty ? '' : escapeLatex(source.authors);
  final lead = [
    authors,
    if (source.year != null) '(${source.year})',
  ].where((part) => part.isNotEmpty).join(' ');
  final leadText = lead.isEmpty
      ? ''
      : lead.endsWith('.')
      ? lead
      : '$lead.';
  final title = source.title.isEmpty
      ? ''
      : ' \\emph{${escapeLatex(source.title)}}.';
  return '$leadText$title';
}

String _renderBibliography(List<_LatexSource> sources) =>
    '\\begin{thebibliography}{99}\n${sources.map((source) => '\\bibitem{${escapeLatex(source.key)}} ${_renderSourceText(source)}').join('\n')}\n\\end{thebibliography}';

String renderExportDocumentToLatex(
  ExportDocument document,
  ExportOptions options,
) {
  final body = <String>[];
  if (document.rendersDocumentChrome) {
    final heading = document.title.isEmpty
        ? document.nodeId
        : escapeLatex(document.title);
    body.add('\\section*{$heading}');
  }
  final properties = _renderProperties(document, options);
  if (properties.isNotEmpty) body.add(properties);
  final blocks = _renderBlocks(withoutLeadingTitle(document));
  if (blocks.isNotEmpty) body.add(blocks);
  if (document.children.isNotEmpty) {
    body.add('\\section*{Outline}\n\n${_renderOutline(document.children)}');
  }
  final sources = _collectSources(document);
  if (sources.isNotEmpty) body.add(_renderBibliography(sources));
  return '${[_renderPreamble(options), '', r'\begin{document}', '', body.join('\n\n'), '', r'\end{document}'].join('\n')}\n';
}
