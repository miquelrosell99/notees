/// The add-source-by-DOI service — the mobile twin of the web Add Source
/// dialog and the CLI's `notees source create --doi` (one shared contract):
/// a DOI resolves through the server's metadata resolver (`GET /api/resolve`,
/// the single egress contract — the 24 h cache and the Sources settings pref
/// gate ride server-side), the record maps onto the source family's reserved
/// property ids, and every write rides `SyncV2Service.emitLocal` — the
/// ordinary outbox/applier path, nothing hand-rolled.
///
/// Idempotency is the default: [findExistingByDoi] matches a resolved DOI
/// against the local store (exact, case-insensitive), so a second run
/// ADOPTS the existing source instead of duplicating; [updateExisting] fills
/// only the properties the node does not already hold (Notees-wins — the
/// fill never clobbers an owner-fixed value, the title/class never
/// rewrite), and the creators fill only when the node holds none. The
/// citekey generates with the workspace pattern (the settings pattern read
/// is a web surface; this client rides the default) and the `-a`/`-b`/…
/// collision suffix against every live citekey.
library;

import 'package:dio/dio.dart';

import '../../core/constants/system.dart';
import '../../core/utils/date_uuid.dart';
import '../../core/utils/uuid7.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../models/relay/operation_payloads.dart';
import '../models/relay/workspace_features.dart';
import 'citekey.dart';
import 'sync_v2_service.dart';

/// The server's unified resolver record (`SourceMetadataRecord`, verbatim —
/// `fields` is already filtered to the resolved class's own bindings).
class ResolvedSourceRecord {
  const ResolvedSourceRecord({
    required this.classKey,
    required this.title,
    required this.authors,
    required this.editors,
    required this.fields,
    this.doi,
    this.isbn,
    this.pmid,
    this.pmcid,
    this.url,
    this.year,
    this.publisher,
  });

  final String classKey;
  final String title;
  final List<String> authors;
  final List<String> editors;

  /// Pool-key → value (the venue set, already binding-filtered server-side).
  final Map<String, String> fields;
  final String? doi;
  final String? isbn;
  final String? pmid;
  final String? pmcid;
  final String? url;
  final int? year;
  final String? publisher;

  factory ResolvedSourceRecord.fromJson(Map<String, dynamic> json) {
    String? stringOrNull(String? value) =>
        value != null && value.trim().isNotEmpty ? value : null;
    final fields = <String, String>{};
    final rawFields = json['fields'];
    if (rawFields is Map) {
      for (final entry in rawFields.entries) {
        if (entry.value is String &&
            (entry.value as String).trim().isNotEmpty) {
          fields[entry.key as String] = entry.value as String;
        }
      }
    }
    final authors = <String>[];
    final rawAuthors = json['authors'];
    if (rawAuthors is List) {
      for (final author in rawAuthors) {
        if (author is String && author.trim().isNotEmpty) authors.add(author);
      }
    }
    final editors = <String>[];
    final rawEditors = json['editors'];
    if (rawEditors is List) {
      for (final editor in rawEditors) {
        if (editor is String && editor.trim().isNotEmpty) editors.add(editor);
      }
    }
    final title = json['title'];
    final classKey = json['classKey'];
    if (title is! String || classKey is! String) {
      throw const FormatException('the resolver answered an unexpected shape');
    }
    final year = json['year'];
    return ResolvedSourceRecord(
      classKey: classKey,
      title: title,
      authors: authors,
      editors: editors,
      fields: fields,
      doi: stringOrNull(json['doi'] as String?),
      isbn: stringOrNull(json['isbn'] as String?),
      pmid: stringOrNull(json['pmid'] as String?),
      pmcid: stringOrNull(json['pmcid'] as String?),
      url: stringOrNull(json['url'] as String?),
      year: year is num && year.isFinite ? year.toInt() : null,
      publisher: stringOrNull(json['publisher'] as String?),
    );
  }
}

/// A resolver failure the sheet can phrase honestly (the server's pinned
/// taxonomy plus the network case).
class SourceResolveException implements Exception {
  const SourceResolveException(this.message, {this.isNotFound = false});

  final String message;
  final bool isNotFound;

  @override
  String toString() => message;
}

/// One create/update outcome (the sheet's report line).
class SourceCreateResult {
  const SourceCreateResult({
    required this.nodeUuid,
    required this.citekey,
    required this.filled,
  });

  final String nodeUuid;
  final String? citekey;

  /// The property pool names written (doi, url, volume, authors, …).
  final List<String> filled;
}

/// The service seam the sheet composes — an interface so widget tests can
/// drive the full button contract without the derived store (the sqflite
/// write path under the widget tests' fake-async zone is the documented
/// harness limit; the op-level write contract is pinned in
/// `test/source_resolver_service_test.dart`, the real zone).
abstract class SourceResolverApi {
  Future<ResolvedSourceRecord> resolve(Dio dio, String rawInput);
  Future<String?> findExistingByDoi(String doi);
  Future<SourceCreateResult> create({
    required ResolvedSourceRecord record,
    String? parentUuid,
  });
  Future<List<String>> updateExisting(
    String nodeUuid,
    ResolvedSourceRecord record,
  );
}

class SourceResolverService implements SourceResolverApi {
  SourceResolverService({required this.sync});

  final SyncV2Service sync;
  NodeCacheRepository get _cache => sync.cache;

  /// The resolver record's classKey → system class uuid (the web
  /// `SYSTEM_CLASS_UUIDS[classKey] ?? book` contract; unknown keys — and
  /// keys this client's manifest has not ported — fall back to book).
  static const Map<String, String> _classKeyUuids = {
    'book': SystemClassUuids.book,
    'journal_article': SystemClassUuids.journalArticle,
    'book_section': SystemClassUuids.bookSection,
    'conference_paper': SystemClassUuids.conferencePaper,
    'thesis': SystemClassUuids.thesis,
    'web_page': SystemClassUuids.webPage,
    'report': SystemClassUuids.report,
    'document': SystemClassUuids.document,
    'magazine_article': SystemClassUuids.magazineArticle,
    'newspaper_article': SystemClassUuids.newspaperArticle,
    'encyclopedia_article': SystemClassUuids.encyclopediaArticle,
    'dictionary_entry': SystemClassUuids.dictionaryEntry,
    'preprint': SystemClassUuids.preprint,
    'standard': SystemClassUuids.standard,
    'presentation': SystemClassUuids.presentation,
    'blog_post': SystemClassUuids.blogPost,
    'forum_post': SystemClassUuids.forumPost,
  };

  /// The venue pool names the record's `fields` may carry → reserved schema
  /// ids (the seed roster slice this client writes; unknown names skip, the
  /// binding-roster gate's honest analog).
  static const Map<String, String> _venueSchemaUuids = {
    'publicationTitle': SystemPropertyUuids.publicationTitle,
    'bookTitle': SystemPropertyUuids.bookTitle,
    'proceedingsTitle': SystemPropertyUuids.proceedingsTitle,
    'websiteTitle': SystemPropertyUuids.websiteTitle,
    'volume': SystemPropertyUuids.volume,
    'issue': SystemPropertyUuids.issue,
    'pages': SystemPropertyUuids.pages,
    'issn': SystemPropertyUuids.issn,
    'numPages': SystemPropertyUuids.numPages,
  };

  /// Normalize one pasted input to a lowercase DOI: the shared grammar
  /// (bare `10.…/…` or a doi.org/dx.doi.org URL, trailing punctuation
  /// trimmed — the parity contract every client replicates). Throws
  /// [FormatException] when the input is not DOI-shaped.
  static String normalizeDoi(String raw) {
    var text = raw.trim();
    final url = RegExp(
      r'^(?:https?://(?:dx\.)?doi\.org/)?(10\.\d{4,9}/\S+)$',
      caseSensitive: false,
    ).firstMatch(text);
    if (url == null) {
      throw FormatException('not a DOI: "$raw"');
    }
    text = url.group(1)!;
    text = text.replaceAll(RegExp(r'[.,;)\]}]+$'), '');
    return text.toLowerCase();
  }

  /// Resolve one DOI through the server's metadata resolver. `dio` is the
  /// app's authenticated client (baseUrl `<server>/api`, the workspace +
  /// credential ride the interceptors).
  @override
  Future<ResolvedSourceRecord> resolve(Dio dio, String rawInput) {
    final doi = normalizeDoi(rawInput);
    return _resolve(dio, {'doi': doi}, 'DOI $doi');
  }

  Future<ResolvedSourceRecord> resolveIdentifier(Dio dio, String rawInput) {
    try {
      final doi = normalizeDoi(rawInput);
      return _resolve(dio, {'doi': doi}, 'DOI $doi');
    } on FormatException {
      final pmid = rawInput.trim();
      if (!RegExp(r'^\d{1,20}$').hasMatch(pmid)) {
        throw const FormatException('not a DOI or PMID');
      }
      return _resolve(dio, {'pmid': pmid}, 'PMID $pmid');
    }
  }

  Future<ResolvedSourceRecord> _resolve(
    Dio dio,
    Map<String, String> query,
    String identifier,
  ) async {
    final Response<Map<String, dynamic>> response;
    try {
      response = await dio.get<Map<String, dynamic>>(
        '/resolve',
        queryParameters: query,
      );
    } on DioException catch (error) {
      final status = error.response?.statusCode;
      final data = error.response?.data;
      final message = data is Map && data['error'] is Map
          ? (data['error'] as Map)['message'] as String?
          : null;
      if (status == 404) {
        throw SourceResolveException(
          'No metadata found for $identifier',
          isNotFound: true,
        );
      }
      if (status == 403) {
        throw const SourceResolveException(
          'The metadata resolver is turned off — enable it in Workspace settings → Sources.',
        );
      }
      if (status != null && status >= 500) {
        throw SourceResolveException(
          message ?? 'The metadata provider is unavailable — try again.',
        );
      }
      throw SourceResolveException(
        message ??
            'Could not resolve $identifier (${error.message ?? 'network error'}).',
      );
    }
    final data = response.data;
    if (data == null) {
      throw const SourceResolveException(
        'The resolver answered an empty body.',
      );
    }
    try {
      return ResolvedSourceRecord.fromJson(data);
    } on FormatException catch (error) {
      throw SourceResolveException(error.message);
    }
  }

  /// The uuid of the source already carrying [doi] (exact, case-insensitive),
  /// or null — the idempotency gate.
  @override
  Future<String?> findExistingByDoi(String doi) =>
      _cache.findNodeUuidWithPropertyValue(SystemPropertyUuids.doi, doi);

  /// Create the source from a resolved record: the node (the record's class,
  /// under [parentUuid] when given), the generated citekey, then the
  /// record's fills. Returns the outcome for the sheet's report.
  @override
  Future<SourceCreateResult> create({
    required ResolvedSourceRecord record,
    String? parentUuid,
  }) async {
    final classId = _classKeyUuids[record.classKey] ?? SystemClassUuids.book;
    await _ensureSourceClass(classId, record.classKey);
    final nodeUuid = Uuid7.generate();
    await sync.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: nodeUuid,
        isEmbedded: false,
        classIds: [classId],
        name: record.title,
        parentId: parentUuid,
      ),
      affectedNodeIds: [nodeUuid, ?parentUuid],
    );
    final existingKeys = await _cache.allPropertyValues(
      SystemPropertyUuids.citekey,
    );
    final citekey = generateCitekey(
      null,
      CitekeyEntry(
        authors: record.authors,
        year: record.year,
        title: record.title,
      ),
      existingKeys,
    );
    if (citekey.isNotEmpty) {
      await _setProperty(nodeUuid, SystemPropertyUuids.citekey, citekey);
    }
    final filled = await _fill(nodeUuid, record, held: const <String>{});
    return SourceCreateResult(
      nodeUuid: nodeUuid,
      citekey: citekey.isEmpty ? null : citekey,
      filled: filled,
    );
  }

  Future<void> _ensureSourceClass(String classId, String classKey) async {
    Future<void> declare(String id, String key) async {
      await sync.emitLocal(
        opType: 'class.create',
        payload: OperationPayloads.classCreate(
          classId: id,
          name: systemClassDisplayNames[key] ?? key,
          icon: systemClassIcons[key],
        ),
        affectedNodeIds: [id],
      );
    }

    if (await sync.getCachedNode(SystemClassUuids.source) == null) {
      await declare(SystemClassUuids.source, 'source');
    }
    final existing = await sync.getCachedNode(classId);
    if (existing == null) {
      await declare(
        classId,
        _classKeyUuids.containsKey(classKey) ? classKey : 'book',
      );
      await sync.emitLocal(
        opType: 'class.setExtends',
        payload: OperationPayloads.classSetExtends(
          classId: classId,
          parentClassIds: const [SystemClassUuids.source],
        ),
        affectedNodeIds: [classId, SystemClassUuids.source],
      );
    } else if (existing.isArchived) {
      await sync.emitLocal(
        opType: 'object.update',
        payload: OperationPayloads.objectUpdate(
          objectId: classId,
          active: true,
        ),
        affectedNodeIds: [classId],
      );
    }
  }

  /// Fill the EXISTING source with the record's metadata, Notees-wins: only
  /// the properties the node does not already hold a value for; the
  /// title/class never rewrite; the creators fill only when unheld. Returns
  /// the written pool names.
  @override
  Future<List<String>> updateExisting(
    String nodeUuid,
    ResolvedSourceRecord record,
  ) async {
    final held = <String>{};
    for (final candidate in await _candidateSchemas(record)) {
      final values = await _cache.propertyValuesOnSchema(
        nodeUuid,
        candidate.$2,
      );
      final heldValue = values.any(
        (value) =>
            value != null &&
            !(value is String && value.trim().isEmpty) &&
            !(value is Map && value.isEmpty),
      );
      if (heldValue) held.add(candidate.$2);
    }
    for (final name in const ['authors', 'editors', 'publicationDate']) {
      final uuid = _schemaUuidOf(name);
      if (uuid == null) continue;
      final values = await _cache.propertyValuesOnSchema(nodeUuid, uuid);
      final heldValue = values.any(
        (value) =>
            value != null &&
            !(value is String && value.trim().isEmpty) &&
            !(value is Map && value.isEmpty),
      );
      if (heldValue) held.add(uuid);
    }
    return _fill(nodeUuid, record, held: held);
  }

  /// The fill plan lowered: scalar candidates (the record's venue fields +
  /// the base-family extras), the year on the date chain, then the creators
  /// — each skipping a schema in [held].
  Future<List<String>> _fill(
    String nodeUuid,
    ResolvedSourceRecord record, {
    required Set<String> held,
  }) async {
    final filled = <String>[];
    for (final candidate in await _candidateSchemas(record)) {
      if (held.contains(candidate.$2)) continue;
      await _setProperty(nodeUuid, candidate.$2, candidate.$3);
      filled.add(candidate.$1);
    }
    if (record.year != null &&
        !held.contains(SystemPropertyUuids.publicationDate)) {
      await _setProperty(nodeUuid, SystemPropertyUuids.publicationDate, {
        'nodeId': await _ensureYearNode(record.year!),
      });
      filled.add('publicationDate');
    }
    if (record.authors.isNotEmpty &&
        !held.contains(SystemPropertyUuids.authors)) {
      for (final (index, literal) in record.authors.indexed) {
        await _setProperty(
          nodeUuid,
          SystemPropertyUuids.authors,
          literal,
          idx: index,
        );
      }
      filled.add('authors');
    }
    if (record.editors.isNotEmpty &&
        !held.contains(SystemPropertyUuids.editors)) {
      for (final (index, literal) in record.editors.indexed) {
        await _setProperty(
          nodeUuid,
          SystemPropertyUuids.editors,
          literal,
          idx: index,
        );
      }
      filled.add('editors');
    }
    return filled;
  }

  /// The scalar fills the record carries: the venue fields (mapped pool
  /// names only) then the base-family extras — (pool name, schema uuid,
  /// value) triples, the candidate order the TS planner shares.
  Future<List<(String, String, String)>> _candidateSchemas(
    ResolvedSourceRecord record,
  ) async {
    final candidates = <(String, String, String)>[];
    record.fields.forEach((name, value) {
      final uuid = _venueSchemaUuids[name];
      if (uuid != null) candidates.add((name, uuid, value));
    });
    void extra(String name, String? value) {
      final uuid = _schemaUuidOf(name);
      if (uuid != null && value != null) candidates.add((name, uuid, value));
    }

    extra('doi', record.doi);
    extra('isbn', record.isbn);
    extra('pmid', record.pmid);
    extra('pmcid', record.pmcid);
    extra('url', record.url);
    extra('publisher', record.publisher);
    return candidates;
  }

  static String? _schemaUuidOf(String name) => switch (name) {
    'doi' => SystemPropertyUuids.doi,
    'isbn' => SystemPropertyUuids.isbn,
    'pmid' => SystemPropertyUuids.pmid,
    'pmcid' => SystemPropertyUuids.pmcid,
    'url' => SystemPropertyUuids.url,
    'publisher' => SystemPropertyUuids.publisher,
    'authors' => SystemPropertyUuids.authors,
    'editors' => SystemPropertyUuids.editors,
    'publicationDate' => SystemPropertyUuids.publicationDate,
    _ => null,
  };

  Future<void> _setProperty(
    String nodeUuid,
    String schemaUuid,
    dynamic value, {
    int idx = 0,
  }) async {
    await sync.emitLocal(
      opType: 'property.set',
      payload: OperationPayloads.propertySet(
        objectId: nodeUuid,
        propertySchemaId: schemaUuid,
        value: value,
        idx: idx,
      ),
      affectedNodeIds: [nodeUuid],
    );
  }

  /// The year date-chain node (content-addressed — the NodeRepository
  /// ensureDateChain contract, year arm only; the publication date rides a
  /// year-precision ref, never a month/day chain).
  Future<String> _ensureYearNode(int year) async {
    final yearUuid = dateToYearUuid(DateTime(year));
    if (await sync.getCachedNode(yearUuid) == null) {
      await sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: yearUuid,
          isEmbedded: false,
          classIds: const [SystemClassUuids.year],
          name: '${year.toString().padLeft(4, '0')}0000',
        ),
        affectedNodeIds: [yearUuid],
      );
    }
    return yearUuid;
  }
}
