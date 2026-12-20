import 'dart:convert';

import 'package:diacritic/diacritic.dart';

import '../../core/constants/system.dart';
import '../../core/utils/ast_builder.dart';
import '../../core/utils/uuid7.dart';
import '../../data/models/node.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../models/relay/operation_payloads.dart';

class TemplateBinding {
  const TemplateBinding({
    required this.node,
    required this.idx,
    required this.elementId,
  });

  final Node node;
  final int idx;
  final String elementId;
}

enum TemplateApplyOutcome { applied, alreadyApplied }

typedef TemplateEmit =
    Future<void> Function(
      String opType,
      Map<String, dynamic> payload,
      List<String> affectedNodeIds,
    );

class TemplateService {
  const TemplateService({required this.cache, required this.emit});

  final NodeCacheRepository cache;
  final TemplateEmit emit;

  Future<void> ensureFamily() async {
    if (await cache.getByUuid(SystemClassUuids.template) == null) {
      await _emit(
        'class.create',
        OperationPayloads.classCreate(
          classId: SystemClassUuids.template,
          name: 'Template',
          icon: 'mdiClipboardText',
          parentlessRole: 'block',
        ),
        [SystemClassUuids.template],
      );
    }
    if (await cache.getPropertySchema(SystemPropertyUuids.hasTemplate) ==
        null) {
      await _emit(
        'propertySchema.create',
        OperationPayloads.propertySchemaCreate(
          propertySchemaId: SystemPropertyUuids.hasTemplate,
          name: 'Templates',
          type: 'object',
          multi: true,
          targetClassFilter: [SystemClassUuids.template],
        ),
        [SystemPropertyUuids.hasTemplate],
      );
    }
    if (await cache.getPropertySchema(SystemPropertyUuids.generatedFrom) ==
        null) {
      await _emit(
        'propertySchema.create',
        OperationPayloads.propertySchemaCreate(
          propertySchemaId: SystemPropertyUuids.generatedFrom,
          name: 'Generated from',
          type: 'object',
          targetClassFilter: [SystemClassUuids.template],
        ),
        [SystemPropertyUuids.generatedFrom],
      );
    }
  }

  Future<List<TemplateBinding>> listBindings(String classId) async {
    final bindings = <TemplateBinding>[];
    for (final row in await cache.getEffectiveProperties(classId)) {
      if (row.propertySchemaId != SystemPropertyUuids.hasTemplate ||
          row.source != 'authored') {
        continue;
      }
      final templateId = _nodeRef(row.value);
      if (templateId == null) continue;
      final node = await cache.getByUuid(templateId);
      if (node == null ||
          node.isDeleted ||
          node.isArchived ||
          !node.classesUuid.contains(SystemClassUuids.template)) {
        continue;
      }
      bindings.add(
        TemplateBinding(node: node, idx: row.idx, elementId: row.elementId),
      );
    }
    bindings.sort((a, b) => a.idx.compareTo(b.idx));
    return bindings;
  }

  Future<List<Node>> listTemplates([String query = '']) async {
    final folded = removeDiacritics(query.trim().toLowerCase());
    final templates = await cache.getClassMembers(SystemClassUuids.template);
    return templates.where((node) {
      if (folded.isEmpty) return true;
      return removeDiacritics(node.displayName.toLowerCase()).contains(folded);
    }).toList();
  }

  Future<void> bind(String classId, String templateId) async {
    final rows = (await cache.getEffectiveProperties(classId))
        .where(
          (row) =>
              row.propertySchemaId == SystemPropertyUuids.hasTemplate &&
              row.source == 'authored',
        )
        .toList();
    final nextIdx = rows.isEmpty
        ? 0
        : rows.map((row) => row.idx).reduce((a, b) => a > b ? a : b) + 1;
    await _emit(
      'property.set',
      OperationPayloads.propertySet(
        objectId: classId,
        propertySchemaId: SystemPropertyUuids.hasTemplate,
        value: {'nodeId': templateId},
        idx: nextIdx,
      ),
      [classId],
    );
  }

  Future<void> unbind(String classId, TemplateBinding binding) => _emit(
    'property.unset',
    OperationPayloads.propertyUnset(
      objectId: classId,
      propertySchemaId: SystemPropertyUuids.hasTemplate,
      elementId: _uuidPattern.hasMatch(binding.elementId)
          ? binding.elementId
          : null,
      idx: binding.idx,
    ),
    [classId],
  );

  Future<String?> generatedFromOf(String nodeId) async {
    for (final row in await cache.getEffectiveProperties(nodeId)) {
      if (row.propertySchemaId == SystemPropertyUuids.generatedFrom &&
          row.source == 'authored') {
        return _nodeRef(row.value);
      }
    }
    return null;
  }

  Future<List<String>> extractVariables(String templateId) async {
    final found = <String>[];
    final seen = <String>{};
    Future<void> visit(String id, Set<String> path) async {
      if (!path.add(id)) return;
      final node = await cache.getByUuid(id);
      if (node == null) return;
      for (final token in _contentAst(node)) {
        if (token['type'] != 'text' || token['text'] is! String) continue;
        for (final name in variablesInText(token['text'] as String)) {
          if (seen.add(name)) found.add(name);
        }
      }
      for (final child in await cache.getChildren(id)) {
        await visit(child.uuid, path);
      }
    }

    await visit(templateId, <String>{});
    return found;
  }

  Future<String> instantiateToNewPage(
    String templateId, {
    Map<String, String> variables = const {},
    List<String> classIds = const [],
    String Function()? newId,
  }) async {
    final mint = newId ?? Uuid7.generate;
    final objectId = mint();
    await _emit(
      'object.create',
      OperationPayloads.objectCreate(
        objectId: objectId,
        isEmbedded: false,
        classIds: classIds,
      ),
      [objectId],
    );
    await applyToExisting(
      templateId,
      objectId,
      variables: variables,
      newId: newId,
    );
    return objectId;
  }

  Future<TemplateApplyOutcome> applyToExisting(
    String templateId,
    String targetId, {
    Map<String, String> variables = const {},
    String Function()? newId,
  }) async {
    if (await generatedFromOf(targetId) == templateId) {
      return TemplateApplyOutcome.alreadyApplied;
    }
    final root = await cache.getByUuid(templateId);
    if (root == null) throw StateError('Template $templateId was not found');
    final target = await cache.getByUuid(targetId);
    if (target == null) throw StateError('Target $targetId was not found');
    final existingClasses = target.classesUuid.toSet();
    final existingTags = target.tagsUuid.toSet();
    if (_contentAst(target).isEmpty) {
      await _emit(
        'object.update',
        OperationPayloads.objectUpdate(
          objectId: targetId,
          contentAst: _withVariables(_contentAst(root), variables),
        ),
        [targetId],
      );
    }
    for (final classId in root.classesUuid) {
      if (classId == SystemClassUuids.template ||
          existingClasses.contains(classId)) {
        continue;
      }
      await _emit(
        'object.create',
        OperationPayloads.objectCreate(objectId: targetId, classIds: [classId]),
        [targetId],
      );
    }
    for (final tagId in root.tagsUuid) {
      if (existingTags.contains(tagId)) continue;
      await _emit(
        'object.create',
        OperationPayloads.objectCreate(objectId: targetId, tagIds: [tagId]),
        [targetId],
      );
    }
    await _copyProperties(root, targetId);
    String? previousChildId;
    for (final child in await cache.getChildren(templateId)) {
      previousChildId = await _cloneSubtree(
        child.uuid,
        parentId: targetId,
        afterId: previousChildId,
        variables: variables,
        newId: newId,
      );
    }
    await _emit(
      'property.set',
      OperationPayloads.propertySet(
        objectId: targetId,
        propertySchemaId: SystemPropertyUuids.generatedFrom,
        value: {'nodeId': templateId},
      ),
      [targetId],
    );
    return TemplateApplyOutcome.applied;
  }

  Future<void> _emit(
    String opType,
    Map<String, dynamic> payload,
    List<String> affectedNodeIds,
  ) => emit(opType, payload, affectedNodeIds);

  Future<void> _copyProperties(Node source, String targetId) async {
    final properties = await cache.getEffectiveProperties(source.uuid);
    for (final property in properties.where(
      (row) => row.source == 'assigned',
    )) {
      await _emit(
        'property.assign',
        OperationPayloads.propertyAssign(
          objectId: targetId,
          propertySchemaId: property.propertySchemaId,
        ),
        [targetId],
      );
    }
    for (final property in properties.where(
      (row) => row.source == 'authored',
    )) {
      await _emit(
        'property.set',
        OperationPayloads.propertySet(
          objectId: targetId,
          propertySchemaId: property.propertySchemaId,
          value: property.value,
          idx: property.idx,
          metadata: property.metadata is Map<String, dynamic>
              ? property.metadata as Map<String, dynamic>
              : null,
        ),
        [targetId],
      );
    }
  }

  Future<String> _cloneSubtree(
    String sourceId, {
    required String parentId,
    String? afterId,
    required Map<String, String> variables,
    String Function()? newId,
  }) async {
    final entries = <_CloneEntry>[];
    final idMap = <String, String>{};
    final mint = newId ?? Uuid7.generate;
    Future<void> planWithAnchors(
      String id,
      String parentFreshId,
      String? anchor,
      Set<String> path,
    ) async {
      if (!path.add(id)) {
        throw StateError('Template subtree contains a cycle at $id');
      }
      final source = await cache.getByUuid(id);
      if (source == null) throw StateError('Template node $id was not found');
      final freshId = mint();
      idMap[id] = freshId;
      entries.add(
        _CloneEntry(
          source: source,
          freshId: freshId,
          parentFreshId: parentFreshId,
          afterId: anchor,
        ),
      );
      String? previousChildId;
      for (final child in await cache.getChildren(id)) {
        await planWithAnchors(child.uuid, freshId, previousChildId, path);
        previousChildId = idMap[child.uuid];
      }
      path.remove(id);
    }

    await planWithAnchors(sourceId, parentId, afterId, <String>{});
    for (final entry in entries) {
      final source = entry.source;
      final classes = source.classesUuid
          .where((id) => id != SystemClassUuids.template)
          .toList();
      await _emit(
        'object.create',
        OperationPayloads.objectCreate(
          objectId: entry.freshId,
          parentId: entry.parentFreshId,
          afterId: entry.afterId,
          isEmbedded: source.isEmbedded,
          contentAst: _withVariables(
            _remapWhiteboardCards(_contentAst(source), idMap),
            variables,
          ),
          classIds: classes,
          tagIds: source.tagsUuid,
        ),
        [entry.freshId, entry.parentFreshId],
      );
      await _copyProperties(source, entry.freshId);
    }
    return idMap[sourceId]!;
  }
}

class _CloneEntry {
  const _CloneEntry({
    required this.source,
    required this.freshId,
    required this.parentFreshId,
    required this.afterId,
  });

  final Node source;
  final String freshId;
  final String parentFreshId;
  final String? afterId;
}

final RegExp _uuidPattern = RegExp(
  r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
);

final RegExp _variablePattern = RegExp(r'\{\{\s*([^{}]+?)\s*\}\}');

List<String> variablesInText(String text) {
  final names = <String>[];
  final seen = <String>{};
  for (final match in _variablePattern.allMatches(text)) {
    final name = match.group(1)!.trim();
    if (seen.add(name)) names.add(name);
  }
  return names;
}

String substituteVariablesInText(String text, Map<String, String> values) {
  return text.replaceAllMapped(_variablePattern, (match) {
    final span = match.group(0)!;
    final name = match.group(1)!.trim();
    return values.containsKey(name) ? values[name] ?? '' : span;
  });
}

List<Map<String, dynamic>> _withVariables(
  List<Map<String, dynamic>> ast,
  Map<String, String> values,
) {
  if (values.isEmpty) return ast;
  return [
    for (final token in ast)
      if (token['type'] == 'text' && token['text'] is String)
        {
          ...token,
          'text': substituteVariablesInText(token['text'] as String, values),
        }
      else
        token,
  ];
}

List<Map<String, dynamic>> _remapWhiteboardCards(
  List<Map<String, dynamic>> ast,
  Map<String, String> idMap,
) {
  return [
    for (final token in ast)
      if (token['type'] == 'whiteboard' && token['layout'] is Map)
        _remapWhiteboardToken(token, idMap)
      else
        token,
  ];
}

Map<String, dynamic> _remapWhiteboardToken(
  Map<String, dynamic> token,
  Map<String, String> idMap,
) {
  final layout = token['layout'] as Map;
  final cards = layout['cards'];
  if (cards is! Map) return token;
  var remapped = false;
  final nextCards = <String, dynamic>{};
  for (final entry in cards.entries) {
    final fresh = idMap[entry.key];
    if (fresh != null) remapped = true;
    nextCards[fresh ?? entry.key.toString()] = entry.value;
  }
  if (!remapped) return token;
  return {
    ...token,
    'layout': {...layout, 'cards': nextCards},
  };
}

List<Map<String, dynamic>> _contentAst(Node node) {
  try {
    final decoded = jsonDecode(node.name);
    if (decoded is List) {
      return decoded.whereType<Map<String, dynamic>>().toList();
    }
  } catch (_) {}
  return AstBuilder.parseInline(node.displayName);
}

String? _nodeRef(dynamic value) {
  if (value is Map && value['nodeId'] is String) {
    return value['nodeId'] as String;
  }
  return null;
}

const Set<String> dynamicTemplateVariables = {
  'today',
  'time',
  'datetime',
  'current_page',
};

Map<String, String> computeDynamicTemplateVariables(
  Iterable<String> names, {
  String currentPageName = '',
  DateTime? now,
}) {
  final local = now ?? DateTime.now();
  final values = <String, String>{};
  for (final name in names) {
    switch (name) {
      case 'today':
        values[name] = _localDate(local);
      case 'time':
        values[name] = _localTime(local);
      case 'datetime':
        values[name] = _localDateTime(local);
      case 'current_page':
        values[name] = currentPageName;
    }
  }
  return values;
}

String _localDate(DateTime value) =>
    '${value.year.toString().padLeft(4, '0')}-'
    '${value.month.toString().padLeft(2, '0')}-'
    '${value.day.toString().padLeft(2, '0')}';

String _localTime(DateTime value) =>
    '${value.hour.toString().padLeft(2, '0')}:'
    '${value.minute.toString().padLeft(2, '0')}';

String _localDateTime(DateTime value) {
  final offset = value.timeZoneOffset;
  final sign = offset.isNegative ? '-' : '+';
  final minutes = offset.inMinutes.abs();
  return '${_localDate(value)}T${_localTime(value)}:00$sign'
      '${(minutes ~/ 60).toString().padLeft(2, '0')}:'
      '${(minutes % 60).toString().padLeft(2, '0')}';
}
