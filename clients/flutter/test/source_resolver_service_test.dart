import 'dart:convert';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/repositories/asset_repository.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/source_resolver_service.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  const workspaceId = '20000000-0000-4000-8000-000000000001';

  late AppDatabase database;
  late NodeCacheRepository cache;
  late SyncV2Service sync;
  late SourceResolverService service;

  const recordJson = {
    'classKey': 'journal_article',
    'title': 'The Test Article',
    'authors': ['Curie, Marie', 'Lovelace, Ada'],
    'editors': <String>[],
    'fields': {'publicationTitle': 'Journal of Testing', 'volume': '7'},
    'doi': '10.5555/flutter-one',
    'url': 'https://doi.org/10.5555/flutter-one',
    'year': 2023,
    'publisher': 'Test Press',
  };

  setUp(() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    cache = NodeCacheRepository(database);
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) => handler.resolve(
          Response(
            requestOptions: options,
            data: const {'savedCount': 1, 'savedIds': ['id']},
          ),
        ),
      ),
    );
    sync = SyncV2Service(
      database: database,
      dio: dio,
      clientId: '40000000-0000-4000-8000-000000000001',
    );
    await sync.setWorkspaceId(workspaceId);
    service = SourceResolverService(sync: sync);
  });

  tearDown(() async {
    await sync.stopRealtime();
    await (await database.database).close();
    AppDatabase.reset();
  });

  group('normalizeDoi', () {
    test('normalizes bare, URL, uppercase, and trailing punctuation', () {
      expect(SourceResolverService.normalizeDoi('10.5555/X.Y'), '10.5555/x.y');
      expect(
        SourceResolverService.normalizeDoi('https://doi.org/10.5555/x.y.'),
        '10.5555/x.y',
      );
      expect(
        SourceResolverService.normalizeDoi('  https://dx.doi.org/10.5555/x.y  '),
        '10.5555/x.y',
      );
    });

    test('rejects non-DOI input', () {
      expect(() => SourceResolverService.normalizeDoi('not a doi'),
          throwsFormatException);
      expect(() => SourceResolverService.normalizeDoi(''), throwsFormatException);
    });
  });

  group('resolve', () {
    Dio resolvingDio(Object body, {int status = 200}) {
      final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            expect(options.path, '/resolve');
            expect(options.queryParameters['doi'], '10.5555/flutter-one');
            if (status >= 400) {
              // The real transport answers; dio itself builds the
              // badResponse exception the service phrases.
              handler.reject(
                DioException.badResponse(
                  statusCode: status,
                  requestOptions: options,
                  response: Response(
                    requestOptions: options,
                    statusCode: status,
                    data: body,
                  ),
                ),
              );
            } else {
              handler.resolve(Response(requestOptions: options, data: body));
            }
          },
        ),
      );
      return dio;
    }

    test('parses the unified record', () async {
      final record = await service.resolve(resolvingDio(recordJson), 'https://doi.org/10.5555/flutter-one.');
      expect(record.classKey, 'journal_article');
      expect(record.title, 'The Test Article');
      expect(record.authors, ['Curie, Marie', 'Lovelace, Ada']);
      expect(record.fields['publicationTitle'], 'Journal of Testing');
      expect(record.doi, '10.5555/flutter-one');
      expect(record.year, 2023);
    });

    test('routes every identifier kind and PDF links to the web endpoints', () async {
      final requests = <String>[];
      final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            requests.add(
              '${options.method} ${options.path} ${options.queryParameters}',
            );
            handler.resolve(Response(requestOptions: options, data: recordJson));
          },
        ),
      );
      for (final input in [
        '10.5555/flutter-one',
        '978-0-13-468599-1',
        'arxiv:2103.12345v2',
        'PMID: 31452104',
        '2023ApJ...942L..10S',
        'https://example.com/paper.pdf',
      ]) {
        await service.resolve(dio, input);
      }
      expect(requests, [
        'GET /resolve {doi: 10.5555/flutter-one}',
        'GET /resolve {isbn: 978-0-13-468599-1}',
        'GET /resolve {arxiv: 2103.12345}',
        'GET /resolve {pmid: 31452104}',
        'GET /resolve {ads: 2023ApJ...942L..10S}',
        'POST /resolve/pdf {url: https://example.com/paper.pdf}',
      ]);
      expect(() => service.resolve(dio, 'not an identifier'), throwsFormatException);
    });

    test('uploads a PDF as multipart resolver input', () async {
      final dir = await Directory.systemTemp.createTemp('notees-source-pdf');
      try {
        final file = await File('${dir.path}/paper.pdf').writeAsBytes(
          [37, 80, 68, 70],
        );
        final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
        dio.interceptors.add(
          InterceptorsWrapper(
            onRequest: (options, handler) {
              expect(options.method, 'POST');
              expect(options.path, '/resolve/pdf');
              final form = options.data as FormData;
              expect(form.files.single.key, 'file');
              expect(form.files.single.value.filename, 'paper.pdf');
              handler.resolve(Response(requestOptions: options, data: recordJson));
            },
          ),
        );
        expect((await service.resolvePdf(dio, file)).title, 'The Test Article');
      } finally {
        await dir.delete(recursive: true);
      }
    });

    test('a 404 phrases the not-found case', () async {
      expect(
        () => service.resolve(
          resolvingDio(
            {'error': {'code': 'not_found', 'message': 'no metadata found'}},
            status: 404,
          ),
          '10.5555/flutter-one',
        ),
        throwsA(isA<SourceResolveException>()),
      );
      try {
        await service.resolve(
          resolvingDio(
            {'error': {'code': 'not_found', 'message': 'no metadata found'}},
            status: 404,
          ),
          '10.5555/flutter-one',
        );
        fail('expected a SourceResolveException');
      } on SourceResolveException catch (error) {
        expect(error.isNotFound, isTrue);
      }
    });

    test('a provider 502 phrases the unavailable case', () async {
      try {
        await service.resolve(
          resolvingDio(
            {
              'error': {
                'code': 'resolver_unavailable',
                'message': 'Crossref answered 500',
              },
            },
            status: 502,
          ),
          '10.5555/flutter-one',
        );
        fail('expected a SourceResolveException');
      } on SourceResolveException catch (error) {
        expect(error.isNotFound, isFalse);
        expect(error.message, contains('Crossref'));
      }
    });
  });

  group('create + idempotency', () {
    ResolvedSourceRecord record() =>
        ResolvedSourceRecord.fromJson(recordJson);

    test('creates the classed node, generates the citekey, fills the record', () async {
      final result = await service.create(record: record());
      expect(result.citekey, 'curie2023thetestarticle');
      expect(result.filled,
          containsAll(<String>['doi', 'url', 'publisher', 'publicationTitle', 'volume', 'publicationDate', 'authors']));

      final node = await sync.getCachedNode(result.nodeUuid);
      expect(node, isNotNull);
      expect(node!.classesUuid, contains(SystemClassUuids.journalArticle));

      expect(
        await cache.propertyValuesOnSchema(result.nodeUuid, SystemPropertyUuids.doi),
        ['10.5555/flutter-one'],
      );
      expect(
        await cache.propertyValuesOnSchema(result.nodeUuid, SystemPropertyUuids.citekey),
        ['curie2023thetestarticle'],
      );
      expect(
        await cache.propertyValuesOnSchema(result.nodeUuid, SystemPropertyUuids.authors),
        ['Curie, Marie', 'Lovelace, Ada'],
      );
      expect(
        await cache.propertyValuesOnSchema(result.nodeUuid, SystemPropertyUuids.volume),
        ['7'],
      );
      final pubDates = await cache.propertyValuesOnSchema(
          result.nodeUuid, SystemPropertyUuids.publicationDate);
      final ref = pubDates.single as Map<String, dynamic>;
      final yearNode = await sync.getCachedNode(ref['nodeId'] as String);
      expect(yearNode, isNotNull);
      expect(yearNode!.classesUuid, contains(SystemClassUuids.year));
    });

    test('creation uses the saved citekey pattern', () async {
      await sync.emitLocal(
        opType: 'workspace.feature.set',
        payload: OperationPayloads.workspaceFeatureSet(
          feature: 'sources',
          enabled: true,
          settings: const {'citekeyPattern': '[auth:lower][year]'},
        ),
        affectedNodeIds: const [],
      );
      final result = await service.create(record: record());
      expect(result.citekey, 'curie2023');
    });

    test('creation attaches uploaded PDF metadata to the source node', () async {
      final asset = Asset(
        assetId: '50000000-0000-4000-8000-000000000001',
        hash: 'a' * 64,
        filename: 'paper.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 100,
      );
      final result = await service.create(
        record: record(),
        attachment: asset,
      );
      final db = await database.database;
      final rows = await db.query(
        'relay_operations',
        where: 'op_type = ?',
        whereArgs: ['asset.attach'],
      );
      final payload = jsonDecode(rows.single['payload'] as String)
          as Map<String, dynamic>;
      expect(payload, {
        'objectId': result.nodeUuid,
        'assetId': '50000000-0000-4000-8000-000000000001',
        'hash': 'a' * 64,
        'mimeType': 'application/pdf',
        'size': 100,
        'originalName': 'paper.pdf',
      });
    });

    test('a resolved direct PDF link wins over the landing-page URL', () async {
      final result = await service.create(
        record: ResolvedSourceRecord.fromJson(<String, dynamic>{
          ...recordJson,
          'url': 'https://publisher.example/landing',
          'pdf': {'url': 'https://example.com/paper.pdf'},
        }),
      );
      expect(
        await cache.propertyValuesOnSchema(
          result.nodeUuid,
          SystemPropertyUuids.url,
        ),
        ['https://example.com/paper.pdf'],
      );
    });

    test('the same metadata under a second DOI suffixes the citekey', () async {
      final first = await service.create(record: record());
      final second = await service.create(record: record());
      expect(second.nodeUuid, isNot(first.nodeUuid));
      expect(second.citekey, 'curie2023thetestarticlea');
    });

    test('findExistingByDoi matches the stored source case-insensitively', () async {
      final created = await service.create(record: record());
      expect(await service.findExistingByDoi('10.5555/flutter-one'), created.nodeUuid);
      expect(await service.findExistingByDoi('10.5555/FLUTTER-ONE'), created.nodeUuid);
      expect(await service.findExistingByDoi('10.5555/other'), isNull);
    });

    test('ISBN and PMID duplicates ignore presentation punctuation', () async {
      final created = await service.create(
        record: ResolvedSourceRecord.fromJson(<String, dynamic>{
          ...recordJson,
          'doi': null,
          'isbn': '978-0-13-468599-1',
          'pmid': 'PMID: 31452104',
        }),
      );
      expect(
        await service.findExisting(
          ResolvedSourceRecord.fromJson(<String, dynamic>{
            ...recordJson,
            'doi': null,
            'isbn': '9780134685991',
            'pmid': '31452104',
          }),
        ),
        created.nodeUuid,
      );
      expect(
        await service.findExisting(
          ResolvedSourceRecord.fromJson(<String, dynamic>{
            ...recordJson,
            'doi': null,
            'isbn': '9780306406157',
            'pmid': null,
          }),
        ),
        isNull,
      );
    });

    test('every system source type keeps its canonical class id', () async {
      const classes = {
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
      for (final entry in classes.entries) {
        final created = await service.create(
          record: ResolvedSourceRecord.fromJson({
            ...recordJson,
            'classKey': entry.key,
          }),
        );
        expect(
          (await sync.getCachedNode(created.nodeUuid))!.classesUuid,
          contains(entry.value),
          reason: entry.key,
        );
      }
    });
  });

  group('updateExisting (Notees-wins)', () {
    test('fills only the empty properties — authored values survive', () async {
      final created = await service.create(record: ResolvedSourceRecord.fromJson(recordJson));
      // Owner-fixed values the fill must never clobber.
      await sync.emitLocal(
        opType: 'property.set',
        payload: OperationPayloads.propertySet(
          objectId: created.nodeUuid,
          propertySchemaId: SystemPropertyUuids.pages,
          value: '999-999',
        ),
        affectedNodeIds: [created.nodeUuid],
      );
      await sync.emitLocal(
        opType: 'property.set',
        payload: OperationPayloads.propertySet(
          objectId: created.nodeUuid,
          propertySchemaId: SystemPropertyUuids.authors,
          value: 'Hopper, Grace',
        ),
        affectedNodeIds: [created.nodeUuid],
      );

      final filled = await service.updateExisting(
        created.nodeUuid,
        ResolvedSourceRecord.fromJson(recordJson),
      );
      // Everything the create already wrote or the owner fixed is held.
      expect(filled, isEmpty);

      // A fresh update against a hand-seeded sparse node fills the gaps only.
      final sparse = '30000000-0000-4000-8000-0000000000aa';
      await sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: sparse,
          isEmbedded: false,
          classIds: const [SystemClassUuids.journalArticle],
          name: 'Sparse Article',
        ),
        affectedNodeIds: [sparse],
      );
      await sync.emitLocal(
        opType: 'property.set',
        payload: OperationPayloads.propertySet(
          objectId: sparse,
          propertySchemaId: SystemPropertyUuids.doi,
          value: '10.5555/flutter-one',
        ),
        affectedNodeIds: [sparse],
      );
      await sync.emitLocal(
        opType: 'property.set',
        payload: OperationPayloads.propertySet(
          objectId: sparse,
          propertySchemaId: SystemPropertyUuids.pages,
          value: '999-999',
        ),
        affectedNodeIds: [sparse],
      );
      final sparseFilled =
          await service.updateExisting(sparse, ResolvedSourceRecord.fromJson(recordJson));
      expect(sparseFilled, containsAll(<String>['url', 'publisher', 'publicationTitle', 'volume', 'publicationDate', 'authors']));
      expect(sparseFilled, isNot(contains('doi')));
      expect(sparseFilled, isNot(contains('pages')));
      expect(
        await cache.propertyValuesOnSchema(sparse, SystemPropertyUuids.pages),
        ['999-999'],
      );
      expect(
        await cache.propertyValuesOnSchema(sparse, SystemPropertyUuids.volume),
        ['7'],
      );
      expect(
        await cache.propertyValuesOnSchema(sparse, SystemPropertyUuids.authors),
        ['Curie, Marie', 'Lovelace, Ada'],
      );
    });
  });
}
