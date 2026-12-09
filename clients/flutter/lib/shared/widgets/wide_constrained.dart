import 'package:material_ui/material_ui.dart';

/// The wide-window constraint for PUSHED routes (audit W1): on tablets,
/// foldables, and desktop windows a phone-width route used to hug the left
/// edge and leave the rest of the window dead black space. This wrapper
/// centers the route's content in a `maxWidth` column; at phone widths the
/// constraint never binds and the layout is unchanged.
///
/// Applied from the router (`_pushTransitionPage`), never per-screen — one
/// place, one register. Reading surfaces (the editor, the journal) take a
/// wider column than list surfaces; full-bleed surfaces (Settings, the
/// graph canvas) opt out by not wrapping.
class WideConstrained extends StatelessWidget {
  const WideConstrained({
    super.key,
    required this.child,
    this.maxWidth = 600,
  });

  final Widget child;

  /// The content column's maximum width. 600 reads comfortably for lists
  /// and forms; reading/editing surfaces pass 760.
  final double maxWidth;

  @override
  Widget build(BuildContext context) {
    return Align(
      alignment: Alignment.topCenter,
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: maxWidth),
        child: child,
      ),
    );
  }
}
