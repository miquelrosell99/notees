import 'dart:convert';
import 'dart:typed_data';

import 'package:archive/archive.dart';
import 'package:crypto/crypto.dart';

import 'export_document.dart';
import 'export_markdown.dart';

class MarkdownBundleResult {
  const MarkdownBundleResult({required this.bytes, required this.manifestText});

  final Uint8List bytes;
  final String manifestText;
}

String _slug(String value) => value
    .trim()
    .replaceAll(RegExp(r'\s+'), '-')
    .replaceAll(RegExp(r'[<>:"/\\|?*\x00-\x1F]'), '-')
    .replaceAll(RegExp(r'-+'), '-')
    .replaceAll(RegExp(r'^-+|-+$'), '');

String _fnv1a8(String value) {
  var hash = 0x811c9dc5;
  for (var index = 0; index < value.length; index++) {
    hash ^= value.codeUnitAt(index);
    hash = (hash * 0x01000193) & 0xffffffff;
  }
  return hash.toRadixString(16).padLeft(8, '0');
}

String exportBundleFileName(ExportNode node) {
  final title = node.name?.trim() ?? '';
  final slug = _slug(title);
  final id8 = _fnv1a8(node.id);
  return '${slug.isEmpty ? '' : '$slug-'}$id8.md';
}

String exportBundleAssetPath(
  String assetId,
  Uint8List bytes,
  String originalName,
) {
  final dot = originalName.lastIndexOf('.');
  final stem = dot > 0 ? originalName.substring(0, dot) : originalName;
  final safeName = _slug(stem).isEmpty ? 'asset' : _slug(stem);
  final hash8 = sha256.convert(bytes).toString().substring(0, 8);
  final extension = dot > 0 ? originalName.substring(dot) : '.bin';
  return 'assets/$safeName-$hash8$extension';
}

List<({String ownerId, int index, Map<String, dynamic> layout})> _whiteboards(
  ExportDocument document,
) {
  final out = <({String ownerId, int index, Map<String, dynamic> layout})>[];
  var index = 0;
  void visitBlocks(List<ExportBlock> blocks) {
    for (final block in blocks) {
      if (block.kind == 'whiteboard') {
        out.add((
          ownerId: document.nodeId,
          index: index,
          layout: block.layout!,
        ));
        index++;
      }
      if (block.inlined != null) {
        out.addAll(_whiteboards(block.inlined!));
      }
    }
  }

  void visitChildren(List<ExportDocumentChild> children) {
    for (final child in children) {
      if (child.cut != null) continue;
      final childDocument = ExportDocument(
        nodeId: child.id,
        title: child.title,
        rendersDocumentChrome: !child.isEmbedded,
        isClass: false,
        isEmbedded: child.isEmbedded,
        parentId: null,
        blocks: child.blocks,
        properties: child.properties,
        classIds: child.classIds,
        classNames: child.classNames,
        classColors: child.classColors,
        children: child.children,
        assetRefs: const [],
      );
      out.addAll(_whiteboards(childDocument));
    }
  }

  visitBlocks(document.blocks);
  visitChildren(document.children);
  return out;
}

MarkdownBundleResult buildMarkdownBundle({
  required List<ExportDocument> documents,
  required ExportOptions options,
  required Map<String, Uint8List> assetBytes,
  required Map<String, String> assetNames,
  required bool includeAssets,
  DateTime? now,
}) {
  final archive = Archive();
  final manifestNodes = <Map<String, dynamic>>[];
  final sidecarPaths = <String>{};

  void addText(String path, String content) {
    final bytes = utf8.encode(content);
    archive.addFile(ArchiveFile(path, bytes.length, bytes));
  }

  for (final node in documents) {
    final path = exportBundleFileName(
      ExportNode(
        id: node.nodeId,
        isClass: node.isClass ? 1 : 0,
        isEmbedded: node.isEmbedded ? 1 : 0,
        parentId: node.parentId,
        name: node.title,
        contentAst: const [],
        classIds: node.classIds,
        properties: const [],
      ),
    );
    addText(path, renderExportDocumentToMarkdown(node, options));
    manifestNodes.add({
      'id': node.nodeId,
      'path': path,
      'name': node.title.isEmpty ? node.nodeId : node.title,
      'type': node.isClass ? 'class' : 'page',
      'isClass': node.isClass,
      'isEmbedded': node.isEmbedded,
    });
    if (options.whiteboardMode == 'sidecar') {
      for (final whiteboard in _whiteboards(node)) {
        final sidecar = whiteboardSidecarPath(
          whiteboard.ownerId,
          whiteboard.index,
        );
        if (!sidecarPaths.add(sidecar)) continue;
        addText(
          sidecar,
          '${const JsonEncoder.withIndent('  ').convert(whiteboard.layout)}\n',
        );
      }
    }
  }

  if (includeAssets) {
    for (final entry in assetBytes.entries) {
      final bytes = entry.value;
      final path = exportBundleAssetPath(
        entry.key,
        bytes,
        assetNames[entry.key] ?? '${entry.key}.bin',
      );
      archive.addFile(ArchiveFile(path, bytes.length, bytes));
    }
  }

  final manifest = <String, dynamic>{
    'format': 'notees-markdown',
    'version': 2,
    'generatedAt': (now ?? DateTime.now().toUtc()).toIso8601String(),
    'nodes': manifestNodes,
  };
  final manifestText =
      '${const JsonEncoder.withIndent('  ').convert(manifest)}\n';
  addText('notees-manifest.json', manifestText);
  return MarkdownBundleResult(
    bytes: Uint8List.fromList(ZipEncoder().encode(archive)!),
    manifestText: manifestText,
  );
}
