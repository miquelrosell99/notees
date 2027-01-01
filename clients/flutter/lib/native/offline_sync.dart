import 'dart:async';

import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/secure/encryption_provider.dart';
import '../data/local/app_database.dart';
import '../domain/services/disposition_policy.dart';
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
  late final OfflineQueue _queue;
  StreamSubscription<List<ConnectivityResult>>? _sub;
  Timer? _reconnectTimer;
  Timer? _initialCheckTimer;
  bool _online = true;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _queue = OfflineQueue(
      database: AppDatabase(),
      syncService: widget.syncService,
    );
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

    final status = widget.syncStatus;
    final reportStatus = status != null && !status.isDisposed;
    if (reportStatus) status.syncStarted();

    final errors = <Object>[];
    try {
      await sync.runCoordinatedCycle(() async {
        try {
          errors.addAll(await _queue.process());
        } catch (e) {
          errors.add(e);
        }
        try {
          errors.addAll((await sync.flushDetailed()).errors);
        } catch (e) {
          errors.add(e);
        }
        try {
          errors.addAll(
            await PendingAssetService(
              database: AppDatabase(),
              dio: widget.dio,
              syncService: sync,
            ).drain(),
          );
        } catch (e) {
          errors.add(e);
        }
        try {
          await sync.pull();
        } catch (e) {
          errors.add(e);
        }
      });
    } catch (e) {
      errors.add(e);
    }

    if (!mounted) return;
    int? pending;
    ProjectionHealth? health;
    int? remoteQ;
    int? remoteD;
    try {
      pending = await sync.pendingOutboxCount();
      health = await sync.projectionHealth();
      remoteQ = await sync.remoteQuarantinedCount();
      remoteD = await sync.remoteDeferredCount();
    } catch (_) {
      // Keep prior counts if a read fails during teardown or lock.
    }
    if (!mounted || status == null || status.isDisposed) return;

    if (errors.isEmpty) {
      status.syncCompleted(
        pendingCount: pending ?? 0,
        projectionHealth: health,
        remoteQuarantined: remoteQ,
        remoteDeferred: remoteD,
      );
    } else {
      status.syncFailed(errors.first, background: true);
      if (pending != null) status.setPendingCount(pending);
    }
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
