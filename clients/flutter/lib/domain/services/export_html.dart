import 'dart:convert';

import '../../domain/models/content/markdown_links.dart';
import 'export_document.dart';

String escapeHtml(String text) => text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

const _stylesheet = r'''
:root {
  --nt-background: #f5f3ef;
  --nt-surface: #ffffff;
  --nt-surface-variant: #f0ede8;
  --nt-text: #1a1a1a;
  --nt-text-muted: #5c5c5c;
  --nt-accent: #404040;
  --nt-outline: #c4bfb6;
  --nt-outline-variant: #e3ded6;
  --nt-highlight: #ece4b8;
  --nt-font-sans: 'Inter', -apple-system, blinkmacsystemfont, 'Segoe UI', roboto, sans-serif;
  --nt-font-serif: georgia, 'Times New Roman', serif;
  --nt-font-mono: 'JetBrains Mono', 'Fira Code', consolas, monospace;
  --nt-content-width: 46rem;
}
* { box-sizing: border-box; }
html { background: var(--nt-background); }
body {
  margin: 0;
  background: var(--nt-surface);
  color: var(--nt-text);
  font-family: var(--nt-font-sans);
  font-size: 1rem;
  line-height: 1.6;
}
.doc-header,
.content,
.outline,
.child-pages {
  max-width: var(--nt-content-width);
  margin: 0 auto;
  padding: 0 1.5rem;
}
.doc-header { padding-top: 2.5rem; }
.content { padding-top: 1.5rem; }
.outline,
.child-pages { padding-top: 1rem; padding-bottom: 4rem; }
.doc-header h1 {
  margin: 0;
  font-family: var(--nt-font-serif);
  font-size: 1.75rem;
  font-weight: 600;
  line-height: 1.3;
}
.properties {
  display: grid;
  grid-template-columns: max-content 1fr;
  column-gap: 1.25rem;
  row-gap: 0.25rem;
  margin: 1.25rem 0 0;
  padding-top: 1rem;
  border-top: 1px solid var(--nt-outline-variant);
}
.properties dt {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--nt-text-muted);
  padding-top: 0.15em;
}
.properties dd { margin: 0; }
.content p,
.content blockquote,
.content pre,
.content figure,
.content .embed { margin: 0 0 1em; }
.content a { color: var(--nt-accent); }
.content blockquote {
  padding: 0.25rem 0 0.25rem 1rem;
  border-left: 3px solid var(--nt-outline-variant);
}
.content code {
  font-family: var(--nt-font-mono);
  font-size: 0.875em;
  background: var(--nt-surface-variant);
  border-radius: 4px;
  padding: 0.1em 0.35em;
}
.content mark { background: var(--nt-highlight); border-radius: 2px; }
.mention,
.chip {
  display: inline-block;
  padding: 0 0.5em;
  border: 1px solid var(--nt-outline-variant);
  border-radius: 9999px;
  background: var(--nt-surface-variant);
  color: var(--nt-text-muted);
  font-size: 0.875em;
  line-height: 1.5;
  text-decoration: none;
}
.embed {
  padding: 0.25rem 0 0.25rem 1rem;
  border-left: 2px solid var(--nt-outline-variant);
}
.embed-ref { color: var(--nt-text-muted); }
figure.asset { margin: 0 0 1em; }
figure.asset .asset-box {
  padding: 1.5rem 1rem;
  border: 1px dashed var(--nt-outline);
  border-radius: 8px;
  background: var(--nt-surface-variant);
  color: var(--nt-text-muted);
  font-size: 0.875rem;
  text-align: center;
}
figure.asset figcaption {
  margin-top: 0.5rem;
  color: var(--nt-text-muted);
  font-size: 0.8125rem;
  text-align: center;
  overflow-wrap: anywhere;
}
pre.query,
pre.whiteboard {
  font-family: var(--nt-font-mono);
  font-size: 0.8125rem;
  line-height: 1.5;
  background: var(--nt-surface-variant);
  border-radius: 6px;
  padding: 0.75rem 1rem;
  overflow-x: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
hr {
  border: none;
  border-top: 1px solid var(--nt-outline-variant);
  margin: 1rem 0;
}
.outline h2,
.child-pages h2 {
  margin: 2.5rem 0 0;
  padding-top: 1.5rem;
  border-top: 1px solid var(--nt-outline-variant);
  font-family: var(--nt-font-sans);
  font-size: 1.25rem;
  font-weight: 600;
  line-height: 1.4;
}
.outline ul.outline-list { margin: 0.75rem 0 0; padding-left: 1.5rem; }
.outline ul.outline-list ul.outline-list { margin-top: 0.25rem; }
.outline li { margin-bottom: 0.25rem; }
.outline li.cut { color: var(--nt-text-muted); font-family: var(--nt-font-mono); font-size: 0.875em; }
.outline li p { margin: 0 0 0.5em; }
.outline li p:last-child { margin-bottom: 0.25rem; }
body.layout-essay .content,
body.layout-essay .outline,
body.layout-essay .child-pages {
  font-family: var(--nt-font-serif);
  font-size: 1.0625rem;
  line-height: 1.8;
}
body.layout-essay .doc-header h1 { font-size: 2.25rem; font-weight: 400; }
body.layout-academic .content { columns: 2; column-gap: 2.5rem; }
@media (width <= 720px) { body.layout-academic .content { columns: 1; } }
@media print {
  @page { margin: 2cm; }
  html, body { background: var(--nt-surface); }
  .doc-header, .content, .outline, .child-pages { max-width: none; padding-left: 0; padding-right: 0; }
  .content p,
  .content blockquote,
  .content pre,
  .content figure,
  .content .embed { break-inside: avoid; }
  .content a[href^="http"]::after {
    content: " (" attr(href) ")";
    font-size: 0.85em;
    color: var(--nt-text-muted);
  }
}
''';

String _renderMarkedText(String text, List<String> marks) {
  var out = marks.contains('code')
      ? '<code>${escapeHtml(text)}</code>'
      : escapeHtml(text);
  if (marks.contains('highlight')) out = '<mark>$out</mark>';
  if (marks.contains('strike')) out = '<del>$out</del>';
  if (marks.contains('italic')) out = '<em>$out</em>';
  if (marks.contains('bold')) out = '<strong>$out</strong>';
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
                ? '<a href="${escapeHtml(segment.href)}">${_renderMarkedText(segment.text, span.marks)}</a>'
                : _renderMarkedText(segment.text, span.marks),
          )
          .join();
    case 'hardBreak':
      return '<br>';
    case 'mention':
      return span.linkPath != null
          ? '<a class="mention" href="${escapeHtml(span.linkPath!)}">${escapeHtml(span.name)}</a>'
          : '<span class="mention">${escapeHtml(span.name)}</span>';
    case 'classLink':
      return '<span class="chip">#${escapeHtml(span.name)}</span>';
    case 'typedLink':
      final locator = span.locator == null
          ? ''
          : ' (${escapeHtml(span.locator!)})';
      return '<strong class="verb">${escapeHtml(span.verb)}</strong> ${escapeHtml(span.text)}$locator';
    case 'math':
      return '<code class="math">\$${escapeHtml(span.text)}\$</code>';
    default:
      throw ArgumentError('unknown export span ${span.kind}');
  }
}

String _renderSpans(List<ExportSpan> spans) => spans.map(_renderSpan).join();

String _renderBlock(ExportBlock block) {
  switch (block.kind) {
    case 'paragraph':
      return '<p>${_renderSpans(block.spans)}</p>';
    case 'quote':
      return '<blockquote>${_renderSpans(block.spans)}</blockquote>';
    case 'heading':
      return '<h2>${_renderSpans(block.spans)}</h2>';
    case 'asset':
      final box =
          '<div class="asset-box">asset · ${escapeHtml(block.assetId)}</div>';
      final caption = block.assetPath != null
          ? '<figcaption>${escapeHtml(block.assetPath!)}</figcaption>'
          : '';
      return '<figure class="asset">$box$caption</figure>';
    case 'embed':
      if (block.inlined != null) {
        return '<div class="embed">${_renderBlocks(block.inlined!.blocks)}</div>';
      }
      return block.redactedLabel != null
          ? '<p class="embed-ref">${escapeHtml(block.redactedLabel!)}</p>'
          : block.linkName != null
          ? '<p class="embed-ref"><a href="${escapeHtml(block.linkPath!)}">${escapeHtml(block.linkName!)}</a></p>'
          : '<p class="embed-ref">![[${block.nodeId}]]</p>';
    case 'query':
      return '<pre class="query">${escapeHtml(const JsonEncoder.withIndent('  ').convert(block.queryAst))}</pre>';
    case 'whiteboard':
      return '<pre class="whiteboard">${escapeHtml(const JsonEncoder.withIndent('  ').convert(block.layout))}</pre>';
    case 'rule':
      return '<hr>';
    default:
      throw ArgumentError('unknown export block ${block.kind}');
  }
}

String _renderBlocks(List<ExportBlock> blocks) =>
    blocks.map(_renderBlock).join('\n');

String _renderPropertyText(ExportDocumentProperty property) {
  var base = property.display;
  if (base.isEmpty && property.value == null) base = 'null';
  return escapeHtml('$base${qualifierTail(property)}');
}

String _renderProperties(ExportDocument document, ExportOptions options) {
  final rows = <String>[];
  if (options.showTypeLabels && document.classNames.isNotEmpty) {
    rows.add('<dt>classNames</dt>');
    for (final name in document.classNames) {
      rows.add('<dd>${escapeHtml(name)}</dd>');
    }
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
    rows.add('<dt>${escapeHtml(entry.key)}</dt>');
    for (final value in entry.value) {
      rows.add('<dd>${_renderPropertyText(value)}</dd>');
    }
  }
  if (rows.isEmpty) return '';
  return '<dl class="properties">\n${rows.join('\n')}\n</dl>';
}

String _renderHeader(ExportDocument document, ExportOptions options) {
  final parts = <String>[];
  if (document.rendersDocumentChrome) {
    final heading = document.title.isNotEmpty
        ? document.title
        : document.nodeId;
    parts.add('<h1>${escapeHtml(heading)}</h1>');
  }
  final properties = _renderProperties(document, options);
  if (properties.isNotEmpty) parts.add(properties);
  if (parts.isEmpty) return '';
  return '<header class="doc-header">\n${parts.join('\n')}\n</header>';
}

String _renderOutlineList(List<ExportDocumentChild> children) {
  final items = children
      .map((child) {
        if (child.cut != null) {
          return '<li class="cut">![[${child.id}]]</li>';
        }
        final inner = <String>[];
        if (child.blocks.isNotEmpty) inner.add(_renderBlocks(child.blocks));
        if (child.children.isNotEmpty) {
          inner.add(_renderOutlineList(child.children));
        }
        return '<li>\n${inner.join('\n')}\n</li>';
      })
      .join('\n');
  return '<ul class="outline-list">\n$items\n</ul>';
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

String _renderChildPageItem(ExportDocumentChild child) {
  final label = child.title.isNotEmpty ? escapeHtml(child.title) : child.id;
  return '<li class="child-page">$label</li>';
}

String renderExportDocumentToHtml(
  ExportDocument document,
  ExportOptions options,
) {
  final title = document.title.isNotEmpty ? document.title : document.nodeId;
  final body = <String>[];
  final header = _renderHeader(document, options);
  if (header.isNotEmpty) body.add(header);
  body.add(
    '<main class="content">\n${_renderBlocks(withoutLeadingTitle(document))}\n</main>',
  );
  if (document.children.isNotEmpty) {
    final zones = _splitChildZones(document.children);
    if (zones.$1.isNotEmpty) {
      body.add(
        '<section class="outline">\n<h2>Outline</h2>\n${_renderOutlineList(zones.$1)}\n</section>',
      );
    }
    if (zones.$2.isNotEmpty) {
      final items = zones.$2.map(_renderChildPageItem).join('\n');
      body.add(
        '<section class="child-pages">\n<h2>Pages</h2>\n<ul class="child-page-list">\n$items\n</ul>\n</section>',
      );
    }
  }
  final parts = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>${escapeHtml(title)}</title>',
    '<style>\n$_stylesheet\n</style>',
    '</head>',
    '<body class="layout-${options.layout}">',
    ...body,
    '</body>',
    '</html>',
  ];
  return '${parts.join('\n')}\n';
}

String nodeToHtml(
  ExportNode node,
  ExportContext ctx, [
  ExportOptions options = const ExportOptions(),
]) => renderExportDocumentToHtml(
  buildExportDocument(node, ctx, options),
  options,
);
