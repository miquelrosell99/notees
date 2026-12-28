import 'dart:async';
import 'dart:io';

/// Event-loop yield between sync chunks: a macrotask timer in the app so UI
/// frames and input run between sub-batches, and a plain microtask under
/// `flutter test` so FakeAsync zones never deadlock on un-pumped timers.
Future<void> syncYieldEventLoop() async {
  if (Platform.environment['FLUTTER_TEST'] == 'true') {
    await Future<void>.value();
  } else {
    await Future<void>.delayed(Duration.zero);
  }
}

/// Lightweight stage timer and counter collector for sync pipeline
/// diagnostics and performance probes. Stores durations and counts only —
/// never key material or envelope payloads.
class SyncMetrics {
  final Map<String, int> _totalMicros = <String, int>{};
  final Map<String, int> _calls = <String, int>{};
  final Map<String, int> _maxMicros = <String, int>{};
  final Map<String, int> _items = <String, int>{};
  final Map<String, int> counters = <String, int>{};

  static final SyncMetrics instance = SyncMetrics();

  void record(String stage, int micros, {int items = 0}) {
    _totalMicros[stage] = (_totalMicros[stage] ?? 0) + micros;
    _calls[stage] = (_calls[stage] ?? 0) + 1;
    final prevMax = _maxMicros[stage] ?? 0;
    if (micros > prevMax) _maxMicros[stage] = micros;
    if (items > 0) _items[stage] = (_items[stage] ?? 0) + items;
  }

  void increment(String counter, [int by = 1]) {
    counters[counter] = (counters[counter] ?? 0) + by;
  }

  Future<T> measure<T>(
    String stage,
    Future<T> Function() body, {
    int items = 0,
  }) async {
    final sw = Stopwatch()..start();
    try {
      return await body();
    } finally {
      sw.stop();
      record(stage, sw.elapsedMicroseconds, items: items);
    }
  }

  T measureSync<T>(String stage, T Function() body, {int items = 0}) {
    final sw = Stopwatch()..start();
    try {
      return body();
    } finally {
      sw.stop();
      record(stage, sw.elapsedMicroseconds, items: items);
    }
  }

  int totalMicrosOf(String stage) => _totalMicros[stage] ?? 0;
  int callsOf(String stage) => _calls[stage] ?? 0;

  void reset() {
    _totalMicros.clear();
    _calls.clear();
    _maxMicros.clear();
    _items.clear();
    counters.clear();
  }

  Map<String, Object?> snapshot() => {
    'stages': {
      for (final stage
          in (_totalMicros.keys.toList()..sort()))
        stage: {
          'calls': _calls[stage] ?? 0,
          'totalMs': (_totalMicros[stage] ?? 0) / 1000.0,
          'maxMs': (_maxMicros[stage] ?? 0) / 1000.0,
          'items': _items[stage] ?? 0,
        },
    },
    'counters': Map<String, int>.from(counters),
  };
}
