import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import './recording_controller.dart';
import './recording_sheet.dart';

Future<void> startNodeRecording(BuildContext context, String nodeUuid) async {
  final recording = context.read<RecordingController>();
  if (recording.isActive) {
    await RecordingSheet.show(context);
    return;
  }
  final messenger = ScaffoldMessenger.maybeOf(context);
  try {
    await recording.start(nodeUuid);
  } on RecordingPermissionException {
    messenger?.showSnackBar(
      const SnackBar(content: Text('Microphone permission denied')),
    );
    return;
  } catch (e) {
    messenger?.showSnackBar(
      SnackBar(content: Text('Could not start recording: $e')),
    );
    return;
  }
  if (context.mounted) await RecordingSheet.show(context);
}

/// The recorder's top-bar surface. Two faces:
/// - idle: a mic button that starts a take for [nodeUuid] and opens the
///   recording sheet;
/// - live (a take is running — anywhere): the status chip (elapsed + mic
///   icon, accent) that reopens the sheet. Recording survives navigation;
///   the chip keeps the take visible from any node.
class RecordingButton extends StatelessWidget {
  const RecordingButton({super.key, required this.nodeUuid});

  /// The node the mic button records onto. Ignored while a take is live
  /// (the live take keeps its own node).
  final String nodeUuid;

  @override
  Widget build(BuildContext context) {
    final recording = context.watch<RecordingController>();
    if (recording.isActive) {
      return _LiveStatus(
        elapsed: recording.elapsed,
        paused: recording.isPaused,
        onTap: () => RecordingSheet.show(context),
      );
    }
    return IconButton(
      tooltip: 'Record audio',
      color: Theme.of(context).colorScheme.onSurface,
      icon: const Icon(Icons.mic_none),
      onPressed: () => startNodeRecording(context, nodeUuid),
    );
  }
}

class _LiveStatus extends StatelessWidget {
  const _LiveStatus({
    required this.elapsed,
    required this.paused,
    required this.onTap,
  });

  final Duration elapsed;
  final bool paused;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final m = elapsed.inMinutes.toString().padLeft(2, '0');
    final s = (elapsed.inSeconds % 60).toString().padLeft(2, '0');
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 4),
      child: InkWell(
        borderRadius: BorderRadius.circular(999),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                Icons.mic,
                size: 18,
                color: paused
                    ? theme.colorScheme.onSurfaceVariant
                    : theme.colorScheme.primary,
              ),
              const SizedBox(width: 4),
              Text(
                '$m:$s',
                style: theme.textTheme.labelMedium?.copyWith(
                  color: theme.colorScheme.onSurface,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
