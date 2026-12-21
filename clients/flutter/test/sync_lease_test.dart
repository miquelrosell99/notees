import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/sync_lease_repository.dart';
import 'package:notees/domain/services/offline_queue.dart';
import 'package:notees/domain/services/pending_asset_service.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/native/background_sync.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

/// S5 foreground/background mutual exclusion (the Flutter half):
///
///  - the background periodic task defers while a fresh FOREIGN (foreground)
///    lease holds `sync_lease`, steals a stale one (crash recovery), and
///    stops at the mid-run fence check once the foreground refreshes;
///  - the foreground refresh preempts (monotonic fencing token);
///  - the v54 migration is crash-idempotent.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  const workspaceId = 'ws-s5-lease';

  Future<AppDatabase> freshDatabase() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    final database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    return database;
  }

  group('SyncLeaseRepository', () {
    late AppDatabase database;

    setUp(() async {
      database = await freshDatabase();
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test('background acquires on an empty table and the fencing token is monotonic', () async {
      final leases = SyncLeaseRepository(database);
      final first = await leases.acquireBackground();
      expect(first, isNotNull);
      expect(first!.owner, SyncLeaseRepository.backgroundOwner);
      expect(first.fencingToken, 1);
      final second = await leases.acquireBackground();
      expect(second!.fencingToken, 2);
    });

    test('a fresh foreground lease defers the background; TTL staleness lets it steal', () async {
      var now = 1_000_000;
      final leases = SyncLeaseRepository(database, now: () => now);
      final foreground = await leases.refreshForeground();
      expect(foreground.owner, SyncLeaseRepository.foregroundOwner);

      // Fresh foreign lease → the background defers.
      expect(await leases.acquireBackground(), isNull);

      // Foreground died without releasing: past the TTL the background steals.
      now += const Duration(seconds: 120).inMilliseconds;
      final stolen = await leases.acquireBackground();
      expect(stolen, isNotNull);
      expect(stolen!.owner, SyncLeaseRepository.backgroundOwner);
      expect(stolen.fencingToken, foreground.fencingToken + 1);
    });

    test('the foreground refresh invalidates an in-flight background run (fence) and release never unlinks a foreign lease', () async {
      final leases = SyncLeaseRepository(database);
      final bg = (await leases.acquireBackground())!;
      expect(await leases.fenceInvalid(bg.fencingToken), isFalse);

      final fg = await leases.refreshForeground();
      expect(await leases.fenceInvalid(bg.fencingToken), isTrue);
      expect(await leases.fenceInvalid(fg.fencingToken), isTrue); // foreground token ≠ background owner
      expect((await leases.acquireBackground()), isNull);

      // A stale background release must not unlink the foreground lease.
      await leases.releaseBackground(bg.fencingToken);
      final current = await leases.refreshForeground();
      expect(current.fencingToken, fg.fencingToken + 1);
    });
  });

  group('runPeriodicSync lease gate + fence (S5)', () {
    late AppDatabase database;

    setUp(() async {
      database = await freshDatabase();
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    Future<List<String>> runWith(SyncLeaseRepository leases) async {
      final sync = _SpySync(
        database: database,
        dio: Dio(BaseOptions(baseUrl: 'https://notees.example.com/api')),
        clientId: 's5-lease-test',
      );
      await sync.setWorkspaceId(workspaceId);
      final pending = PendingAssetService(
        database: database,
        dio: sync.dio,
        syncService: sync,
      );
      await runPeriodicSync(
        queue: OfflineQueue(database: database, syncService: sync),
        syncService: sync,
        pendingAssets: pending,
        leases: leases,
      );
      return sync.calls;
    }

    test('a fresh foreground lease defers the whole task — no flush, no pull', () async {
      final leases = SyncLeaseRepository(database);
      await leases.refreshForeground();
      expect(await runWith(leases), isEmpty);
    });

    test('no lease → the full sequence runs (flush then pull)', () async {
      final leases = SyncLeaseRepository(database);
      expect(await runWith(leases), ['flush', 'pull']);
    });

    test('a foreground refresh after the flush invalidates the run before the pull', () async {
      final leases = _RefreshAtFirstFence(database);
      final calls = await runWith(leases);
      expect(leases.refreshed, isTrue);
      expect(calls, ['flush']); // pull skipped at the fence
    });
  });

  group('v54 migration', () {
    test('createSyncLeaseV54 is idempotent across crash re-entry', () async {
      final ffiDb = await databaseFactoryFfi.openDatabase(
        ':memory:',
        options: OpenDatabaseOptions(singleInstance: false),
      );
      await createSyncLeaseV54(ffiDb);
      await createSyncLeaseV54(ffiDb);
      final rows = await ffiDb.rawQuery(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_lease'",
      );
      expect(rows, hasLength(1));
      await ffiDb.close();
    });
  });
}

/// Records calls without touching the network or the outbox.
class _SpySync extends SyncV2Service {
  _SpySync({required super.database, required super.dio, required super.clientId});

  final List<String> calls = [];

  @override
  Future<OutboxFlushReport> flushDetailed() async {
    calls.add('flush');
    return const OutboxFlushReport(
      errors: [],
      acknowledgedIds: [],
      pendingIds: [],
      quarantinedIds: [],
      attemptedCount: 0,
    );
  }

  @override
  Future<void> pull({bool ignoreSnapshot = false}) async {
    calls.add('pull');
  }
}

/// A lease repository that performs the FOREGROUND refresh on its first fence
/// check — simulating the foreground racing the background run mid-flight.
class _RefreshAtFirstFence extends SyncLeaseRepository {
  _RefreshAtFirstFence(super.database);

  var refreshed = false;

  @override
  Future<bool> fenceInvalid(int fencingToken) async {
    if (!refreshed) {
      refreshed = true;
      await refreshForeground(); // the foreground lease lands mid-run
    }
    return super.fenceInvalid(fencingToken);
  }
}
