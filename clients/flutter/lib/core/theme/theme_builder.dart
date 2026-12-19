import 'package:material_ui/material_ui.dart';

import './generated/fleet_theme.g.dart';

/// Available theme modes.
enum AppThemeMode { light, dark, system }

/// The fleet curated accent picker (owner ruling): one seed,
/// whole scheme — the accent tints every surface in BOTH modes, the only
/// pure black is OLED, and the only no-hue experience is Monochrome. The
/// ids match the web client's `data-accent` values and the generated
/// identity table; stored values from the retired picker
/// (white/functional/cream) are migrated on read in `theme_provider.dart`.
enum AppAccent { monochrome, margin, brown, teal, blue, dynamicColor }

/// Builds the Notees [ThemeData] for [brightness] from the generated fleet
/// theme runtime: the accent seed resolves per mode, the surface ladder is
/// seed-tinted in both modes (dark: graphite bases; light: paper bases;
/// OLED stays pure black), and the shared fleet component registers apply.
///
/// [seedOverride] forces a raw seed color (Material You dynamic color,
/// tests); it bypasses the curated table but rides the same derivation —
/// the "bar tracks colorScheme.primary for any hue" pin rides this path.
ThemeData buildNoteesTheme({
  required Brightness brightness,
  AppAccent accent = AppAccent.monochrome,
  Color? seedOverride,
  bool pureBlack = false,
}) {
  final seed = seedOverride != null
      ? resolveFleetAccent('moss', brightness, dynamicSeed: seedOverride)
      : accent == AppAccent.dynamicColor
      ? resolveFleetAccent('moss', brightness)
      : resolveFleetAccent(accent.name, brightness);
  final scheme = resolveFleetScheme(
    seed,
    brightness,
    oled: pureBlack && brightness == Brightness.dark,
  );
  final theme = buildFleetTheme(
    scheme,
    text: const FleetTextSpec(baseFamily: 'Roboto', contentFamily: 'Georgia'),
    fontFamily: 'Roboto',
  );
  return theme.copyWith(
    iconTheme: IconThemeData(color: scheme.toColorScheme().onSurface),
    primaryIconTheme: IconThemeData(color: scheme.toColorScheme().onSurface),
  );
}
