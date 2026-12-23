import 'package:dynamic_color/dynamic_color.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import './theme_builder.dart';

/// Persists and exposes the user's appearance choices.
class ThemeProvider extends ChangeNotifier {
  ThemeProvider(this._prefs);

  final SharedPreferences _prefs;

  AppThemeMode get themeMode {
    final raw = _prefs.getString(_themeModeKey);
    return AppThemeMode.values.byName(raw ?? AppThemeMode.system.name);
  }

  /// The fleet curated accent (default Moss, the brand accent). Retired picker
  /// values migrate: white → monochrome, functional/cream → moss/coffee
  /// (functional and margin were the brand green's earlier names, cream and
  /// teal the warm/cool hues' — all lived a day or less), brown → coffee,
  /// teal → sea; a stored blue falls through to the Moss brand default
  /// (the hue was cut from the picker).
  AppAccent get accent {
    final raw = _prefs.getString(_accentKey);
    final migrated = _legacyAccents[raw] ?? raw;
    return AppAccent.values.firstWhere(
      (a) => a.name == migrated,
      orElse: () => AppAccent.moss,
    );
  }

  bool get pureBlack => _prefs.getBool(_pureBlackKey) ?? false;

  Future<void> setThemeMode(AppThemeMode value) async {
    await _prefs.setString(_themeModeKey, value.name);
    HapticFeedback.lightImpact();
    notifyListeners();
  }

  Future<void> setAccent(AppAccent value) async {
    await _prefs.setString(_accentKey, value.name);
    HapticFeedback.lightImpact();
    notifyListeners();
  }

  Future<void> setPureBlack(bool value) async {
    await _prefs.setBool(_pureBlackKey, value);
    HapticFeedback.lightImpact();
    notifyListeners();
  }

  /// Builds the light or dark theme for the given [brightness], taking into
  /// account the current accent preference and the optional Material You
  /// [dynamicColor] (used only when the picker is on Dynamic).
  ThemeData themeFor(Brightness brightness, Color? dynamicColor) {
    return buildNoteesTheme(
      brightness: brightness,
      accent: accent,
      seedOverride: accent == AppAccent.dynamicColor ? dynamicColor : null,
      pureBlack: pureBlack,
    );
  }

  static const _themeModeKey = 'theme_mode';
  static const _accentKey = 'accent';
  static const _pureBlackKey = 'pure_black';

  static const _legacyAccents = {
    'white': 'monochrome',
    'functional': 'moss',
    'cream': 'coffee',
    'margin': 'moss',
    'brown': 'coffee',
    'teal': 'sea',
  };
}

/// Root widget that watches system brightness and dynamic color and rebuilds
/// the MaterialApp theme accordingly.
class NoteesDynamicTheme extends StatelessWidget {
  const NoteesDynamicTheme({
    super.key,
    required this.provider,
    required this.builder,
  });

  final ThemeProvider provider;
  final Widget Function(BuildContext context, ThemeData light, ThemeData dark) builder;

  @override
  Widget build(BuildContext context) {
    return DynamicColorBuilder(
      builder: (ColorScheme? lightDynamic, ColorScheme? darkDynamic) {
        final brightness = MediaQuery.platformBrightnessOf(context);
        final mode = provider.themeMode;
        final isDark = mode == AppThemeMode.dark ||
            (mode == AppThemeMode.system && brightness == Brightness.dark);

        final dynamicSeed = provider.accent == AppAccent.dynamicColor
            ? (isDark ? darkDynamic?.primary : lightDynamic?.primary)
            : null;

        final lightTheme = provider.themeFor(Brightness.light, dynamicSeed);
        final darkTheme = provider.themeFor(Brightness.dark, dynamicSeed);

        return AnimatedBuilder(
          animation: provider,
          builder: (context, _) => builder(context, lightTheme, darkTheme),
        );
      },
    );
  }
}
