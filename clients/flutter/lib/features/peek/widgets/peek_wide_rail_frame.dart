import 'package:material_ui/material_ui.dart';

import 'package:notees/shared/widgets/wide_constrained.dart';
import '../services/peek_launcher.dart';

import 'peek_rail.dart';

class PeekWideRailFrame extends StatelessWidget {
  const PeekWideRailFrame({
    super.key,
    required this.child,
    this.contentMaxWidth,
  });

  final Widget child;
  final double? contentMaxWidth;

  @override
  Widget build(BuildContext context) {
    final isOpen = PeekLauncher.watchOf(context)?.state.isOpen ?? false;
    final wide =
        MediaQuery.sizeOf(context).width >= PeekLauncher.wideRailMinWidth;
    final framed = contentMaxWidth != null
        ? WideConstrained(maxWidth: contentMaxWidth!, child: child)
        : child;
    if (!wide || !isOpen) return framed;
    return Row(
      children: [
        Expanded(child: framed),
        const PeekRail(),
      ],
    );
  }
}
