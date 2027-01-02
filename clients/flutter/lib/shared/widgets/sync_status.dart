import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:provider/provider.dart';

import '../../core/api/error_reporter.dart';
import '../../core/utils/sync_error_message.dart';
import '../../features/auth/providers/auth_provider.dart';
import '../../features/home/providers/sync_status_provider.dart';
import '../../domain/services/disposition_policy.dart';
import 'responsive_banner_content.dart';

/// The non-interrupting sync chrome: a thin progress bar below the status
/// bar / display cutout while sync runs, a slim retry banner when the last
/// sync failed, and — via a tap on the bar — the sync detail sheet, the
/// mobile counterpart of the web client's sync panel (the SyncStatusHero
/// family). The app shell stays fully interactive underneath at all times;
/// there is deliberately NO blocking catch-up surface (the web client
/// answers "is my work on the server?" without ever locking the UI —
/// mobile matches it).
///
/// Sits above [MaterialApp] in the wrapper chain (like the retired
/// CatchUpOverlay did), so it also needs the ambient Theme/MediaQuery the
/// app provides above that point.
class SyncStatusHost extends StatelessWidget {
  const SyncStatusHost({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    return Stack(
      children: [
        child,
        const Positioned(
          top: 0,
          left: 0,
          right: 0,
          child: SafeArea(
            bottom: false,
            child: Column(children: [SyncProgressBar(), SyncErrorBanner()]),
          ),
        ),
      ],
    );
  }
}

/// The two-tier, delay-gated, tappable sync status. Short syncs render as a
/// 4dp M3 linear progress bar (determinate from the overall sync fraction;
/// otherwise indeterminate) — routine sync is felt, not announced. A sync still running past the provider's promote gate earns
/// the labeled pill (the same humanized line the detail sheet shows), and
/// both tiers carry a live-region semantics label so screen readers get
/// the text even in the quiet tier. Tapping opens [SyncStatusSheet].
class SyncProgressBar extends StatelessWidget {
  const SyncProgressBar({super.key});

  @override
  Widget build(BuildContext context) {
    final status = context.watch<SyncStatusProvider>();
    final theme = Theme.of(context);
    final promoted = status.showPromotedBar;
    final label = status.barLabel;
    return AnimatedContainer(
      duration: const Duration(milliseconds: 200),
      curve: Curves.easeOut,
      height: status.showProgressBar ? (promoted ? 34 : 12) : 0,
      child: status.showProgressBar
          ? Semantics(
              liveRegion: true,
              button: true,
              label: '${status.announcementLabel} — tap for sync details',
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: () {
                  // SyncStatusHost sits above MaterialApp.router: use the
                  // router's navigator context to present the modal sheet.
                  final navContext = apiErrorNavigatorKey.currentContext;
                  if (navContext != null && navContext.mounted) {
                    SyncStatusSheet.show(navContext);
                  }
                },
                child: promoted
                    ? Center(
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 10,
                            vertical: 5,
                          ),
                          decoration: BoxDecoration(
                            color: theme.colorScheme.primaryContainer,
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                MdiIcons.cloudSyncOutline,
                                size: 13,
                                color: theme.colorScheme.onPrimaryContainer,
                              ),
                              const SizedBox(width: 6),
                              Flexible(
                                child: Text(
                                  label ?? 'Syncing…',
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: theme.textTheme.bodySmall?.copyWith(
                                    color: theme.colorScheme.onPrimaryContainer,
                                    fontWeight: FontWeight.w500,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                      )
                    : Align(
                        alignment: Alignment.topCenter,
                        child: SizedBox(
                          height: 4,
                          width: double.infinity,
                          child: LinearProgressIndicator(
                            value: status.fraction,
                            // M3 flat linear register: 4dp rounded track in
                            // primaryContainer with the accent indicator.
                            color: theme.colorScheme.primary,
                            backgroundColor: theme.colorScheme.primaryContainer,
                            borderRadius: BorderRadius.circular(2),
                          ),
                        ),
                      ),
              ),
            )
          : const SizedBox.shrink(),
    );
  }
}

/// The slim, dismissible failure banner — the attention state's surface.
/// Retry re-runs the workspace pull; dismiss hides it until the next
/// failure. Never blocks interaction.
class SyncErrorBanner extends StatelessWidget {
  const SyncErrorBanner({super.key});

  @override
  Widget build(BuildContext context) {
    final status = context.watch<SyncStatusProvider>();
    final theme = Theme.of(context);
    final error = status.rawError;

    if (!status.showErrorBanner || error == null) {
      return const SizedBox.shrink();
    }
    return Container(
      width: double.infinity,
      color: theme.colorScheme.errorContainer,
      padding: const EdgeInsets.symmetric(vertical: 6, horizontal: 16),
      child: SafeArea(
        bottom: false,
        child: ResponsiveBannerContent(
          icon: MdiIcons.cloudAlertOutline,
          message: humanizeSyncError(error),
          color: theme.colorScheme.onErrorContainer,
          textStyle: theme.textTheme.bodySmall?.copyWith(
            color: theme.colorScheme.onErrorContainer,
            fontWeight: FontWeight.w500,
          ),
          actions: [
            TextButton(
              onPressed: () =>
                  context.read<AuthProvider>().retryWorkspacePull(),
              child: Text(
                'Retry',
                style: TextStyle(color: theme.colorScheme.onErrorContainer),
              ),
            ),
            Semantics(
              label: 'Dismiss',
              button: true,
              child: IconButton(
                visualDensity: VisualDensity.compact,
                icon: Icon(
                  MdiIcons.close,
                  size: 18,
                  color: theme.colorScheme.onErrorContainer,
                ),
                onPressed: status.dismissError,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The sync detail sheet — the web SyncStatusHero's five states in a mobile
/// bottom sheet: tonal icon disc, plain-language headline, supporting line,
/// and (in the attention state) a Try again action. Read-only: it reports;
/// the heal affordances (rebuild, snapshot upload) live in Settings → Sync.
class SyncStatusSheet extends StatelessWidget {
  const SyncStatusSheet({super.key});

  static Future<void> show(BuildContext context) {
    return showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (_) => const SyncStatusSheet(),
    );
  }

  @override
  Widget build(BuildContext context) {
    final status = context.watch<SyncStatusProvider>();
    final theme = Theme.of(context);
    final error = status.rawError;

    final (icon, discColor, iconColor) = switch (status.phase) {
      SyncPhase.upToDate => (
        MdiIcons.cloudCheckOutline,
        theme.colorScheme.primaryContainer,
        theme.colorScheme.onPrimaryContainer,
      ),
      SyncPhase.syncing => (
        MdiIcons.cloudSyncOutline,
        theme.colorScheme.primaryContainer,
        theme.colorScheme.onPrimaryContainer,
      ),
      SyncPhase.waiting => (
        MdiIcons.cloudUploadOutline,
        theme.colorScheme.primaryContainer,
        theme.colorScheme.onPrimaryContainer,
      ),
      SyncPhase.attention => (
        MdiIcons.cloudAlertOutline,
        theme.colorScheme.errorContainer,
        theme.colorScheme.onErrorContainer,
      ),
      SyncPhase.degraded => (
        MdiIcons.cloudAlertOutline,
        theme.colorScheme.tertiaryContainer,
        theme.colorScheme.onTertiaryContainer,
      ),
    };

    return SafeArea(
      child: SingleChildScrollView(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                width: 56,
                height: 56,
                decoration: BoxDecoration(
                  color: discColor,
                  borderRadius: BorderRadius.circular(28),
                ),
                child: Icon(icon, size: 28, color: iconColor),
              ),
              const SizedBox(height: 16),
              Text(
                status.headline,
                style: theme.textTheme.titleMedium?.copyWith(
                  fontWeight: FontWeight.w600,
                ),
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 6),
              Text(
                status.supportingLine,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
                textAlign: TextAlign.center,
              ),
              if (status.syncing && status.fraction != null) ...[
                const SizedBox(height: 16),
                Row(
                  children: [
                    Expanded(
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(2),
                        child: LinearProgressIndicator(value: status.fraction),
                      ),
                    ),
                    const SizedBox(width: 12),
                    Text(
                      '${status.progressPercent}%',
                      style: theme.textTheme.labelLarge?.copyWith(
                        color: theme.colorScheme.primary,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                  ],
                ),
              ],
              if (status.syncing && status.totalCount > 0) ...[
                const SizedBox(height: 10),
                Text(
                  'Processed ${status.appliedCount} of ${status.totalCount} changes',
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              ],
              const SizedBox(height: 16),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                decoration: BoxDecoration(
                  color: theme.colorScheme.surfaceContainerLow,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Column(
                  children: [
                    _SyncDetailRow(
                      label: 'Changes waiting to send',
                      value: '${status.pendingCount}',
                    ),
                    const SizedBox(height: 4),
                    _SyncDetailRow(
                      label: 'Local copy health',
                      value: switch (status.projectionHealth) {
                        ProjectionHealth.fresh => 'Fresh',
                        ProjectionHealth.behind => 'Catching up',
                        ProjectionHealth.restoring => 'Restoring',
                        ProjectionHealth.quarantined => 'Some changes set aside',
                        ProjectionHealth.unavailable => 'Unavailable',
                      },
                    ),
                  ],
                ),
              ),
              if (error != null) ...[
                const SizedBox(height: 20),
                FilledButton.icon(
                  onPressed: () {
                    context.read<AuthProvider>().retryWorkspacePull();
                    Navigator.of(context).pop();
                  },
                  icon: const Icon(Icons.refresh, size: 18),
                  label: const Text('Try again'),
                ),
              ] else if (!status.syncing) ...[
                const SizedBox(height: 16),
                OutlinedButton.icon(
                  style: OutlinedButton.styleFrom(
                    minimumSize: const Size(0, 48),
                  ),
                  onPressed: () {
                    context.read<AuthProvider>().retryWorkspacePull();
                    Navigator.of(context).pop();
                  },
                  icon: const Icon(Icons.sync, size: 18),
                  label: const Text('Sync now'),
                ),
              ],
              const SizedBox(height: 8),
              Text(
                'Rebuild and checkpoint controls live in Settings → Sync',
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
                textAlign: TextAlign.center,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _SyncDetailRow extends StatelessWidget {
  const _SyncDetailRow({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      children: [
        Expanded(
          child: Text(
            label,
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
        ),
        Text(
          value,
          style: theme.textTheme.labelMedium?.copyWith(
            fontWeight: FontWeight.w600,
          ),
        ),
      ],
    );
  }
}
