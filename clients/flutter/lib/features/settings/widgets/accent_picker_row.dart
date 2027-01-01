import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';

import '../../../core/theme/generated/fleet_theme.g.dart';
import '../../../core/theme/theme_builder.dart';

class AccentPickerRow extends StatelessWidget {
  const AccentPickerRow({
    super.key,
    required this.accent,
    required this.onChanged,
  });

  final AppAccent accent;
  final ValueChanged<AppAccent> onChanged;

  @override
  Widget build(BuildContext context) {
    final brightness = Theme.of(context).brightness;
    final entries = <_AccentChoice>[
      for (final id in fleetAccentIds())
        _AccentChoice(
          label: fleetAccentName(id),
          selected: accent.name == id,
          swatch:
              fleetAccentSwatch(id, brightness) ??
              Theme.of(context).colorScheme.onSurface,
          onTap: () => onChanged(AppAccent.values.byName(id)),
        ),
      _AccentChoice(
        label: 'Dynamic',
        selected: accent == AppAccent.dynamicColor,
        swatch: null,
        onTap: () => onChanged(AppAccent.dynamicColor),
      ),
    ];
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Flexible(
                child: Text(
                  'Accent Color',
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(
                    context,
                  ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600),
                ),
              ),
              const SizedBox(width: 8),
              Flexible(
                child: Text(
                  accent == AppAccent.dynamicColor
                      ? 'Dynamic'
                      : fleetAccentName(accent.name),
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.titleSmall?.copyWith(
                    color: Theme.of(context).colorScheme.primary,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              for (final e in entries)
                Expanded(
                  child: _AccentSwatch(
                    color: e.swatch,
                    selected: e.selected,
                    label: e.label,
                    onTap: e.onTap,
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class _AccentChoice {
  const _AccentChoice({
    required this.label,
    required this.selected,
    required this.swatch,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final Color? swatch;
  final VoidCallback onTap;
}

class _AccentSwatch extends StatelessWidget {
  const _AccentSwatch({
    required this.color,
    required this.selected,
    required this.label,
    required this.onTap,
  });

  final Color? color;
  final bool selected;
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Tooltip(
      message: label,
      child: Semantics(
        label: label,
        button: true,
        selected: selected,
        child: InkWell(
          onTap: () {
            HapticFeedback.lightImpact();
            onTap();
          },
          customBorder: const CircleBorder(),
          child: SizedBox(
            height: 48,
            child: Center(
              child: Container(
                width: 28,
                height: 28,
                decoration: BoxDecoration(
                  color: color ?? colors.primaryContainer,
                  shape: BoxShape.circle,
                  border: Border.all(
                    color: selected
                        ? colors.primary
                        : colors.outline.withAlpha((0.2 * 255).round()),
                    width: selected ? 2.5 : 1,
                  ),
                ),
                child: color == null
                    ? Icon(
                        MdiIcons.android,
                        size: 14,
                        color: colors.onPrimaryContainer,
                      )
                    : null,
              ),
            ),
          ),
        ),
      ),
    );
  }
}
