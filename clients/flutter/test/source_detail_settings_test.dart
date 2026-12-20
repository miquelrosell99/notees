import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/models/property.dart';
import 'package:notees/domain/models/source_entry.dart';
import 'package:notees/domain/services/local_workspace_seed.dart';
import 'package:notees/domain/services/source_resolver_service.dart';
import 'package:notees/domain/services/source_settings_service.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/settings/widgets/sources_settings_section.dart';
import 'package:notees/features/sources/widgets/source_detail_sheet.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

Future<void> settle(WidgetTester tester) async {
  await tester.runAsync(() async {
    await Future<void>.delayed(const Duration(milliseconds: 250));
  });
  await tester.pump();
}

SourceEntry _source() => SourceEntry(
  node: Node(
    id: 0,
    uuid: 'source-1',
    name: 'The Test Article',
    displayName: 'The Test Article',
    classesUuid: const [SystemClassUuids.journalArticle],
  ),
  classKey: 'journal_article',
  typeLabel: 'Journal article',
  typeKeys: const {'journal_article'},
  authors: const ['Curie, Marie'],
  year: 2023,
  venue: 'Journal of Testing',
  citekey: 'curie2023thetestarticle',
  doi: '10.1/test',
);

NodePropertyValue _authors() => NodePropertyValue(
  property: const Property(
    id: 1,
    uuid: SystemPropertyUuids.authors,
    name: 'authors',
    type: 'text',
    multi: true,
  ),
  values: const ['Curie, Marie'],
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late SyncV2Service sync;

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
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  test('settings merge and reading dates preserve history', () async {
    final settings = SourceSettingsService(sync);
    await settings.write({
      'citekeyPattern': '[auth:lower][year]',
      'resolverEnabled': false,
    });
    expect((await settings.read())['citekeyPattern'], '[auth:lower][year]');
    expect((await settings.read())['resolverEnabled'], isFalse);
    final created = await SourceResolverService(sync: sync).create(
      record: ResolvedSourceRecord.fromJson(const {
        'classKey': 'journal_article',
        'title': 'Reading source',
        'authors': <String>[],
        'editors': <String>[],
        'fields': <String, String>{},
      }),
    );
    final source = SourceEntry(
      node: (await sync.getCachedNode(created.nodeUuid))!,
      classKey: 'journal_article',
      typeLabel: 'Journal article',
      typeKeys: const {'journal_article'},
    );
    await settings.ensureReadingTracker();
    expect(
      await sync.cache.getPropertySchema(ReadingTrackerUuids.estado),
      isNotNull,
    );
    await settings.setReadingState(source, 'consumido');
    final firstRead = await sync.cache.propertyValuesOnSchema(
      source.id,
      ReadingTrackerUuids.primeraLectura,
    );
    final lastRead = await sync.cache.propertyValuesOnSchema(
      source.id,
      ReadingTrackerUuids.ultimaLectura,
    );
    expect(firstRead, hasLength(1));
    expect(lastRead, hasLength(1));
    await settings.setReadingState(source, 'abandonado');
    expect(
      await sync.cache.propertyValuesOnSchema(
        source.id,
        ReadingTrackerUuids.primeraLectura,
      ),
      firstRead,
    );
    expect(
      await sync.cache.propertyValuesOnSchema(
        source.id,
        ReadingTrackerUuids.abandonadoEl,
      ),
      hasLength(1),
    );
    await settings.setReadingState(source, 'leyendo');
    expect(
      await sync.cache.propertyValuesOnSchema(
        source.id,
        ReadingTrackerUuids.abandonadoEl,
      ),
      isEmpty,
    );
  });

  testWidgets('detail title, property, metadata fetch, and open work', (
    tester,
  ) async {
    String? title;
    String? property;
    String? opened;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SourceDetailSheet(
            source: _source(),
            loader: (_) async => [_authors()],
            onTitle: (_, value) async => title = value,
            onProperty: (_, schemaId, value) async =>
                property = '$schemaId:$value',
            onFetch: (_) async => ['Authors'],
            onDelete: (_) async {},
            onOpen: (_) async => opened = 'opened',
          ),
        ),
      ),
    );
    await settle(tester);
    await tester.enterText(
      find.byKey(const ValueKey('source-title')),
      'Edited title',
    );
    await tester.tap(find.byKey(const ValueKey('source-title-save')));
    await settle(tester);
    expect(title, 'Edited title');
    await tester.enterText(
      find.byKey(const ValueKey('source-title')),
      'The Test Article',
    );
    await tester.tap(find.byKey(const ValueKey('source-title-save')));
    await settle(tester);
    expect(title, 'The Test Article');
    await tester.tap(find.byKey(const ValueKey('source-fetch')));
    await settle(tester);
    expect(find.text('Filled 1 (Authors).'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('source-open')));
    await settle(tester);
    expect(opened, 'opened');
    await tester.enterText(
      find.descendant(
        of: find.byKey(
          const ValueKey('source-property-${SystemPropertyUuids.authors}'),
        ),
        matching: find.byType(TextField),
      ),
      'Hopper, Grace',
    );
    await tester.pump(const Duration(milliseconds: 900));
    expect(property, '${SystemPropertyUuids.authors}:Hopper, Grace');
  });

  testWidgets('reading abandon and confirmed delete use their real actions', (
    tester,
  ) async {
    String? reading;
    String? reason;
    var deleted = false;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SourceDetailSheet(
            source: _source(),
            loader: (_) async => [_authors()],
            onTitle: (_, _) async {},
            onProperty: (_, _, _) async {},
            onFetch: (_) async => [],
            onDelete: (_) async => deleted = true,
            onOpen: (_) async {},
            readingEnabled: true,
            onReadingState: (_, state) async => reading = state,
            onAbandonReason: (_, value) async => reason = value,
          ),
        ),
      ),
    );
    await settle(tester);
    await tester.tap(find.byKey(const ValueKey('reading-abandonado')));
    await settle(tester);
    await tester.enterText(
      find.byKey(const ValueKey('source-abandon-reason')),
      'Lost interest',
    );
    await tester.tap(find.byKey(const ValueKey('source-abandon-confirm')));
    await settle(tester);
    expect(reading, 'abandonado');
    expect(reason, 'Lost interest');
    await tester.tap(find.byKey(const ValueKey('source-delete')));
    await settle(tester);
    await tester.tap(find.byKey(const ValueKey('source-delete-confirm')));
    await settle(tester);
    expect(deleted, isTrue);
  });

  testWidgets('settings edits, tracker toggle, and type visibility persist', (
    tester,
  ) async {
    final settings = _FakeSettingsService(sync);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SourcesSettingsSection(
            service: settings,
            libraryLoader: () async => const SourceLibrary(
              entries: [],
              facets: [
                SourceFacet(
                  classKey: 'web_page',
                  label: 'Web page',
                  count: 0,
                  archived: false,
                ),
              ],
            ),
          ),
        ),
      ),
    );
    await settle(tester);
    expect(
      find.byKey(const ValueKey('sources-pattern-preview')),
      findsOneWidget,
    );
    await tester.enterText(
      find.byKey(const ValueKey('sources-citekey-pattern')),
      '[auth:lower][year]',
    );
    await tester.tap(find.byKey(const ValueKey('sources-pattern-save')));
    await settle(tester);
    expect((await settings.read())['citekeyPattern'], '[auth:lower][year]');
    await tester.tap(find.byKey(const ValueKey('sources-resolver-enabled')));
    await settle(tester);
    expect((await settings.read())['resolverEnabled'], isFalse);
    await tester.tap(find.byKey(const ValueKey('sources-reading-tracker')));
    await settle(tester);
    expect((await settings.read())['readingTracker'], isTrue);
    expect(settings.ensureCalled, isTrue);
    await tester.tap(find.byKey(const ValueKey('sources-type-web_page')));
    await settle(tester);
    expect(settings.typeStates[SystemClassUuids.webPage], isFalse);
  });
}

class _FakeSettingsService extends SourceSettingsService {
  _FakeSettingsService(super.sync);

  Map<String, dynamic> values = {};
  final typeStates = <String, bool>{};
  bool ensureCalled = false;

  @override
  Future<Map<String, dynamic>> read() async => {...values};

  @override
  Future<void> write(Map<String, dynamic> patch) async {
    values.addAll(patch);
  }

  @override
  Future<void> setTypeActive(String classId, bool active) async {
    typeStates[classId] = active;
  }

  @override
  Future<void> ensureReadingTracker() async {
    ensureCalled = true;
  }
}
