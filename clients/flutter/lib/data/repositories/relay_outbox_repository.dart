import 'dart:convert';
import 'dart:math';

import 'package:dio/dio.dart';

import '../../domain/models/relay/operation_envelope.dart';
import '../local/app_database.dart';
import 'relay_client.dart';

/// Outbox error classes — exact string parity with TS `@notees/sync` `OutboxErrorClass`.
class OutboxErrorClasses {
  static const network = 'network';
  static const timeout = 'timeout';
  static const server5xx = 'server_5xx';
  static const rateLimited = 'rate_limited';
  static const auth = 'auth';
  static const custodyUnavailable = 'custody_unavailable';
  static const validation = 'validation';
  static const localGuard = 'local_guard';
}

/// Classified outbox push error: only `deterministic` (non-auth, non-429,
/// non-408 4xx) candidates enter bisection isolation. Transient classes
/// never quarantine and never set `deterministic`.
class OutboxErrorClassification {
  const OutboxErrorClassification({
    required this.errorClass,
    required this.deterministic,
    this.retryAfter,
  });

  final String errorClass;
  final bool deterministic;
  final Duration? retryAfter;
}

/// Error classifier shared by the push loop; unknown errors default to
/// transient `network` so unfamiliar failures can never silently quarantine.
OutboxErrorClassification classifyOutboxPushError(
  Object error, {
  bool custodyFailure = false,
}) {
  if (custodyFailure) {
    return const OutboxErrorClassification(
      errorClass: OutboxErrorClasses.custodyUnavailable,
      deterministic: false,
    );
  }
  if (error is DioException) {
    final wireError = RelayWireError.tryParse(error);
    final status = error.response?.statusCode ?? wireError?.status;
    final code = wireError?.code;
    final retryHeader = error.response?.headers.value('retry-after');
    final retrySeconds = retryHeader != null ? int.tryParse(retryHeader) : null;
    final retryAfter = retrySeconds != null
        ? Duration(seconds: retrySeconds)
        : null;

    if (status == 429 || code == 'rate_limited') {
      return OutboxErrorClassification(
        errorClass: OutboxErrorClasses.rateLimited,
        deterministic: false,
        retryAfter: retryAfter,
      );
    }
    if (status == 401 ||
        status == 403 ||
        code == 'unauthenticated' ||
        code == 'forbidden') {
      return const OutboxErrorClassification(
        errorClass: OutboxErrorClasses.auth,
        deterministic: false,
      );
    }
    if (status == 408 ||
        error.type == DioExceptionType.connectionTimeout ||
        error.type == DioExceptionType.sendTimeout ||
        error.type == DioExceptionType.receiveTimeout) {
      return const OutboxErrorClassification(
        errorClass: OutboxErrorClasses.timeout,
        deterministic: false,
      );
    }
    if (code == 'custody_unavailable' || code == 'workspace_key_unavailable') {
      return const OutboxErrorClassification(
        errorClass: OutboxErrorClasses.custodyUnavailable,
        deterministic: false,
      );
    }
    if ((status != null && status >= 400 && status < 500) ||
        code == 'validation_failed' ||
        code == 'invalid_envelope') {
      return const OutboxErrorClassification(
        errorClass: OutboxErrorClasses.validation,
        deterministic: true,
      );
    }
    if (status != null && status >= 500 && status < 600) {
      return const OutboxErrorClassification(
        errorClass: OutboxErrorClasses.server5xx,
        deterministic: false,
      );
    }
    final message = error.message ?? '';
    if (RegExp(r'timed?\s*out|timeout', caseSensitive: false).hasMatch(message)) {
      return const OutboxErrorClassification(
        errorClass: OutboxErrorClasses.timeout,
        deterministic: false,
      );
    }
    return const OutboxErrorClassification(
      errorClass: OutboxErrorClasses.network,
      deterministic: false,
    );
  }

  final message = error.toString();
  if (RegExp(r'timed?\s*out|timeout', caseSensitive: false).hasMatch(message)) {
    return const OutboxErrorClassification(
      errorClass: OutboxErrorClasses.timeout,
      deterministic: false,
    );
  }
  return const OutboxErrorClassification(
    errorClass: OutboxErrorClasses.network,
    deterministic: false,
  );
}

/// Pending relay envelope stored in the local outbox.
class PendingRelayEnvelope {
  const PendingRelayEnvelope({
    required this.id,
    required this.envelope,
    required this.attemptCount,
    this.lastError,
    this.nextRetryAt,
    required this.createdAt,
    this.state = 'pending',
    this.errorClass,
  });

  final int id;
  final OperationEnvelope envelope;
  final int attemptCount;
  final String? lastError;
  final DateTime? nextRetryAt;
  final DateTime createdAt;
  final String state;
  final String? errorClass;

  factory PendingRelayEnvelope.fromRow(Map<String, dynamic> row) {
    final envelopeJson =
        jsonDecode(row['envelope_json'] as String) as Map<String, dynamic>;
    // Envelopes persisted before protocolVersion existed are locally
    // produced; stamp the current version so strict envelope parsing can
    // proceed. Rows still failing parse (e.g. legacy shapes predating
    // deviceId) are surfaced by the outbox repository, which quarantines
    // them instead of letting flush() wedge on an unreadable outbox.
    envelopeJson.putIfAbsent('protocolVersion', () => kRelayProtocolVersion);
    return PendingRelayEnvelope(
      id: row['id'] as int,
      envelope: OperationEnvelope.fromJson(envelopeJson),
      attemptCount: row['attempt_count'] as int,
      lastError: row['last_error'] as String?,
      nextRetryAt: row['next_retry_at'] != null
          ? DateTime.fromMillisecondsSinceEpoch(row['next_retry_at'] as int)
          : null,
      createdAt: DateTime.fromMillisecondsSinceEpoch(row['created_at'] as int),
      state: row['state'] as String? ?? 'pending',
      errorClass: row['error_class'] as String?,
    );
  }
}

/// Local outbox for relay operation envelopes.
class RelayOutboxRepository {
  RelayOutboxRepository(this._database, {double Function()? jitter})
      : _jitter = jitter ?? _defaultJitter;

  final AppDatabase _database;
  final double Function() _jitter;
  static final Random _sharedRandom = Random();

  static double _defaultJitter() => _sharedRandom.nextDouble();

  /// Transient backoff ladder in seconds; last rung is the cap for infinite retry.
  static const List<int> _retryDelaysSeconds = [5, 15, 60, 300, 1800];

  Future<int> enqueue(OperationEnvelope envelope) async {
    final db = await _database.database;
    return db.insert('relay_outbox', {
      'envelope_id': envelope.id,
      'envelope_json': jsonEncode(envelope.toJson()),
      'state': 'pending',
      'attempt_count': 0,
      'error_class': null,
      'created_at': DateTime.now().millisecondsSinceEpoch,
    });
  }

  /// `in_flight` is a lease, never a resting state: reset persisted leases to
  /// `pending` on service open (crash / process kill recovery). Returns count.
  Future<int> pendingCount({DateTime? before}) async {
    final db = await _database.database;
    final now = before ?? DateTime.now();
    final rows = await db.rawQuery(
      "SELECT COUNT(*) AS n FROM relay_outbox "
      "WHERE state IN ('pending', 'failed') AND "
      '(next_retry_at IS NULL OR next_retry_at <= ?)',
      [now.millisecondsSinceEpoch],
    );
    return (rows.first['n'] as num).toInt();
  }

  Future<int> recoverInFlightLeases() async {
    final db = await _database.database;
    return db.update(
      'relay_outbox',
      {'state': 'pending', 'next_retry_at': null},
      where: "state = 'in_flight'",
    );
  }

  Future<List<PendingRelayEnvelope>> pending({DateTime? before}) async {
    final db = await _database.database;
    final now = before ?? DateTime.now();
    final rows = await db.query(
      'relay_outbox',
      where: "state IN ('pending', 'failed') AND "
          '(next_retry_at IS NULL OR next_retry_at <= ?)',
      whereArgs: [now.millisecondsSinceEpoch],
      // Insertion causal order (`created_at, id`) — load-bearing for mirror
      // sweeps and contiguous `keyId` run chunking.
      orderBy: 'created_at ASC, id ASC',
    );
    final pending = <PendingRelayEnvelope>[];
    for (final row in rows) {
      try {
        pending.add(PendingRelayEnvelope.fromRow(row));
      } catch (_) {
        // Unreadable (e.g. legacy) envelope: quarantine locally-authored
        // corrupt row with `local_guard` so it cannot wedge the sync loop;
        // never counted as relay validation quarantine.
        await db.update(
          'relay_outbox',
          {
            'state': 'quarantined',
            'last_error': 'Unparseable envelope (legacy protocol version?)',
            'error_class': OutboxErrorClasses.localGuard,
            'next_retry_at': null,
          },
          where: 'id = ?',
          whereArgs: [row['id']],
        );
      }
    }
    return pending;
  }

  Future<void> markInFlight(List<int> ids) async {
    if (ids.isEmpty) return;
    final db = await _database.database;
    await db.update(
      'relay_outbox',
      {'state': 'in_flight'},
      where: 'id IN (${ids.map((_) => '?').join(', ')})',
      whereArgs: ids,
    );
  }

  /// Acknowledged rows leave the outbox in one SQLite delete commit.
  Future<void> markAcknowledged(List<int> ids) async {
    if (ids.isEmpty) return;
    final db = await _database.database;
    await db.delete(
      'relay_outbox',
      where: 'id IN (${ids.map((_) => '?').join(', ')})',
      whereArgs: ids,
    );
  }

  /// Schedule a transient retry — NEVER quarantines regardless of attemptCount.
  /// `rate_limited` honors [retryAfter] (60s fallback, min 1s) with zero jitter;
  /// other transient classes use the capped ladder with [0.8, 1.2) jitter.
  Future<void> markRetry({
    required int id,
    required String error,
    String errorClass = OutboxErrorClasses.network,
    Duration? retryAfter,
  }) async {
    final db = await _database.database;
    final rows = await db.query(
      'relay_outbox',
      columns: ['attempt_count'],
      where: 'id = ?',
      whereArgs: [id],
      limit: 1,
    );
    final currentAttemptCount =
        rows.isEmpty ? 0 : rows.first['attempt_count'] as int;
    final newAttemptCount = currentAttemptCount + 1;
    final nowMs = DateTime.now().millisecondsSinceEpoch;

    final int nextRetryMs;
    if (errorClass == OutboxErrorClasses.rateLimited) {
      final ms = (retryAfter ?? const Duration(seconds: 60)).inMilliseconds;
      nextRetryMs = nowMs + (ms < 1000 ? 1000 : ms);
    } else {
      final idx = (newAttemptCount - 1).clamp(0, _retryDelaysSeconds.length - 1);
      final baseMs = _retryDelaysSeconds[idx] * 1000;
      final capMs = _retryDelaysSeconds.last * 1000;
      final factor = 0.8 + 0.4 * _jitter();
      final delayMs = (baseMs * factor).round().clamp(0, capMs);
      nextRetryMs = nowMs + delayMs;
    }

    await db.update(
      'relay_outbox',
      {
        'state': 'failed',
        'attempt_count': newAttemptCount,
        'last_error': error,
        'error_class': errorClass,
        'next_retry_at': nextRetryMs,
      },
      where: 'id = ?',
      whereArgs: [id],
    );
  }

/// Quarantine rows (ONLY deterministic 4xx singletons isolated by bisection
  /// or explicit local-corrupt quarantine). Never called by `markRetry`.
  Future<void> markQuarantined(
    List<int> ids,
    String error, {
    String errorClass = OutboxErrorClasses.validation,
  }) async {
    if (ids.isEmpty) return;
    final db = await _database.database;
    await db.update(
      'relay_outbox',
      {
        'state': 'quarantined',
        'last_error': error,
        'error_class': errorClass,
        'next_retry_at': null,
      },
      where: 'id IN (${ids.map((_) => '?').join(', ')})',
      whereArgs: ids,
    );
  }

  /// Record a LOCAL apply guard failure on an interactive write (the
  /// enqueue-time echo rejected the envelope). The durable intent survives
  /// (the guard is frequently a not-yet-arrived dependency, not a bad op),
  /// the row rests at `failed` / `local_guard` — a transient class that
  /// retries on the next flush and NEVER quarantines — and the caller
  /// rethrows the [StoreError] so the UI never reports an unapplied write
  /// as success. No-op when the row is already gone (ack raced the echo).
  Future<void> markLocalGuardFailed(String envelopeId, String error) async {
    final db = await _database.database;
    await db.update(
      'relay_outbox',
      {
        'state': 'failed',
        'last_error': 'local apply guard: $error',
        'error_class': OutboxErrorClasses.localGuard,
        'next_retry_at': null,
      },
      where: 'envelope_id = ?',
      whereArgs: [envelopeId],
    );
  }

  /// Envelope ids (clear `id` UUIDs inside the envelope) currently in [states].
  Future<List<String>> envelopeIdsByState(List<String> states) async {
    if (states.isEmpty) return const [];
    final db = await _database.database;
    final rows = await db.query(
      'relay_outbox',
      columns: ['envelope_id', 'envelope_json'],
      where: 'state IN (${states.map((_) => '?').join(', ')})',
      whereArgs: states,
      orderBy: 'created_at ASC, id ASC',
    );
    final out = <String>[];
    for (final row in rows) {
      final direct = row['envelope_id'] as String?;
      if (direct != null) {
        out.add(direct);
      } else {
        try {
          final decoded = jsonDecode(row['envelope_json'] as String) as Map<String, dynamic>;
          final id = decoded['id'];
          if (id is String) out.add(id);
        } catch (_) {
          // Unparseable row — no envelope id to report.
        }
      }
    }
    return out;
  }

  Future<Map<String, int>> stateCounts() async {
    final db = await _database.database;
    final rows = await db.rawQuery(
      'SELECT state, COUNT(*) AS n FROM relay_outbox GROUP BY state',
    );
    return {
      for (final row in rows) row['state'] as String: row['n'] as int,
    };
  }

  /// Removes rows whose envelope id is in [envelopeIds] — atomic batch delete.
  Future<void> removeByEnvelopeIds(List<String> envelopeIds) async {
    if (envelopeIds.isEmpty) return;
    final db = await _database.database;
    await db.transaction((txn) async {
      final batch = txn.batch();
      for (final id in envelopeIds) {
        batch.delete(
          'relay_outbox',
          where: '(envelope_id = ? OR (envelope_id IS NULL AND envelope_json LIKE ?))',
          whereArgs: [id, '%"id":"$id"%'],
        );
      }
      await batch.commit(noResult: true);
    });
  }

  Future<void> removeAll(List<int> ids) => markAcknowledged(ids);

  Future<void> clear() async {
    final db = await _database.database;
    await db.delete('relay_outbox');
  }
}
