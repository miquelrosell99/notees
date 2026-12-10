import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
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
