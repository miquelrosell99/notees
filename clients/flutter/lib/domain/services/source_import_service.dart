import 'dart:convert';

import '../../core/constants/system.dart';
import '../../core/utils/uuid7.dart';
import '../../data/repositories/node_repository.dart';
import '../models/relay/operation_payloads.dart';
import 'source_bibliography.dart';
import 'source_import_parser.dart';
import 'source_resolver_service.dart';
import 'source_service.dart';
import 'sync_v2_service.dart';
import 'undo_journal.dart';

enum SourceImportAction { create, update, adopt }

class SourceImportEntryPlan {
  const SourceImportEntryPlan({
    required this.spec,
    required this.action,
    required this.fills,
    required this.existingTitle,
    required this.existingValues,
    this.nodeId,
    this.classAssign = false,
  });

  final SourceImportSpec spec;
  final SourceImportAction action;
  final String? nodeId;
  final bool classAssign;
  final List<String> fills;
  final String existingTitle;
  final Map<String, List<dynamic>> existingValues;

  String get title => spec.title;
}

class SourceImportPlan {
  const SourceImportPlan({
    required this.entries,
    required this.created,
    required this.updated,
    required this.adopted,
    required this.ambiguous,
  });

  final List<SourceImportEntryPlan> entries;
  final int created;
  final int updated;
  final int adopted;
  final int ambiguous;
}

class SourceImportService {
  SourceImportService(this._repo);

  final NodeRepository _repo;
  SyncV2Service get _sync => _repo.syncService!;

  Future<SourceImportPlan> plan(List<SourceImportSpec> specs) async {
    final nodes = await _sync.cache.getAll();
    final sourceIds = {
      for (final node in await _repo.fetchClassMembersClosure(
        SystemClassUuids.source,
      ))
        node.uuid,
    };
    final byCitekey = <String, dynamic>{};
    final titles = <String, List<dynamic>>{};
    final properties = <String, Map<String, List<dynamic>>>{};
    final classClosures = <String, Set<String>>{};
    for (final node in nodes) {
      if (node.isClass) continue;
      final rows = await _repo.fetchEffectiveProperties(node.uuid);
      final values = <String, List<dynamic>>{};
      for (final row in rows) {
        if (row.source != 'authored' || row.value == null) continue;
        (values[row.propertySchemaId] ??= []).add(row.value);
        if (sourceIds.contains(node.uuid) &&
            row.propertySchemaId == SystemPropertyUuids.citekey &&
            row.value is String) {
          byCitekey[(row.value as String).toLowerCase()] = node;
        }
      }
      properties[node.uuid] = values;
      (titles[node.displayName.trim()] ??= []).add(node);
      classClosures[node.uuid] = {
        ...node.classesUuid,
        ...await _sync.cache.classHierarchyAncestorsOf(node.classesUuid),
      };
    }

    var created = 0;
    var updated = 0;
    var adopted = 0;
    var ambiguous = 0;
    final plannedCitekeys = <String, String>{};
    final entries = <SourceImportEntryPlan>[];
    for (final spec in specs) {
      final key = spec.citekey.toLowerCase();
      var matched = byCitekey[key];
      var action = SourceImportAction.create;
      String? plannedId;
      if (matched != null) {
        action = SourceImportAction.update;
      } else if ((plannedId = plannedCitekeys[key]) != null) {
        action = SourceImportAction.update;
      } else {
        final exact = [
          ...?titles[spec.citekey],
          ...?titles['@${spec.citekey}'],
        ];
        if (exact.isNotEmpty) {
          matched = exact.first;
          action = SourceImportAction.adopt;
          ambiguous += exact.length - 1;
        }
      }
      final nodeId = matched?.uuid as String? ?? plannedId ?? Uuid7.generate();
      final classAssign =
          action == SourceImportAction.adopt &&
          !(classClosures[nodeId] ?? const <String>{})
              .contains(SystemClassUuids.source);
      final existingTitle =
          matched?.displayName as String? ?? (plannedId == null ? '' : spec.title);
      final existingValues =
          properties[nodeId] ?? const <String, List<dynamic>>{};
      entries.add(
        SourceImportEntryPlan(
          spec: spec,
          action: action,
          nodeId: nodeId,
          classAssign: classAssign,
          fills: _fillsOf(spec),
          existingTitle: existingTitle,
          existingValues: existingValues,
        ),
      );
      if (action == SourceImportAction.create) {
        created++;
        plannedCitekeys[key] = nodeId;
      } else if (action == SourceImportAction.adopt) {
        adopted++;
      } else {
        updated++;
      }
    }
    return SourceImportPlan(
      entries: entries,
      created: created,
      updated: updated,
      adopted: adopted,
      ambiguous: ambiguous,
    );
  }

  List<String> _fillsOf(SourceImportSpec spec) => [
    'citekey',
    if (spec.doi != null) 'doi',
    if (spec.isbn != null) 'isbn',
    if (spec.url != null) 'url',
    if (spec.publisher != null) 'publisher',
    if (spec.year != null) 'publicationDate',
    if (spec.containerTitle != null &&
        sourceContainerSchemaId(spec.classKey) != null)
      'containerTitle',
    if (spec.volume != null &&
        sourceBibliographyFieldAllowedForClass(
          spec.classKey,
          SystemPropertyUuids.volume,
        ))
      'volume',
    if (spec.issue != null &&
        sourceBibliographyFieldAllowedForClass(
          spec.classKey,
          SystemPropertyUuids.issue,
        ))
      'issue',
    if (spec.pages != null &&
        sourceBibliographyFieldAllowedForClass(
          spec.classKey,
          SystemPropertyUuids.pages,
        ))
      'pages',
    if (spec.issn != null &&
        sourceBibliographyFieldAllowedForClass(
          spec.classKey,
          SystemPropertyUuids.issn,
        ))
      'issn',
    if (spec.authors.isNotEmpty) 'authors',
    if (spec.editors.isNotEmpty) 'editors',
  ];

  Future<void> apply(SourceImportPlan plan) async {
    for (final entry in plan.entries) {
      await _applyEntry(entry);
    }
    await _sync.flush();
  }

  Future<void> _applyEntry(SourceImportEntryPlan entry) async {
    final spec = entry.spec;
    await SourceResolverService(
      sync: _sync,
    ).ensureSourceClassForImport(spec.classKey);
    final classId =
        sourceTypeClassUuids[spec.classKey] ?? SystemClassUuids.document;
    final id = entry.nodeId ?? Uuid7.generate();
    final ops = <UndoOpSpec>[];
    void op(String type, Map<String, dynamic> payload, [List<String>? affected]) {
      ops.add(
        UndoOpSpec(
          opType: type,
          payload: payload,
          affectedNodeIds: affected ?? [id],
        ),
      );
    }

    if (entry.action == SourceImportAction.create) {
      op(
        'object.create',
        OperationPayloads.objectCreate(
          objectId: id,
          isEmbedded: false,
          classIds: [classId],
          name: spec.title,
        ),
      );
    } else {
      if (entry.classAssign) {
        op(
          'object.create',
          OperationPayloads.objectCreate(objectId: id, classIds: [classId]),
        );
      }
      if (entry.existingTitle != spec.title) {
        op(
          'object.update',
          OperationPayloads.objectUpdate(
            objectId: id,
            contentAst: [
              {'type': 'text', 'text': spec.title},
            ],
          ),
        );
      }
    }

    void setIfChanged(String schemaId, dynamic value) {
      final current = entry.existingValues[schemaId];
      if (current != null &&
          current.isNotEmpty &&
          jsonEncode(current.first) == jsonEncode(value)) {
        return;
      }
      op(
        'property.set',
        OperationPayloads.propertySet(
          objectId: id,
          propertySchemaId: schemaId,
          value: value,
        ),
      );
    }

    setIfChanged(SystemPropertyUuids.citekey, spec.citekey);
    if (spec.doi != null) setIfChanged(SystemPropertyUuids.doi, spec.doi);
    if (spec.isbn != null) setIfChanged(SystemPropertyUuids.isbn, spec.isbn);
    if (spec.url != null) setIfChanged(SystemPropertyUuids.url, spec.url);
    if (spec.publisher != null) {
      setIfChanged(SystemPropertyUuids.publisher, spec.publisher);
    }
    if (spec.year != null) {
      final yearId = await SourceResolverService(
        sync: _sync,
      ).ensureSourceYearNode(spec.year!);
      setIfChanged(SystemPropertyUuids.publicationDate, {'nodeId': yearId});
    }
    final container = sourceContainerSchemaId(spec.classKey);
    if (spec.containerTitle != null && container != null) {
      setIfChanged(container, spec.containerTitle);
    }
    for (final candidate in [
      (spec.volume, SystemPropertyUuids.volume),
      (spec.issue, SystemPropertyUuids.issue),
      (spec.pages, SystemPropertyUuids.pages),
      (spec.issn, SystemPropertyUuids.issn),
    ]) {
      if (candidate.$1 != null &&
          sourceBibliographyFieldAllowedForClass(
            spec.classKey,
            candidate.$2,
          )) {
        setIfChanged(candidate.$2, candidate.$1);
      }
    }

    void replaceList(String schemaId, List<String> values) {
      final previous = entry.existingValues[schemaId] ?? const [];
      if (jsonEncode(previous) == jsonEncode(values)) return;
      for (var index = 0; index < values.length; index++) {
        op(
          'property.set',
          OperationPayloads.propertySet(
            objectId: id,
            propertySchemaId: schemaId,
            value: values[index],
            idx: index,
          ),
        );
      }
      for (var index = values.length; index < previous.length; index++) {
        op(
          'property.unset',
          OperationPayloads.propertyUnset(
            objectId: id,
            propertySchemaId: schemaId,
            idx: index,
          ),
        );
      }
    }

    replaceList(SystemPropertyUuids.authors, spec.authors);
    replaceList(SystemPropertyUuids.editors, spec.editors);
    await _sync.emitLocalBatch(verb: 'import ${spec.citekey}', ops: ops);
  }
}
