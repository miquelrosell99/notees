import 'dart:async';

import 'package:flutter/foundation.dart';

import '../../../core/utils/sync_error_message.dart';
import '../../../domain/services/disposition_policy.dart';

/// The derived sync display state, the mobile counterpart of the web
/// client's sync-panel states (the SyncStatusHero family):
/// [upToDate], [syncing] (with live counts / download progress),
/// [waiting] (changes queued locally, e.g. offline), [attention] (the last
/// sync failed — the failure is actionable, never a lock), [degraded]
/// (remote materialization health is not `fresh` — never labeled clean).
enum SyncPhase { upToDate, syncing, waiting, attention, degraded }

/// Drives the non-interrupting sync chrome: the top-of-app progress bar, the
/// slim error banner, and the sync detail sheet (see `sync_status.dart`).
///
/// The app shell stays fully interactive while sync runs — the provider
/// carries NO blocking surface. The progress bar is delay-gated
/// ([activityDelay]) so a fast pull never flashes chrome. The raw error is
/// kept for logs/debugging; widgets render [humanizeSyncError]'s sentence.
class SyncStatusProvider extends ChangeNotifier {
  SyncStatusProvider({
    this.activityDelay = const Duration(milliseconds: 400),
    this.promoteDelay = const Duration(seconds: 5),
    this.progressNotifyInterval = const Duration(milliseconds: 120),
    this.announcementInterval = const Duration(seconds: 2),
  });

  /// How long a sync must run before the progress bar appears — the
  /// anti-flash gate.
  final Duration activityDelay;

  /// How long a sync must run before the bar PROMOTES into the labeled
  /// status pill (the two-tier chrome): routine syncs stay a 3dp bar; long
  /// syncs — a big catch-up, the snapshot restore — earn the explanation
  /// ("Downloading snapshot… 45/163 MB") because a user watching an
  /// anonymous bar creep for minutes reasonably wonders what it is.
  final Duration promoteDelay;

  /// Minimum gap between visual progress notifications. State fields
  /// update synchronously; only the widget rebuild fan-out is coalesced.
  final Duration progressNotifyInterval;

  /// Minimum gap between live-region announcement label changes so screen
  /// readers are not re-announced on every received download chunk.
  final Duration announcementInterval;

  SyncPhase _phase = SyncPhase.upToDate;
  bool _syncInFlight = false;
  bool _barVisible = false;
  Timer? _activityTimer;
  bool _promoted = false;
  Timer? _promoteTimer;

  double? _fraction;
  int _applied = 0;
  int _total = 0;
  int _pendingCount = 0;
  ProjectionHealth _projectionHealth = ProjectionHealth.fresh;
  int _remoteQuarantined = 0;
  int _remoteDeferred = 0;
  String? _statusLine;
  Object? _rawError;
  bool _showErrorBanner = false;
  Timer? _progressNotifyTimer;
  DateTime? _lastProgressNotifyAt;
  DateTime? _lastAnnouncementAt;
  String? _announcementLabel;

  /// Live-region label for screen readers, refreshed at most once per
  /// [announcementInterval] (and reset on completion/start).
  String get announcementLabel => _announcementLabel ?? barLabel ?? 'Syncing';

  SyncPhase get phase => _phase;

  /// Whether a sync the app kicked is currently running.
  bool get syncing => _syncInFlight;

  /// The delay-gated progress-bar visibility.
  bool get showProgressBar => _barVisible;

  /// The long-sync promotion: the bar has been up past [promoteDelay] and
  /// renders as the labeled status pill.
  bool get showPromotedBar => _barVisible && _promoted;

  /// The pill's one-liner — the same humanized line the detail sheet shows:
  /// the snapshot download progress when live, else the applied/total
  /// counts, else the plain phase word.
  String? get barLabel {
    if (!_barVisible) return null;
    final line = _statusLine;
    if (line != null) return line;
    if (_total > 0) return '$_applied of $_total changes';
    return 'Syncing…';
  }

  /// 0–1 when known (catch-up pages or snapshot-download bytes), null for an
  /// indeterminate bar.
  double? get fraction => _fraction;

  /// Rounded 0–100 percentage when a determinate fraction is known.
  int? get progressPercent => _fraction == null ? null : (_fraction! * 100).round();

  int get appliedCount => _applied;
  int get totalCount => _total;

  /// Outbox envelopes waiting to be pushed.
  int get pendingCount => _pendingCount;

  /// Remote materialization health of the local projection (separate from
  /// the local outbox queue).
  ProjectionHealth get projectionHealth => _projectionHealth;

  /// Remote terminal dispositions (`quarantined_envelope`) — never folded
  /// into [pendingCount] or outbox quarantine.
  int get remoteQuarantinedCount => _remoteQuarantined;

  /// Parked unresolved remote dependencies (`pending_dependency`).
  int get remoteDeferredCount => _remoteDeferred;

  SyncPhase _idlePhase() {
    if (_projectionHealth != ProjectionHealth.fresh) return SyncPhase.degraded;
    return _pendingCount > 0 ? SyncPhase.waiting : SyncPhase.upToDate;
  }

  /// Refreshes remote materialization health + separate remote counts from
  /// the sync service without touching outbox counts.
  void setRemoteMaterialization({
    required ProjectionHealth health,
    int remoteQuarantined = 0,
    int remoteDeferred = 0,
  }) {
    final changed =
        health != _projectionHealth ||
        remoteQuarantined != _remoteQuarantined ||
        remoteDeferred != _remoteDeferred;
    _projectionHealth = health;
    _remoteQuarantined = remoteQuarantined;
    _remoteDeferred = remoteDeferred;
    if (!changed) return;
    if (!_syncInFlight && _rawError == null) {
      _phase = _idlePhase();
    }
    notifyListeners();
  }

  /// Refreshes the queued-changes count from the app layer (pull/flush
  /// completion, store-change watch). Derives the idle phase: waiting when
  /// changes are queued, upToDate otherwise.
  void setPendingCount(int count) {
    if (count == _pendingCount) return;
    _pendingCount = count;
    if (!_syncInFlight && _rawError == null) {
      _phase = _idlePhase();
    }
    notifyListeners();
  }

  /// A phase-specific detail line, e.g. the snapshot download progress.
  String? get statusLine => _statusLine;

  /// The last failure, raw (logs/debug). Widgets render the humanized form.
  Object? get rawError => _rawError;

  bool get hasError => _rawError != null;

  /// Whether the top retry banner should appear. Background cycles set the
  /// attention state without raising a top banner (Settings dot + sheet
  /// carry them, matching web's badge-only sync failures).
  bool get showErrorBanner => _showErrorBanner && _rawError != null;

  /// The web SyncStatusHero headline, one per derived state.
  String get headline {
    if (_rawError != null) return 'Sync needs attention';
    if (_syncInFlight) return 'Syncing…';
    switch (_projectionHealth) {
      case ProjectionHealth.quarantined:
        return 'Some remote changes could not be applied';
      case ProjectionHealth.behind:
      case ProjectionHealth.restoring:
        return 'Updating local copy…';
      case ProjectionHealth.unavailable:
        return 'Local copy unavailable';
      case ProjectionHealth.fresh:
        break;
    }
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
    switch (_projectionHealth) {
      case ProjectionHealth.quarantined:
        return '$_remoteQuarantined remote operation(s) set aside; other items on this device still work';
      case ProjectionHealth.behind:
      case ProjectionHealth.restoring:
        return _remoteDeferred > 0
            ? 'Waiting on $_remoteDeferred earlier change(s)'
            : 'Local copy is still catching up to the server';
      case ProjectionHealth.unavailable:
        return 'Local storage could not be read right now';
      case ProjectionHealth.fresh:
        break;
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
    _showErrorBanner = false;
    _syncInFlight = true;
    _fraction = null;
    _applied = 0;
    _total = 0;
    _statusLine = null;
    _phase = SyncPhase.syncing;
    _promoted = false;
    _progressNotifyTimer?.cancel();
    _progressNotifyTimer = null;
    _lastProgressNotifyAt = null;
    _lastAnnouncementAt = null;
    _announcementLabel = null;
    _activityTimer?.cancel();
    _activityTimer = Timer(activityDelay, () {
      _barVisible = true;
      notifyListeners();
    });
    _promoteTimer?.cancel();
    _promoteTimer = Timer(promoteDelay, () {
      if (!_syncInFlight) return;
      _promoted = true;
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
    final next = fraction == null || fraction.isNaN
        ? null
        : fraction.clamp(0.0, 1.0);
    // High-water mark per run: a multi-phase sync (snapshot download →
    // catch-up) never jumps backward or restarts from 0 after hitting 100%.
    // An explicit null still switches the bar back to indeterminate.
    if (next == null) {
      _fraction = null;
    } else if (_fraction == null || next >= _fraction!) {
      _fraction = next;
    }
    _applied = applied;
    _total = total;
    _statusLine = statusLine;
    final now = DateTime.now();
    final lastAnn = _lastAnnouncementAt;
    if (lastAnn == null || now.difference(lastAnn) >= announcementInterval) {
      _lastAnnouncementAt = now;
      _announcementLabel = barLabel ?? 'Syncing';
    }
    final lastNotify = _lastProgressNotifyAt;
    if (lastNotify == null ||
        now.difference(lastNotify) >= progressNotifyInterval ||
        progressNotifyInterval <= Duration.zero) {
      _progressNotifyTimer?.cancel();
      _progressNotifyTimer = null;
      _lastProgressNotifyAt = now;
      notifyListeners();
    } else {
      _progressNotifyTimer ??= Timer(progressNotifyInterval, () {
        _progressNotifyTimer = null;
        if (_disposed || !_syncInFlight) return;
        _lastProgressNotifyAt = DateTime.now();
        notifyListeners();
      });
    }
  }

  void _cancelProgressTimer() {
    _progressNotifyTimer?.cancel();
    _progressNotifyTimer = null;
  }

  /// The kicked sync finished. [pendingCount] refreshes the queued-changes
  /// state from the outbox.
  void syncCompleted({
    int pendingCount = 0,
    ProjectionHealth? projectionHealth,
    int? remoteQuarantined,
    int? remoteDeferred,
  }) {
    _cancelProgressTimer();
    _pendingCount = pendingCount;
    if (projectionHealth != null) _projectionHealth = projectionHealth;
    if (remoteQuarantined != null) _remoteQuarantined = remoteQuarantined;
    if (remoteDeferred != null) _remoteDeferred = remoteDeferred;
    _syncInFlight = false;
    _barVisible = false;
    _promoted = false;
    _promoteTimer?.cancel();
    _promoteTimer = null;
    _fraction = null;
    _statusLine = null;
    _rawError = null;
    _showErrorBanner = false;
    _phase = _idlePhase();
    _activityTimer?.cancel();
    _activityTimer = null;
    notifyListeners();
  }

  /// The kicked sync failed: the slim attention banner (with retry) —
  /// never a blocking surface. The error stays until the user dismisses it
  /// or a new sync starts.
  void syncFailed(Object error, {bool background = false}) {
    _cancelProgressTimer();
    _rawError = error;
    _showErrorBanner = !background;
    _syncInFlight = false;
    _barVisible = false;
    _promoted = false;
    _promoteTimer?.cancel();
    _promoteTimer = null;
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
    _showErrorBanner = false;
    _phase = _idlePhase();
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _cancelProgressTimer();
    _activityTimer?.cancel();
    _promoteTimer?.cancel();
    super.dispose();
  }
}
