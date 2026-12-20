import 'dart:convert';

import '../../core/constants/system.dart';
import '../../core/utils/node_display_name.dart';
import '../../data/models/node.dart';
import '../../data/models/property.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../../data/repositories/node_repository.dart';
import '../models/search_filters.dart';
import 'citekey.dart';
import 'citekey_derive.dart';

abstract interface class DisplayTemplateBackend {
  Future<String?> resolveTemplate(String classId);
  Future<List<EffectiveProperty>> effectiveProperties(String nodeId);
  Future<Property?> propertySchema(String schemaId);
  Future<Node?> nodeByUuid(String uuid);
  Future<Map<String, dynamic>?> sourcesSettings();
  Future<List<Node>> librarySourceNodes();
}

class NodeRepositoryDisplayTemplateBackend implements DisplayTemplateBackend {
  const NodeRepositoryDisplayTemplateBackend(this.repository);

  final NodeRepository repository;

  @override
  Future<String?> resolveTemplate(String classId) =>
      repository.syncService!.cache.resolveEffectiveDisplayTemplate(classId);

  @override
  Future<List<EffectiveProperty>> effectiveProperties(String nodeId) =>
      repository.fetchEffectiveProperties(nodeId);

  @override
  Future<Property?> propertySchema(String schemaId) =>
      repository.syncService!.cache.getPropertySchema(schemaId);

  @override
  Future<Node?> nodeByUuid(String uuid) =>
      repository.syncService!.cache.getByUuid(uuid);

  @override
  Future<Map<String, dynamic>?> sourcesSettings() async {
    final workspaceId = await repository.syncService!.getWorkspaceId();
    if (workspaceId == null) return null;
    return (await repository.syncService!.cache.workspaceFeatureRow(
      workspaceId,
      'sources',
    ))?.settings;
  }

  @override
  Future<List<Node>> librarySourceNodes() => repository.searchWithFilters(
    SearchFilters(
      classUuids: const [SystemClassUuids.source],
      sortBy: SortBy.name,
      order: SortOrder.asc,
      limit: 10000,
    ),
  );
}

/// Shared class-template/citekey title resolver. The own page header opts out;
/// reference chrome calls this and falls back to [resolveNodeDisplayName].
class DisplayTemplateResolver {
  DisplayTemplateResolver(this.backend);

  final DisplayTemplateBackend backend;
  final _derivedCitekeys = DerivedCitekeyMemo();
  final _active = <String>{};

  Future<String?> resolve(Node node) async {
    if (node.isClass || node.isJournal || _active.contains(node.uuid)) {
      return null;
    }
    String? template;
    for (final classId in node.classesUuid) {
      template = await backend.resolveTemplate(classId);
      if (template != null) break;
    }
    if (template == null) return null;
    _active.add(node.uuid);
    try {
      final properties = await backend.effectiveProperties(node.uuid);
      final byName = <String, EffectiveProperty>{};
      for (final property in properties) {
        final schema = property.schema;
        if (schema == null) continue;
        byName.putIfAbsent(schema.name.toLowerCase(), () => property);
        final wireKey = _systemWireKeys[schema.id];
        if (wireKey != null) {
          byName.putIfAbsent(wireKey.toLowerCase(), () => property);
        }
      }
      final derivedCitekey = await _derivedCitekey(node);
      final output = StringBuffer();
      var offset = 0;
      for (final match in RegExp(r'\{\{([^{}]*)\}\}').allMatches(template)) {
        output.write(template.substring(offset, match.start));
        final name = match.group(1)!.trim().toLowerCase();
        if (name.isNotEmpty) {
          if (name == 'citekey' && derivedCitekey != null) {
            output.write(derivedCitekey);
          } else {
            final property = byName[name];
            if (property != null) output.write(await _displayValue(property));
          }
        }
        offset = match.end;
      }
      output.write(template.substring(offset));
      final text = output.toString();
      if (text.trim().isEmpty || !RegExp(r'\w').hasMatch(text)) return null;
      return text;
    } finally {
      _active.remove(node.uuid);
    }
  }

  Future<String?> _derivedCitekey(Node node) async {
    final settings = await backend.sourcesSettings();
    if (citekeyAuthorityOf(settings) != 'derived') return null;
    final sources = await backend.librarySourceNodes();
    final inputs = <DerivedCitekeyNode>[];
    for (final source in sources) {
      final properties = await backend.effectiveProperties(source.uuid);
      final authors = _property(properties, SystemPropertyUuids.authors);
      final publication = _property(
        properties,
        SystemPropertyUuids.publicationDate,
      );
      final citekey = _property(properties, SystemPropertyUuids.citekey);
      final pinned =
          citekey?.metadata is Map &&
          (citekey!.metadata as Map)['pinned'] == true;
      inputs.add(
        DerivedCitekeyNode(
          nodeId: source.uuid,
          pinnedKey: pinned ? _scalarText(citekey.value) : null,
          entry: CitekeyEntry(
            authors: _strings(authors?.value),
            year: await _year(publication?.value),
            title: resolveNodeDisplayName(source),
          ),
        ),
      );
    }
    return _derivedCitekeys.mapFor(settings, inputs)?[node.uuid];
  }

  EffectiveProperty? _property(List<EffectiveProperty> rows, String schemaId) {
    for (final row in rows) {
      if (row.propertySchemaId == schemaId) return row;
    }
    return null;
  }

  List<String> _strings(dynamic value) => switch (value) {
    List<dynamic> values =>
      values.map(_scalarText).where((v) => v.isNotEmpty).toList(),
    _ => [_scalarText(value)].where((v) => v.isNotEmpty).toList(),
  };

  Future<Object?> _year(dynamic value) async {
    final direct = _scalarText(value);
    final directYear = RegExp(r'\d{4}').firstMatch(direct)?.group(0);
    if (directYear != null) return directYear;
    final ref = _nodeRef(value);
    if (ref == null) return null;
    final target = await backend.nodeByUuid(ref);
    if (target == null) return null;
    return RegExp(
      r'\d{4}',
    ).firstMatch(resolveNodeDisplayName(target))?.group(0);
  }

  Future<String> displayPropertyValue(EffectiveProperty property) =>
      _displayValue(property);

  Future<String> _displayValue(EffectiveProperty property) async {
    final value = property.value;
    if (value == null || value == '' || (value is List && value.isEmpty)) {
      return '';
    }
    final type = property.schema?.type;
    if (value is List) {
      final parts = <String>[];
      for (final entry in value) {
        final text = await _displayScalar(entry, property, type);
        if (text.isNotEmpty) parts.add(text);
      }
      return parts.join(', ');
    }
    return _displayScalar(value, property, type);
  }

  Future<String> _displayScalar(
    dynamic value,
    EffectiveProperty property,
    String? type,
  ) async {
    if (type == 'select' || type == 'multi_select' || type == 'selection') {
      return _optionLabel(property.propertySchemaId, value);
    }
    if (type == 'boolean') return value == true ? '☑' : '☐';
    if (type == 'datetime' || type == 'object' || type == 'asset') {
      final ref = _nodeRef(value);
      return ref == null ? '' : _referenceTitle(ref);
    }
    if (value is Map) {
      if (value.containsKey('start') || value.containsKey('end')) {
        final start = _nodeRef(value['start']);
        final end = _nodeRef(value['end']);
        final left = start == null ? '…' : await _referenceTitle(start);
        final right = end == null ? '…' : await _referenceTitle(end);
        return '$left → $right';
      }
      final ref = _nodeRef(value);
      if (ref != null) return _referenceTitle(ref);
      return jsonEncode(value);
    }
    return _scalarText(value);
  }

  Future<String> _optionLabel(String schemaId, dynamic optionId) async {
    final property = await backend.propertySchema(schemaId);
    if (property != null) {
      for (final option in property.options) {
        if (option.uuid == optionId ||
            option.id.toString() == optionId.toString()) {
          return option.name;
        }
      }
    }
    return optionId.toString();
  }

  Future<String> _referenceTitle(String uuid) async {
    final node = await backend.nodeByUuid(uuid);
    return node == null ? '' : resolveNodeDisplayName(node);
  }

  String _scalarText(dynamic value) => value?.toString() ?? '';
}

String? _nodeRef(dynamic value) {
  if (value is String && value.isNotEmpty) return value;
  if (value is Map && value['nodeId'] is String) {
    return value['nodeId'] as String;
  }
  return null;
}

extension NodeRepositoryDisplayTemplate on NodeRepository {
  Future<String?> templatedDisplayName(Node node) {
    final resolver = _resolvers.putIfAbsent(
      this,
      () => DisplayTemplateResolver(NodeRepositoryDisplayTemplateBackend(this)),
    );
    return resolver.resolve(node);
  }
}

final _resolvers = <NodeRepository, DisplayTemplateResolver>{};

const _systemWireKeys = <String, String>{
  SystemPropertyUuids.tags: 'tags',
  SystemPropertyUuids.eventDate: 'eventDate',
  SystemPropertyUuids.showHierarchy: 'showHierarchy',
  SystemPropertyUuids.usedIn: 'usedIn',
  SystemPropertyUuids.cover: 'cover',
  SystemPropertyUuids.banner: 'banner',
  SystemPropertyUuids.description: 'description',
  SystemPropertyUuids.extends_: 'extends',
  SystemPropertyUuids.whiteboardData: 'whiteboardData',
  SystemPropertyUuids.authors: 'authors',
  SystemPropertyUuids.linkedAuthors: 'linkedAuthors',
  SystemPropertyUuids.editors: 'editors',
  SystemPropertyUuids.isbn: 'isbn',
  SystemPropertyUuids.doi: 'doi',
  SystemPropertyUuids.publicationDate: 'publicationDate',
  SystemPropertyUuids.publisher: 'publisher',
  SystemPropertyUuids.citekey: 'citekey',
  SystemPropertyUuids.url: 'url',
  SystemPropertyUuids.issn: 'issn',
  SystemPropertyUuids.issue: 'issue',
  SystemPropertyUuids.numPages: 'numPages',
  SystemPropertyUuids.pages: 'pages',
  SystemPropertyUuids.bookTitle: 'bookTitle',
  SystemPropertyUuids.proceedingsTitle: 'proceedingsTitle',
  SystemPropertyUuids.publicationTitle: 'publicationTitle',
  SystemPropertyUuids.volume: 'volume',
  SystemPropertyUuids.websiteTitle: 'websiteTitle',
  SystemPropertyUuids.pmid: 'pmid',
  SystemPropertyUuids.pmcid: 'pmcid',
  SystemPropertyUuids.taskStatus: 'taskStatus',
  SystemPropertyUuids.taskDeadline: 'taskDeadline',
  SystemPropertyUuids.taskScheduled: 'taskScheduled',
  SystemPropertyUuids.taskPriority: 'taskPriority',
  SystemPropertyUuids.taskClosedDate: 'taskClosedDate',
  SystemPropertyUuids.taskRecurrence: 'taskRecurrence',
  SystemPropertyUuids.cardDue: 'cardDue',
  SystemPropertyUuids.cardReps: 'cardReps',
  SystemPropertyUuids.cardInterval: 'cardInterval',
  SystemPropertyUuids.cardEase: 'cardEase',
  SystemPropertyUuids.cardDifficulty: 'cardDifficulty',
  SystemPropertyUuids.cardStability: 'cardStability',
  SystemPropertyUuids.project: 'project',
};
