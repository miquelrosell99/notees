import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/features/home/providers/sync_status_provider.dart';

void main() {
  group('SyncStatusProvider (background sync chrome)', () {
    test('starts up to date with no chrome', () {
      final status = SyncStatusProvider();
      addTearDown(status.dispose);

      expect(status.phase, SyncPhase.upToDate);
      expect(status.syncing, isFalse);
      expect(status.showProgressBar, isFalse);
      expect(status.headline, 'Up to date');
    });

    test('syncStarted moves to syncing; the bar is delay-gated (anti-flash)',
        () {
      fakeAsync((async) {
        final status = SyncStatusProvider(
          activityDelay: const Duration(milliseconds: 400),
        );
        addTearDown(status.dispose);

        status.syncStarted();
        expect(status.phase, SyncPhase.syncing);
        expect(status.syncing, isTrue);
        expect(status.showProgressBar, isFalse);

        async.elapse(const Duration(milliseconds: 399));
        expect(status.showProgressBar, isFalse);
        async.elapse(const Duration(milliseconds: 1));
        expect(status.showProgressBar, isTrue);
      });
    });

    test('syncProgress carries fraction, counts and a status line; ignored '
        'while idle', () {
      final status = SyncStatusProvider();
      addTearDown(status.dispose);

      status.syncProgress(fraction: 0.4, applied: 40, total: 100);
      expect(status.fraction, isNull);
      expect(status.appliedCount, 0);

      status.syncStarted();
      status.syncProgress(fraction: 0.4, applied: 40, total: 100);
      expect(status.fraction, 0.4);
      expect(status.appliedCount, 40);
      expect(status.totalCount, 100);
      expect(status.supportingLine, '40 of 100 changes');

      status.syncProgress(
        statusLine: 'Downloading snapshot… 45/163 MB',
      );
      expect(status.fraction, isNull);
      expect(status.statusLine, 'Downloading snapshot… 45/163 MB');
      expect(status.supportingLine, 'Downloading snapshot… 45/163 MB');
    });

    test('syncProgress clamps out-of-range and NaN fractions', () {
      final status = SyncStatusProvider();
      addTearDown(status.dispose);
      status.syncStarted();

      status.syncProgress(fraction: 1.4);
      expect(status.fraction, 1.0);
      status.syncStarted();
      status.syncProgress(fraction: -0.2);
      expect(status.fraction, 0.0);
      status.syncProgress(fraction: double.nan);
      expect(status.fraction, isNull);
    });

    test('fraction never regresses within a run and resets on the next run',
        () {
      final status = SyncStatusProvider();
      addTearDown(status.dispose);
      status.syncStarted();

      status.syncProgress(fraction: 0.6);
      expect(status.fraction, 0.6);
      // A phase transition or resync reporting a lower fraction must not
      // drag the bar backward.
      status.syncProgress(fraction: 0.05);
      expect(status.fraction, 0.6);
      status.syncProgress(fraction: 0.8);
      expect(status.fraction, 0.8);

      status.syncStarted();
      expect(status.fraction, isNull);
      status.syncProgress(fraction: 0.1);
      expect(status.fraction, 0.1);
    });

    test('syncCompleted derives upToDate vs waiting from the pending count',
        () {
      final status = SyncStatusProvider();
      addTearDown(status.dispose);
      status.syncStarted();

      status.syncCompleted(pendingCount: 3);
      expect(status.phase, SyncPhase.waiting);
      expect(status.syncing, isFalse);
      expect(status.showProgressBar, isFalse);
      expect(status.pendingCount, 3);
      expect(status.headline, '3 changes waiting to send');

      status.syncCompleted();
      expect(status.phase, SyncPhase.upToDate);
      expect(status.headline, 'Up to date');
    });

    test('syncFailed lands in attention with the raw error kept; dismissError '
        'returns to upToDate (or waiting)', () {
      final status = SyncStatusProvider();
      addTearDown(status.dispose);
      status.syncStarted();

      final error = StateError('boom');
      status.syncFailed(error);
      expect(status.phase, SyncPhase.attention);
      expect(status.syncing, isFalse);
      expect(status.showProgressBar, isFalse);
      expect(status.rawError, same(error));
      expect(status.headline, 'Sync needs attention');
      expect(status.supportingLine, 'Bad state: boom');

      status.dismissError();
      expect(status.phase, SyncPhase.upToDate);
      expect(status.rawError, isNull);

      // With queued changes, dismissing returns to waiting.
      status.syncCompleted(pendingCount: 2);
      status.syncStarted();
      status.syncFailed('nope');
      status.dismissError();
      expect(status.phase, SyncPhase.waiting);
    });

    test('a new syncStarted clears the error and re-arms the delay', () {
      fakeAsync((async) {
        final status = SyncStatusProvider(
          activityDelay: const Duration(milliseconds: 400),
        );
        addTearDown(status.dispose);
        status.syncStarted();
        async.elapse(const Duration(milliseconds: 500));
        status.syncFailed('boom');
        expect(status.rawError, isNotNull);

        status.syncStarted();
        expect(status.rawError, isNull);
        expect(status.phase, SyncPhase.syncing);
        expect(status.showProgressBar, isFalse);
        async.elapse(const Duration(milliseconds: 400));
        expect(status.showProgressBar, isTrue);
      });
    });

    test('a fast sync ends before the delay and never shows the bar', () {
      fakeAsync((async) {
        final status = SyncStatusProvider(
          activityDelay: const Duration(milliseconds: 400),
        );
        addTearDown(status.dispose);
        status.syncStarted();
        async.elapse(const Duration(milliseconds: 100));
        status.syncCompleted();
        async.elapse(const Duration(minutes: 1));
        expect(status.showProgressBar, isFalse);
      });
    });

    test('isDisposed guards post-teardown reports (an in-flight download '
        'must not crash a dead tree)', () {
      final status = SyncStatusProvider();
      expect(status.isDisposed, isFalse);
      status.dispose();
      expect(status.isDisposed, isTrue);
    });

    test('headline/supportingLine mirror the web hero states', () {
      final status = SyncStatusProvider();
      addTearDown(status.dispose);

      status.syncStarted();
      expect(status.headline, 'Syncing…');
      expect(status.supportingLine, 'Talking to the server…');

      status.syncCompleted(pendingCount: 1);
      expect(status.headline, '1 change waiting to send');
      expect(
        status.supportingLine,
        'They send automatically when you are back online',
      );

      expect(
        SyncStatusProvider().headline,
        'Up to date',
      );
    });
  
    test('the two-tier gate: past promoteDelay the bar promotes to the labeled pill', () {
      fakeAsync((async) {
        final status = SyncStatusProvider(
          activityDelay: const Duration(milliseconds: 400),
          promoteDelay: const Duration(seconds: 5),
        );
        addTearDown(status.dispose);
        status.syncStarted();
        async.elapse(const Duration(milliseconds: 500));
        expect(status.showProgressBar, isTrue);
        expect(status.showPromotedBar, isFalse);

        async.elapse(const Duration(seconds: 5));
        expect(status.showPromotedBar, isTrue);
        expect(status.barLabel, 'Syncing…');

        // Progress lines ride the pill, same string as the sheet.
        status.syncProgress(fraction: 0.5, applied: 42, total: 180);
        expect(status.barLabel, '42 of 180 changes');
        status.syncProgress(statusLine: 'Downloading snapshot… 45/163 MB');
        expect(status.barLabel, 'Downloading snapshot… 45/163 MB');

        // Completion demotes and clears.
        status.syncCompleted();
        expect(status.showProgressBar, isFalse);
        expect(status.showPromotedBar, isFalse);
        expect(status.barLabel, isNull);
      });
    });

    test('a fast sync never promotes — the pill is long-sync chrome only', () {
      fakeAsync((async) {
        final status = SyncStatusProvider(
          activityDelay: const Duration(milliseconds: 400),
          promoteDelay: const Duration(seconds: 5),
        );
        addTearDown(status.dispose);
        status.syncStarted();
        async.elapse(const Duration(seconds: 2));
        status.syncCompleted();
        async.elapse(const Duration(seconds: 10));
        expect(status.showPromotedBar, isFalse);
      });
    });

    test('a failure cancels the promotion before it lands', () {
      fakeAsync((async) {
        final status = SyncStatusProvider(
          activityDelay: const Duration(milliseconds: 400),
          promoteDelay: const Duration(seconds: 5),
        );
        addTearDown(status.dispose);
        status.syncStarted();
        async.elapse(const Duration(seconds: 2));
        status.syncFailed('network down');
        async.elapse(const Duration(seconds: 10));
        expect(status.showPromotedBar, isFalse);
        expect(status.hasError, isTrue);
      });
    });
  });
}
