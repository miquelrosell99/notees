import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/relay_ws_client.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/features/editor/widgets/presence_indicator.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _workspaceId = '10000000-0000-4000-8000-000000000001';
const _actorId = '10000000-0000-4000-8000-000000000002';
const _deviceId = '40000000-0000-4000-8000-000000000001';
const _blockId = '10000000-0000-4000-8000-000000000010';
const _otherBlockId = '10000000-0000-4000-8000-000000000011';

RemotePresence _presence({
  String actorId = _actorId,
  String deviceId = 'web-device',
  String? nodeId = _blockId,
  bool left = false,
  int at = 1000,
}) => RemotePresence(
  workspaceId: _workspaceId,
  actorId: actorId,
  userId: actorId,
  displayName: 'Ada',
  deviceId: deviceId,
  nodeId: nodeId,
  anchor: 2,
  head: 7,
  typing: true,
  left: left,
  at: at,
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late AppDatabase database;
  late SyncV2Service sync;
  late PresenceController controller;
  late List<Map<String, dynamic>> sent;
  var now = DateTime.fromMillisecondsSinceEpoch(1000);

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
      clientId: _deviceId,
      serverless: true,
    )..actorId = _actorId;
    sent = [];
    sync.presenceSenderOverride =
        ({
          required String? nodeId,
          int? anchor,
          int? head,
          bool typing = false,
        }) {
          sent.add({
            'nodeId': nodeId,
            'anchor': anchor,
            'head': head,
            'typing': typing,
          });
          return true;
        };
    now = DateTime.fromMillisecondsSinceEpoch(1000);
    controller = PresenceController(
      sync,
      debounce: const Duration(milliseconds: 2),
      expiryInterval: const Duration(hours: 1),
      now: () => now,
    );
  });

  tearDown(() async {
    controller.dispose();
    await database.close();
    AppDatabase.reset();
  });

  test(
    'self frames are ignored and peer left/null frames remove the caret',
    () async {
      sync.emitPresenceForTest(_presence(deviceId: _deviceId));
      await pumpEventQueue();
      expect(controller.peers, isEmpty);

      sync.emitPresenceForTest(_presence());
      await pumpEventQueue();
      expect(controller.peers.single.displayName, 'Ada');
      expect(controller.peersFor(_blockId), hasLength(1));
      expect(controller.peersFor(_otherBlockId), isEmpty);

      sync.emitPresenceForTest(_presence(nodeId: _otherBlockId));
      await pumpEventQueue();
      expect(controller.peersFor(_blockId), isEmpty);
      expect(controller.peersFor(_otherBlockId), hasLength(1));

      sync.emitPresenceForTest(_presence(left: true));
      await pumpEventQueue();
      expect(controller.peers, isEmpty);

      sync.emitPresenceForTest(_presence());
      sync.emitPresenceForTest(_presence(nodeId: null));
      await pumpEventQueue();
      expect(controller.peers, isEmpty);
      expect(sent, isEmpty);
    },
  );

  test(
    'caret updates debounce, blur clears immediately, and nothing persists',
    () async {
      controller.setCaret(_blockId, 2, 7, typing: true);
      expect(sent, isEmpty);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(sent.single, {
        'nodeId': _blockId,
        'anchor': 2,
        'head': 7,
        'typing': true,
      });

      controller.setCaret(null, null, null);
      expect(sent.last, {
        'nodeId': null,
        'anchor': null,
        'head': null,
        'typing': false,
      });
      expect(await sync.pendingOutboxCount(), 0);

      controller.setCaret(_blockId, 1, 1);
      controller.dispose();
      expect(sent.last['nodeId'], isNull);
      final count = sent.length;
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(sent, hasLength(count));
      expect(await sync.pendingOutboxCount(), 0);
    },
  );

  test('stale peers expire without a disconnect frame', () async {
    controller.dispose();
    controller = PresenceController(
      sync,
      peerTimeout: const Duration(milliseconds: 5),
      expiryInterval: const Duration(milliseconds: 2),
      now: () => DateTime.now(),
    );
    sync.emitPresenceForTest(
      _presence(at: DateTime.now().millisecondsSinceEpoch),
    );
    await pumpEventQueue();
    expect(controller.peers, hasLength(1));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(controller.peers, isEmpty);
  });

  testWidgets('renders accessible app-bar count and inline peer chips', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          appBar: AppBar(actions: [PresenceIndicator(controller: controller)]),
          body: PresenceIndicator(controller: controller, nodeId: _blockId),
        ),
      ),
    );
    expect(find.byKey(const ValueKey('presence-count')), findsNothing);

    sync.emitPresenceForTest(_presence());
    await tester.pump();
    expect(find.byKey(const ValueKey('presence-count')), findsOneWidget);
    expect(find.text('1'), findsOneWidget);
    expect(find.text('Ada'), findsOneWidget);
    expect(
      find.bySemanticsLabel(RegExp('Peers editing this block: Ada')),
      findsOneWidget,
    );

    sync.emitPresenceForTest(_presence(left: true));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('presence-count')), findsNothing);
    expect(find.text('Ada'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}
