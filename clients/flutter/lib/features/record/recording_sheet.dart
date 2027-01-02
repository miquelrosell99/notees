import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:provider/provider.dart';

import '../../shared/widgets/node_picker.dart';
import './recording_controller.dart';

/// The recording bottom sheet: live waveform, elapsed time, and the three
/// controls (pause/resume, stop & save, cancel). Closing the sheet does NOT
/// stop the take — the recording runs app-level in [RecordingController];
/// the editor app bar and the capture bubble carry the status and reopen
/// this sheet from anywhere.
class RecordingSheet extends StatelessWidget {
  const RecordingSheet({super.key});

  static Future<void> show(BuildContext context) {
    return showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => const RecordingSheet(),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final recording = context.watch<RecordingController>();
    return SafeArea(
      child: SingleChildScrollView(
        padding: EdgeInsets.fromLTRB(
          20,
          0,
          20,
          20 + MediaQuery.viewInsetsOf(context).bottom,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              recording.isPaused ? 'Paused' : 'Recording',
              style: theme.textTheme.titleMedium
                  ?.copyWith(fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 4),
            Text(
              _formatElapsed(recording.elapsed),
              style: theme.textTheme.headlineSmall?.copyWith(
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
            const SizedBox(height: 16),
            _Waveform(levels: recording.levels),
            const SizedBox(height: 16),
            Align(
              alignment: Alignment.centerLeft,
              child: OutlinedButton.icon(
                onPressed: () => _pickTag(context),
                style: OutlinedButton.styleFrom(
                  minimumSize: const Size(48, 48),
                ),
                icon: Icon(MdiIcons.tagOutline, size: 18),
                label: const Text('Add tags'),
              ),
            ),
            if (recording.tags.isNotEmpty) ...[
              const SizedBox(height: 8),
              Align(
                alignment: Alignment.centerLeft,
                child: Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    for (final tag in recording.tags)
                      InputChip(
                        key: ValueKey('recording-tag-${tag.uuid}'),
                        label: Text(
                          tag.displayName.isNotEmpty
                              ? tag.displayName
                              : tag.name,
                        ),
                        onDeleted: () =>
                            context.read<RecordingController>().removeTag(tag.uuid),
                      ),
                  ],
                ),
              ),
            ],
            const SizedBox(height: 20),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceEvenly,
              children: [
                IconButton.filledTonal(
                  tooltip: 'Cancel recording',
                  onPressed: () async {
                    await context.read<RecordingController>().cancel();
                    if (context.mounted) Navigator.of(context).pop();
                  },
                  icon: const Icon(Icons.delete_outline),
                ),
                IconButton.filled(
                  tooltip: 'Stop and save',
                  style: IconButton.styleFrom(
                    minimumSize: const Size(64, 64),
                  ),
                  onPressed: () {
                    // Stop & save does NOT pop: the save runs, and the
                    // caller's listener closes the sheet on completion.
                    // Popping here would strand the upload behind a closed
                    // sheet with no feedback surface.
                    Navigator.of(context).pop();
                    context.read<RecordingController>().requestSave();
                  },
                  icon: const Icon(Icons.stop, size: 32),
                ),
                IconButton.filledTonal(
                  tooltip: 'Add marker at the current time',
                  onPressed: () => context.read<RecordingController>().flag(),
                  icon: const Icon(Icons.bookmark_outline),
                ),
                IconButton.filledTonal(
                  tooltip: recording.isPaused ? 'Resume' : 'Pause',
                  onPressed: () async {
                    final c = context.read<RecordingController>();
                    if (c.isPaused) {
                      await c.resume();
                    } else {
                      await c.pause();
                    }
                  },
                  icon: Icon(recording.isPaused ? Icons.play_arrow : Icons.pause),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Text(
              'Closing this sheet keeps recording — the mic button shows the status.',
              textAlign: TextAlign.center,
              style: theme.textTheme.bodySmall
                  ?.copyWith(color: theme.colorScheme.onSurfaceVariant),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _pickTag(BuildContext context) async {
    final picked = await NodePicker.show(context, mode: NodePickerMode.tag);
    if (picked == null || !context.mounted) return;
    context.read<RecordingController>().addTag(picked);
  }

  static String _formatElapsed(Duration d) {
    final m = d.inMinutes.toString().padLeft(2, '0');
    final s = (d.inSeconds % 60).toString().padLeft(2, '0');
    return '$m:$s';
  }
}

/// The live waveform: the recent level history as vertical bars, oldest to
/// newest left→right, the newest bar at the accent.
class _Waveform extends StatelessWidget {
  const _Waveform({required this.levels});

  final List<double> levels;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      height: 48,
      width: double.infinity,
      child: CustomPaint(
        painter: _WaveformPainter(
          levels: levels,
          color: Theme.of(context).colorScheme.primary,
          trackColor: Theme.of(context).colorScheme.surfaceContainerHighest,
        ),
      ),
    );
  }
}

class _WaveformPainter extends CustomPainter {
  _WaveformPainter({
    required this.levels,
    required this.color,
    required this.trackColor,
  });

  final List<double> levels;
  final Color color;
  final Color trackColor;

  @override
  void paint(Canvas canvas, Size size) {
    const barWidth = 3.0;
    const gap = 2.0;
    final track = Paint()..color = trackColor;
    final fill = Paint()..color = color;
    final count = (size.width / (barWidth + gap)).floor();
    // Fill the width with bars; the live history rides the newest bars.
    for (var i = 0; i < count; i++) {
      final x = i * (barWidth + gap);
      final historyIndex = levels.length - (count - i);
      final level = historyIndex >= 0 && historyIndex < levels.length
          ? levels[historyIndex]
          : 0.0;
      final h = (0.08 + 0.92 * level.clamp(0.0, 1.0)) * size.height;
      final y = (size.height - h) / 2;
      final paint = historyIndex >= 0 ? fill : track;
      canvas.drawRRect(
        RRect.fromRectAndRadius(
          Rect.fromLTWH(x, y, barWidth, h),
          const Radius.circular(1.5),
        ),
        paint,
      );
    }
  }

  @override
  bool shouldRepaint(_WaveformPainter old) => old.levels != levels;
}
