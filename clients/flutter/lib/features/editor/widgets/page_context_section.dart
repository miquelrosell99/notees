import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../shared/widgets/fleet_card.dart';

class PageContextSection extends StatefulWidget {
  const PageContextSection({
    super.key,
    required this.title,
    required this.icon,
    required this.child,
    this.count = 0,
    this.initiallyExpanded = false,
    this.addTooltip,
    this.onAdd,
    this.onExpandedChanged,
  });

  final String title;
  final IconData icon;
  final Widget child;
  final int count;
  final bool initiallyExpanded;
  final String? addTooltip;
  final VoidCallback? onAdd;
  final ValueChanged<bool>? onExpandedChanged;

  @override
  State<PageContextSection> createState() => _PageContextSectionState();
}

class _PageContextSectionState extends State<PageContextSection> {
  late bool _expanded = widget.initiallyExpanded;

  void _setExpanded(bool value) {
    if (_expanded == value) return;
    setState(() => _expanded = value);
    widget.onExpandedChanged?.call(value);
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return FleetCard(
      padding: EdgeInsets.zero,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Expanded(
                child: Semantics(
                  button: true,
                  expanded: _expanded,
                  label: widget.title,
                  child: InkWell(
                    borderRadius: const BorderRadius.vertical(
                      top: Radius.circular(20),
                    ),
                    onTap: () => _setExpanded(!_expanded),
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(minHeight: 48),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 12),
                        child: Row(
                          children: [
                            Icon(
                              widget.icon,
                              size: 20,
                              color: colors.onSurfaceVariant,
                            ),
                            const SizedBox(width: 8),
                            Flexible(
                              child: Text(
                                widget.title,
                                style: Theme.of(context).textTheme.titleSmall
                                    ?.copyWith(fontWeight: FontWeight.w600),
                              ),
                            ),
                            if (widget.count > 0) ...[
                              const SizedBox(width: 8),
                              Text(
                                '${widget.count}',
                                style: Theme.of(context).textTheme.labelMedium
                                    ?.copyWith(color: colors.onSurfaceVariant),
                              ),
                            ],
                            const SizedBox(width: 8),
                            Icon(
                              _expanded
                                  ? MdiIcons.chevronDown
                                  : MdiIcons.chevronRight,
                              size: 18,
                              color: colors.onSurfaceVariant,
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              if (widget.onAdd != null)
                IconButton(
                  onPressed: () {
                    _setExpanded(true);
                    widget.onAdd!();
                  },
                  tooltip: widget.addTooltip,
                  icon: Icon(MdiIcons.plus, color: colors.onSurfaceVariant),
                ),
            ],
          ),
          if (_expanded)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
              child: widget.child,
            ),
        ],
      ),
    );
  }
}
