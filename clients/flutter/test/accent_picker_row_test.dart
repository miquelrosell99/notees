import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/theme/theme_builder.dart';
import 'package:notees/shared/widgets/fleet_card.dart';
import 'package:notees/features/settings/widgets/accent_picker_row.dart';

void main() {
  for (final width in [320.0, 360.0, 412.0]) {
    testWidgets('all accent swatches form one horizontal row at ${width}dp', (
      tester,
    ) async {
      tester.view.physicalSize = Size(width, 800);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);

      AppAccent? picked;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Center(
              child: FleetCard(
                child: AccentPickerRow(
                  accent: AppAccent.moss,
                  onChanged: (value) => picked = value,
                ),
              ),
            ),
          ),
        ),
      );

      final titleBottom = tester.getBottomLeft(find.text('Accent Color')).dy;
      final swatchLabels = [
        'Monochrome',
        'Moss',
        'Coffee',
        'Sea',
        'Azure',
        'Dynamic',
      ];
      final ys = <double>[];
      final xs = <double>[];
      for (final label in swatchLabels) {
        final center = tester.getCenter(find.bySemanticsLabel(label));
        expect(center.dy, greaterThan(titleBottom));
        ys.add(center.dy);
        xs.add(center.dx);
      }
      for (final y in ys) {
        expect(y, closeTo(ys.first, 0.5));
      }
      for (var i = 1; i < xs.length; i++) {
        expect(xs[i], greaterThan(xs[i - 1]));
      }
      expect(tester.takeException(), isNull);

      await tester.tap(find.bySemanticsLabel('Coffee'));
      expect(picked, AppAccent.coffee);
    });
  }
}
