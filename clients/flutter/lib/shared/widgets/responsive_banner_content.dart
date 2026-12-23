import 'package:material_ui/material_ui.dart';

class ResponsiveBannerContent extends StatelessWidget {
  const ResponsiveBannerContent({
    super.key,
    required this.icon,
    required this.message,
    required this.color,
    this.textStyle,
    this.actions = const [],
  });

  final IconData icon;
  final String message;
  final Color color;
  final TextStyle? textStyle;
  final List<Widget> actions;

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        if (constraints.maxWidth < 40) {
          return const SizedBox.shrink();
        }
        return Wrap(
          crossAxisAlignment: WrapCrossAlignment.center,
          spacing: 8,
          runSpacing: 4,
          children: [
            Icon(icon, size: 18, color: color),
            SizedBox(
              width: constraints.maxWidth - 26,
              child: Text(message, style: textStyle ?? TextStyle(color: color)),
            ),
            if (actions.isNotEmpty)
              Align(
                alignment: Alignment.centerRight,
                child: Wrap(
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: actions,
                ),
              ),
          ],
        );
      },
    );
  }
}
