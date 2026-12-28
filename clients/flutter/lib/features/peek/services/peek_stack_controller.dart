import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:notees/core/utils/node_display_name.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/services/store_change_bus.dart';
import '../models/peek_stack_state.dart';

class PeekCardModel {
  const PeekCardModel({required this.node, required this.title});

  final Node node;
  final String title;

  String get uuid => node.uuid;
  String? get icon => node.icon;
  bool get isClass => node.isClass;
}

class PeekStackController extends ChangeNotifier {
  PeekStackController({
    required this._prefs,
    required this._cacheProvider,
    required this._dateFormatProvider,
    Stream<void>? storeChanges,
    this._refreshDebounce = const Duration(milliseconds: 100),
  }) : _storeChangesOverride = storeChanges {
    _storeSub = (storeChanges ?? StoreChangeBus.instance.changes).listen(
      (_) => _scheduleRefresh(),
    );
  }

  static const String keyPrefix = 'notees.peek.v1.';

  final SharedPreferences _prefs;
  final NodeCacheRepository? Function() _cacheProvider;
  final String? Function() _dateFormatProvider;
  final Stream<void>? _storeChangesOverride;
  final Duration _refreshDebounce;

  late final StreamSubscription<void> _storeSub;
  Timer? _debounceTimer;
  Future<void> _writeChain = Future.value();

  PeekStackState _state = PeekStackState(
    nodeIds: const [],
    collapsedIds: const {},
    isOpen: false,
  );
  String? _workspaceId;
  List<PeekCardModel> _cards = const [];
  int _readGeneration = 0;
  int _mutationSeq = 0;
  int _railHostCount = 0;
  bool _disposed = false;

  Future<void> get pendingWrites => _writeChain;

  PeekStackState get state => _state;
  List<PeekCardModel> get cards => List.unmodifiable(_cards);
  int get cardCount => _cards.isEmpty ? _state.nodeIds.length : _cards.length;
  bool get hasCards => _state.nodeIds.isNotEmpty;
  String? get workspaceId => _workspaceId;
  bool get hasRailHost => _railHostCount > 0;

  String get _idsKey => '$keyPrefix${_workspaceId ?? ''}.ids';
  String get _openKey => '$keyPrefix${_workspaceId ?? ''}.open';

  void registerRailHost() {
    _railHostCount++;
  }

  void unregisterRailHost() {
    if (_railHostCount > 0) _railHostCount--;
  }

  void setWorkspace(String? workspaceId) {
    if (_workspaceId == workspaceId) return;
    _workspaceId = workspaceId;
    _readGeneration++;
    _debounceTimer?.cancel();
    _cards = const [];
    if (workspaceId == null) {
      _state = PeekStackState(
        nodeIds: const [],
        collapsedIds: const {},
        isOpen: false,
      );
      notifyListeners();
      return;
    }

    final legacyIdsKey = 'notees.open-nodes.v1.$workspaceId';
    final legacyExpandedKey = 'notees.open-nodes.v1.expanded.$workspaceId';
    if (_prefs.containsKey(legacyIdsKey)) {
      unawaited(_prefs.remove(legacyIdsKey));
    }
    if (_prefs.containsKey(legacyExpandedKey)) {
      unawaited(_prefs.remove(legacyExpandedKey));
    }

    final storedIds = _prefs.getStringList(_idsKey) ?? const <String>[];
    final deduped = <String>[];
    for (final id in storedIds) {
      if (id.isNotEmpty && !deduped.contains(id)) {
        deduped.add(id);
      }
    }
    final capped = deduped.length > _state.maxEntries
        ? deduped.sublist(0, _state.maxEntries)
        : deduped;
    final isOpen = (_prefs.getBool(_openKey) ?? false) && capped.isNotEmpty;
    _state = PeekStackState(
      nodeIds: capped,
      collapsedIds: const {},
      isOpen: isOpen,
      maxEntries: _state.maxEntries,
    );
    notifyListeners();
    unawaited(refreshNow());
  }

  Future<void> peek(String uuid) async {
    if (uuid.isEmpty || _workspaceId == null) return;
    final scope = _workspaceId;
    final mutationSeq = _mutationSeq;
    final cache = _cacheProvider();
    var target = uuid;
    if (cache != null) {
      try {
        target = await cache.resolveAlias(uuid);
      } catch (_) {
        target = uuid;
      }
    }
    if (_disposed || scope != _workspaceId || mutationSeq != _mutationSeq) {
      return;
    }
    _state = _state.peek(target);
    _schedulePersist();
    notifyListeners();
    await refreshNow();
  }

  void close(String uuid) => _apply(_state.close(uuid));

  void closeOthers(String uuid) => _apply(_state.closeOthers(uuid));

  void closeAll() => _apply(_state.closeAll());

  void toggleCollapsed(String uuid) => _apply(_state.toggleCollapsed(uuid));

  void collapseOthers(String uuid) => _apply(_state.collapseOthers(uuid));

  void collapseAll() => _apply(_state.collapseAll());

  void expandAll() => _apply(_state.expandAll());

  NodeCacheRepository? get cache => _cacheProvider();
  Stream<void>? get storeChangesForWidgets => _storeChangesOverride;

  void setPanelOpen(bool open) {
    _apply(_state.setPanelOpen(open));
  }

  void togglePanel() {
    if (_state.isOpen) {
      setPanelOpen(false);
    } else {
      setPanelOpen(true);
    }
  }

  void _apply(PeekStackState next) {
    if (_disposed) return;
    _mutationSeq++;
    _state = next;
    _schedulePersist();
    notifyListeners();
    _scheduleRefresh();
  }

  void _scheduleRefresh() {
    if (_disposed) return;
    _debounceTimer?.cancel();
    _debounceTimer = Timer(_refreshDebounce, () {
      unawaited(refreshNow());
    });
  }

  Future<void> refreshNow() async {
    if (_disposed) return;
    final scope = _workspaceId;
    final cache = _cacheProvider();
    final generation = ++_readGeneration;
    final requestedIds = List<String>.of(_state.nodeIds);

    if (scope == null || cache == null || requestedIds.isEmpty) {
      if (_cards.isNotEmpty) {
        _cards = const [];
        notifyListeners();
      }
      return;
    }

    final fetched = await cache.getByUuids(requestedIds);
    if (_disposed || generation != _readGeneration || scope != _workspaceId) {
      return;
    }

    final byUuid = {for (final node in fetched) node.uuid: node};
    final liveCards = <PeekCardModel>[];
    final confirmedDeadIds = <String>{};
    final dateFormat = _dateFormatProvider();
    for (final id in requestedIds) {
      final node = byUuid[id];
      if (node == null) continue;
      if (node.isDeleted || node.isArchived) {
        confirmedDeadIds.add(id);
        continue;
      }
      liveCards.add(
        PeekCardModel(
          node: node,
          title: resolveNodeDisplayName(node, dateFormat: dateFormat),
        ),
      );
    }

    if (confirmedDeadIds.isNotEmpty) {
      final nextIds = _state.nodeIds
          .where((id) => !confirmedDeadIds.contains(id))
          .toList(growable: false);
      if (nextIds.length != _state.nodeIds.length) {
        _state = _state.copyWith(
          nodeIds: nextIds,
          isOpen: nextIds.isEmpty ? false : _state.isOpen,
        );
        _schedulePersist();
      }
    }

    _cards = liveCards;
    notifyListeners();
  }

  void _schedulePersist() {
    final scope = _workspaceId;
    if (scope == null) return;
    final idsSnapshot = List<String>.of(_state.nodeIds);
    final openSnapshot = _state.isOpen;
    final idsKey = '$keyPrefix$scope.ids';
    final openKey = '$keyPrefix$scope.open';
    _writeChain = _writeChain
        .then((_) async {
          await _prefs.setStringList(idsKey, idsSnapshot);
          await _prefs.setBool(openKey, openSnapshot);
        })
        .catchError((Object _) {});
  }

  @override
  void dispose() {
    _disposed = true;
    _readGeneration++;
    _debounceTimer?.cancel();
    unawaited(_storeSub.cancel());
    super.dispose();
  }
}
