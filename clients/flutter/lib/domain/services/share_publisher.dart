import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

import '../../core/utils/ast_stringifier.dart';
import '../../core/utils/node_display_name.dart';
import '../../data/models/node.dart';
import '../models/content/content_token.dart';
import '../models/relay/payload_crypto.dart';

class SealedShareArtifact {
  const SealedShareArtifact({required this.artifact, required this.key});

  final String artifact;
  final String key;
}

String shareArtifactAad({
  required String workspaceId,
  required String nodeId,
  required int sourceRevision,
  required int sealedAt,
}) {
  return 'notees-share-v2:$workspaceId:$nodeId:$sourceRevision:$sealedAt';
}

/// Seals one HTML snapshot in the web viewer's versioned iv‖tag‖ct envelope.
Future<SealedShareArtifact> sealShareSnapshot({
  required String workspaceId,
  required String nodeId,
  required int sourceRevision,
  required int sealedAt,
  required String html,
  List<int>? keyBytes,
  List<int>? ivBytes,
}) async {
  final key = Uint8List.fromList(keyBytes ?? randomBytes(32));
  final iv = Uint8List.fromList(ivBytes ?? randomBytes(12));
  if (key.length != 32 || iv.length != 12) {
    throw const FormatException('Share keys are 32 bytes and IVs are 12 bytes');
  }
  final aad = shareArtifactAad(
    workspaceId: workspaceId,
    nodeId: nodeId,
    sourceRevision: sourceRevision,
    sealedAt: sealedAt,
  );
  final box = await AesGcm.with256bits().encrypt(
    utf8.encode(html),
    secretKey: SecretKey(key),
    nonce: iv,
    aad: utf8.encode(aad),
  );
  final raw = b64uEncode([...iv, ...box.mac.bytes, ...box.cipherText]);
  return SealedShareArtifact(
    artifact: jsonEncode({
      'version': 2,
      'workspaceId': workspaceId,
      'nodeId': nodeId,
      'sourceRevision': sourceRevision,
      'sealedAt': sealedAt,
      'data': raw,
    }),
    key: b64uEncode(key),
  );
}

/// Renders a static, self-contained document. Interactive widgets and
/// out-of-subtree references never expose their targets or private ids.
String renderShareSnapshotHtml(Node root) {
  if (root.isClass) {
    throw ArgumentError('Classes are not shareable — share a page or block');
  }
  final nodes = <String, Node>{};
  void index(Node node) {
    if (nodes.containsKey(node.uuid)) return;
    nodes[node.uuid] = node;
    for (final child in node.children) {
      index(child);
    }
  }

  index(root);
  final title = resolveNodeDisplayName(root);
  final body = _renderChildren(root, nodes, root: true);
  return '<!doctype html>\n'
      '<html lang="en"><head><meta charset="utf-8">'
      '<meta name="viewport" content="width=device-width,initial-scale=1">'
      '<title>${const HtmlEscape().convert(title)}</title>'
      '<style>'
      'html{color-scheme:light dark}body{max-width:46rem;margin:0 auto;padding:clamp(1.25rem,4vw,3rem);'
      'font:400 1rem/1.6 system-ui,sans-serif;background:Canvas;color:CanvasText}'
      'h1{font:600 1.75rem/1.25 system-ui,sans-serif;overflow-wrap:anywhere}'
      'ul{padding-left:1.5rem}li{margin:.45rem 0}li::marker{color:GrayText}'
      '.block{overflow-wrap:anywhere;white-space:pre-wrap}.muted{color:GrayText;font-style:italic}'
      '.mention{font-weight:500}blockquote{border-left:2px solid GrayText;margin:.5rem 0;padding-left:1rem}'
      'pre{white-space:pre-wrap;overflow-wrap:anywhere;background:CanvasText;color:Canvas;padding:1rem;border-radius:.75rem}'
      'code{font-family:ui-monospace,monospace}hr{border:0;border-top:1px solid GrayText}'
      'a{color:LinkText}header{color:GrayText;font-size:.875rem;margin-bottom:2rem}'
      '</style></head><body><header>Static snapshot shared from Notees</header>'
      '<h1>${const HtmlEscape().convert(title)}</h1>$body</body></html>';
}

String _renderChildren(
  Node node,
  Map<String, Node> nodes, {
  bool root = false,
}) {
  final children = [...node.children]
    ..sort((a, b) => a.sequence.compareTo(b.sequence));
  if (children.isEmpty && root) return '';
  final items = children.map((child) {
    final content = _renderContent(child.name, nodes);
    final descendants = _renderChildren(child, nodes);
    return '<li>$content$descendants</li>';
  }).join();
  return '<ul>$items</ul>';
}

String _renderContent(dynamic source, Map<String, Node> nodes) {
  final tokens = parseContentAst(contentTokensFromSource(source));
  if (tokens.isEmpty) return '';
  return '<div class="block">${_renderTokens(tokens, nodes)}</div>';
}

String _renderTokens(ContentAst tokens, Map<String, Node> nodes) {
  final out = StringBuffer();
  for (final token in tokens) {
    switch (token) {
      case TextToken(text: final text, marks: final marks):
        var rendered = _renderTextWithLinks(text);
        if (marks.contains('code')) rendered = '<code>$rendered</code>';
        if (marks.contains('bold')) rendered = '<strong>$rendered</strong>';
        if (marks.contains('italic')) rendered = '<em>$rendered</em>';
        if (marks.contains('strike')) rendered = '<del>$rendered</del>';
        if (marks.contains('highlight')) rendered = '<mark>$rendered</mark>';
        out.write(rendered);
      case TypedLinkToken(text: final text):
        out.write(const HtmlEscape().convert(text));
      case MentionToken(targetNodeId: final target, customLabel: final label):
        final node = nodes[target];
        if (node == null) {
          out.write('<span class="muted">[Private reference]</span>');
        } else {
          final text = label?.isNotEmpty == true
              ? label!
              : resolveNodeDisplayName(node);
          out.write(
            '<span class="mention">${const HtmlEscape().convert(text)}</span>',
          );
        }
      case ClassLinkToken(classId: final target, displayText: final display):
        final node = nodes[target];
        if (node == null) {
          out.write('<span class="muted">[Private class]</span>');
        } else {
          final text = display?.isNotEmpty == true
              ? display!
              : resolveNodeDisplayName(node);
          out.write(
            '<span class="mention">${const HtmlEscape().convert(text)}</span>',
          );
        }
      case MathToken(expression: final expression):
        out.write('<code>${const HtmlEscape().convert(expression)}</code>');
      case HardBreakToken():
        out.write('<br>');
      case AssetRefToken():
        out.write('<span class="muted">[Attachment not embedded]</span>');
      case EmbedRefToken():
        out.write('<span class="muted">[Embedded content]</span>');
      case QueryToken():
        out.write('<span class="muted">[Interactive query omitted]</span>');
      case WhiteboardToken():
        out.write('<span class="muted">[Whiteboard omitted]</span>');
      case QuoteToken(children: final children):
        out.write('<blockquote>${_renderTokens(children, nodes)}</blockquote>');
      case HeadingToken(children: final children):
        out.write('<strong>${_renderTokens(children, nodes)}</strong>');
      case CodeBlockToken(text: final text, language: final language):
        out.write(
          '<pre><code>${const HtmlEscape().convert(language ?? '')}\n${const HtmlEscape().convert(text)}</code></pre>',
        );
      case HrToken():
        out.write('<hr>');
      case UnsupportedToken():
        out.write('<span class="muted">[Unsupported content]</span>');
    }
  }
  return out.toString();
}

String _renderTextWithLinks(String text) {
  final escaped = const HtmlEscape();
  final pattern = RegExp(r'\[([^\]]+)\]\((https?://[^\s)]+|mailto:[^\s)]+)\)');
  final out = StringBuffer();
  var offset = 0;
  for (final match in pattern.allMatches(text)) {
    out.write(escaped.convert(text.substring(offset, match.start)));
    final label = escaped.convert(match.group(1)!);
    final href = escaped.convert(match.group(2)!);
    out.write('<a href="$href" rel="noreferrer noopener">$label</a>');
    offset = match.end;
  }
  out.write(escaped.convert(text.substring(offset)));
  return out.toString();
}
