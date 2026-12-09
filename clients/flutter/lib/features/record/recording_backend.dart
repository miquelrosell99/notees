import 'dart:async';

import 'package:record/record.dart';

/// The recorder seam behind [RecordingController] — the `record` package on
/// device, a fake in tests. The controller owns the state machine and the
/// clocks; this interface is just the byte-level recorder.
abstract class AudioRecorderBackend {
  Future<bool> hasPermission();
  Future<void> start({required String path});
  Future<void> pause();
  Future<void> resume();
  Future<String?> stop();
  Future<double> amplitude();
  void dispose();
}

/// The production backend over `package:record` (v7): AAC-LC in an .m4a
/// container at 44.1 kHz / 128 kbps — the Voice Memos baseline, small
/// enough for sync, playable everywhere Notees runs.
class DeviceAudioRecorderBackend implements AudioRecorderBackend {
  final AudioRecorder _recorder = AudioRecorder();

  @override
  Future<bool> hasPermission() => _recorder.hasPermission();

  @override
  Future<void> start({required String path}) => _recorder.start(
        const RecordConfig(
          encoder: AudioEncoder.aacLc,
          bitRate: 128000,
          sampleRate: 44100,
        ),
        path: path,
      );

  @override
  Future<void> pause() => _recorder.pause();

  @override
  Future<void> resume() => _recorder.resume();

  @override
  Future<String?> stop() => _recorder.stop();

  @override
  Future<double> amplitude() async {
    final a = await _recorder.getAmplitude();
    // dBFS: silence ≈ -50 .. 0 peak. Normalize to 0..1 with a floor.
    final db = a.current.clamp(-50.0, 0.0);
    return (db + 50) / 50;
  }

  @override
  void dispose() {
    _recorder.dispose();
  }
}
