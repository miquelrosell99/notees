import 'dart:async';

import 'package:audioplayers/audioplayers.dart';

/// The playback seam behind [AudioPlayerController] — `audioplayers` on
/// device, a fake in tests. The controller owns the state machine and the
/// speed register; this is just transport + position.
abstract class AudioPlaybackBackend {
  Future<void> setSource(String path);
  Future<void> play();
  Future<void> pause();
  Future<void> seek(Duration position);
  Future<void> setSpeed(double speed);
  Stream<Duration> get positionStream;
  Stream<Duration> get durationStream;
  Future<void> dispose();
}

/// The `audioplayers` device backend (v6).
class DeviceAudioPlaybackBackend implements AudioPlaybackBackend {
  DeviceAudioPlaybackBackend([AudioPlayer? player])
      : _player = player ?? AudioPlayer();

  final AudioPlayer _player;

  @override
  Future<void> setSource(String path) => _player.setSourceDeviceFile(path);

  @override
  Future<void> play() => _player.resume();

  @override
  Future<void> pause() => _player.pause();

  @override
  Future<void> seek(Duration position) => _player.seek(position);

  @override
  Future<void> setSpeed(double speed) => _player.setPlaybackRate(speed);

  @override
  Stream<Duration> get positionStream => _player.onPositionChanged;

  @override
  Stream<Duration> get durationStream => _player.onDurationChanged;

  @override
  Future<void> dispose() => _player.dispose();
}
