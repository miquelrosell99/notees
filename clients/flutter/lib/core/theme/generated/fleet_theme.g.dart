// RosellRamos fleet theme — GENERATED (v2.1.0, palette: warm).
// Do NOT edit by hand: regenerate with
//   node scripts/build-tokens.mjs --accents <app-accents.json> \
//       --default-accent <id> --out <dir>
// from the rosellramos-design-system skill. The parity matrix
// (parity_matrix.json) proves this runtime resolves the same hex as the CSS
// color-mix runtime, channel ±1.
// The fleet theme runtime — emitted VERBATIM into every fleet Flutter app's
// generated `fleet_theme.g.dart` by scripts/build-tokens.mjs, which replaces
// the TOKENS placeholder below with the app's identity data. Single source
// of truth: edit HERE, regenerate the apps, never edit generated files by
// hand. The parity matrix proves this runtime resolves the same hex as the
// CSS color-mix runtime (channel ±1).
library;

import 'dart:math' as math;

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

// ============================================================================
// Identity tokens — injected by the generator (per-app palette + accents).
// ============================================================================


/// The palette's constant light neutrals — the Monochrome accent's light
/// seed source (the light surface LADDER itself is seed-tinted per
/// [_kLightRecipe]).
const Map<String, String> _kPaletteLight = {'background': '#f7f4ec', 'onBackground': '#221a13', 'surface': '#ffffff', 'onSurface': '#221a13', 'surfaceVariant': '#edeae2', 'onSurfaceVariant': '#5c544c', 'surfaceContainer': '#fcfaf8', 'surfaceContainerHigh': '#edeae2', 'surfaceContainerHighest': '#e8e6e3', 'outline': '#d8d3c7', 'outlineVariant': '#e8e6e3'};

/// The palette's dark neutrals — the Monochrome accent's dark seed source
/// and the OLED fallback inks (the dark LADDER is seed-tinted per
/// [_kDarkRecipe], not taken from here).
const Map<String, String> _kPaletteDark = {'background': '#161412', 'onSurface': '#f4f3f1', 'onBackground': '#f4f3f1'};

/// The OLED pure-black ladder (untinted by ruling — an energy contract).
const Map<String, String> _kPaletteOled = {'background': '#000000', 'surface': '#0a0a0a', 'surfaceVariant': '#131211', 'surfaceContainer': '#0a0a0a', 'surfaceContainerHigh': '#131211', 'outlineVariant': '#221c15'};

/// The dark surface recipe: role → [seed percentage, graphite base].
/// Percentages are LAW (law/spec.md §3, ruling 2026-12-09).
const Map<String, List<Object>> _kDarkRecipe = {'background': [6, '#141414'], 'onBackground': [3, '#f4f3f1'], 'surface': [8, '#1b1b1a'], 'onSurface': [3, '#f4f3f1'], 'surfaceVariant': [10, '#212120'], 'onSurfaceVariant': [7, '#a9a59f'], 'surfaceDim': [4, '#100f0e'], 'surfaceContainerLowest': [4, '#100f0e'], 'surfaceContainerLow': [6, '#1e1e1d'], 'surfaceContainer': [8, '#222221'], 'surfaceContainerHigh': [10, '#262624'], 'surfaceContainerHighest': [13, '#2c2c28'], 'outline': [13, '#292925'], 'outlineVariant': [10, '#212120']};

/// The light surface recipe: role → [seed percentage, paper base]. Light is
/// seed-tinted too — same ruling, smaller percentages (tints read more
/// readily on light surfaces).
const Map<String, List<Object>> _kLightRecipe = {'background': [8, '#f7f4ec'], 'onBackground': [5, '#221a13'], 'surface': [6, '#ffffff'], 'onSurface': [5, '#221a13'], 'surfaceVariant': [10, '#edeae2'], 'onSurfaceVariant': [7, '#5c544c'], 'surfaceDim': [6, '#e8e6e3'], 'surfaceContainerLowest': [4, '#ffffff'], 'surfaceContainerLow': [7, '#f4f3f1'], 'surfaceContainer': [8, '#fcfaf8'], 'surfaceContainerHigh': [10, '#edeae2'], 'surfaceContainerHighest': [12, '#e8e6e3'], 'outline': [10, '#d8d3c7'], 'outlineVariant': [8, '#e8e6e3']};

/// Primary derived-role percentages per mode (srgb derivation).
const Map<String, Map<String, int>> _kPrimaryDerived = {'dark': {'containerPct': 20, 'onContainerPct': 72, 'hoverPct': 85, 'pressedPct': 68, 'inversePct': 50}, 'light': {'containerPct': 11, 'onContainerPct': 25, 'hoverPct': 85, 'pressedPct': 68}};

/// The curated accent picker — per-app identity, 5 swatches max, labeled.
/// Monochrome resolves from the palette (its seed IS the neutral); explicit
/// entries carry [seed, onSeed] per mode.
const Map<String, Map<String, Object>> _kAccents = {'monochrome': {'name': 'Monochrome', 'monochrome': true}, 'margin': {'name': 'Margin', 'light': ['#2e5e46', '#ffffff'], 'dark': ['#6da789', '#140e08']}, 'brown': {'name': 'Brown', 'light': ['#a16b45', '#000000'], 'dark': ['#caa082', '#140e08']}, 'teal': {'name': 'Teal', 'light': ['#1fbdad', '#140e08'], 'dark': ['#5de5d7', '#140e08']}, 'blue': {'name': 'Blue', 'light': ['#3d6a96', '#ffffff'], 'dark': ['#6d99c2', '#140e08']}};

/// Fixed semantic colors — never derived from the seed.
const Map<String, String> _kSemanticDark = {'error': '#ef5550', 'warning': '#f28b3f', 'success': '#29b672', 'info': '#7ab5e3'};
const Map<String, String> _kSemanticLight = {'error': '#c0392b', 'warning': '#8f6216', 'success': '#3d7253', 'info': '#2a628f'};

// ============================================================================
// Oklab — the color-mix port (1:1 with the generator's JS reference).
// ============================================================================

class Oklab {
  Oklab._();

  /// Cube root (dart:math has no cbrt; the JS reference uses Math.cbrt).
  static double _cbrt(double v) =>
      v >= 0 ? math.pow(v, 1 / 3).toDouble() : -math.pow(-v, 1 / 3).toDouble();

  static double _srgbToLinear(double c) =>
      c <= 0.04045 ? c / 12.92 : math.pow((c + 0.055) / 1.055, 2.4).toDouble();

  static double _linearToSrgb(double c) =>
      c <= 0.0031308 ? 12.92 * c : 1.055 * math.pow(c, 1 / 2.4).toDouble() - 0.055;

  static int _channel(String hex, int shift) =>
      (int.parse(hex.substring(1), radix: 16) >> shift) & 0xff;

  /// sRGB hex → OKLab coordinates (L, A, B).
  static List<double> hexToOklab(String hex) {
    final r = _srgbToLinear(_channel(hex, 16) / 255);
    final g = _srgbToLinear(_channel(hex, 8) / 255);
    final b = _srgbToLinear(_channel(hex, 0) / 255);
    final l = _cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    final m = _cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    final s = _cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    ];
  }

  /// OKLab coordinates → sRGB hex (byte-rounded, clamped — as the CSS engine
  /// resolves for display, matching the JS reference's rounding).
  static String oklabToHex(double l, double a, double b) {
    // Invert the OKLab→LMS cube-root transform, then LMS→linear sRGB.
    final ll = math.pow(l + 0.3963377774 * a + 0.2158037573 * b, 3).toDouble();
    final mm = math.pow(l - 0.1055613458 * a - 0.0638541728 * b, 3).toDouble();
    final ss = math.pow(l - 0.0894841775 * a - 1.2914855480 * b, 3).toDouble();
    final r = _linearToSrgb(4.0767416621 * ll - 3.3077115913 * mm + 0.2309699292 * ss);
    final g = _linearToSrgb(-1.2684380046 * ll + 2.6097574011 * mm - 0.3413193965 * ss);
    final bl = _linearToSrgb(-0.0041960863 * ll - 0.7034186147 * mm + 1.7076147010 * ss);
    int clamp(double v) => math.max(0, math.min(255, (v * 255).round()));
    final ch = [clamp(r), clamp(g), clamp(bl)]
        .map((v) => v.toRadixString(16).padLeft(2, '0'))
        .join();
    return '#$ch';
  }

  /// CSS color-mix(in oklab, a pctA%, b) — coordinate lerp in OKLab space.
  static String mixOklab(String a, int pctA, String b) {
    final o1 = hexToOklab(a);
    final o2 = hexToOklab(b);
    final p = pctA / 100, q = 1 - p;
    return oklabToHex(
      o1[0] * p + o2[0] * q,
      o1[1] * p + o2[1] * q,
      o1[2] * p + o2[2] * q,
    );
  }

  /// CSS color-mix(in srgb, a pctA%, b) — per-channel sRGB lerp.
  static String mixSrgb(String a, int pctA, String b) {
    int ch(int shift) {
      final va = _channel(a, shift) / 255;
      final vb = _channel(b, shift) / 255;
      return ((va * (pctA / 100) + vb * (1 - pctA / 100)) * 255).round();
    }

    final hex = [ch(16), ch(8), ch(0)]
        .map((v) => v.toRadixString(16).padLeft(2, '0'))
        .join();
    return '#$hex';
  }
}

// ============================================================================
// Accent seeds + the resolved scheme (one accent × mode × oled).
// ============================================================================

/// A resolved accent seed for one mode: the seed color plus its curated
/// on-seed ink (contrast-tuned per pair, ≥ 4.5:1).
class FleetAccentSeed {
  const FleetAccentSeed(this.seed, this.onSeed);

  final String seed;
  final String onSeed;

  Color get seedColor => _hex(seed);
  Color get onSeedColor => _hex(onSeed);
}

/// Resolves an accent from the baked token table for [mode]. `monochrome`
/// resolves from the palette (the neutral IS the seed). [dynamicSeed]
/// overrides the table (Material You dynamic color input).
FleetAccentSeed resolveFleetAccent(
  String accentId,
  Brightness mode, {
  Color? dynamicSeed,
}) {
  final entry = _kAccents[accentId];
  if (entry == null) {
    throw ArgumentError.value(accentId, 'accentId', 'unknown fleet accent');
  }
  if (dynamicSeed != null) {
    final on = dynamicSeed.computeLuminance() > 0.5
        ? const Color(0xFF000000)
        : const Color(0xFFFFFFFF);
    return FleetAccentSeed(_hexOf(dynamicSeed), _hexOf(on));
  }
  if (entry['monochrome'] == true) {
    final light = mode == Brightness.light;
    return FleetAccentSeed(
      light ? _kPaletteLight['onBackground']! : _kPaletteDark['onSurface']!,
      light ? _kPaletteLight['background']! : _kPaletteDark['background']!,
    );
  }
  final pair = entry[mode == Brightness.light ? 'light' : 'dark']! as List<Object>;
  return FleetAccentSeed(pair[0] as String, pair[1] as String);
}

/// Accent ids in picker order (the curated 5-swatch row, fleet names).
List<String> fleetAccentIds() => _kAccents.keys.toList();

/// The display name of an accent (picker labels wear names — law).
String fleetAccentName(String accentId) =>
    (_kAccents[accentId]?['name'] as String?) ?? accentId;

/// The accent row's swatch color for [accentId] in [mode] (dynamic color is
/// shown by the caller's own preview).
Color? fleetAccentSwatch(String accentId, Brightness mode) {
  final entry = _kAccents[accentId];
  if (entry == null || entry['monochrome'] == true) return null;
  final pair = entry[mode == Brightness.light ? 'light' : 'dark']! as List<Object>;
  return _hex(pair[0] as String);
}

/// The fully resolved color roles for one (accent × mode × oled) — the Dart
/// twin of one `matrix[accent][mode]` block in `parity_matrix.json`.
class FleetScheme {
  const FleetScheme({
    required this.brightness,
    required this.oled,
    required this.roles,
    required this.semantic,
  });

  final Brightness brightness;
  final bool oled;

  /// Every surface/primary/outline role as hex (`background`, `surface`,
  /// `surfaceContainerHighest`, `primary`, `primaryContainer`, …).
  final Map<String, String> roles;

  /// The fixed semantic colors for this mode (`error`, `warning`, …).
  final Map<String, String> semantic;

  bool get isDark => brightness == Brightness.dark;

  Color operator [](String role) =>
      _hex(roles[role] ?? (throw ArgumentError('unknown role $role')));

  Color semanticColor(String name) => _hex(semantic[name]!);

  /// Inverse roles for snackbars/toasts: the palette ink in dark (near-paper
  /// white), the palette paper in light.
  Color get inverseSurface => this['onBackground'];
  Color get onInverseSurface => this['background'];

  /// Assembles the Material [ColorScheme]. Every value is the resolved fleet
  /// recipe — never HCT/fromSeed (which resolves different colors from the
  /// same seed and would break fleet uniformity).
  ColorScheme toColorScheme() {
    Color c(String r) => this[r];
    return ColorScheme(
      brightness: brightness,
      primary: c('primary'),
      onPrimary: c('onPrimary'),
      primaryContainer: c('primaryContainer'),
      onPrimaryContainer: c('onPrimaryContainer'),
      secondary: c('onSurfaceVariant'),
      onSecondary: _hex(roles['background']!),
      secondaryContainer: c('surfaceContainerHigh'),
      onSecondaryContainer: c('onSurface'),
      tertiary: c('onSurfaceVariant'),
      onTertiary: _hex(roles['background']!),
      tertiaryContainer: c('surfaceVariant'),
      onTertiaryContainer: c('onSurface'),
      error: semanticColor('error'),
      onError: _hex(roles['background']!),
      errorContainer: Oklab.mixSrgb(semantic['error']!, 30, roles['surface']!).toColor,
      onErrorContainer: c('onSurface'),
      surface: c('surface'),
      onSurface: c('onSurface'),
      surfaceContainerLowest: c('surfaceContainerLowest'),
      surfaceContainerLow: c('surfaceContainerLow'),
      surfaceContainer: c('surfaceContainer'),
      surfaceContainerHigh: c('surfaceContainerHigh'),
      surfaceContainerHighest: c('surfaceContainerHighest'),
      // ignore: deprecated_member_use
      surfaceVariant: c('surfaceVariant'),
      // ignore: deprecated_member_use
      onSurfaceVariant: c('onSurfaceVariant'),
      outline: c('outline'),
      outlineVariant: c('outlineVariant'),
      inverseSurface: inverseSurface,
      onInverseSurface: onInverseSurface,
      inversePrimary: c('primary'),
      shadow: const Color(0x80000000),
      scrim: const Color(0xB3000000),
    );
  }
}

/// Resolves the scheme for one (accent × mode) — the same math as the
/// generator's `resolveRoles` (law/spec.md §3, ruling 2026-12-09):
/// dark ladders are seed-tinted via the oklab night recipe; light keeps the
/// palette's constant paper; OLED overrides with the pure-black ladder.
FleetScheme resolveFleetScheme(
  FleetAccentSeed accent,
  Brightness mode, {
  bool oled = false,
}) {
  final roles = <String, String>{
    'primary': accent.seed,
    'onPrimary': accent.onSeed,
  };
  final derived = _kPrimaryDerived[mode == Brightness.dark ? 'dark' : 'light']!;

  if (mode == Brightness.dark && !oled) {
    // Dark: seed-tinted at the DARK_RECIPE percentages over graphite bases.
    for (final entry in _kDarkRecipe.entries) {
      final recipe = entry.value;
      roles[entry.key] = Oklab.mixOklab(accent.seed, recipe[0] as int, recipe[1] as String);
    }
    roles['primaryContainer'] = Oklab.mixSrgb(accent.seed, derived['containerPct']!, roles['surface']!);
    roles['onPrimaryContainer'] = Oklab.mixSrgb(accent.seed, derived['onContainerPct']!, roles['onSurface']!);
  } else if (oled) {
    // OLED: the pure-black ladder, untinted (an energy contract). Fill the
    // roles the sparse ladder doesn't carry from the palette neutrals.
    roles.addAll(_kPaletteOled);
    roles.putIfAbsent('surfaceContainerLowest', () => _kPaletteOled['background']!);
    roles.putIfAbsent('surfaceContainerLow', () => _kPaletteOled['surface']!);
    roles.putIfAbsent('surfaceContainerHighest', () => _kPaletteOled['surfaceVariant']!);
    roles.putIfAbsent('surfaceDim', () => _kPaletteOled['background']!);
    roles.putIfAbsent('onBackground', () => _kPaletteDark['onBackground']!);
    roles.putIfAbsent('onSurface', () => _kPaletteDark['onSurface']!);
    roles.putIfAbsent('onSurfaceVariant', () => _kPaletteDark['onSurface']!);
    roles.putIfAbsent('outline', () => '#3a3a38');
    roles['primaryContainer'] = Oklab.mixSrgb(accent.seed, derived['containerPct']!, roles['surface']!);
    roles['onPrimaryContainer'] = Oklab.mixSrgb(accent.seed, derived['onContainerPct']!, roles['onSurface']!);
  } else {
    // Light: seed-tinted too — paper stays the BASE, the seed tints it at
    // the LIGHT_RECIPE percentages.
    for (final entry in _kLightRecipe.entries) {
      final recipe = entry.value;
      roles[entry.key] = Oklab.mixOklab(accent.seed, recipe[0] as int, recipe[1] as String);
    }
    roles['primaryContainer'] = Oklab.mixSrgb(accent.seed, derived['containerPct']!, roles['surface']!);
    roles['onPrimaryContainer'] = Oklab.mixSrgb(accent.seed, derived['onContainerPct']!, roles['onSurface']!);
  }

  return FleetScheme(
    brightness: mode,
    oled: oled && mode == Brightness.dark,
    roles: roles,
    semantic: mode == Brightness.dark ? _kSemanticDark : _kSemanticLight,
  );
}

// ============================================================================
// ThemeData — the shared fleet component registers.
// ============================================================================

/// Per-app type identity: the font families only; the fleet type SCALE is
/// law and lives in [_fleetTextTheme].
class FleetTextSpec {
  const FleetTextSpec({
    this.baseFamily = 'Roboto',
    this.contentFamily = 'Georgia',
    this.contentFallback = const ['Noto Serif', 'Times New Roman', 'serif'],
  });

  /// UI/body sans (chrome).
  final String baseFamily;

  /// Display/page titles serif — reading surfaces only.
  final String contentFamily;

  final List<String> contentFallback;
}

/// Builds the fleet [ThemeData] from a resolved [FleetScheme]: flat
/// (elevation-0) surfaces, the shared registers (cards r20 outline, sheets
/// r28, dialogs r28, corner-full buttons per the M3 ruling, input r12, chip
/// r12, list-tile r16), and the M3 type scale on the app's faces.
ThemeData buildFleetTheme(
  FleetScheme scheme, {
  FleetTextSpec text = const FleetTextSpec(),
  String? fontFamily,
}) {
  final colorScheme = scheme.toColorScheme();
  final isDark = scheme.isDark;
  final scaffoldBackground = scheme['background'];

  return ThemeData(
    useMaterial3: true,
    colorScheme: colorScheme,
    brightness: scheme.brightness,
    scaffoldBackgroundColor: scaffoldBackground,
    appBarTheme: AppBarTheme(
      elevation: 0,
      scrolledUnderElevation: 0,
      surfaceTintColor: Colors.transparent,
      backgroundColor: scaffoldBackground,
      foregroundColor: colorScheme.onSurface,
      centerTitle: true,
      systemOverlayStyle: isDark ? SystemUiOverlayStyle.light : SystemUiOverlayStyle.dark,
    ),
    bottomNavigationBarTheme: BottomNavigationBarThemeData(
      elevation: 0,
      backgroundColor: colorScheme.surface,
      selectedItemColor: colorScheme.primary,
      unselectedItemColor: colorScheme.onSurfaceVariant,
      type: BottomNavigationBarType.fixed,
    ),
    navigationBarTheme: NavigationBarThemeData(
      elevation: 0,
      backgroundColor: colorScheme.surface,
      surfaceTintColor: Colors.transparent,
      indicatorColor: colorScheme.primaryContainer,
      labelTextStyle: WidgetStateProperty.resolveWith((states) {
        return TextStyle(
          fontSize: 12,
          fontWeight: FontWeight.w500,
          color: states.contains(WidgetState.selected)
              ? colorScheme.onSurface
              : colorScheme.onSurfaceVariant,
        );
      }),
    ),
    navigationRailTheme: NavigationRailThemeData(
      elevation: 0,
      backgroundColor: scaffoldBackground,
      indicatorColor: colorScheme.primaryContainer,
      labelType: NavigationRailLabelType.all,
    ),
    cardTheme: CardThemeData(
      elevation: 0,
      color: colorScheme.surfaceContainer,
      surfaceTintColor: Colors.transparent,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(20),
        side: BorderSide(
          color: colorScheme.outline.withAlpha((0.1 * 255).round()),
        ),
      ),
    ),
    elevatedButtonTheme: ElevatedButtonThemeData(
      style: ElevatedButton.styleFrom(
        elevation: 0,
        backgroundColor: colorScheme.primary,
        foregroundColor: colorScheme.onPrimary,
        shape: const StadiumBorder(),
        padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 14),
      ),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        elevation: 0,
        shape: const StadiumBorder(),
        padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 14),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        elevation: 0,
        shape: const StadiumBorder(),
        side: BorderSide(color: colorScheme.outline.withAlpha((0.2 * 255).round())),
        padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 14),
      ),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(
        shape: const StadiumBorder(),
      ),
    ),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: colorScheme.surfaceContainerHighest,
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(12),
        borderSide: BorderSide(
          color: colorScheme.outline.withAlpha((0.2 * 255).round()),
        ),
      ),
      enabledBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(12),
        borderSide: BorderSide(
          color: colorScheme.outline.withAlpha((0.2 * 255).round()),
        ),
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(12),
        borderSide: BorderSide(color: colorScheme.primary, width: 1.5),
      ),
      errorBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(12),
        borderSide: BorderSide(color: colorScheme.error),
      ),
      contentPadding: const EdgeInsets.fromLTRB(16, 20, 16, 16),
    ),
    chipTheme: ChipThemeData(
      elevation: 0,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
      side: BorderSide(color: colorScheme.outline.withAlpha((0.2 * 255).round())),
    ),
    bottomSheetTheme: BottomSheetThemeData(
      elevation: 0,
      backgroundColor: colorScheme.surfaceContainerHighest,
      surfaceTintColor: Colors.transparent,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
      ),
    ),
    dialogTheme: DialogThemeData(
      elevation: 0,
      backgroundColor: colorScheme.surfaceContainerHighest,
      surfaceTintColor: Colors.transparent,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(28)),
    ),
    snackBarTheme: SnackBarThemeData(
      elevation: 0,
      behavior: SnackBarBehavior.floating,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
      backgroundColor: colorScheme.inverseSurface,
      contentTextStyle: TextStyle(color: colorScheme.onInverseSurface),
    ),
    floatingActionButtonTheme: FloatingActionButtonThemeData(
      elevation: 0,
      backgroundColor: colorScheme.primary,
      foregroundColor: colorScheme.onPrimary,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
    ),
    dividerTheme: DividerThemeData(
      color: colorScheme.outline.withAlpha((0.1 * 255).round()),
      space: 1,
    ),
    listTileTheme: ListTileThemeData(
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
      contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
    ),
    switchTheme: SwitchThemeData(
      trackOutlineColor: WidgetStateProperty.resolveWith((states) {
        if (states.contains(WidgetState.selected)) return Colors.transparent;
        return colorScheme.outline.withAlpha((0.3 * 255).round());
      }),
    ),
    checkboxTheme: CheckboxThemeData(
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(6)),
    ),
    textTheme: _fleetTextTheme(colorScheme, text),
    fontFamily: fontFamily ?? text.baseFamily,
  );
}

/// The fleet type scale (M3 metrics): display/page titles on the content
/// serif, UI/body on the base sans, tight metadata roles.
TextTheme _fleetTextTheme(ColorScheme colors, FleetTextSpec spec) {
  final serif = TextStyle(
    fontFamily: spec.contentFamily,
    fontFamilyFallback: spec.contentFallback,
    color: colors.onSurface,
    letterSpacing: -0.2,
  );
  final sans = TextStyle(
    fontFamily: spec.baseFamily,
    color: colors.onSurface,
    letterSpacing: -0.1,
  );

  return TextTheme(
    displayLarge: serif.copyWith(fontSize: 57, fontWeight: FontWeight.w400, height: 1.12),
    displayMedium: serif.copyWith(fontSize: 45, fontWeight: FontWeight.w400, height: 1.16),
    displaySmall: serif.copyWith(fontSize: 36, fontWeight: FontWeight.w400, height: 1.22),
    headlineLarge: serif.copyWith(fontSize: 32, fontWeight: FontWeight.w400, height: 1.25),
    headlineMedium: serif.copyWith(fontSize: 28, fontWeight: FontWeight.w400, height: 1.28),
    headlineSmall: sans.copyWith(fontSize: 24, fontWeight: FontWeight.w500, height: 1.33),
    titleLarge: sans.copyWith(fontSize: 22, fontWeight: FontWeight.w500, height: 1.27),
    titleMedium: sans.copyWith(fontSize: 16, fontWeight: FontWeight.w600, height: 1.5),
    titleSmall: sans.copyWith(fontSize: 14, fontWeight: FontWeight.w600, height: 1.43),
    bodyLarge: sans.copyWith(fontSize: 16, fontWeight: FontWeight.w400, height: 1.5),
    bodyMedium: sans.copyWith(fontSize: 14, fontWeight: FontWeight.w400, height: 1.43),
    bodySmall: sans.copyWith(fontSize: 12, fontWeight: FontWeight.w400, height: 1.33),
    labelLarge: sans.copyWith(fontSize: 14, fontWeight: FontWeight.w500, height: 1.43),
    labelMedium: sans.copyWith(fontSize: 12, fontWeight: FontWeight.w500, height: 1.33),
    labelSmall: sans.copyWith(fontSize: 11, fontWeight: FontWeight.w500, height: 1.27),
  ).apply(
    bodyColor: colors.onSurface,
    displayColor: colors.onSurface,
  );
}

Color _hex(String hex) => Color(int.parse(hex.substring(1), radix: 16) + 0xFF000000);

String _hexOf(Color color) =>
    '#${color.toARGB32().toRadixString(16).padLeft(8, '0').substring(2)}';

extension on String {
  Color get toColor => _hex(this);
}
