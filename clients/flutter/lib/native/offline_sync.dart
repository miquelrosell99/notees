import 'dart:async';

import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/secure/encryption_provider.dart';
import '../data/local/app_database.dart';
import '../domain/services/offline_queue.dart';
import '../domain/services/pending_asset_service.dart';
import '../domain/services/sync_v2_service.dart';
import '../features/home/providers/sync_status_provider.dart';

/// Watches connectivity and app lifecycle and drains the offline queue when
/// the device comes back online or the app returns to the foreground.
///
/// Routine background sync failures never raise snackbars: they report into
/// [SyncStatusProvider] in quiet mode (Settings dot, sync tile, detail
/// sheet) while local data stays safe on the device, matching web's
/// badge-only background failure chrome.
class OfflineSync extends StatefulWidget {
  const OfflineSync({
    super.key,
    required this.dio,
    this.syncService,
    this.syncStatus,
    required this.child,
  });

  final Dio dio;
  final SyncV2Service? syncService;
  final SyncStatusProvider? syncStatus;
  final Widget child;

  @override
  State<OfflineSync> createState() => _OfflineSyncState();
}

class _OfflineSyncState extends State<OfflineSync> with WidgetsBindingObserver {
  StreamSubscription<List<ConnectivityResult>>? _sub;
  Timer? _reconnectTimer;
  Timer? _initialCheckTimer;
  bool _online = true;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    Connectivity()
        .checkConnectivity()
        .then((results) {
          if (!mounted) return;
          final online = _resultsOnline(results);
          _online = online;
          if (!online) {
            unawaited(_refreshPendingQuietly());
          }
        })
        .catchError((Object _) {});
    _sub = Connectivity().onConnectivityChanged.listen((results) {
      final online = _resultsOnline(results);
      final wasOnline = _online;
      _online = online;
      if (online == wasOnline) return;
      if (!online) {
        _reconnectTimer?.cancel();
        unawaited(_refreshPendingQuietly());
      } else {
        _scheduleReconnectFlush();
      }
    });
    _initialCheckTimer = Timer(const Duration(milliseconds: 800), () {
      if (mounted) unawaited(_flush());
    });
  }

  static bool _resultsOnline(List<ConnectivityResult> results) =>
      results.isNotEmpty && !results.contains(ConnectivityResult.none);

  void _scheduleReconnectFlush() {
    _reconnectTimer?.cancel();
    _reconnectTimer = Timer(const Duration(milliseconds: 1500), () {
      if (mounted) unawaited(_flush());
    });
  }

  @override
  void dispose() {
    _reconnectTimer?.cancel();
    _initialCheckTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    _sub?.cancel();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _scheduleReconnectFlush();
    }
  }

  Future<void> _refreshPendingQuietly() async {
    final sync = widget.syncService;
    final status = widget.syncStatus;
    if (sync == null ||
        status == null ||
        status.isDisposed ||
        sync.serverless) {
      return;
    }
    try {
      status.setPendingCount(await sync.pendingOutboxCount());
    } catch (_) {
      // Count refresh is best-effort awareness.
    }
  }

  Future<void> _flush() async {
    if (!_online || !AppDatabase.isSupported) return;

    final sync = widget.syncService;
    if (sync == null || sync.serverless) return;

    final encryption = context.read<EncryptionProvider>();
    if (encryption.isEnabled && !encryption.isUnlocked) {
      // Do not attempt to open the encrypted database while locked.
      return;
    }

    // Construct with the current syncService at call time: OfflineSync
    // mounts above MaterialApp before AuthProvider builds syncService on
    // frame one, so caching OfflineQueue in initState bound it to null.
    final queue = OfflineQueue(
      database: AppDatabase(),
      syncService: sync,
    );

    // SyncV2Service.pull() inside the coordinated cycle reports sync status
    // start/progress/completion. This drain never raises snackbars or its
    // own syncStarted calls that would reset counts mid-run.
    await sync.runCoordinatedCycle(() async {
      try {
        await queue.process();
      } catch (_) {
        // Queue item errors surface via outbox counts and queue screens.
      }
      try {
        await sync.flushDetailed();
      } catch (_) {}
      try {
        await PendingAssetService(
          database: AppDatabase(),
          dio: widget.dio,
          syncService: sync,
        ).drain();
      } catch (_) {}
      try {
        await sync.pull();
      } catch (_) {}
    });

    if (!mounted) return;
    final status = widget.syncStatus;
    if (status == null || status.isDisposed) return;
    try {
      status.setPendingCount(await sync.pendingOutboxCount());
      status.setRemoteMaterialization(
        health: await sync.projectionHealth(),
        remoteQuarantined: await sync.remoteQuarantinedCount(),
        remoteDeferred: await sync.remoteDeferredCount(),
      );
    } catch (_) {}
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
