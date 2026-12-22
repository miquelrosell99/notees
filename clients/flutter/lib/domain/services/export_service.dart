import 'dart:convert';
import 'dart:typed_data';

import '../../core/utils/node_display_name.dart';
import '../../data/models/node.dart';
import '../../data/models/property.dart';
import '../../data/repositories/node_cache_repository.dart';
import 'export_bundle.dart';
import 'export_document.dart';
import 'export_docx.dart';
import 'export_html.dart';
import 'export_json_archive.dart';
import 'export_latex.dart';
import 'export_markdown.dart';
import 'export_pdf.dart';

class ExportedDocument {
  const ExportedDocument({
    required this.text,
    required this.filename,
    required this.mimeType,
    this.binaryBytes,
  });

  final String text;
  final String filename;
  final String mimeType;
  final Uint8List? binaryBytes;

  List<int> get bytes => binaryBytes ?? utf8.encode(text);
}

class ExportReadSurface {
  ExportReadSurface(
    this.nodes,
    this.children,
    this.properties,
    this.schemas,
    this.blockFlagged,
  );

  final Map<String, Node> nodes;
  final Map<String, List<Node>> children;
  final Map<String, List<EffectiveProperty>> properties;
  final Map<String, Property> schemas;
  final Set<String> blockFlagged;
}

class ExportService {
  ExportService(this._cache, {this.assetBytes, this.assetName});

  final NodeCacheRepository _cache;
  final Future<Uint8List> Function(String id)? assetBytes;
  final Future<String> Function(String id)? assetName;

  Future<ExportedDocument> exportMarkdown(
    String rootId, {
    ExportOptions options = const ExportOptions(),
    bool includeChildPages = true,
  }) async {
    final surface = await _gatherSurface([rootId], options.includeEmbedded);
    final ordered = _collectSubtree(surface, rootId, includeChildPages);
    if (ordered.isEmpty) throw StateError('exportMarkdown: node not found');
    final context = _makeContext(surface, options, includeChildPages);
    final content = ordered
        .map((node) => nodeToMarkdown(node, context, options).trimRight())
        .join('\n\n---\n\n');
    final title = ordered.first.name?.trim() ?? '';
    return ExportedDocument(
      text: '$content\n',
      filename: _exportFilename(title, rootId, 'md'),
      mimeType: 'text/markdown',
    );
  }

  Future<ExportedDocument> exportHtml(
    String rootId, {
    ExportOptions options = const ExportOptions(),
    bool includeChildPages = true,
  }) async {
    final surface = await _gatherSurface([rootId], options.includeEmbedded);
    final root = _toExportNode(surface, rootId);
    if (root == null) throw StateError('exportHtml: node not found');
    final content = nodeToHtml(
      root,
      _makeContext(surface, options, includeChildPages),
      options,
    );
    final title = root.name?.trim() ?? '';
    return ExportedDocument(
      text: content,
      filename: _exportFilename(title, rootId, 'html'),
      mimeType: 'text/html',
    );
  }

  Future<ExportedDocument> exportMarkdownBundle(
    String rootId, {
    ExportOptions options = const ExportOptions(),
    bool includeChildPages = true,
    bool includeAssets = false,
    DateTime? now,
  }) async {
    final bundleOptions = options.copyWith(
      whiteboardMode: 'sidecar',
      filenamePolicy: 'slug',
      includeAssets: includeAssets,
    );
    final surface = await _gatherSurface([rootId], options.includeEmbedded);
    final ordered = _collectSubtree(surface, rootId, includeChildPages);
    if (ordered.isEmpty) {
      throw StateError('exportMarkdownBundle: node not found');
    }
    final initialDocuments = [
      for (final node in ordered)
        buildExportDocument(
          node,
          _makeContext(surface, bundleOptions, includeChildPages),
          bundleOptions,
        ),
    ];
    final assetIds = {
      for (final document in initialDocuments) ...document.assetRefs,
    };
    final bytesById = <String, Uint8List>{};
    final namesById = <String, String>{};
    final assetPaths = <String, String>{};
    final resolver = assetBytes;
    if (includeAssets && resolver != null) {
      for (final id in assetIds) {
        try {
          final bytes = await resolver(id);
          final name = assetName == null ? '$id.bin' : await assetName!(id);
          bytesById[id] = bytes;
          namesById[id] = name;
          assetPaths[id] = exportBundleAssetPath(id, bytes, name);
        } catch (_) {
          // Missing assets keep their ID-based placeholders in Markdown.
        }
      }
    }
    final linkPaths = {
      for (final node in ordered) node.id: exportBundleFileName(node),
    };
    final context = _makeContext(
      surface,
      bundleOptions,
      includeChildPages,
      linkPaths: linkPaths,
      assetPaths: assetPaths,
    );
    final documents = [
      for (final node in ordered)
        buildExportDocument(node, context, bundleOptions),
    ];
    final result = buildMarkdownBundle(
      documents: documents,
      options: bundleOptions,
      assetBytes: bytesById,
      assetNames: namesById,
      includeAssets: includeAssets,
      now: now,
    );
    final title = ordered.first.name?.trim() ?? '';
    return ExportedDocument(
      text: result.manifestText,
      binaryBytes: result.bytes,
      filename: _exportFilename(title, rootId, 'zip'),
      mimeType: 'application/zip',
    );
  }

  Future<ExportedDocument> exportPdf(
    String rootId, {
    ExportOptions options = const ExportOptions(),
    bool includeChildPages = true,
  }) async {
    final surface = await _gatherSurface([rootId], options.includeEmbedded);
    final root = _toExportNode(surface, rootId);
    if (root == null) throw StateError('exportPdf: node not found');
    final document = buildExportDocument(
      root,
      _makeContext(surface, options, includeChildPages),
      options,
    );
    final assets = <String, Uint8List>{};
    final resolver = assetBytes;
    if (resolver != null) {
      for (final id in document.assetRefs) {
        try {
          assets[id] = await resolver(id);
        } catch (_) {
          // A missing image uses the PDF placeholder.
        }
      }
    }
    final content = await renderExportDocumentToPdf(
      document,
      options,
      assetBytes: assets,
    );
    final title = root.name?.trim() ?? '';
    return ExportedDocument(
      text: '',
      binaryBytes: content,
      filename: _exportFilename(title, rootId, 'pdf'),
      mimeType: 'application/pdf',
    );
  }

  Future<ExportedDocument> exportDocx(
    String rootId, {
    ExportOptions options = const ExportOptions(),
    bool includeChildPages = true,
  }) async {
    final surface = await _gatherSurface([rootId], options.includeEmbedded);
    final root = _toExportNode(surface, rootId);
    if (root == null) throw StateError('exportDocx: node not found');
    final content = renderExportDocumentToDocx(
      buildExportDocument(
        root,
        _makeContext(surface, options, includeChildPages),
        options,
      ),
      options,
    );
    final title = root.name?.trim() ?? '';
    return ExportedDocument(
      text: '',
      binaryBytes: content,
      filename: _exportFilename(title, rootId, 'docx'),
      mimeType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
  }

  Future<ExportedDocument> exportLatex(
    String rootId, {
    ExportOptions options = const ExportOptions(),
    bool includeChildPages = true,
  }) async {
    final surface = await _gatherSurface([rootId], options.includeEmbedded);
    final root = _toExportNode(surface, rootId);
    if (root == null) throw StateError('exportLatex: node not found');
    final content = renderExportDocumentToLatex(
      buildExportDocument(
        root,
        _makeContext(surface, options, includeChildPages),
        options,
      ),
      options,
    );
    final title = root.name?.trim() ?? '';
    return ExportedDocument(
      text: content,
      filename: _exportFilename(title, rootId, 'tex'),
      mimeType: 'application/x-latex',
    );
  }

  Future<ExportedDocument> exportJsonArchive(
    String rootId, {
    bool includeChildPages = true,
    DateTime? now,
  }) async {
    final surface = await _gatherSurface([rootId], false);
    final ordered = _collectArchiveNodes(surface, rootId, includeChildPages);
    if (ordered.isEmpty) throw StateError('exportJsonArchive: node not found');
    final context = ExportContext(
      nameOf: (id) {
        final node = surface.nodes[id];
        if (node == null) return null;
        return deriveDisplayName(node.name).isNotEmpty
            ? deriveDisplayName(node.name)
            : node.title;
      },
      childrenOf: (id) => [
        for (final child in surface.children[id] ?? const <Node>[])
          if (!child.isClass) ?_toExportNode(surface, child.uuid),
      ],
    );
    final archive = buildJsonArchive(ordered, context, now: now);
    final title = ordered.first.name?.trim() ?? '';
    return ExportedDocument(
      text: renderJsonArchive(archive),
      filename: _exportFilename(title, rootId, 'json'),
      mimeType: 'application/json',
    );
  }

  List<ExportNode> _collectArchiveNodes(
    ExportReadSurface surface,
    String rootId,
    bool includeChildPages,
  ) {
    final visited = <String>{};
    final ordered = <ExportNode>[];
    void collect(String id) {
      if (!visited.add(id)) return;
      final node = _toExportNode(surface, id);
      if (node == null) return;
      ordered.add(node);
      for (final child in surface.children[id] ?? const <Node>[]) {
        if (child.isClass) continue;
        if (child.isEmbedded == true || includeChildPages) {
          collect(child.uuid);
        }
      }
    }

    collect(rootId);
    return ordered;
  }

  Future<ExportReadSurface> _gatherSurface(
    List<String> rootIds,
    bool includeEmbedded,
  ) async {
    final nodes = <String, Node>{};
    final children = <String, List<Node>>{};
    final properties = <String, List<EffectiveProperty>>{};
    final blockFlagged = <String>{};
    Future<void> walk(String id) async {
      if (nodes.containsKey(id)) return;
      final node = await _cache.getByUuid(id);
      if (node == null) return;
      nodes[id] = node;
      if (await _cache.classEffectivelyBlockFlagged(node.classesUuid)) {
        blockFlagged.add(id);
      }
      final rows = await _cache.getChildren(id);
      children[id] = rows;
      properties[id] = await _cache.getEffectiveProperties(id);
      for (final child in rows) {
        await walk(child.uuid);
      }
    }

    for (final id in rootIds) {
      await walk(id);
    }
    if (includeEmbedded) {
      final embedIds = <String>{};
      for (final node in nodes.values) {
        _collectEmbedIds(jsonDecode(node.name) as List, embedIds);
      }
      for (final id in embedIds) {
        await walk(id);
      }
    }
    final referenceIds = <String>{};
    for (final node in nodes.values) {
      _collectReferenceIds(jsonDecode(node.name) as List, referenceIds);
      _collectReferenceIds(node.coverAssetId, referenceIds);
      _collectReferenceIds(node.bannerAssetId, referenceIds);
      _collectReferenceIds(node.aliasedNodeId, referenceIds);
    }
    for (final id in referenceIds) {
      if (!nodes.containsKey(id)) {
        final node = await _cache.getByUuid(id);
        if (node != null) nodes[id] = node;
      }
    }
    for (final node in nodes.values.toList()) {
      for (final id in [...node.classesUuid, ...node.tagsUuid]) {
        if (!nodes.containsKey(id)) {
          final support = await _cache.getByUuid(id);
          if (support != null) nodes[id] = support;
        }
      }
    }
    final schemas = {
      for (final schema in await _cache.getPropertySchemas())
        schema.uuid: schema,
    };
    return ExportReadSurface(
      nodes,
      children,
      properties,
      schemas,
      blockFlagged,
    );
  }

  void _collectEmbedIds(dynamic value, Set<String> into) {
    if (value is List) {
      for (final entry in value) {
        _collectEmbedIds(entry, into);
      }
      return;
    }
    if (value is! Map) return;
    if (value['type'] == 'embed_ref' && value['nodeId'] is String) {
      into.add(value['nodeId'] as String);
    }
    for (final entry in value.entries) {
      _collectEmbedIds(entry.value, into);
    }
  }

  void _collectReferenceIds(dynamic value, Set<String> into) {
    if (value is List) {
      for (final entry in value) {
        _collectReferenceIds(entry, into);
      }
      return;
    }
    if (value is! Map) return;
    for (final entry in value.entries) {
      if (const {
            'targetNodeId',
            'nodeId',
            'classId',
            'coverAssetId',
            'bannerAssetId',
            'aliasedNodeId',
          }.contains(entry.key) &&
          entry.value is String) {
        into.add(entry.value as String);
      } else {
        _collectReferenceIds(entry.value, into);
      }
    }
  }

  List<ExportNode> _collectSubtree(
    ExportReadSurface surface,
    String rootId,
    bool includeChildPages,
  ) {
    final visited = <String>{};
    final ordered = <ExportNode>[];
    void collect(String id) {
      if (!visited.add(id)) return;
      final node = _toExportNode(surface, id);
      if (node == null) return;
      ordered.add(node);
      if (!includeChildPages) return;
      for (final child in surface.children[id] ?? const <Node>[]) {
        if (!child.isClass && child.isEmbedded == false) collect(child.uuid);
      }
    }

    collect(rootId);
    return ordered;
  }

  ExportContext _makeContext(
    ExportReadSurface surface,
    ExportOptions options,
    bool includeChildPages, {
    Map<String, String> linkPaths = const {},
    Map<String, String> assetPaths = const {},
  }) {
    return ExportContext(
      nameOf: (id) {
        final node = surface.nodes[id];
        if (node == null) return null;
        return deriveDisplayName(node.name).isNotEmpty
            ? deriveDisplayName(node.name)
            : node.title;
      },
      childrenOf: (id) {
        final carriers = _propertyCarrierIdsOf(surface, id);
        return [
          for (final child in surface.children[id] ?? const <Node>[])
            if (!carriers.contains(child.uuid) &&
                _includeInOutline(surface, child, includeChildPages))
              ?_toExportNode(surface, child.uuid),
        ];
      },
      nodeOf: (id) => _toExportNode(surface, id),
      linkTarget: (id) {
        final path = linkPaths[id];
        return path == null ? null : (path: path);
      },
      assetPath: (id) => assetPaths[id],
      colorOf: (id) => surface.nodes[id]?.color,
      iconOf: (id) => surface.nodes[id]?.icon,
    );
  }

  bool _includeInOutline(
    ExportReadSurface surface,
    Node child,
    bool includeChildPages,
  ) {
    if (child.isClass) return false;
    if (child.isEmbedded == true) return true;
    if (!includeChildPages) return false;
    if (surface.blockFlagged.contains(child.uuid)) return true;
    final host = surface.nodes[child.parentUuid];
    return host != null && !host.isClass && host.isEmbedded == false;
  }

  Set<String> _propertyCarrierIdsOf(ExportReadSurface surface, String id) {
    final ids = <String>{};
    for (final row in surface.properties[id] ?? const <EffectiveProperty>[]) {
      if (row.source != 'authored') continue;
      final value = row.value;
      if (value is Map && value['nodeId'] is String) {
        ids.add(value['nodeId'] as String);
      } else if (value is String && _uuidLike.hasMatch(value)) {
        ids.add(value);
      }
    }
    return ids;
  }

  ExportNode? _toExportNode(ExportReadSurface surface, String id) {
    final node = surface.nodes[id];
    if (node == null) return null;
    final displayName = deriveDisplayName(node.name);
    return ExportNode(
      id: node.uuid,
      isClass: node.isClass ? 1 : 0,
      isEmbedded: node.isEmbedded == true ? 1 : 0,
      parentId: node.parentUuid,
      name: displayName.isNotEmpty ? displayName : node.title,
      contentAst: (jsonDecode(node.name) as List)
          .map((token) => (token as Map).cast<String, dynamic>())
          .toList(),
      classIds: node.classesUuid,
      properties: [
        for (final row in surface.properties[id] ?? const <EffectiveProperty>[])
          _toExportProperty(surface, row),
      ],
      coverAssetId: node.coverAssetId,
      bannerAssetId: node.bannerAssetId,
      aliasedNodeId: node.aliasedNodeId,
    );
  }

  ExportPropertyValue _toExportProperty(
    ExportReadSurface surface,
    EffectiveProperty row,
  ) {
    final schema = surface.schemas[row.propertySchemaId];
    return ExportPropertyValue(
      schemaId: row.propertySchemaId,
      schemaName: schema?.name ?? row.propertySchemaId,
      schemaType: schema?.type,
      schemaOptions: schema?.options.isNotEmpty == true
          ? [
              for (final option in schema!.options)
                {'id': option.uuid, 'label': option.name},
            ]
          : null,
      value: row.value,
      metadata: row.metadata is Map
          ? Map<String, dynamic>.from(row.metadata as Map)
          : null,
    );
  }
}

final _uuidLike = RegExp(
  r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
);

String _exportFilename(String title, String id, String extension) {
  final slug = title
      .toLowerCase()
      .replaceAll(RegExp(r'[^a-z0-9]+'), '-')
      .replaceAll(RegExp(r'^-+|-+$'), '');
  final stamp = DateTime.now()
      .toIso8601String()
      .replaceAll(RegExp(r'[-:]'), '')
      .substring(0, 13);
  return '${slug.isEmpty ? id.substring(0, 8) : slug}-$stamp.$extension';
}
