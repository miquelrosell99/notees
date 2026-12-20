import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/utils/ast_builder.dart';
import 'package:notees/core/utils/ast_stringifier.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_repository.dart';
import 'package:notees/domain/models/node_history_entry.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/editor/widgets/version_history_section.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _pageUuid = '0192a000-0000-7000-8000-0000000000b1';
const _otherUuid = '0192a000-0000-7000-8000-0000000000b2';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  group('local node history', () {
    late AppDatabase database;
    late SyncV2Service sync;
    late NodeRepository repository;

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
      for (final entry in [(_pageUuid, 'Original'), (_otherUuid, 'Other')]) {
        await sync.emitLocal(
          opType: 'object.create',
          payload: OperationPayloads.objectCreate(
            objectId: entry.$1,
            isEmbedded: false,
            contentAst: AstBuilder.parseInline(entry.$2),
          ),
          affectedNodeIds: [entry.$1],
        );
      }
      repository = NodeRepository(dio: Dio(), syncService: sync);
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test(
      'filters affected nodes and returns readable snapshots newest first',
      () async {
        await repository.updateNode(
          _pageUuid,
          name: AstBuilder.serialize(AstBuilder.parseInline('Current')),
        );
        await repository.updateNode(
          _otherUuid,
          name: AstBuilder.serialize(AstBuilder.parseInline('Unrelated')),
        );

        final history = await sync.nodeHistory(_pageUuid);
        expect(history, hasLength(2));
        expect(history.first.opType, 'object.update');
        expect(history.last.opType, 'object.create');
        expect(astToPlainText(history.first.contentSnapshot), 'Current');
        expect(astToPlainText(history.last.contentSnapshot), 'Original');
        expect(history.every((entry) => entry.isLocal), isTrue);
        expect(describeNodeHistory(history.first), 'Edited content');
      },
    );

    test(
      'restoring a snapshot appends a new version and preserves the current one',
      () async {
        await repository.updateNode(
          _pageUuid,
          name: AstBuilder.serialize(AstBuilder.parseInline('Current')),
        );
        final original = (await sync.nodeHistory(_pageUuid)).last;
        await repository.updateNode(
          _pageUuid,
          name: AstBuilder.serialize(original.contentSnapshot!),
        );

        expect(
          astToPlainText((await sync.cache.getByUuid(_pageUuid))!.name),
          'Original',
        );
        final history = await sync.nodeHistory(_pageUuid);
        expect(history, hasLength(3));
        expect(astToPlainText(history[0].contentSnapshot), 'Original');
        expect(astToPlainText(history[1].contentSnapshot), 'Current');
        expect(astToPlainText(history[2].contentSnapshot), 'Original');
      },
    );
  });

  testWidgets('history reads lazily, previews a snapshot, and restores it', (
    tester,
  ) async {
    final repository = _FakeHistoryRepository();
    final entries = [
      _entry(
        id: 'update',
        sequence: 2,
        opType: 'object.update',
        text: 'Current',
      ),
      _entry(
        id: 'create',
        sequence: 1,
        opType: 'object.create',
        text: 'Original',
      ),
    ];
    var loads = 0;
    var beforeRestore = 0;
    var restored = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: VersionHistorySection(
              nodeUuid: _pageUuid,
              repository: repository,
              historyLoader: (uuid) async {
                loads += 1;
                expect(uuid, _pageUuid);
                return entries;
              },
              onBeforeRestore: () async {
                beforeRestore += 1;
                return true;
              },
              onRestored: () async => restored += 1,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(loads, 0);
    expect(find.text('Created'), findsNothing);

    await tester.tap(find.text('Version history'));
    await tester.pumpAndSettle();
    expect(loads, 1);
    expect(find.text('Edited content'), findsOneWidget);
    expect(find.text('Created'), findsOneWidget);

    await tester.tap(find.text('Created'));
    await tester.pumpAndSettle();
    expect(find.text('Original'), findsOneWidget);
    await tester.tap(find.text('Restore this version'));
    await tester.pumpAndSettle();

    expect(beforeRestore, 1);
    expect(restored, 1);
    expect(repository.updatedName, contains('Original'));
    expect(loads, 2);
  });

  testWidgets('a failed draft guard prevents the restore write', (
    tester,
  ) async {
    final repository = _FakeHistoryRepository();
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: VersionHistorySection(
            nodeUuid: _pageUuid,
            repository: repository,
            historyLoader: (_) async => [
              _entry(
                id: 'create',
                sequence: 1,
                opType: 'object.create',
                text: 'Original',
              ),
            ],
            onBeforeRestore: () async => false,
          ),
        ),
      ),
    );
    await tester.tap(find.text('Version history'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Created'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Restore this version'));
    await tester.pumpAndSettle();
    expect(repository.updatedName, isNull);
  });

  test('history summaries cover relation and destructive operations', () {
    final entry = _entry(
      id: 'event',
      sequence: 1,
      opType: 'object.delete',
      text: '',
    );
    expect(describeNodeHistory(entry), 'Moved to trash');
    expect(
      describeNodeHistory(
        _entry(id: 'class', sequence: 2, opType: 'class.unassign', text: ''),
      ),
      'Removed class',
    );
    expect(
      describeNodeHistory(
        _entry(id: 'tag', sequence: 3, opType: 'tag.assign', text: ''),
      ),
      'Added tag',
    );
  });
}

NodeHistoryEntry _entry({
  required String id,
  required int sequence,
  required String opType,
  required String text,
}) {
  return NodeHistoryEntry(
    id: id,
    sequence: sequence,
    actorId: 'actor',
    opType: opType,
    payload: {
      'objectId': _pageUuid,
      'contentAst': AstBuilder.parseInline(text),
    },
    hlc: Hlc(physical: 1000 + sequence, logical: 0),
    timestamp: DateTime.fromMillisecondsSinceEpoch(
      1000 + sequence,
      isUtc: true,
    ),
    isLocal: true,
  );
}

class _FakeHistoryRepository extends NodeRepository {
  _FakeHistoryRepository() : super(dio: Dio());

  String? updatedName;

  @override
  Future<Node> updateNode(
    String uuid, {
    String? name,
    String? icon,
    Object? color = const Object(),
    List<String>? classes,
    List<String>? tags,
  }) async {
    updatedName = name;
    return Node(id: 0, uuid: uuid, name: name ?? '', displayName: '');
  }
}
