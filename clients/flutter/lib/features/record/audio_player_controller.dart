import 'dart:async';

import 'package:flutter/foundation.dart';

import './audio_playback_backend.dart';

/// The audio playback state machine: play/pause, seek, the 0.5×–2× speed
/// register (the same shape as the web AudioPlayer), position/duration
/// from the backend's streams. Lives per-asset-block (each recording gets
/// its own controller; the sheet owns it).
class AudioPlayerController extends ChangeNotifier {
  AudioPlayerController({AudioPlaybackBackend? backend})
      : _backend = backend ?? DeviceAudioPlaybackBackend();

  static const speeds = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];

  final AudioPlaybackBackend _backend;
  StreamSubscription<Duration>? _positionSub;
  StreamSubscription<Duration>? _durationSub;

  bool _playing = false;
  Duration _position = Duration.zero;
  Duration _duration = Duration.zero;
  double _speed = 1.0;

  bool get playing => _playing;
  Duration get position => _position;
  Duration get duration => _duration;
  double get speed => _speed;

  Future<void> load(String path) async {
    await _backend.setSource(path);
    _positionSub ??= _backend.positionStream.listen((position) {
      _position = position;
      notifyListeners();
    });
    _durationSub ??= _backend.durationStream.listen((duration) {
      _duration = duration;
      notifyListeners();
    });
  }

  Future<void> toggle() async {
    if (_playing) {
      await _backend.pause();
    } else {
      await _backend.play();
    }
    _playing = !_playing;
    notifyListeners();
  }

  Future<void> seek(Duration position) async {
    _position = position;
    notifyListeners();
    await _backend.seek(position);
  }

  void cycleSpeed() {
    final index = speeds.indexOf(_speed);
    _speed = speeds[(index + 1) % speeds.length];
    notifyListeners();
    unawaited(_backend.setSpeed(_speed));
  }

  @override
  void dispose() {
    _positionSub?.cancel();
    _durationSub?.cancel();
    unawaited(_backend.dispose());
    super.dispose();
  }
}
