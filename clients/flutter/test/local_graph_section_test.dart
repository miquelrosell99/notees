import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/graph_repository.dart';
import 'package:notees/domain/graph/graph_layout.dart';
import 'package:notees/domain/graph/graph_model.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/editor/widgets/local_graph_section.dart';
import 'package:notees/features/graph/widgets/graph_canvas.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _a = '0192a000-0000-7000-8000-0000000000a1';
const _b = '0192a000-0000-7000-8000-0000000000a2';
const _c = '0192a000-0000-7000-8000-0000000000a3';
const _d = '0192a000-0000-7000-8000-0000000000a4';
const _alias = '0192a000-0000-7000-8000-0000000000a5';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  group('local topology', () {
    late AppDatabase database;
    late SyncV2Service sync;
    late GraphRepository repository;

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
      repository = GraphRepository(database, cache: sync.cache);

      Future<void> create(
        String uuid,
        String title, {
        String? parentId,
        String? mentionTarget,
      }) => sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: uuid,
          parentId: parentId,
          isEmbedded: parentId == null ? false : null,
          contentAst: [
            {'type': 'text', 'text': title},
            if (mentionTarget != null)
              {'type': 'mention', 'targetNodeId': mentionTarget},
          ],
        ),
        affectedNodeIds: [uuid],
      );

      await create(_a, 'A');
      await create(_b, 'B');
      await create(_c, 'C');
      await create(_d, 'D');
      await create(
        '0192a000-0000-7000-8000-0000000000b1',
        'A to B',
        parentId: _a,
        mentionTarget: _b,
      );
      await create(
        '0192a000-0000-7000-8000-0000000000b2',
        'B to C',
        parentId: _b,
        mentionTarget: _c,
      );
      await create(
        '0192a000-0000-7000-8000-0000000000b3',
        'C to D',
        parentId: _c,
        mentionTarget: _d,
      );
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test('BFS truncates nodes and edges at each supported depth', () async {
      final one = await repository.loadLocalTopology(_a, depth: 1);
      expect(one.nodes.map((node) => node.id).toSet(), {_a, _b});
      expect(one.edges, hasLength(1));

      final two = await repository.loadLocalTopology(_a, depth: 2);
      expect(two.nodes.map((node) => node.id).toSet(), {_a, _b, _c});
      expect(two.edges, hasLength(2));

      final three = await repository.loadLocalTopology(_a, depth: 3);
      expect(three.nodes.map((node) => node.id).toSet(), {_a, _b, _c, _d});
      expect(three.edges, hasLength(3));
      expect(
        () => repository.loadLocalTopology(_a, depth: 4),
        throwsArgumentError,
      );
    });

    test('an alias anchor resolves to its terminal neighborhood', () async {
      await sync.emitLocal(
        opType: 'object.create',
        payload: OperationPayloads.objectCreate(
          objectId: _alias,
          isEmbedded: false,
          name: 'Alias',
        ),
        affectedNodeIds: [_alias],
      );
      await sync.emitLocal(
        opType: 'object.update',
        payload: OperationPayloads.objectUpdate(
          objectId: _alias,
          aliasedNodeId: _a,
        ),
        affectedNodeIds: [_alias],
      );

      final local = await repository.loadLocalTopology(_alias, depth: 1);
      expect(local.nodes.map((node) => node.id).toSet(), {_a, _b});
      expect(local.contains(_alias), isFalse);
      expect(
        (await repository.loadLocalTopology(
          '0192a000-0000-7000-8000-0000000000ff',
        )).nodes,
        isEmpty,
      );
    });
  });

  testWidgets(
    'collapsed graph does no reads; depth and store changes reload only while expanded',
    (tester) async {
      final changes = StreamController<void>.broadcast(sync: true);
      addTearDown(changes.close);
      final depths = <int>[];
      final topology = _chainTopology();
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: LocalGraphSection(
              nodeUuid: _a,
              repository: GraphRepository(AppDatabase()),
              topologyLoader: (anchor, depth) async {
                expect(anchor, _a);
                depths.add(depth);
                return topology;
              },
              storeChanges: changes.stream,
              onOpenNode: (_) {},
            ),
          ),
        ),
      );
      expect(depths, isEmpty);
      expect(find.byType(GraphCanvas), findsNothing);

      await tester.tap(find.text('Local graph'));
      await tester.pumpAndSettle();
      expect(depths, [2]);
      expect(find.byType(GraphCanvas), findsOneWidget);
      expect(find.text('3 nodes · 2 edges'), findsOneWidget);

      tester.widget<Slider>(find.byType(Slider)).onChanged!.call(3);
      await tester.pumpAndSettle();
      expect(depths, [2, 3]);

      changes.add(null);
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();
      expect(depths, [2, 3, 3]);

      await tester.tap(find.text('Local graph'));
      await tester.pumpAndSettle();
      changes.add(null);
      await tester.pump(const Duration(milliseconds: 300));
      expect(depths, [2, 3, 3]);
    },
  );

  testWidgets('the canvas refits when its viewport width changes', (
    tester,
  ) async {
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final topology = GraphTopology.build(
      [
        GraphNode(id: _a, label: 'A', isClass: false),
        GraphNode(id: _b, label: 'B', isClass: false),
      ],
      [GraphEdge(source: _a, target: _b, kind: GraphEdgeKind.parent)],
    );
    await tester.binding.setSurfaceSize(const Size(768, 800));
    await tester.pumpWidget(
      MaterialApp(
        home: GraphCanvas(
          topology: topology,
          layout: const {_a: GraphPoint(-50, 0), _b: GraphPoint(50, 0)},
          fitScale: 0.65,
          colorFor: (_) => null,
          onNodeTap: (_) {},
        ),
      ),
    );
    await tester.pumpAndSettle();
    final paintFinder = find.descendant(
      of: find.byType(GraphCanvas),
      matching: find.byType(CustomPaint),
    );
    final tabletPainter = tester.widget<CustomPaint>(paintFinder).painter;
    final tabletScale = (tabletPainter as dynamic).scale as double;

    await tester.binding.setSurfaceSize(const Size(390, 800));
    await tester.pumpAndSettle();
    final phonePainter = tester.widget<CustomPaint>(paintFinder).painter;
    final phoneScale = (phonePainter as dynamic).scale as double;
    expect(phoneScale, lessThan(tabletScale));
  });

  testWidgets('an isolated anchor explains how to expand the neighborhood', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: LocalGraphSection(
            nodeUuid: _a,
            repository: GraphRepository(AppDatabase()),
            topologyLoader: (_, _) async => GraphTopology.build([
              GraphNode(id: _a, label: 'A', isClass: false),
            ], const []),
            onOpenNode: (_) {},
          ),
        ),
      ),
    );
    await tester.tap(find.text('Local graph'));
    await tester.pumpAndSettle();
    expect(find.text('No connected nodes within 2 levels'), findsOneWidget);
    expect(find.byType(GraphCanvas), findsNothing);
  });
}

GraphTopology _chainTopology() => GraphTopology.build(
  [
    GraphNode(id: _a, label: 'A', isClass: false),
    GraphNode(id: _b, label: 'B', isClass: false),
    GraphNode(id: _c, label: 'C', isClass: false),
  ],
  [
    GraphEdge(source: _a, target: _b, kind: GraphEdgeKind.mention),
    GraphEdge(source: _b, target: _c, kind: GraphEdgeKind.mention),
  ],
);
