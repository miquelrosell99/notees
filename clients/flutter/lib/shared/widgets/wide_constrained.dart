import 'package:material_ui/material_ui.dart';

/// The wide-window constraint for PUSHED routes: on tablets and foldables,
/// routes center in a `maxWidth` column; desktop windows use the full route
/// instead of leaving black margins. At phone widths the constraint never
/// binds and the layout is unchanged.
///
/// Applied from the router (`_pushTransitionPage`), never per-screen — one
/// place, one register. Reading surfaces (the editor, the journal) take a
/// wider tablet column than list surfaces; full-bleed surfaces (Settings, the
/// graph canvas) opt out by not wrapping.
class WideConstrained extends StatelessWidget {
  const WideConstrained({
    super.key,
    required this.child,
    this.maxWidth = 600,
  });

  final Widget child;

  /// The tablet content column's maximum width. 600 reads comfortably for
  /// lists and forms; reading/editing surfaces pass 760. At 1200 and above the
  /// route expands to the window instead of leaving empty margins.
  final double maxWidth;

  @override
  Widget build(BuildContext context) {
    final desktop = MediaQuery.sizeOf(context).width >= 1200;
    return Align(
      alignment: Alignment.topCenter,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxWidth: desktop ? double.infinity : maxWidth,
        ),
        child: child,
      ),
    );
  }
}
