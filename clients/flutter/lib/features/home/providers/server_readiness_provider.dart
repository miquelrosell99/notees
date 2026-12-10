import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:provider/provider.dart';

/// Server projection readiness (the reindex-observability slice — the mobile
/// counterpart of the web client's readiness context): while the server's
/// derived projection rebuilds, content reads may answer INCOMPLETE results.
/// [ready] is null until the first probe answers (or forever on an old
/// server without the signal / while offline); false starts a light poll
/// (every [interval]) that goes quiet the moment the server reports ready —
/// the transient window pays zero steady-state cost.
class ServerReadinessProvider extends ChangeNotifier {
  ServerReadinessProvider({this.interval = const Duration(seconds: 30)});

  final Duration interval;

  bool? _ready;
  bool? get ready => _ready;

  Timer? _timer;
  bool _watching = false;

  /// Start watching via [probe] (returns the server's projectionReady, or
  /// null when the signal is unavailable). Idempotent while a watch cycle is
  /// live; a cycle ends when the server reports ready (a later watch restarts
  /// it if the server goes unready again).
  void watch(Future<bool?> Function() probe) {
    if (_watching) return;
    _watching = true;
    Future<void> poll() async {
      final result = await probe();
      if (result != null && result != _ready) {
        _ready = result;
        notifyListeners();
      }
      _timer?.cancel();
      _timer = null;
      if (_ready == false) {
        _timer = Timer(interval, () => poll());
      } else {
        _watching = false;
      }
    }

    poll();
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }
}

extension ServerReadinessContext on BuildContext {
  /// The readiness provider when registered, null otherwise — the chrome is
  /// advisory, so a minimally-pumped surface (tests, embedders) must not
  /// crash on its absence. The production shell registers it in app.dart.
  ServerReadinessProvider? get serverReadinessOrNull {
    try {
      return read<ServerReadinessProvider>();
    } on ProviderNotFoundException {
      return null;
    }
  }
}
