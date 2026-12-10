// ServerReadinessProvider pins (the reindex-observability slice): the
// poll goes quiet once the server reports ready, transitions notify, and a
// watch cycle is idempotent while live — the transient rebuild window pays
// zero steady-state cost.

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/features/home/providers/server_readiness_provider.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('false then true: one transition each, polling stops once ready', () async {
    final provider = ServerReadinessProvider(interval: const Duration(milliseconds: 10));
    final answers = <bool?>[false, false, true];
    var probes = 0;
    final transitions = <bool?>[];

    provider.addListener(() => transitions.add(provider.ready));
    provider.watch(() async {
      probes += 1;
      return answers.isEmpty ? true : answers.removeAt(0);
    });

    // Poll 1: false → notify. Poll 2 (scheduled): false → no notify.
    // Poll 3 (scheduled): true → notify, cycle ends.
    await Future<void>.delayed(const Duration(milliseconds: 80));

    expect(probes, 3);
    expect(transitions, [false, true]);
    expect(provider.ready, isTrue);

    // A watch after ready is a no-op cycle (nothing scheduled).
    provider.watch(() async => false);
    await Future<void>.delayed(const Duration(milliseconds: 40));
    expect(probes, 3);

    provider.dispose();
  });

  test('an unavailable signal (null) leaves ready null and schedules nothing', () async {
    final provider = ServerReadinessProvider(interval: const Duration(milliseconds: 10));
    var probes = 0;
    provider.watch(() async {
      probes += 1;
      return null;
    });
    await Future<void>.delayed(const Duration(milliseconds: 40));
    expect(probes, 1);
    expect(provider.ready, isNull);
    provider.dispose();
  });
}
