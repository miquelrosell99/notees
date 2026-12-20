import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/source_import_parser.dart';
import 'package:notees/domain/services/source_import_service.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late SyncV2Service sync;
  late SourceImportService service;

  const article = SourceImportSpec(
    classKey: 'journal_article',
    citekey: 'curie2023test',
    title: 'The Test Article',
    authors: ['Curie, Marie', 'Ada Lovelace'],
    editors: ['Doe, Jane'],
    year: 2023,
    doi: '10.5555/test',
    url: 'https://example.test/article',
    publisher: 'Test Press',
    containerTitle: 'Journal of Testing',
    volume: '7',
    issue: '2',
    pages: '10--20',
    issn: '1234-5678',
  );

  setUp(() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    sync = SyncV2Service(
      database: database,
      dio: Dio(),
      clientId: '40000000-0000-4000-8000-000000000001',
      serverless: true,
    );
    await sync.setWorkspaceId('10000000-0000-4000-8000-000000000001');
    await LocalWorkspaceSeed(sync).ensureLocalWorkspace();
    service = SourceImportService(NodeRepository(dio: Dio(), syncService: sync));
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  Future<int> operationCount() async {
    final db = await database.database;
    final rows = await db.query('relay_operations');
    return rows.length;
  }

  test('dry run plans adoption and class repair with zero writes', () async {
    const id = '20000000-0000-4000-8000-0000000000a1';
    await sync.emitLocal(
      opType: 'object.create',
      payload: OperationPayloads.objectCreate(
        objectId: id,
        classIds: const [SystemClassUuids.person],
        name: '@adoptkey',
      ),
      affectedNodeIds: const [id],
    );
    final before = await operationCount();
    final plan = await service.plan([
      const SourceImportSpec(
        classKey: 'book',
        citekey: 'adoptkey',
        title: 'Adopted Book',
      ),
    ]);
    expect(plan.adopted, 1);
    expect(plan.entries.single.action, SourceImportAction.adopt);
    expect(plan.entries.single.nodeId, id);
    expect(plan.entries.single.classAssign, isTrue);
    expect(await operationCount(), before);
  });

  test('apply reconciles fields and authors, then a repeated import writes nothing', () async {
    final createdPlan = await service.plan([article]);
    expect(createdPlan.created, 1);
    await service.apply(createdPlan);
    final id = createdPlan.entries.single.nodeId!;
    var values = await sync.cache.propertyValuesOnSchema(
      id,
      SystemPropertyUuids.volume,
    );
    expect(values, ['7']);
    expect(
      await sync.cache.propertyValuesOnSchema(id, SystemPropertyUuids.authors),
      article.authors,
    );
    expect(
      await sync.cache.propertyValuesOnSchema(id, SystemPropertyUuids.pages),
      [article.pages],
    );

    const changed = SourceImportSpec(
      classKey: 'journal_article',
      citekey: 'curie2023test',
      title: 'The Test Article, second edition',
      authors: ['Curie, Marie'],
      year: 2024,
      containerTitle: 'Journal of Testing',
      volume: '8',
      issue: '2',
      pages: '10--20',
      issn: '1234-5678',
    );
    await service.apply(await service.plan([changed]));
    expect(
      (await sync.getCachedNode(id))!.displayName,
      'The Test Article, second edition',
    );
    values = await sync.cache.propertyValuesOnSchema(
      id,
      SystemPropertyUuids.volume,
    );
    expect(values, ['8']);
    expect(
      await sync.cache.propertyValuesOnSchema(id, SystemPropertyUuids.authors),
      ['Curie, Marie'],
    );
    expect(
      await sync.cache.propertyValuesOnSchema(id, SystemPropertyUuids.editors),
      isEmpty,
    );

    final before = await operationCount();
    final repeated = await service.plan([changed]);
    await service.apply(repeated);
    expect(await operationCount(), before);
  });

  test('duplicate citekeys in one file converge on one source', () async {
    final plan = await service.plan([article, article]);
    expect(plan.created, 1);
    expect(plan.updated, 1);
    expect(
      plan.entries.map((entry) => entry.nodeId).toSet(),
      hasLength(1),
    );
    await service.apply(plan);
    final sources = await sync.cache.getClassMembersClosure(
      SystemClassUuids.source,
    );
    expect(
      sources.where((node) => node.displayName == article.title),
      hasLength(1),
    );
  });
}
