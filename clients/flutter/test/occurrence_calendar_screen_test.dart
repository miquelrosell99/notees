import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/domain/services/agenda_service.dart';
import 'package:notees/features/calendar/screens/occurrence_calendar_screen.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  final event = Node(
    id: 1,
    uuid: 'event-1',
    name: 'Recurring review',
    displayName: 'Recurring review',
  );

  testWidgets('day, week, month, and year navigate the same occurrence model', (
    tester,
  ) async {
    final ranges = <({DateTime from, DateTime to})>[];
    final today = DateTime.now();
    final iso = today.toIso8601String().substring(0, 10);
    Future<List<AgendaDay>> loader(DateTime from, DateTime to) async {
      ranges.add((from: from, to: to));
      return [
        AgendaDay(iso, [
          AgendaOccurrence(
            node: event,
            iso: iso,
            completed: false,
            time: '09:00',
          ),
        ]),
      ];
    }

    await tester.pumpWidget(
      MaterialApp(home: OccurrenceCalendarScreen(loader: loader)),
    );
    await tester.pump();
    await tester.pump();

    expect(find.text('Year'), findsOneWidget);
    await tester.tap(find.text('Year'));
    await tester.pump();
    await tester.pump();
    expect(find.text('January'), findsOneWidget);
    expect(find.byType(GridView), findsOneWidget);

    await tester.tap(find.text('January'));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('Week'));
    await tester.pump();
    await tester.pump();
    expect(find.text('Recurring review'), findsOneWidget);

    await tester.tap(find.text('Day'));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(ValueKey('calendar-event-$iso-event-1')), findsOneWidget);
    expect(find.text('09:00'), findsOneWidget);
    expect(tester.takeException(), isNull);
    expect(ranges.any((range) => range.from.year == range.to.year), isTrue);
  });

  testWidgets('a month cell drills into its day and error retries to empty', (
    tester,
  ) async {
    var fail = true;
    final today = DateTime.now();
    final iso = today.toIso8601String().substring(0, 10);
    Future<List<AgendaDay>> loader(DateTime from, DateTime to) async {
      if (fail) throw StateError('offline');
      return const [];
    }

    await tester.pumpWidget(
      MaterialApp(home: OccurrenceCalendarScreen(loader: loader)),
    );
    await tester.pump();
    await tester.pump();
    expect(find.text('Could not load calendar'), findsOneWidget);
    fail = false;
    await tester.tap(find.text('Retry'));
    await tester.pump();
    await tester.pump();
    expect(find.text('No events in this period'), findsOneWidget);

    final populatedToday = DateTime.now();
    Future<List<AgendaDay>> populated(DateTime from, DateTime to) async {
      return [
        AgendaDay(iso, [
          AgendaOccurrence(node: event, iso: iso, completed: false),
        ]),
      ];
    }

    await tester.pumpWidget(
      MaterialApp(
        home: OccurrenceCalendarScreen(
          key: const ValueKey('populated'),
          loader: populated,
        ),
      ),
    );
    await tester.pump();
    await tester.pump();
    final cell = find.byKey(
      ValueKey(
        'calendar-day-${populatedToday.year}-${populatedToday.month}-${populatedToday.day}',
      ),
    );
    await tester.dragUntilVisible(
      cell,
      find.byType(GridView).first,
      const Offset(0, -120),
    );
    await tester.ensureVisible(cell);
    await tester.pump();
    await tester.tap(cell);
    await tester.pump();
    await tester.pump();
    expect(find.text('Recurring review'), findsOneWidget);
    expect(find.text('All day'), findsOneWidget);
  });
}
