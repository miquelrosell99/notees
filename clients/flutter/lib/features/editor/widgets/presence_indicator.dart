import 'dart:async';

import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../data/repositories/relay_ws_client.dart';
import '../../../domain/services/sync_v2_service.dart';

class PresenceController extends ChangeNotifier {
  PresenceController(
    this._sync, {
    this._debounce = const Duration(milliseconds: 150),
    this._peerTimeout = const Duration(seconds: 30),
    Duration expiryInterval = const Duration(seconds: 10),
    DateTime Function()? now,
  }) : _now = now ?? DateTime.now {
    _subscription = _sync.presence.listen(_onPresence);
    _expiryTimer = Timer.periodic(expiryInterval, (_) => _expirePeers());
  }

  final SyncV2Service _sync;
  final Duration _debounce;
  final Duration _peerTimeout;
  final DateTime Function() _now;
  late final StreamSubscription<RemotePresence> _subscription;
  Timer? _sendTimer;
  Timer? _expiryTimer;
  final _peers = <String, RemotePresence>{};
  String? _nodeId;
  int? _anchor;
  int? _head;
  bool _typing = false;
  bool _disposed = false;

  List<RemotePresence> get peers => [
    for (final peer in _peers.values)
      if (!_isStale(peer)) peer,
  ];

  List<RemotePresence> peersFor(String nodeId) => [
    for (final peer in peers)
      if (peer.nodeId == nodeId) peer,
  ];

  void setCaret(String? nodeId, int? anchor, int? head, {bool typing = false}) {
    if (_disposed) return;
    _nodeId = nodeId;
    _anchor = anchor;
    _head = head;
    _typing = typing;
    _sendTimer?.cancel();
    if (nodeId == null) {
      _send();
      return;
    }
    _sendTimer = Timer(_debounce, _send);
    notifyListeners();
  }

  void _send() {
    if (_disposed) return;
    _sync.sendPresence(
      nodeId: _nodeId,
      anchor: _anchor,
      head: _head,
      typing: _typing,
    );
  }

  String _key(RemotePresence presence) =>
      '${presence.actorId}:${presence.deviceId}';

  bool _isStale(RemotePresence presence) =>
      _now().millisecondsSinceEpoch - presence.at > _peerTimeout.inMilliseconds;

  void _onPresence(RemotePresence presence) {
    if (presence.actorId == _sync.actorId &&
        presence.deviceId == _sync.clientId) {
      return;
    }
    final key = _key(presence);
    if (presence.left || presence.nodeId == null) {
      _peers.remove(key);
    } else {
      _peers[key] = presence;
    }
    notifyListeners();
  }

  void _expirePeers() {
    final before = _peers.length;
    _peers.removeWhere((_, peer) => _isStale(peer));
    if (_peers.length != before) notifyListeners();
  }

  @override
  void dispose() {
    if (_disposed) return;
    _sync.sendPresence(nodeId: null);
    _disposed = true;
    _sendTimer?.cancel();
    _expiryTimer?.cancel();
    unawaited(_subscription.cancel());
    super.dispose();
  }
}

class PresenceIndicator extends StatelessWidget {
  const PresenceIndicator({super.key, required this.controller, this.nodeId});

  final PresenceController controller;

  /// Null renders the compact app-bar summary; a node id renders inline chips.
  final String? nodeId;

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: controller,
      builder: (context, _) {
        final activeNodeId = nodeId;
        final peers = activeNodeId == null
            ? controller.peers
            : controller.peersFor(activeNodeId);
        if (peers.isEmpty) return const SizedBox.shrink();
        final names = [for (final peer in peers) _displayName(peer)];
        if (activeNodeId == null) {
          return Tooltip(
            message: '${names.join(', ')} editing',
            child: Semantics(
              label:
                  '${peers.length} ${peers.length == 1 ? 'collaborator' : 'collaborators'} editing: ${names.join(', ')}',
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 4),
                child: Center(
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(
                        MdiIcons.accountMultiple,
                        size: 18,
                        color: Theme.of(context).colorScheme.primary,
                      ),
                      const SizedBox(width: 2),
                      Text(
                        '${peers.length}',
                        key: const ValueKey('presence-count'),
                        style: Theme.of(context).textTheme.labelMedium
                            ?.copyWith(
                              color: Theme.of(context).colorScheme.primary,
                            ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          );
        }
        return Semantics(
          container: true,
          label: 'Peers editing this block: ${names.join(', ')}',
          child: Wrap(
            spacing: 4,
            runSpacing: 4,
            children: [
              for (final peer in peers)
                Tooltip(
                  message: _peerTooltip(peer),
                  child: Container(
                    key: ValueKey(
                      'block-presence-${peer.actorId}-${peer.deviceId}',
                    ),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 2,
                    ),
                    decoration: BoxDecoration(
                      color: Theme.of(context).colorScheme.primaryContainer,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(
                      _displayName(peer),
                      style: Theme.of(context).textTheme.labelSmall?.copyWith(
                        color: Theme.of(context).colorScheme.onPrimaryContainer,
                        fontWeight: peer.typing ? FontWeight.w600 : null,
                      ),
                    ),
                  ),
                ),
            ],
          ),
        );
      },
    );
  }

  static String _displayName(RemotePresence peer) =>
      peer.displayName?.isNotEmpty == true ? peer.displayName! : 'Peer';

  static String _peerTooltip(RemotePresence peer) {
    final anchor = peer.anchor;
    final head = peer.head;
    final selection = anchor != null && head != null && anchor != head
        ? ' · selection $anchor–$head'
        : '';
    return '${_displayName(peer)}${peer.typing ? ' typing' : ' editing'}$selection';
  }
}
