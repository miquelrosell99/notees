import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

OpenNodesProvider? maybeOpenNodes(BuildContext context) {
  try {
    return Provider.of<OpenNodesProvider>(context, listen: false);
  } on ProviderNotFoundException {
    return null;
  }
}

class OpenNodeEntry {
  const OpenNodeEntry({required this.uuid, required this.title, this.icon});

  final String uuid;
  final String title;
  final String? icon;

  OpenNodeEntry copyWith({String? title, String? icon}) => OpenNodeEntry(
    uuid: uuid,
    title: title ?? this.title,
    icon: icon ?? this.icon,
  );

  Map<String, dynamic> toJson() => {
    'uuid': uuid,
    'title': title,
    if (icon != null) 'icon': icon,
  };

  factory OpenNodeEntry.fromJson(Map<String, dynamic> json) => OpenNodeEntry(
    uuid: json['uuid'] as String,
    title: json['title'] as String,
    icon: json['icon'] as String?,
  );
}

class OpenNodesProvider extends ChangeNotifier {
  OpenNodesProvider(this._prefs);

  static const _keyPrefix = 'notees.open-nodes.v1.';
  static const _maxEntries = 20;

  final SharedPreferences _prefs;
  final List<OpenNodeEntry> _entries = [];
  String? _scope;
  String? _activeUuid;
  bool _expanded = true;

  List<OpenNodeEntry> get entries => List.unmodifiable(_entries);
  String? get activeUuid => _activeUuid;
  bool get expanded => _expanded;

  void setScope(String? workspaceId) {
    if (_scope == workspaceId) return;
    _scope = workspaceId;
    _activeUuid = null;
    _entries
      ..clear()
      ..addAll(_read(workspaceId));
    notifyListeners();
  }

  void recordOpen(
    OpenNodeEntry entry, {
    required String workspaceId,
    bool activate = true,
  }) {
    setScope(workspaceId);
    _entries.removeWhere((item) => item.uuid == entry.uuid);
    _entries.insert(0, entry);
    if (_entries.length > _maxEntries) {
      _entries.removeRange(_maxEntries, _entries.length);
    }
    if (activate) _activeUuid = entry.uuid;
    _commit();
  }

  void setActive(String uuid) {
    if (_activeUuid == uuid) return;
    _activeUuid = uuid;
    notifyListeners();
  }

  void clearActive() {
    if (_activeUuid == null) return;
    _activeUuid = null;
    notifyListeners();
  }

  void close(String uuid) {
    final removedActive = _activeUuid == uuid;
    _entries.removeWhere((item) => item.uuid == uuid);
    if (removedActive) _activeUuid = null;
    _commit();
  }

  void closeOthers(String uuid) {
    _entries.retainWhere((item) => item.uuid == uuid);
    _activeUuid = _entries.isEmpty ? null : uuid;
    _commit();
  }

  void closeAll() {
    _entries.clear();
    _activeUuid = null;
    _commit();
  }

  Future<void> pruneMissing(Future<Set<String>> Function() existingIds) async {
    final existing = await existingIds();
    final next = _entries
        .where((entry) => existing.contains(entry.uuid))
        .toList();
    if (next.length == _entries.length) return;
    _entries
      ..clear()
      ..addAll(next);
    if (_activeUuid != null && !existing.contains(_activeUuid)) {
      _activeUuid = null;
    }
    _commit();
  }

  void toggleExpanded() {
    _expanded = !_expanded;
    if (_scope != null) {
      _prefs.setBool('${_keyPrefix}expanded.$_scope', _expanded);
    }
    notifyListeners();
  }

  List<OpenNodeEntry> _read(String? workspaceId) {
    if (workspaceId == null) return const [];
    _expanded = _prefs.getBool('${_keyPrefix}expanded.$workspaceId') ?? true;
    final raw = _prefs.getString('$_keyPrefix$workspaceId');
    if (raw == null) return const [];
    try {
      return (jsonDecode(raw) as List<dynamic>)
          .whereType<Map<String, dynamic>>()
          .map(OpenNodeEntry.fromJson)
          .where((entry) => entry.uuid.isNotEmpty && entry.title.isNotEmpty)
          .toList();
    } catch (_) {
      return const [];
    }
  }

  void _commit() {
    final scope = _scope;
    if (scope != null) {
      _prefs.setString(
        '$_keyPrefix$scope',
        jsonEncode(_entries.map((entry) => entry.toJson()).toList()),
      );
    }
    notifyListeners();
  }
}
