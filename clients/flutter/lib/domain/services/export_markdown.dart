import 'dart:convert';

import '../../domain/models/content/markdown_links.dart';
import 'export_document.dart';

final _inlineSpecials = RegExp(r'([\\`*_[\]<>~])');
final _yamlPlain = RegExp(r'^[A-Za-z0-9][A-Za-z0-9 ._/@()+\-]*$');
const _yamlReserved = {'true', 'false', 'null', 'yes', 'no', 'on', 'off', '~'};

String escapeMarkdownText(String text, [bool atLineStart = false]) {
  final escaped = text.replaceAllMapped(
    _inlineSpecials,
    (match) => '\\${match[0]}',
  );
  final lines = escaped.split('\n');
  for (var index = atLineStart ? 0 : 1; index < lines.length; index++) {
    lines[index] = _escapeLineStart(lines[index]);
  }
  return lines.join('\n');
}

String _escapeLineStart(String line) {
  final numbered = RegExp(r'^(\d{1,9})([.)])([ \t])').firstMatch(line);
  if (numbered != null) {
    return '${numbered[1]}\\${numbered[2]}${numbered[3]}${line.substring(numbered.end)}';
  }
  if (RegExp(
    r'^(?:#{1,6}(?:[ \t]|$)|>|[-+][ \t]|[-=]{3,}[ \t]*$|==)',
  ).hasMatch(line)) {
    return '\\$line';
  }
  return line;
}

String _escapeMentionName(String name) =>
    name.replaceAllMapped(RegExp(r'([\\\]])'), (match) => '\\${match[0]}');

String _escapeChipName(String name) =>
    name.replaceAllMapped(RegExp(r'\\'), (match) => '\\\\');

String _escapeLocator(String locator) =>
    locator.replaceAllMapped(RegExp(r'([\\)])'), (match) => '\\${match[0]}');

String _escapeLinkText(String text) =>
    text.replaceAllMapped(_inlineSpecials, (match) => '\\${match[0]}');

String _renderHref(String href) {
  if (RegExp(r'^[^\s()<>\x00-\x1f\x7f\\]+$').hasMatch(href)) return href;
  var encoded = href
      .replaceAll('(', '%28')
      .replaceAll(')', '%29')
      .replaceAllMapped(
        RegExp(r'[<>\\]'),
        (match) =>
            '%${match[0]!.codeUnitAt(0).toRadixString(16).toUpperCase()}',
      );
  encoded = encoded.replaceAllMapped(
    RegExp(r'[\s\x00-\x1f\x7f]'),
    (match) => '%${match[0]!.codeUnitAt(0).toRadixString(16).toUpperCase()}',
  );
  return '<$encoded>';
}

String _yamlScalar(String value) {
  if (_yamlPlain.hasMatch(value) &&
      !_yamlReserved.contains(value.toLowerCase())) {
    return value;
  }
  return jsonEncode(value);
}

String _yamlKey(String name) =>
    RegExp(r'^[A-Za-z_][A-Za-z0-9_ -]*$').hasMatch(name)
    ? name
    : jsonEncode(name);

String _renderPropertyScalar(ExportDocumentProperty property) {
  var base = property.display;
  if (base.isEmpty && property.value == null) base = 'null';
  return _yamlScalar('$base${qualifierTail(property)}');
}

List<String?>? _rangeEnds(ExportDocumentProperty property) {
  if (property.value is! Map || property.value['nodeId'] != null) return null;
  if (property.value['start'] == null && property.value['end'] == null) {
    return null;
  }
  final entries = property.displayEntries;
  return entries?.length == 2 ? entries : null;
}

String _renderRangeEnd(String? label) =>
    label == null ? 'null' : _yamlScalar(label);

String _renderFrontmatter(ExportDocument document, ExportOptions options) {
  final lines = <String>['---'];
  if (document.title.isNotEmpty) {
    lines.add('name: ${_yamlScalar(document.title)}');
  }
  lines.add('isClass: ${document.isClass}');
  lines.add('isEmbedded: ${document.isEmbedded}');
  if (document.classIds.isNotEmpty) {
    lines.add('classIds:');
    for (final id in document.classIds) {
      lines.add('  - ${_yamlScalar(id)}');
    }
  }
  if (options.showTypeLabels && document.classNames.isNotEmpty) {
    lines.add('classNames:');
    for (final name in document.classNames) {
      lines.add('  - ${_yamlScalar(name)}');
    }
  }
  final properties = document.properties.where(
    (property) =>
        !options.hideEmptyProperties || !isEmptyPropertyValue(property.value),
  );
  if (properties.isNotEmpty) {
    final bySchema = <String, List<ExportDocumentProperty>>{};
    for (final property in properties) {
      (bySchema[property.schemaName] ??= []).add(property);
    }
    lines.add('properties:');
    for (final entry in bySchema.entries) {
      final values = entry.value;
      if (values.length == 1) {
        final only = values.single;
        final ends = _rangeEnds(only);
        if (ends != null) {
          lines.add('  ${_yamlKey(entry.key)}:');
          lines.add('    start: ${_renderRangeEnd(ends[0])}');
          lines.add('    end: ${_renderRangeEnd(ends[1])}');
          continue;
        }
        final entries = only.displayEntries;
        if (only.value is List &&
            (only.value as List).isNotEmpty &&
            entries != null) {
          lines.add('  ${_yamlKey(entry.key)}:');
          for (final item in entries) {
            lines.add('    - ${_yamlScalar(item ?? '')}');
          }
          continue;
        }
        lines.add('  ${_yamlKey(entry.key)}: ${_renderPropertyScalar(only)}');
      } else {
        lines.add('  ${_yamlKey(entry.key)}:');
        for (final value in values) {
          final ends = _rangeEnds(value);
          if (ends != null) {
            lines.add('    - start: ${_renderRangeEnd(ends[0])}');
            lines.add('      end: ${_renderRangeEnd(ends[1])}');
          } else {
            lines.add('    - ${_renderPropertyScalar(value)}');
          }
        }
      }
    }
  }
  lines.add('---');
  return lines.join('\n');
}

String _fenced(String info, String payload) {
  var longest = 0;
  for (final match in RegExp(r'`+').allMatches(payload)) {
    if (match[0]!.length > longest) longest = match[0]!.length;
  }
  final fence = '`' * (longest + 1 < 3 ? 3 : longest + 1);
  return '$fence$info\n$payload\n$fence';
}

String _renderMarkedText(String text, List<String> marks, bool atLineStart) {
  var out = marks.contains('code')
      ? '`${text.replaceAll('`', "'")}`'
      : escapeMarkdownText(text, atLineStart);
  if (marks.contains('highlight')) out = '==$out==';
  if (marks.contains('strike')) out = '~~$out~~';
  if (marks.contains('italic')) out = '*$out*';
  if (marks.contains('bold')) out = '**$out**';
  return out;
}

String _renderSpan(ExportSpan span, bool atLineStart) {
  switch (span.kind) {
    case 'text':
      final segments = splitMarkdownLinks(span.text);
      if (segments.length == 1 && segments.first is MarkdownPlainText) {
        return _renderMarkedText(span.text, span.marks, atLineStart);
      }
      return [
        for (var index = 0; index < segments.length; index++)
          if (segments[index] is MarkdownLink)
            '[${_renderMarkedText(segments[index].text, span.marks, false)}](${_renderHref((segments[index] as MarkdownLink).href)})'
          else
            _renderMarkedText(
              segments[index].text,
              span.marks,
              index == 0 && atLineStart,
            ),
      ].join();
    case 'hardBreak':
      return '\n';
    case 'mention':
      return span.linkPath != null
          ? '[${_escapeLinkText(span.name)}](${_renderHref(span.linkPath!)})'
          : '[[${_escapeMentionName(span.name)}]]';
    case 'classLink':
      return '#${_escapeChipName(span.name)}';
    case 'typedLink':
      final locator = span.locator == null
          ? ''
          : ' (${_escapeLocator(span.locator!)})';
      return '**${escapeMarkdownText(span.verb)}** ${escapeMarkdownText(span.text)}$locator';
    case 'math':
      return '\$${span.text}\$';
    default:
      throw ArgumentError('unknown export span ${span.kind}');
  }
}

String _renderSpans(List<ExportSpan> spans) {
  var lineStart = true;
  final parts = <String>[];
  for (final span in spans) {
    parts.add(_renderSpan(span, lineStart));
    lineStart = span.kind == 'hardBreak';
  }
  return parts.join('');
}

List<String> _renderBlocksToLines(
  List<ExportBlock> blocks,
  String ownerId,
  ExportOptions options,
) {
  final lines = <String>[];
  var whiteboardIndex = 0;
  for (final block in blocks) {
    late final String text;
    switch (block.kind) {
      case 'paragraph':
        text = _renderSpans(block.spans);
      case 'quote':
        text = _renderSpans(
          block.spans,
        ).split('\n').map((line) => '> $line'.trimRight()).join('\n');
      case 'heading':
        text = '## ${_renderSpans(block.spans)}';
      case 'asset':
        text = block.assetPath != null
            ? '![asset](${_renderHref(block.assetPath!)})'
            : '![asset](<${block.assetId}>)';
      case 'embed':
        text = block.inlined != null
            ? _renderInlinedEmbed(block.inlined!, options)
            : block.redactedLabel != null
            ? block.redactedLabel!
            : block.linkName != null
            ? '[${_escapeLinkText(block.linkName!)}](${_renderHref(block.linkPath!)})'
            : '![[${block.nodeId}]]';
      case 'query':
        text = _fenced(
          'query',
          const JsonEncoder.withIndent('  ').convert(block.queryAst),
        );
      case 'whiteboard':
        if (options.whiteboardMode == 'sidecar') {
          text =
              '[whiteboard](<${whiteboardSidecarPath(ownerId, whiteboardIndex)}>)';
          whiteboardIndex++;
        } else {
          text = _fenced(
            'json',
            const JsonEncoder.withIndent('  ').convert(block.layout),
          );
        }
      case 'rule':
        text = '---';
      default:
        throw ArgumentError('unknown export block ${block.kind}');
    }
    if (text.trim().isNotEmpty) lines.add(text);
  }
  return lines;
}

String _renderInlinedEmbed(ExportDocument document, ExportOptions options) {
  final lines = _renderBlocksToLines(document.blocks, document.nodeId, options);
  if (document.children.isNotEmpty) {
    final zones = _splitChildZones(document.children);
    lines.addAll(
      _renderChildBulletLines(zones.$1, options, 0).map((line) => '  $line'),
    );
    if (zones.$2.isNotEmpty) {
      lines.addAll(zones.$2.map((child) => '  ${_renderChildPageLine(child)}'));
    }
  }
  return lines.join('\n');
}

(List<ExportDocumentChild>, List<ExportDocumentChild>) _splitChildZones(
  List<ExportDocumentChild> children,
) {
  final body = children
      .where((child) => child.isEmbedded || child.cut != null)
      .toList();
  final pages = children
      .where((child) => !child.isEmbedded && child.cut == null)
      .toList();
  return (body, pages);
}

String _renderChildPageLine(ExportDocumentChild child) {
  if (child.linkPath != null) {
    final title = child.title.isEmpty ? child.id : child.title;
    return '- [${_escapeLinkText(title)}](${_renderHref(child.linkPath!)})';
  }
  return '- ${child.title.isNotEmpty ? '[[${escapeMarkdownText(child.title)}]]' : child.id}';
}

List<String> _renderChildBulletLines(
  List<ExportDocumentChild> children,
  ExportOptions options,
  int depth,
) {
  final lines = <String>[];
  final indent = '  ' * depth;
  for (final child in children) {
    if (child.cut != null) {
      lines.add('$indent- ![[${child.id}]]');
      continue;
    }
    final contentLines = _renderBlocksToLines(
      child.blocks,
      child.id,
      options,
    ).expand((line) => line.split('\n')).toList();
    final first = contentLines.isEmpty ? '' : contentLines.first;
    lines.add('$indent- $first'.trimRight());
    for (final rest in contentLines.skip(1)) {
      lines.add('$indent  $rest'.trimRight());
    }
    lines.addAll(_renderChildBulletLines(child.children, options, depth + 1));
  }
  return lines;
}

String renderExportDocumentToMarkdown(
  ExportDocument document,
  ExportOptions options,
) {
  final parts = <String>[];
  if (options.includeFrontmatter) {
    parts.add(_renderFrontmatter(document, options));
  }
  if (document.rendersDocumentChrome) {
    final heading = document.title.isNotEmpty
        ? escapeMarkdownText(document.title)
        : document.nodeId;
    parts.add('# $heading');
  }
  final bodyLines = _renderBlocksToLines(
    withoutLeadingTitle(document),
    document.nodeId,
    options,
  );
  if (bodyLines.isNotEmpty) parts.add(bodyLines.join('\n'));
  if (document.children.isNotEmpty) {
    final zones = _splitChildZones(document.children);
    final childLines = _renderChildBulletLines(zones.$1, options, 0);
    if (childLines.isNotEmpty) parts.add(childLines.join('\n'));
    if (zones.$2.isNotEmpty) {
      final pageLines = zones.$2.map(_renderChildPageLine);
      parts.add('## Pages\n\n${pageLines.join('\n')}');
    }
  }
  return '${parts.join('\n\n')}\n';
}

String nodeToMarkdown(
  ExportNode node,
  ExportContext ctx, [
  ExportOptions options = const ExportOptions(),
]) => renderExportDocumentToMarkdown(
  buildExportDocument(node, ctx, options),
  options,
);

String renderContent(List<Map<String, dynamic>>? ast, ExportContext ctx) =>
    _renderBlocksToLines(
      buildExportBlocks(ast, ctx),
      'renderContent',
      const ExportOptions(),
    ).join('\n');
