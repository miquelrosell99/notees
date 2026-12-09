// The playback controller's burden-of-proof pins: the transport toggle,
// the speed cycle register, and seek — over a fake backend (audioplayers
// never initializes in unit tests).
import 'dart:async';

import 'package:flutter_test/flutter_test.dart';

import 'package:notees/features/record/audio_playback_backend.dart';
import 'package:notees/features/record/audio_player_controller.dart';

class FakePlaybackBackend implements AudioPlaybackBackend {
  int plays = 0;
  int pauses = 0;
  double speed = 1.0;
  Duration seekedTo = Duration.zero;
  String? loadedPath;
  bool disposed = false;
  final positionController = StreamController<Duration>.broadcast();
  final durationController = StreamController<Duration>.broadcast();

  @override
  Future<void> setSource(String path) async => loadedPath = path;

  @override
  Future<void> play() async => plays++;

  @override
  Future<void> pause() async => pauses++;

  @override
  Future<void> seek(Duration position) async => seekedTo = position;

  @override
  Future<void> setSpeed(double value) async => speed = value;

  @override
  Stream<Duration> get positionStream => positionController.stream;

  @override
  Stream<Duration> get durationStream => durationController.stream;

  @override
  Future<void> dispose() async => disposed = true;
}

void main() {
  test('toggle drives the backend transport and flips playing', () async {
    final backend = FakePlaybackBackend();
    final c = AudioPlayerController(backend: backend);
    addTearDown(c.dispose);

    await c.toggle();
    expect(c.playing, isTrue);
    expect(backend.plays, 1);

    await c.toggle();
    expect(c.playing, isFalse);
    expect(backend.pauses, 1);
  });

  test('the speed register cycles 1 → 1.25 → … and lands on the backend',
      () async {
    final backend = FakePlaybackBackend();
    final c = AudioPlayerController(backend: backend);
    addTearDown(c.dispose);

    c.cycleSpeed();
    expect(c.speed, 1.25);
    await Future<void>.delayed(Duration.zero);
    expect(backend.speed, 1.25);

    c.cycleSpeed();
    c.cycleSpeed();
    expect(c.speed, 2.0);
    c.cycleSpeed(); // wraps to 0.5
    expect(c.speed, 0.5);
  });

  test('seek writes the backend and position streams update the state',
      () async {
    final backend = FakePlaybackBackend();
    final c = AudioPlayerController(backend: backend);
    addTearDown(c.dispose);

    await c.load('/tmp/take.m4a');
    expect(backend.loadedPath, '/tmp/take.m4a');

    await c.seek(const Duration(seconds: 42));
    expect(backend.seekedTo, const Duration(seconds: 42));
    expect(c.position, const Duration(seconds: 42));

    backend.positionController.add(const Duration(seconds: 60));
    await Future<void>.delayed(Duration.zero);
    expect(c.position, const Duration(seconds: 60));

    backend.durationController.add(const Duration(minutes: 5));
    await Future<void>.delayed(Duration.zero);
    expect(c.duration, const Duration(minutes: 5));
  });
}
