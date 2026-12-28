import 'dart:async';

import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../services/peek_launcher.dart';
import '../services/peek_stack_controller.dart';

class PeekIconButton extends StatelessWidget {
  const PeekIconButton({super.key});

  @override
  Widget build(BuildContext context) {
    final controller = context.watch<PeekStackController>();
    return IconButton(
      tooltip: 'Peek',
      onPressed: () => unawaited(PeekLauncher.open(context)),
      icon: Badge.count(
        count: controller.cardCount,
        isLabelVisible: controller.hasCards,
        child: Icon(MdiIcons.dockRight),
      ),
    );
  }
}
