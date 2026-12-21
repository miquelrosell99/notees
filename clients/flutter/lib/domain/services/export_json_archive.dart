import 'dart:convert';

import 'export_document.dart';

const jsonArchiveFormat = 'notees-json-archive';
const jsonArchiveVersion = 2;

Map<String, dynamic> buildJsonArchive(
  List<ExportNode> nodes,
  ExportContext ctx, {
  DateTime? now,
}) {
  final seen = <String>{};
  final out = <Map<String, dynamic>>[];
  for (final node in nodes) {
    if (!seen.add(node.id)) continue;
    out.add({
      'id': node.id,
      'isClass': node.isClass == 1,
      'isEmbedded': node.isEmbedded == 1,
      'parentId': node.parentId,
      'displayName': node.name ?? '',
      'contentAst': node.contentAst,
      'classIds': node.classIds,
      'properties': [
        for (final property in node.properties) _propertyJson(property),
      ],
      'children': [
        for (final child in ctx.childrenOf?.call(node.id) ?? const []) child.id,
      ],
      'edges': _edgesOf(node),
      'coverAssetId': node.coverAssetId,
      'bannerAssetId': node.bannerAssetId,
      'aliasedNodeId': node.aliasedNodeId,
    });
  }
  return {
    'format': jsonArchiveFormat,
    'version': jsonArchiveVersion,
    'generatedAt': (now ?? DateTime.now()).toUtc().toIso8601String(),
    'nodes': out,
  };
}

String renderJsonArchive(Map<String, dynamic> archive) =>
    '${const JsonEncoder.withIndent('  ').convert(archive)}\n';

Map<String, dynamic> _propertyJson(ExportPropertyValue property) => {
  'schemaId': property.schemaId,
  'schemaName': property.schemaName,
  if (property.schemaType != null) 'schemaType': property.schemaType,
  if (property.schemaOptions != null) 'schemaOptions': property.schemaOptions,
  'value': property.value,
  if (property.metadata != null) 'metadata': property.metadata,
};

List<Map<String, dynamic>> _edgesOf(ExportNode node) {
  final edges = <Map<String, dynamic>>[];
  void walk(List<Map<String, dynamic>> tokens) {
    for (final token in tokens) {
      switch (token['type']) {
        case 'mention':
          edges.add({'kind': 'mention', 'targetNodeId': token['targetNodeId']});
        case 'embed_ref':
          edges.add({'kind': 'embed', 'targetNodeId': token['nodeId']});
        case 'class_link':
          edges.add({'kind': 'class', 'classId': token['classId']});
        case 'typed_link':
          final verb = token['verb'];
          edges.add(
            verb is String
                ? {'kind': 'typedLink', 'verb': verb, 'schemaId': null}
                : {
                    'kind': 'typedLink',
                    'verb': null,
                    'schemaId': (verb as Map)['propertySchemaId'],
                  },
          );
        case 'asset_ref':
          edges.add({'kind': 'asset', 'assetId': token['assetId']});
        case 'quote':
        case 'heading':
          walk(
            (token['children'] as List? ?? const [])
                .cast<Map<String, dynamic>>(),
          );
      }
    }
  }

  walk(node.contentAst);
  for (final property in node.properties) {
    for (final target in _valueNodeRefs(property.value)) {
      edges.add({
        'kind': 'property',
        'schemaId': property.schemaId,
        'targetNodeId': target,
      });
    }
  }
  return edges;
}

List<String> _valueNodeRefs(dynamic value) {
  final refs = <String>[];
  void visit(dynamic entry) {
    if (entry is List) {
      for (final item in entry) {
        visit(item);
      }
      return;
    }
    if (entry is! Map) return;
    if (entry['nodeId'] is String) refs.add(entry['nodeId'] as String);
    for (final nested in entry.values) {
      visit(nested);
    }
  }

  visit(value);
  return refs;
}
