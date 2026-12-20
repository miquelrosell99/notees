import 'package:flutter/foundation.dart';

class UndoOpSpec {
  const UndoOpSpec({
    required this.opType,
    required this.payload,
    required this.affectedNodeIds,
  });

  final String opType;
  final Map<String, dynamic> payload;
  final List<String> affectedNodeIds;
}

class UndoEntry {
  const UndoEntry({
    required this.verb,
    required this.at,
    required this.undo,
    required this.redo,
    required this.affectedNodeIds,
    this.coalesceKey,
  });

  final String verb;
  final DateTime at;
  final List<UndoOpSpec> undo;
  final List<UndoOpSpec> redo;
  final List<String> affectedNodeIds;
  final String? coalesceKey;
}

typedef UndoApply = Future<void> Function(List<UndoOpSpec> specs);

class UndoJournal extends ChangeNotifier {
  UndoJournal({required this._apply});

  static const capacity = 200;
  static const coalesceWindow = Duration(milliseconds: 1200);

  final UndoApply _apply;
  final List<UndoEntry> _undo = [];
  final List<UndoEntry> _redo = [];

  bool get canUndo => _undo.isNotEmpty;
  bool get canRedo => _redo.isNotEmpty;
  String? get undoLabel => canUndo ? 'Undo ${_undo.last.verb}' : null;
  String? get redoLabel => canRedo ? 'Redo ${_redo.last.verb}' : null;
  List<UndoEntry> get history => List.unmodifiable(_undo);

  void record(UndoEntry entry) {
    _redo.clear();
    final previous = _undo.isEmpty ? null : _undo.last;
    if (previous != null &&
        entry.coalesceKey != null &&
        previous.coalesceKey == entry.coalesceKey &&
        entry.at.difference(previous.at) <= coalesceWindow) {
      _undo[_undo.length - 1] = UndoEntry(
        verb: entry.verb,
        at: entry.at,
        undo: previous.undo,
        redo: entry.redo,
        affectedNodeIds: entry.affectedNodeIds,
        coalesceKey: entry.coalesceKey,
      );
    } else {
      _undo.add(entry);
      if (_undo.length > capacity) _undo.removeAt(0);
    }
    notifyListeners();
  }

  Future<bool> undo() async {
    if (!canUndo) return false;
    final entry = _undo.removeLast();
    try {
      await _apply(entry.undo);
      _redo.add(entry);
      notifyListeners();
      return true;
    } catch (_) {
      _undo.add(entry);
      notifyListeners();
      rethrow;
    }
  }

  Future<bool> redo() async {
    if (!canRedo) return false;
    final entry = _redo.removeLast();
    try {
      await _apply(entry.redo);
      _undo.add(entry);
      notifyListeners();
      return true;
    } catch (_) {
      _redo.add(entry);
      notifyListeners();
      rethrow;
    }
  }

  void clear() {
    _undo.clear();
    _redo.clear();
    notifyListeners();
  }
}
