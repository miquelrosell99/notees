import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:path_provider/path_provider.dart';

import '../../data/models/node.dart';
import '../../native/recording_foreground_service.dart';
import './recording_backend.dart';

/// The recorder state machine, app-level (provided above the navigator like
/// SyncStatusProvider): closing the recording sheet — or the editor — never
/// stops the take; only [stopAndSave] or [cancel] ends it, and the status
/// chrome (editor app bar, capture bubble) reopens the sheet from anywhere.
enum RecordingPhase { idle, recording, paused }

class RecordingBookmark {
  const RecordingBookmark({required this.seconds, this.label});

  final int seconds;
  final String? label;
}

class RecordingController extends ChangeNotifier {
  RecordingController({
    AudioRecorderBackend? backend,
    RecordingForegroundService? foreground,
    Duration? amplitudeInterval,
  })  : _backend = backend ?? DeviceAudioRecorderBackend(),
        // The foreground service rides a private field so tests can
        // substitute a no-op; production callers omit it.
        _foreground = foreground ?? RecordingForegroundService(),
        // The amplitude poll interval rides a private field so tests can
        // tighten it.
        _amplitudeInterval =
            amplitudeInterval ?? const Duration(milliseconds: 100);

  final AudioRecorderBackend _backend;
  final RecordingForegroundService _foreground;
  final Duration _amplitudeInterval;

  RecordingPhase _phase = RecordingPhase.idle;
  String? _nodeUuid;
  String? _filePath;
  Duration _elapsed = Duration.zero;
  Timer? _clock;
  Timer? _amplitudeClock;
  final List<double> _levels = [];
  File? _pendingSave;
  String? _nodeUuidAtStop;
  final List<RecordingBookmark> _bookmarks = [];
  final List<Node> _tags = [];

  /// The node the stashed take belongs to (captured at stop — [nodeUuid]
  /// itself clears with the take).
  String? get nodeUuidAtStop => _nodeUuidAtStop;

  RecordingPhase get phase => _phase;
  bool get isRecording => _phase == RecordingPhase.recording;
  bool get isPaused => _phase == RecordingPhase.paused;
  bool get isActive => _phase != RecordingPhase.idle;

  /// The node the take will be saved onto — set at [start].
  String? get nodeUuid => _nodeUuid;

  Duration get elapsed => _elapsed;

  /// The take's flag markers, in drop order — bookmark blocks under the
  /// asset node at save time.
  List<RecordingBookmark> get bookmarks => List.unmodifiable(_bookmarks);

  /// Tags selected for the current take — applied to the asset node after
  /// upload by the save coordinator.
  List<Node> get tags => List.unmodifiable(_tags);

  /// Recent normalized levels (0..1), newest last — the waveform painter
  /// consumes this; capped at 64 samples (~6 s at 100 ms).
  List<double> get levels => List.unmodifiable(_levels);

  /// Starts a new take for [nodeUuid]. Throws [RecordingPermissionException]
  /// when the mic is denied; throws [StateError] when a take is live.
  ///
  /// [pathOverride] bypasses the temp-dir path (tests) — production callers
  /// omit it.
  Future<void> start(String nodeUuid, {String? pathOverride}) async {
    if (isActive) throw StateError('A recording is already live');
    if (!await _backend.hasPermission()) {
      throw const RecordingPermissionException();
    }
    final path = pathOverride ?? await _defaultPath();
    await _backend.start(path: path);
    _filePath = path;
    _nodeUuid = nodeUuid;
    _elapsed = Duration.zero;
    _levels.clear();
    _bookmarks.clear();
    _tags.clear();
    _phase = RecordingPhase.recording;
    _armClocks();
    // Best-effort: keeps the take (and the process) alive in the
    // background on Android; never blocks the take on it.
    unawaited(
      _foreground.start(RecordingForegroundPhase.recording),
    );
    notifyListeners();
  }

  Future<void> pause() async {
    if (!isRecording) return;
    await _backend.pause();
    _phase = RecordingPhase.paused;
    _disarmClocks();
    unawaited(_foreground.updatePhase(RecordingForegroundPhase.paused));
    notifyListeners();
  }

  Future<void> resume() async {
    if (!isPaused) return;
    await _backend.resume();
    _phase = RecordingPhase.recording;
    _armClocks();
    unawaited(_foreground.updatePhase(RecordingForegroundPhase.recording));
    notifyListeners();
  }

  /// Drops a flag marker at the current elapsed time.
  void flag({String? label}) {
    if (!isActive) return;
    _bookmarks.add(RecordingBookmark(seconds: _elapsed.inSeconds, label: label));
    notifyListeners();
  }

  /// Stops the take and returns the file to save — null when the backend
  /// produced nothing. The controller goes idle; the CALLER owns the file
  /// from here (upload it, then delete the temp on failure).
  Future<File?> stopAndSave() async {
    if (!isActive) return null;
    final path = _filePath;
    await _teardown();
    if (path == null) return null;
    final file = File(path);
    return await file.exists() ? file : null;
  }

  /// Stop & save from anywhere: stops the take and stashes the file as
  /// [pendingSave]; the app-level save coordinator (above MaterialApp)
  /// watches for the stash, uploads it onto the take's node, and reports
  /// through the snackbar seam. The sheet/app-bar/bubble never upload.
  Future<void> requestSave() async {
    final file = await stopAndSave();
    if (file == null) return;
    _pendingSave = file;
    notifyListeners();
  }

  /// Adds [node] to the take's tags (deduplicated by uuid).
  void addTag(Node node) {
    if (_tags.any((t) => t.uuid == node.uuid)) return;
    _tags.add(node);
    notifyListeners();
  }

  void removeTag(String uuid) {
    final removed = _tags.length;
    _tags.removeWhere((t) => t.uuid == uuid);
    if (_tags.length != removed) notifyListeners();
  }

  /// The take's markers, handed to the save coordinator with the stash.
  List<RecordingBookmark> takeBookmarks() {
    final taken = List<RecordingBookmark>.from(_bookmarks);
    _bookmarks.clear();
    return taken;
  }

  /// The take's tags, handed to the save coordinator with the stash.
  List<Node> takeTags() {
    final taken = List<Node>.from(_tags);
    _tags.clear();
    return taken;
  }

  /// The stashed take awaiting upload (the coordinator consumes it).
  File? get pendingSave => _pendingSave;

  /// Clears the stash — the coordinator calls this after the upload lands
  /// or fails (deleting the temp file is the coordinator's job either way).
  void clearPendingSave() {
    _pendingSave = null;
    notifyListeners();
  }

  /// Discards the take and removes the temp file.
  Future<void> cancel() async {
    if (!isActive) return;
    final path = _filePath;
    _tags.clear();
    await _teardown();
    if (path != null) {
      final file = File(path);
      if (await file.exists()) await file.delete();
    }
  }

  Future<String> _defaultPath() async {
    final dir = await getTemporaryDirectory();
    return '${dir.path}/notees-recording-${DateTime.now().millisecondsSinceEpoch}.m4a';
  }

  Future<void> _teardown() async {
    await _backend.stop();
    _disarmClocks();
    _phase = RecordingPhase.idle;
    _filePath = null;
    _nodeUuidAtStop = _nodeUuid;
    _nodeUuid = null;
    unawaited(_foreground.stop());
    notifyListeners();
  }

  void _armClocks() {
    _clock = Timer.periodic(const Duration(seconds: 1), (_) {
      _elapsed += const Duration(seconds: 1);
      notifyListeners();
    });
    _amplitudeClock = Timer.periodic(_amplitudeInterval, (_) async {
      try {
        final level = await _backend.amplitude();
        _levels.add(level);
        if (_levels.length > 64) _levels.removeAt(0);
        notifyListeners();
      } catch (_) {
        // Amplitude is feedback, not recording — a read failure never
        // takes the take down.
      }
    });
  }

  /// Test hook: freeze the live clocks so widget tests can pumpAndSettle
  /// without the amplitude ticker scheduling frames forever.
  @visibleForTesting
  void disarmClocksForTest() => _disarmClocks();

  void _disarmClocks() {
    _clock?.cancel();
    _clock = null;
    _amplitudeClock?.cancel();
    _amplitudeClock = null;
  }

  @override
  void dispose() {
    _disarmClocks();
    _backend.dispose();
    super.dispose();
  }
}

class RecordingPermissionException implements Exception {
  const RecordingPermissionException();

  @override
  String toString() => 'Microphone permission denied';
}
