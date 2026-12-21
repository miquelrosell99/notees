import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:provider/provider.dart';

import '../../home/providers/sync_status_provider.dart';
import '../../../shared/widgets/sync_status.dart';

/// A quiet awareness dot for the Settings destination: accent when changes
/// are queued, error-colored when the last sync failed, hidden when up to
/// date. Non-interrupting by design — the web client's sync-panel presence
/// in nav form. Null-tolerant: surfaces built without a
/// [SyncStatusProvider] (test harnesses, exotic embeds) degrade to the
/// plain icon.
class SettingsSyncBadge extends StatelessWidget {
  const SettingsSyncBadge({super.key, required this.icon});

  final Widget icon;

  @override
  Widget build(BuildContext context) {
    final status = context.watch<SyncStatusProvider?>();
    if (status == null) return icon;
    final scheme = Theme.of(context).colorScheme;

    final (color, show) = switch (status.phase) {
      SyncPhase.attention => (scheme.error, true),
      SyncPhase.waiting => (scheme.primary, true),
      SyncPhase.syncing => (scheme.primary, true),
      SyncPhase.upToDate => (scheme.primary, false),
      SyncPhase.degraded => (scheme.tertiary, true),
    };

    return Stack(
      clipBehavior: Clip.none,
      children: [
        icon,
        if (show)
          Positioned(
            right: -1,
            top: -1,
            child: Container(
              width: 8,
              height: 8,
              decoration: BoxDecoration(
                color: color,
                shape: BoxShape.circle,
                border: Border.all(
                  color: scheme.surface,
                  width: 1.5,
                ),
              ),
            ),
          ),
      ],
    );
  }
}

/// Settings → Sync's first tile: the current sync state at a glance
/// (headline + supporting line, the web hero's words), opening the sync
/// detail sheet on tap.
class SyncStatusTile extends StatelessWidget {
  const SyncStatusTile({super.key});

  @override
  Widget build(BuildContext context) {
    final status = context.watch<SyncStatusProvider?>();
    final theme = Theme.of(context);
    final phase = status?.phase ?? SyncPhase.upToDate;

    final (icon, color) = switch (phase) {
      SyncPhase.upToDate => (MdiIcons.cloudCheckOutline, null),
      SyncPhase.degraded => (MdiIcons.cloudAlertOutline, theme.colorScheme.tertiary),
      SyncPhase.syncing => (MdiIcons.cloudSyncOutline, null),
      SyncPhase.waiting => (MdiIcons.cloudUploadOutline, null),
      SyncPhase.attention => (
          MdiIcons.cloudAlertOutline,
          theme.colorScheme.error,
        ),
    };

    return ListTile(
      leading: Icon(icon, color: color),
      title: Text(status?.headline ?? 'Up to date'),
      subtitle: Text(status?.supportingLine ?? 'Everything is backed up'),
      trailing: Icon(MdiIcons.chevronRight),
      onTap: () => SyncStatusSheet.show(context),
    );
  }
}
