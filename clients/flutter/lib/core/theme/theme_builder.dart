import 'package:material_ui/material_ui.dart';

import './generated/fleet_theme.g.dart';

/// Available theme modes.
enum AppThemeMode { light, dark, system }

/// The fleet curated accent picker: brand Moss (default), Monochrome, and
/// three curated hues (Coffee, Sea, Azure). Enum names match the web
/// client's `data-accent` values, `identity/accents.json`, and the generated
/// identity table — picker taps resolve `AppAccent.values.byName(id)` for
/// every `fleetAccentIds()` entry. Legacy stored picker names migrate on
/// read in `theme_provider.dart`. `dynamicColor` rides Material You and is
/// not part of the curated table.
enum AppAccent { moss, monochrome, coffee, sea, azure, dynamicColor }

/// Builds the Notees [ThemeData] for [brightness] from the generated fleet
/// theme runtime: the accent seed resolves per mode and derives only
/// primary/accent roles; neutral surfaces come from the palette independently
/// of accent (warm paper light, warm matte dark, pure-black OLED).
///
/// [seedOverride] forces a raw seed color (Material You dynamic color,
/// tests); it bypasses the curated table but rides the same derivation —
/// the "bar tracks colorScheme.primary for any hue" pin rides this path.
ThemeData buildNoteesTheme({
  required Brightness brightness,
  AppAccent accent = AppAccent.moss,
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
