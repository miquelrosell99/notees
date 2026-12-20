// Tablet routes center in a max-width column, desktop routes fill the window,
// and the constraint never binds at phone widths.
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:notees/core/routing/router.dart';
import 'package:notees/shared/widgets/wide_constrained.dart';

void main() {
  testWidgets('wide window: content centers in a 600px column', (tester) async {
    tester.view.physicalSize = const Size(1120, 840);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(
      const MaterialApp(
        home: WideConstrained(child: Scaffold(body: SizedBox.expand())),
      ),
    );

    final scaffold = tester.getSize(find.byType(Scaffold));
    expect(scaffold.width, 600);
    // Centered: equal dead space on both sides, none of the old
    // left-hugging-with-black-void (audit W1).
    final scaffoldOffset = tester.getTopLeft(find.byType(Scaffold));
    expect(scaffoldOffset.dx, (1120 - 600) / 2);
    expect(scaffoldOffset.dy, 0);
  });

  testWidgets('reading surfaces get the wider 760px column', (tester) async {
    tester.view.physicalSize = const Size(1120, 840);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(
      const MaterialApp(
        home: WideConstrained(
          maxWidth: 760,
          child: Scaffold(body: SizedBox.expand()),
        ),
      ),
    );

    expect(tester.getSize(find.byType(Scaffold)).width, 760);
  });

  testWidgets('desktop reading surfaces fill the window', (tester) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(
      const MaterialApp(
        home: WideConstrained(
          maxWidth: 760,
          child: Scaffold(body: SizedBox.expand()),
        ),
      ),
    );

    expect(tester.getSize(find.byType(Scaffold)).width, 1440);
    expect(tester.getTopLeft(find.byType(Scaffold)).dx, 0);
  });

  testWidgets('raw Navigator detail routes use the same wide constraint', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(1440, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final route = wideDetailRoute<void>(
      child: const Scaffold(body: SizedBox.expand()),
    );
    await tester.pumpWidget(MaterialApp(home: Builder(builder: route.builder)));

    expect(tester.getSize(find.byType(Scaffold)).width, 1440);
    expect(tester.getTopLeft(find.byType(Scaffold)).dx, 0);
  });

  testWidgets('phone width: the constraint never binds', (tester) async {
    tester.view.physicalSize = const Size(430, 932);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(
      const MaterialApp(
        home: WideConstrained(child: Scaffold(body: SizedBox.expand())),
      ),
    );

    expect(tester.getSize(find.byType(Scaffold)).width, 430);
  });
}
