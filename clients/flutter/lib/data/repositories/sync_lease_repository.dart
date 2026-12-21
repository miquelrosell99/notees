import 'package:notees/data/local/app_database.dart';
import 'package:sqflite_sqlcipher/sqflite.dart';

/// One row of [SyncLeaseRepository.syncLeaseTable] — the mutual-exclusion
/// lease between the foreground isolate and the Workmanager background
/// isolate. [fencingToken] is monotonic per acquisition: a holder records the
/// token it acquired, and any later acquisition (foreground refresh or a
/// stale-lease steal) bumps it, so in-flight work can detect at a fence check
/// that its lease was invalidated.
class SyncLease {
  const SyncLease({
    required this.owner,
    required this.fencingToken,
    required this.acquiredAt,
  });

  final String owner;
  final int fencingToken;
  final int acquiredAt;
}

/// Foreground/background sync mutual exclusion (the S5 Flutter half).
///
/// Both isolates share one SQLite database, so a lease TABLE is the natural
/// lock: the foreground [refreshForeground] preempts (user-facing sync always
/// wins and invalidates in-flight background work via the fencing token); the
/// background [acquireBackground] refuses while a FOREIGN lease is fresh, and
/// steals it once it goes stale (holder crash/kill). A background run that
/// loses its lease mid-flight sees [fenceInvalid] flip and stops before the
/// next DB-writing phase.
class SyncLeaseRepository {
  SyncLeaseRepository(
    this._database, {
    int Function()? now,
    this.foreignTtl = const Duration(seconds: 90),
  }) : _now = now ?? (() => DateTime.now().millisecondsSinceEpoch);

  static const String syncLeaseTable = 'sync_lease';
  static const String foregroundOwner = 'foreground';
  static const String backgroundOwner = 'background';
  static const String _scope = 'default';

  final AppDatabase _database;
  final int Function() _now;

  /// How long a FOREIGN lease blocks the background acquirer. The foreground
  /// refreshes on every syncCycle, so a live foreground app keeps its lease
  /// far fresher than this; a dead one goes stale within the TTL and the
  /// background steals it (crash recovery).
  final Duration foreignTtl;

  Future<SyncLease?> _read() async {
    final db = await _database.database;
    final rows = await db.query(
      syncLeaseTable,
      where: 'scope = ?',
      whereArgs: const [_scope],
      limit: 1,
    );
    if (rows.isEmpty) return null;
    final row = rows.first;
    return SyncLease(
      owner: row['owner'] as String,
      fencingToken: row['fencing_token'] as int,
      acquiredAt: row['acquired_at'] as int,
    );
  }

  Future<SyncLease> _write(String owner, int token) async {
    final db = await _database.database;
    final at = _now();
    await db.insert(
      syncLeaseTable,
      {
        'scope': _scope,
        'owner': owner,
        'fencing_token': token,
        'acquired_at': at,
      },
      conflictAlgorithm: ConflictAlgorithm.replace,
    );
    return SyncLease(owner: owner, fencingToken: token, acquiredAt: at);
  }

  /// Foreground preemptive refresh: always succeeds, bumping the fencing
  /// token (any background run holding the previous token goes stale at its
  /// next fence check).
  Future<SyncLease> refreshForeground() async {
    final current = await _read();
    return _write(foregroundOwner, (current?.fencingToken ?? 0) + 1);
  }

  /// Background entry gate: `null` = a fresh FOREIGN (foreground) lease
  /// holds the database — the whole periodic task defers. Otherwise acquires
  /// the background lease (stealing a stale foreign one) and returns it.
  Future<SyncLease?> acquireBackground() async {
    final current = await _read();
    if (current != null &&
        current.owner != backgroundOwner &&
        _now() - current.acquiredAt < foreignTtl.inMilliseconds) {
      return null;
    }
    return _write(backgroundOwner, (current?.fencingToken ?? 0) + 1);
  }

  /// Fence check mid-flight: true once this background run's lease was
  /// invalidated (a foreground refresh or a steal bumped the token).
  Future<bool> fenceInvalid(int fencingToken) async {
    final current = await _read();
    return current == null ||
        current.owner != backgroundOwner ||
        current.fencingToken != fencingToken;
  }

  /// Background completion: release only while still the exact holder —
  /// never unlink a lease someone else acquired in the meantime.
  Future<void> releaseBackground(int fencingToken) async {
    final db = await _database.database;
    await db.delete(
      syncLeaseTable,
      where: 'scope = ? AND owner = ? AND fencing_token = ?',
      whereArgs: [_scope, backgroundOwner, fencingToken],
    );
  }
}
