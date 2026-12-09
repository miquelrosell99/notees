import 'package:material_ui/material_ui.dart';

import './audio_player_controller.dart';

/// The inline audio player: play/pause, a seek slider with tabular
/// elapsed/total times, and the speed cycle — the same register as the web
/// kit AudioPlayer. The host (AssetBlockWidget) owns the controller and its
/// lifecycle.
class AudioPlayerBar extends StatelessWidget {
  const AudioPlayerBar({super.key, required this.controller, required this.title});

  final AudioPlayerController controller;
  final String title;

  static String formatTime(Duration d) {
    final m = d.inMinutes.toString().padLeft(2, '0');
    final s = (d.inSeconds % 60).toString().padLeft(2, '0');
    return '$m:$s';
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return AnimatedBuilder(
      animation: controller,
      builder: (context, _) {
        final progress = controller.duration.inMilliseconds > 0
            ? (controller.position.inMilliseconds /
                    controller.duration.inMilliseconds)
                .clamp(0.0, 1.0)
            : 0.0;
        return Row(
          children: [
            IconButton(
              tooltip: controller.playing ? 'Pause' : 'Play',
              icon: Icon(controller.playing ? Icons.pause : Icons.play_arrow),
              onPressed: () => controller.toggle(),
            ),
            Expanded(
              child: SliderTheme(
                data: SliderTheme.of(context).copyWith(
                  trackHeight: 2,
                  thumbShape: const RoundSliderThumbShape(
                    enabledThumbRadius: 6,
                  ),
                  overlayShape: const RoundSliderOverlayShape(
                    overlayRadius: 12,
                  ),
                ),
                child: Slider(
                  value: progress,
                  onChanged: (value) => controller.seek(
                    Duration(
                      milliseconds:
                          (controller.duration.inMilliseconds * value).round(),
                    ),
                  ),
                ),
              ),
            ),
            Text(
              '${formatTime(controller.position)} / ${formatTime(controller.duration)}',
              style: theme.textTheme.labelSmall?.copyWith(
                fontFeatures: const [FontFeature.tabularFigures()],
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            TextButton(
              onPressed: controller.cycleSpeed,
              child: Text('${controller.speed}×'),
            ),
          ],
        );
      },
    );
  }
}
