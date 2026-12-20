import '../../core/constants/system.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../../data/repositories/node_repository.dart';
import '../models/relay/operation_payloads.dart';
import '../models/relay/workspace_features.dart';
import '../models/source_entry.dart';
import 'citekey.dart';
import 'citekey_derive.dart';

final Map<String, String> sourceTypeClassUuids = Map.unmodifiable({
  for (final entry in systemClassExtends.entries)
    if (entry.value.contains('source'))
      entry.key: systemClassSeedUuids[entry.key]!,
});

class SourceService {
  SourceService(this._repo);

  final NodeRepository _repo;
  final _derivedCitekeys = DerivedCitekeyMemo();

  Future<SourceLibrary> load() async {
    final labels = <String, String>{'source': 'Source'};
    final active = <String, bool>{};
    final idToKey = <String, String>{};
    for (final entry in sourceTypeClassUuids.entries) {
      idToKey[entry.value] = entry.key;
      final classNode = await _repo.getCachedNode(entry.value);
      labels[entry.key] = classNode?.displayName.isNotEmpty == true
          ? classNode!.displayName
          : systemClassDisplayNames[entry.key] ?? entry.key;
      active[entry.key] = classNode != null && !classNode.isArchived;
    }

    final members = await _repo.fetchClassMembersClosure(
      SystemClassUuids.source,
    );
    final entries = <SourceEntry>[];
    final derivedInputs = <DerivedCitekeyNode>[];
    for (final node in members) {
      if (node.isClass) continue;
      final closure = await _repo.syncService!.cache.classHierarchyAncestorsOf(
        node.classesUuid,
      );
      final typeKeys = <String>{
        for (final classId in {...node.classesUuid, ...closure})
          ?idToKey[classId],
      };
      final orderedKeys = sourceTypeClassUuids.keys
          .where(typeKeys.contains)
          .toList();
      final classKey = orderedKeys.isEmpty
          ? 'source'
          : orderedKeys.reduce((best, candidate) {
              if (active[candidate] == true && active[best] != true) {
                return candidate;
              }
              return best;
            });
      final rows = await _repo.fetchEffectiveProperties(node.uuid);
      final authors = _texts(rows, SystemPropertyUuids.authors);
      if (authors.isEmpty) {
        for (final ref in _refs(rows, SystemPropertyUuids.linkedAuthors)) {
          final name = await _agentCitationName(ref);
          if (name != null) authors.add(name);
        }
      }
      final year = _publicationYear(rows);
      final citekey =
          _texts(rows, SystemPropertyUuids.citekey).firstOrNull ?? '';
      final fields = <String, List<String>>{};
      final fieldNames = <String, List<String>>{};
      for (final row in rows) {
        if (!row.eligible ||
            row.value is! String ||
            (row.value as String).trim().isEmpty) {
          continue;
        }
        (fields[row.propertySchemaId] ??= []).add(row.value as String);
        final name = row.schema?.name.toLowerCase();
        if (name != null && name.isNotEmpty) {
          (fieldNames[name] ??= []).add(row.value as String);
        }
      }
      final entry = SourceEntry(
        node: node,
        classKey: classKey,
        typeLabel: labels[classKey] ?? classKey,
        typeKeys: typeKeys.isEmpty ? const {'source'} : typeKeys,
        authors: authors,
        year: year,
        venue: _venue(classKey, rows),
        citekey: citekey,
        doi: _texts(rows, SystemPropertyUuids.doi).firstOrNull ?? '',
        isbn: _texts(rows, SystemPropertyUuids.isbn).firstOrNull ?? '',
        pmid: _texts(rows, SystemPropertyUuids.pmid).firstOrNull ?? '',
        readingState: _texts(rows, ReadingTrackerUuids.estado).firstOrNull,
        attachmentCount: rows
            .where(
              (row) =>
                  row.propertySchemaId == SystemPropertyUuids.attachments &&
                  row.value != null &&
                  row.value != '',
            )
            .length,
        fields: fields,
        fieldNames: fieldNames,
      );
      entries.add(entry);
      derivedInputs.add(
        DerivedCitekeyNode(
          nodeId: node.uuid,
          pinnedKey: _pinnedCitekey(rows),
          entry: CitekeyEntry(authors: authors, year: year, title: entry.title),
        ),
      );
    }

    final workspaceId = await _repo.syncService!.getWorkspaceId();
    final settings = workspaceId == null
        ? null
        : (await _repo.syncService!.cache.workspaceFeatureRow(
            workspaceId,
            'sources',
          ))?.settings;
    final derived = _derivedCitekeys.mapFor(settings, derivedInputs);
    if (derived != null) {
      for (var index = 0; index < entries.length; index++) {
        final entry = entries[index];
        entries[index] = entry.copyWith(citekey: derived[entry.id] ?? '');
      }
    }
    entries.sort((a, b) {
      final byTitle = a.title.toLowerCase().compareTo(b.title.toLowerCase());
      return byTitle != 0 ? byTitle : a.id.compareTo(b.id);
    });

    final counts = <String, int>{};
    for (final entry in entries) {
      for (final key in entry.typeKeys) {
        counts[key] = (counts[key] ?? 0) + 1;
      }
    }
    final facets = [
      for (final key in sourceTypeClassUuids.keys)
        SourceFacet(
          classKey: key,
          label: labels[key] ?? key,
          count: counts[key] ?? 0,
          archived: active[key] != true,
        ),
    ];
    return SourceLibrary(entries: entries, facets: facets);
  }

  Future<void> enableType(String classKey) async {
    final classId = sourceTypeClassUuids[classKey];
    if (classId == null) throw ArgumentError.value(classKey, 'classKey');
    await _repo.syncService!.emitLocal(
      opType: 'object.update',
      payload: OperationPayloads.objectUpdate(objectId: classId, active: true),
      affectedNodeIds: [classId],
    );
    await _repo.syncService!.flush();
  }

  List<String> _texts(List<EffectiveProperty> rows, String schemaId) => [
    for (final row in rows)
      if (row.propertySchemaId == schemaId &&
          row.value is String &&
          (row.value as String).trim().isNotEmpty)
        row.value as String,
  ];

  List<String> _refs(List<EffectiveProperty> rows, String schemaId) => [
    for (final row in rows)
      if (row.propertySchemaId == schemaId &&
          row.value is Map &&
          row.value['nodeId'] is String)
        row.value['nodeId'] as String,
  ];

  int? _publicationYear(List<EffectiveProperty> rows) {
    for (final row in rows) {
      if (row.propertySchemaId != SystemPropertyUuids.publicationDate) {
        continue;
      }
      final year = _yearOf(row.value);
      if (year != null) return year;
    }
    return null;
  }

  int? _yearOf(dynamic value) {
    int? chainYear(String id) {
      final match = RegExp(
        r'^00000000-0000-0000-00(?:bb|aa|dd)-(\d{4})',
      ).firstMatch(id);
      return match == null ? null : int.tryParse(match.group(1)!);
    }

    if (value is String) {
      final chained = chainYear(value);
      if (chained != null) return chained;
      final match = RegExp(r'(\d{4})').firstMatch(value);
      final year = match == null ? null : int.tryParse(match.group(1)!);
      return year != null && year >= 1000 ? year : null;
    }
    if (value is Map) {
      final point = value['nodeId'];
      if (point is String) return chainYear(point);
      final start = value['start'];
      if (start is Map && start['nodeId'] is String) {
        return chainYear(start['nodeId'] as String);
      }
    }
    return null;
  }

  String _venue(String classKey, List<EffectiveProperty> rows) {
    const schemaByClass = <String, String>{
      'audio_recording': SystemPropertyUuids.seriesTitle,
      'blog_post': SystemPropertyUuids.blogTitle,
      'book_section': SystemPropertyUuids.bookTitle,
      'computer_program': SystemPropertyUuids.seriesTitle,
      'conference': SystemPropertyUuids.proceedingsTitle,
      'conference_paper': SystemPropertyUuids.proceedingsTitle,
      'forum_post': SystemPropertyUuids.forumTitle,
      'journal_article': SystemPropertyUuids.publicationTitle,
      'magazine_article': SystemPropertyUuids.publicationTitle,
      'map': SystemPropertyUuids.seriesTitle,
      'newspaper_article': SystemPropertyUuids.publicationTitle,
      'podcast': SystemPropertyUuids.seriesTitle,
      'radio_broadcast': SystemPropertyUuids.programTitle,
      'report': SystemPropertyUuids.seriesTitle,
      'song': SystemPropertyUuids.seriesTitle,
      'tv_broadcast': SystemPropertyUuids.programTitle,
      'tv_series': SystemPropertyUuids.programTitle,
      'video_recording': SystemPropertyUuids.seriesTitle,
      'web_page': SystemPropertyUuids.websiteTitle,
    };
    final schemaId = schemaByClass[classKey];
    return schemaId == null ? '' : _texts(rows, schemaId).firstOrNull ?? '';
  }

  Future<String?> _agentCitationName(String nodeId) async {
    final node = await _repo.getCachedNode(nodeId);
    if (node == null) return null;
    final rows = await _repo.fetchEffectiveProperties(nodeId);
    String? family;
    String? given;
    for (final row in rows) {
      if (row.source != 'authored' || row.value is! String) continue;
      if (row.propertySchemaId == SystemPropertyUuids.familyName) {
        family = row.value as String;
      }
      if (row.propertySchemaId == SystemPropertyUuids.givenName) {
        given = row.value as String;
      }
    }
    final parts = [family, given]
        .whereType<String>()
        .where((part) => part.trim().isNotEmpty)
        .map((part) => part.trim())
        .toList();
    return parts.isNotEmpty
        ? parts.join(', ')
        : node.displayName.isEmpty
        ? null
        : node.displayName;
  }

  String? _pinnedCitekey(List<EffectiveProperty> rows) {
    final pinned = rows.any(
      (row) =>
          row.propertySchemaId == SystemPropertyUuids.citekey &&
          row.metadata is Map &&
          row.metadata['pinned'] == true,
    );
    if (!pinned) return null;
    return _texts(rows, SystemPropertyUuids.citekey).firstOrNull;
  }
}
