import 'dart:async';

import 'package:flutter/foundation.dart';

import '../../../core/utils/sync_error_message.dart';

/// The derived sync display state, the mobile counterpart of the web
/// client's sync-panel states (the SyncStatusHero family):
/// [upToDate], [syncing] (with live counts / download progress),
/// [waiting] (changes queued locally, e.g. offline), [attention] (the last
/// sync failed — the failure is actionable, never a lock).
enum SyncPhase { upToDate, syncing, waiting, attention }

/// Drives the non-interrupting sync chrome: the top-of-app progress bar, the
/// slim error banner, and the sync detail sheet (see `sync_status.dart`).
///
/// The app shell stays fully interactive while sync runs — the provider
/// carries NO blocking surface. The progress bar is delay-gated
/// ([activityDelay]) so a fast pull never flashes chrome. The raw error is
/// kept for logs/debugging; widgets render [humanizeSyncError]'s sentence.
class SyncStatusProvider extends ChangeNotifier {
  SyncStatusProvider({this.activityDelay = const Duration(milliseconds: 400)});

  /// How long a sync must run before the progress bar appears — the
  /// anti-flash gate.
  final Duration activityDelay;

  SyncPhase _phase = SyncPhase.upToDate;
  bool _syncInFlight = false;
  bool _barVisible = false;
  Timer? _activityTimer;

  double? _fraction;
  int _applied = 0;
  int _total = 0;
  int _pendingCount = 0;
  String? _statusLine;
  Object? _rawError;

  SyncPhase get phase => _phase;

  /// Whether a sync the app kicked is currently running.
  bool get syncing => _syncInFlight;

  /// The delay-gated progress-bar visibility.
  bool get showProgressBar => _barVisible;

  /// 0–1 when known (catch-up pages or snapshot-download bytes), null for an
  /// indeterminate bar.
  double? get fraction => _fraction;

  int get appliedCount => _applied;
  int get totalCount => _total;

  /// Outbox envelopes waiting to be pushed.
  int get pendingCount => _pendingCount;

  /// Refreshes the queued-changes count from the app layer (pull/flush
  /// completion, store-change watch). Derives the idle phase: waiting when
  /// changes are queued, upToDate otherwise.
  void setPendingCount(int count) {
    if (count == _pendingCount) return;
    _pendingCount = count;
    if (!_syncInFlight && _rawError == null) {
      _phase =
          count > 0 ? SyncPhase.waiting : SyncPhase.upToDate;
    }
    notifyListeners();
  }

  /// A phase-specific detail line, e.g. the snapshot download progress.
  String? get statusLine => _statusLine;

  /// The last failure, raw (logs/debug). Widgets render the humanized form.
  Object? get rawError => _rawError;

  bool get hasError => _rawError != null;

  /// The web SyncStatusHero headline, one per derived state.
  String get headline {
    if (_rawError != null) return 'Sync needs attention';
    if (_syncInFlight) return 'Syncing…';
    if (_pendingCount > 0) {
      return '$_pendingCount change${_pendingCount == 1 ? '' : 's'} '
          'waiting to send';
    }
    return 'Up to date';
  }

  /// The web SyncStatusHero supporting line.
  String get supportingLine {
    final error = _rawError;
    if (error != null) return humanizeSyncError(error);
    if (_syncInFlight) {
      final line = _statusLine;
      if (line != null) return line;
      if (_total > 0) return '$_applied of $_total changes';
      return 'Talking to the server…';
    }
    if (_pendingCount > 0) {
      return 'They send automatically when you are back online';
    }
    return 'Everything is backed up on the server';
  }

  bool _disposed = false;

  /// Set by [dispose]; the app-layer progress callbacks (wired by
  /// AuthProvider into the sync service) guard on this so a teardown or a
  /// service that outlives the widget tree can never throw.
  bool get isDisposed => _disposed;

  /// A sync kicked by the app (workspace-entry pull, retry, …) started:
  /// clears any previous error, arms the delay-gated bar.
  void syncStarted() {
    _rawError = null;
    _syncInFlight = true;
    _fraction = null;
    _applied = 0;
    _total = 0;
    _statusLine = null;
    _phase = SyncPhase.syncing;
    _activityTimer?.cancel();
    _activityTimer = Timer(activityDelay, () {
      _barVisible = true;
      notifyListeners();
    });
    notifyListeners();
  }

  /// Forwards progress. [fraction] drives a determinate bar when known;
  /// [statusLine] overrides the supporting line (snapshot download).
  void syncProgress({
    double? fraction,
    int applied = 0,
    int total = 0,
    String? statusLine,
  }) {
    if (!_syncInFlight) return;
    _fraction = fraction;
    _applied = applied;
    _total = total;
    _statusLine = statusLine;
    notifyListeners();
  }

  /// The kicked sync finished. [pendingCount] refreshes the queued-changes
  /// state from the outbox.
  void syncCompleted({int pendingCount = 0}) {
    _pendingCount = pendingCount;
    _syncInFlight = false;
    _barVisible = false;
    _fraction = null;
    _statusLine = null;
    _rawError = null;
    _phase =
        pendingCount > 0 ? SyncPhase.waiting : SyncPhase.upToDate;
    _activityTimer?.cancel();
    _activityTimer = null;
    notifyListeners();
  }

  /// The kicked sync failed: the slim attention banner (with retry) —
  /// never a blocking surface. The error stays until the user dismisses it
  /// or a new sync starts.
  void syncFailed(Object error) {
    _rawError = error;
    _syncInFlight = false;
    _barVisible = false;
    _fraction = null;
    _statusLine = null;
    _phase = SyncPhase.attention;
    _activityTimer?.cancel();
    _activityTimer = null;
    notifyListeners();
  }

  /// The banner's dismiss action.
  void dismissError() {
    if (_rawError == null) return;
    _rawError = null;
    _phase =
        _pendingCount > 0 ? SyncPhase.waiting : SyncPhase.upToDate;
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _activityTimer?.cancel();
    super.dispose();
  }
}
