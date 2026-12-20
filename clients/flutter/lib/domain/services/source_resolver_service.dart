/// The add-source service — the mobile twin of the web Add Source dialog.
/// Identifiers resolve through the server's metadata resolver, and PDF links
/// use its server-side PDF resolver. The record maps onto the source family's
/// reserved property ids, and every write rides the ordinary outbox/applier.
///
/// Idempotency is the default: a resolved DOI, ISBN, or PMID already on a
/// source pauses creation; [updateExisting] fills only properties the node
/// does not already hold. The citekey uses the workspace's saved pattern and
/// the deterministic collision suffix against every live citekey.
library;

import 'dart:io';

import 'package:dio/dio.dart';
import 'package:path/path.dart' as p;

import '../../core/constants/system.dart';
import '../../core/utils/date_uuid.dart';
import '../../core/utils/uuid7.dart';
import '../../data/repositories/asset_repository.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../models/relay/operation_payloads.dart';
import '../models/relay/workspace_features.dart';
import 'citekey.dart';
import 'source_input.dart';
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
    this.pdfUrl,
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
  final String? pdfUrl;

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
    final pdf = json['pdf'];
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
      pdfUrl: pdf is Map && pdf['url'] is String
          ? stringOrNull(pdf['url'] as String)
          : null,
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
  Future<ResolvedSourceRecord> resolvePdf(Dio dio, File file);
  Future<String?> findExisting(ResolvedSourceRecord record);
  Future<SourceCreateResult> create({
    required ResolvedSourceRecord record,
    String? parentUuid,
    Asset? attachment,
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
    'artwork': SystemClassUuids.artwork,
    'audio_recording': SystemClassUuids.audioRecording,
    'bill': SystemClassUuids.bill,
    'blog_post': SystemClassUuids.blogPost,
    'book': SystemClassUuids.book,
    'book_section': SystemClassUuids.bookSection,
    'computer_program': SystemClassUuids.computerProgram,
    'conference': SystemClassUuids.conference,
    'conference_paper': SystemClassUuids.conferencePaper,
    'dataset': SystemClassUuids.dataset,
    'dictionary_entry': SystemClassUuids.dictionaryEntry,
    'document': SystemClassUuids.document,
    'email': SystemClassUuids.email,
    'encyclopedia_article': SystemClassUuids.encyclopediaArticle,
    'film': SystemClassUuids.film,
    'forum_post': SystemClassUuids.forumPost,
    'hearing': SystemClassUuids.hearing,
    'instant_message': SystemClassUuids.instantMessage,
    'interview': SystemClassUuids.interview,
    'journal_article': SystemClassUuids.journalArticle,
    'letter': SystemClassUuids.letter,
    'magazine_article': SystemClassUuids.magazineArticle,
    'manuscript': SystemClassUuids.manuscript,
    'map': SystemClassUuids.map,
    'newspaper_article': SystemClassUuids.newspaperArticle,
    'patent': SystemClassUuids.patent,
    'podcast': SystemClassUuids.podcast,
    'preprint': SystemClassUuids.preprint,
    'presentation': SystemClassUuids.presentation,
    'radio_broadcast': SystemClassUuids.radioBroadcast,
    'report': SystemClassUuids.report,
    'song': SystemClassUuids.song,
    'standard': SystemClassUuids.standard,
    'statute': SystemClassUuids.statute,
    'thesis': SystemClassUuids.thesis,
    'tv_broadcast': SystemClassUuids.tvBroadcast,
    'tv_series': SystemClassUuids.tvSeries,
    'video_recording': SystemClassUuids.videoRecording,
    'web_page': SystemClassUuids.webPage,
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

  /// Resolve an identifier or PDF link through the authenticated API client.
  @override
  Future<ResolvedSourceRecord> resolve(Dio dio, String rawInput) =>
      resolveIdentifier(dio, rawInput);

  Future<ResolvedSourceRecord> resolveIdentifier(Dio dio, String rawInput) {
    final input = classifySourceInput(rawInput);
    if (input == null) {
      throw const FormatException(
        'Not a DOI, ISBN, PMID, ADS bibcode, arXiv id, or URL.',
      );
    }
    final kind = input.kind.name;
    if (input.kind == SourceInputKind.url) {
      return _resolve(
        dio,
        {'url': input.value},
        input.value,
        path: '/resolve/pdf',
        post: true,
      );
    }
    return _resolve(dio, {kind: input.value}, '$kind ${input.value}');
  }

  @override
  Future<ResolvedSourceRecord> resolvePdf(Dio dio, File file) async {
    final form = FormData.fromMap({
      'file': await MultipartFile.fromFile(
        file.path,
        filename: p.basename(file.path),
        contentType: DioMediaType.parse('application/pdf'),
      ),
    });
    return _resolve(
      dio,
      const {},
      p.basename(file.path),
      path: '/resolve/pdf',
      post: true,
      requestBody: form,
    );
  }

  Future<ResolvedSourceRecord> _resolve(
    Dio dio,
    Map<String, String> query,
    String identifier, {
    String path = '/resolve',
    bool post = false,
    Object? requestBody,
  }) async {
    final Response<Map<String, dynamic>> response;
    try {
      response = post
          ? await dio.post<Map<String, dynamic>>(
              path,
              queryParameters: query,
              data: requestBody,
            )
          : await dio.get<Map<String, dynamic>>(
              path,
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
            'Could not resolve $identifier (${error.message ?? error.error ?? 'network error'}).',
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
  Future<String?> findExistingByDoi(String doi) =>
      _cache.findNodeUuidWithPropertyValue(SystemPropertyUuids.doi, doi);

  @override
  Future<String?> findExisting(ResolvedSourceRecord record) async {
    final doi = record.doi;
    if (doi != null) {
      final hit = await findExistingByDoi(doi);
      if (hit != null) return hit;
    }
    String normalizeIsbn(String value) =>
        value.replaceAll(RegExp('[^0-9xX]'), '').toUpperCase();
    String normalizePmid(String value) => value.replaceAll(RegExp(r'\D'), '');
    for (final candidate in [
      (record.isbn, SystemPropertyUuids.isbn, normalizeIsbn),
      (record.pmid, SystemPropertyUuids.pmid, normalizePmid),
    ]) {
      final value = candidate.$1;
      if (value == null) continue;
      final hit = await _cache.findNodeUuidWithNormalizedPropertyValue(
        candidate.$2,
        value,
        candidate.$3,
      );
      if (hit != null) return hit;
    }
    return null;
  }

  /// Create the source from a resolved record: the node (the record's class,
  /// under [parentUuid] when given), the generated citekey, then the
  /// record's fills. Returns the outcome for the sheet's report.
  @override
  Future<SourceCreateResult> create({
    required ResolvedSourceRecord record,
    String? parentUuid,
    Asset? attachment,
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
    final workspaceId = await sync.getWorkspaceId();
    final feature = workspaceId == null
        ? null
        : await _cache.workspaceFeatureRow(workspaceId, 'sources');
    final pattern = feature?.settings?['citekeyPattern'];
    final citekey = generateCitekey(
      pattern is String ? pattern : null,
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
    if (attachment != null) {
      await sync.emitLocal(
        opType: 'asset.attach',
        payload: OperationPayloads.assetAttach(
          objectId: nodeUuid,
          assetId: attachment.assetId,
          hash: attachment.hash!,
          mimeType: attachment.mimeType,
          size: attachment.sizeBytes,
          originalName: attachment.filename,
        ),
        affectedNodeIds: [nodeUuid, attachment.assetId],
      );
    }
    return SourceCreateResult(
      nodeUuid: nodeUuid,
      citekey: citekey.isEmpty ? null : citekey,
      filled: filled,
    );
  }

  Future<void> ensureSourceClassForImport(String classKey) {
    final classId = _classKeyUuids[classKey] ?? SystemClassUuids.book;
    return _ensureSourceClass(classId, classKey);
  }

  Future<String> ensureSourceYearNode(int year) => _ensureYearNode(year);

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
    extra('url', record.pdfUrl ?? record.url);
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
